import type { ServerResponse } from 'node:http';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Bot, InlineKeyboard, InputFile, type Context } from 'grammy';
import type { Update } from 'grammy/types';
import {
  hasOgfAccess,
  hasOgfMoneyAccess,
  registerAccessControl,
  type AccessDependencies,
} from '../lib/access';
import {
  buildHelpText,
  buildStartText,
  createMainKeyboard,
  createOgfMenuInlineKeyboard,
  matchKeyboardButtonAction,
  type KeyboardButtonAction,
} from '../lib/botProfile';
import { getConfig, timingSafeEqualStrings, type AppConfig } from '../lib/config';
import {
  deleteOgfReport,
  formatSafeDbErrorForAdmin,
  getBotUser,
  getDigestDays,
  getExpiringStockRows,
  getLatestOgfReport,
  getMetaValue,
  getOgfAnalysisMeta,
  getOgfAnomalies,
  getOgfCardEntry,
  getOgfConsumption,
  getOgfDaily,
  getOgfLedgerByReportIds,
  getOgfLowDays,
  getOgfParams,
  getOgfPreviousSingleDayHistory,
  getOgfReportById,
  getOgfReportSummaryData,
  getOgfStatsItemMeta,
  getOgfWeeks,
  getSingleDayOgfReportByDate,
  getStockCardRows,
  getUserState,
  listAllOgfReports,
  listOgfCategories,
  listOgfItems,
  listOgfReports,
  listOgfSubscribers,
  replaceStock,
  saveOgfReport,
  saveOgfStatsUserState,
  saveOgfUserState,
  saveUserState,
  searchOgfAllItems,
  searchOgfItems,
  searchStockItems,
  setMetaValue,
  setOgfParam,
  setUserOgfSubscribed,
  setUserSearchMode,
  subscribeUser,
  toggleSubscriber,
  unsubscribeUser,
  type BotUser,
  type OgfCatalogItem,
  type OgfReportSummary,
  type ReplaceStockResult,
  type SaveOgfReportResult,
  type SearchItemsPage,
  type StockSeriesEntry,
  type UserSearchMode,
  type UserSearchState,
} from '../lib/db';
import {
  addDaysIso,
  buildDigestReport,
  DIGEST_MAX_DAYS,
  DIGEST_MIN_DAYS,
  parseSetDaysArg,
} from '../lib/digest';
import {
  buildOgfAnalyticsExcelBuffer,
  buildOgfItemExcelBuffer,
} from '../lib/ogfExcel';
import {
  DEFAULT_OGF_PARAMS,
  formatOgfAnomaliesView,
  formatOgfParamsView,
  parseOgfSetArg,
  type OgfAnalysisMeta,
  type OgfAnomalyRow,
  type OgfAnomalyType,
  type OgfParamKey,
  type OgfParams,
  type OgfWeekEntry,
} from '../lib/ogfAnomalies';
import {
  computeOgfDynamics,
  computeOgfPeriodAnalytics,
  formatOgfDynamicsView,
  formatOgfExcelPeriodPickerView,
  formatOgfMoneyMainView,
  formatOgfMoneyPeriodPickerView,
  formatOgfMoneyReportView,
  fromCompactIsoDateToken,
  OGF_MONEY_CATEGORY_LABELS,
  OGF_MONEY_DEFAULT_PRESET_BY_CATEGORY,
  parseCustomPeriodRu,
  resolvePresetPeriodRange,
  type OgfCatalogItemMeta,
  type OgfDynamicsCategoryFilter,
  type OgfFinanceLedgerInput,
  type OgfMoneyViewMode,
  type OgfPeriodPreset,
} from '../lib/ogfFinance';
import {
  countPeriodDaysInclusive,
  formatIsoDateRu,
  formatOgfUploadReport,
  OgfImportError,
  parseOgfXlsxFile,
  type OgfLedgerRowInput,
} from '../lib/ogfImport';
import {
  formatOgfCardView,
  formatOgfSearchResultsView,
  formatOgfStatsCardView,
  OGF_LOW_MAX_DAYS,
  OGF_LOW_MIN_DAYS,
  OGF_SEARCH_PAGE_SIZE,
  parseOgfLowDaysArg,
  type OgfCardEntry,
  type OgfConsumptionItem,
  type OgfDailyEntry,
  type OgfSearchItemsPage,
  type OgfStatsItemMeta,
  type OgfWindowSummary,
} from '../lib/ogfSearch';
import {
  buildOgfSummaryMessages,
  OGF_SUMMARY_TOP_EXPENSE_LIMIT,
  parseOgfSummaryDateArg,
  type OgfPreviousExpenseHistory,
  type OgfSummaryReportRow,
} from '../lib/ogfSummary';
import {
  formatStockUploadReport,
  parseStockFile,
  StockImportError,
  type StockRowInput,
} from '../lib/stockImport';
import {
  formatItemCardView,
  formatSearchResultsView,
  getAlmatyTodayIso,
  SEARCH_PAGE_SIZE,
} from '../lib/stockSearch';
import { isTelegramBlockedError } from '../lib/telegramErrors';

const MAX_BODY_BYTES = 1024 * 1024; // 1 МБ для JSON webhook
const MAX_STOCK_FILE_BYTES = 20 * 1024 * 1024; // 20 МБ для файлов остатков
const OGF_LAST_PUSHED_DATE_META_KEY = 'ogf_last_pushed_date';
const OGF_PUSH_PAUSE_MS = 50;

/**
 * Хранилище подписок на утреннюю рассылку (изолировано для тестирования).
 */
export interface SubscriptionStore {
  subscribeUser(telegramId: number): Promise<void>;
  unsubscribeUser(telegramId: number): Promise<void>;
  toggleSubscriber(telegramId: number): Promise<boolean>;
}

export interface SearchStore {
  searchItems(params: {
    query: string;
    limit?: number;
    offset?: number;
  }): Promise<SearchItemsPage>;
  getCardRows(itemKey: string): Promise<StockSeriesEntry[]>;
  getUserState(telegramId: number): Promise<UserSearchState | null>;
  saveUserState(params: {
    telegramId: number;
    lastQuery: string;
    lastPage?: number;
  }): Promise<void>;
  getLastSync(): Promise<string | null>;
  getDigestDays(): Promise<number>;
}

export interface DigestBotStore {
  getExpiringStockRows(cutoffIsoDate: string): Promise<StockSeriesEntry[]>;
  getDigestDays(): Promise<number>;
  setDigestDays(days: number): Promise<void>;
  getLastSync(): Promise<string | null>;
  getLastSyncIso(): Promise<string | null>;
}

export interface OgfBotStore {
  saveReport(params: {
    dateFrom: string;
    dateTo: string;
    warehouse: string;
    uploadedBy: number;
    rows: OgfLedgerRowInput[];
    force?: boolean;
  }): Promise<SaveOgfReportResult>;
  searchItems(params: {
    query: string;
    limit?: number;
    offset?: number;
  }): Promise<OgfSearchItemsPage>;
  getCardEntry(code: string): Promise<OgfCardEntry | null>;
  setSearchMode(params: {
    telegramId: number;
    mode: UserSearchMode;
  }): Promise<void>;
  saveOgfUserState(params: {
    telegramId: number;
    lastQuery: string;
    lastPage?: number;
  }): Promise<void>;
  getLowDays(): Promise<number>;
  setLowDays(days: number): Promise<void>;
  getConsumption(params: {
    days: number | null;
    category?: string | null;
  }): Promise<OgfConsumptionItem[]>;
  listCategories(): Promise<string[]>;
  getDaily(params: {
    code: string;
    days?: number | null;
  }): Promise<OgfDailyEntry[]>;
  searchAllItems(params: {
    query: string;
    limit?: number;
    offset?: number;
  }): Promise<OgfSearchItemsPage>;
  getStatsItemMeta(code: string): Promise<OgfStatsItemMeta | null>;
  saveOgfStatsUserState(params: {
    telegramId: number;
    lastQuery: string;
    lastPage?: number;
  }): Promise<void>;
  listReports?(limit?: number): Promise<OgfReportSummary[]>;
  getReportById?(id: number): Promise<OgfReportSummary | null>;
  deleteReport?(id: number): Promise<OgfReportSummary | null>;
  getMeta?(key: string): Promise<string | null>;
  setMeta?(key: string, value: string): Promise<void>;
  setUserOgfSubscribed?(params: {
    telegramId: number;
    ogfSubscribed: boolean;
    upsertApproved?: boolean;
  }): Promise<BotUser | null>;
  listOgfSubscribers?(): Promise<BotUser[]>;
  getReportSummaryData?(reportId: number): Promise<{
    report: OgfReportSummary;
    rows: OgfSummaryReportRow[];
    maxDateTo: string | null;
  } | null>;
  getLatestReport?(): Promise<OgfReportSummary | null>;
  getSingleDayReportByDate?(isoDate: string): Promise<OgfReportSummary | null>;
  getPreviousSingleDayHistory?(params: {
    beforeDateIso: string;
    days?: number;
    codes: string[];
  }): Promise<OgfPreviousExpenseHistory>;
  getWeeks?(params?: { weeks?: number }): Promise<OgfWeekEntry[]>;
  getAnalysisMeta?(): Promise<OgfAnalysisMeta>;
  getAnomalies?(): Promise<OgfAnomalyRow[]>;
  getOgfParams?(): Promise<OgfParams>;
  setOgfParam?(key: OgfParamKey, value: number): Promise<void>;
  listAllReports?(): Promise<OgfReportSummary[]>;
  getLedgerByReportIds?(reportIds: number[]): Promise<OgfFinanceLedgerInput[]>;
  listItems?(): Promise<OgfCatalogItem[]>;
  sleep?(ms: number): Promise<void>;
}

export interface BotDependencies {
  subscriptions?: SubscriptionStore;
  search?: SearchStore;
  digest?: DigestBotStore;
  ogf?: OgfBotStore;
  now?: () => Date;
  replaceStock?: (params: {
    rows: StockRowInput[];
    uploadedBy: number;
    force?: boolean;
  }) => Promise<ReplaceStockResult>;
  downloadDocument?: (ctx: Context, fileId: string) => Promise<Buffer>;
}

const defaultSubscriptionStore: SubscriptionStore = {
  subscribeUser: (telegramId) => subscribeUser(telegramId),
  unsubscribeUser: (telegramId) => unsubscribeUser(telegramId),
  toggleSubscriber: (telegramId) => toggleSubscriber(telegramId),
};

const defaultSearchStore: SearchStore = {
  searchItems: (params) => searchStockItems(params),
  getCardRows: (itemKey) => getStockCardRows(itemKey),
  getUserState: (telegramId) => getUserState(telegramId),
  saveUserState: (params) => saveUserState(params),
  getLastSync: () => getMetaValue('last_sync'),
  getDigestDays: () => getDigestDays(),
};

const defaultDigestStore: DigestBotStore = {
  getExpiringStockRows: (cutoffIsoDate) => getExpiringStockRows(cutoffIsoDate),
  getDigestDays: () => getDigestDays(),
  setDigestDays: (days) => setMetaValue('digest_days', String(days)),
  getLastSync: () => getMetaValue('last_sync'),
  getLastSyncIso: () => getMetaValue('last_sync_iso'),
};

const defaultOgfStore: OgfBotStore = {
  saveReport: (params) => saveOgfReport(params),
  searchItems: (params) => searchOgfItems(params),
  getCardEntry: (code) => getOgfCardEntry(code),
  setSearchMode: (params) => setUserSearchMode(params),
  saveOgfUserState: (params) => saveOgfUserState(params),
  getLowDays: () => getOgfLowDays(),
  setLowDays: (days) => setMetaValue('ogf_low_days', String(days)),
  getConsumption: (params) => getOgfConsumption(params),
  listCategories: () => listOgfCategories(),
  getDaily: (params) => getOgfDaily(params),
  searchAllItems: (params) => searchOgfAllItems(params),
  getStatsItemMeta: (code) => getOgfStatsItemMeta(code),
  saveOgfStatsUserState: (params) => saveOgfStatsUserState(params),
  listReports: (limit) => listOgfReports(limit),
  getReportById: (id) => getOgfReportById(id),
  deleteReport: (id) => deleteOgfReport(id),
  getMeta: (key) => getMetaValue(key),
  setMeta: (key, value) => setMetaValue(key, value),
  setUserOgfSubscribed: (params) => setUserOgfSubscribed(params),
  listOgfSubscribers: () => listOgfSubscribers(),
  getReportSummaryData: (reportId) => getOgfReportSummaryData(reportId),
  getLatestReport: () => getLatestOgfReport(),
  getSingleDayReportByDate: (isoDate) => getSingleDayOgfReportByDate(isoDate),
  getPreviousSingleDayHistory: (params) => getOgfPreviousSingleDayHistory(params),
  getWeeks: (params) => getOgfWeeks(params),
  getAnalysisMeta: () => getOgfAnalysisMeta(),
  getAnomalies: () => getOgfAnomalies(),
  getOgfParams: () => getOgfParams(),
  setOgfParam: (key, value) => setOgfParam(key, value),
  listAllReports: () => listAllOgfReports(),
  getLedgerByReportIds: (reportIds) => getOgfLedgerByReportIds(reportIds),
  listItems: () => listOgfItems(),
};

/**
 * Форматирует UTC/timestamptz строку в ДД.ММ.ГГГГ ЧЧ:ММ по часовому поясу Asia/Almaty.
 */
function formatAlmatyDateTimeRu(rawIso: string): string {
  const date = new Date(rawIso);
  if (Number.isNaN(date.getTime())) {
    return rawIso;
  }
  const parts = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Asia/Almaty',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const byType = new Map(parts.map((p) => [p.type, p.value]));
  const dd = byType.get('day') ?? '01';
  const mm = byType.get('month') ?? '01';
  const yyyy = byType.get('year') ?? '1970';
  const hh = byType.get('hour') ?? '00';
  const min = byType.get('minute') ?? '00';
  return `${dd}.${mm}.${yyyy} ${hh}:${min}`;
}

/**
 * Извлекает категорию из режима ввода произвольного периода «Деньги и ABC».
 */
function parseOgfMoneyPeriodMode(
  mode: UserSearchMode | undefined,
): OgfDynamicsCategoryFilter | null {
  if (mode === 'ogf_money_period' || mode === 'ogf_money_period:all') {
    return 'all';
  }
  if (mode === 'ogf_money_period:drugs') {
    return 'drugs';
  }
  if (mode === 'ogf_money_period:imn') {
    return 'imn';
  }
  if (mode === 'ogf_money_period:dis') {
    return 'dis';
  }
  return null;
}

/**
 * Разбирает положительный номер отчёта из аргумента команды /ogf_delete N.
 */
function parseOgfReportIdArg(text: string | undefined): number | null {
  if (!text) {
    return null;
  }
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 2 || !/^\d+$/.test(parts[1])) {
    return null;
  }
  const parsed = Number(parts[1]);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return null;
  }
  return parsed;
}

/**
 * Скачивает документ из Telegram Bot API с проверкой размера до 20 МБ.
 */
async function downloadTelegramDocument(
  ctx: Context,
  fileId: string,
  botToken: string,
): Promise<Buffer> {
  const fileInfo = await ctx.api.getFile(fileId);
  if (!fileInfo.file_path) {
    throw new Error('Telegram не вернул путь к файлу.');
  }
  if (fileInfo.file_size && fileInfo.file_size > MAX_STOCK_FILE_BYTES) {
    throw new StockImportError('Файл превышает допустимый размер 20 МБ.');
  }

  const downloadUrl = `https://api.telegram.org/file/bot${botToken}/${fileInfo.file_path}`;
  let response: Response;
  try {
    response = await fetch(downloadUrl, {
      signal: AbortSignal.timeout(25_000),
    });
  } catch (networkError) {
    const reason =
      networkError instanceof Error ? networkError.message : 'network error';
    throw new Error(`Сетевая ошибка скачивания файла из Telegram: ${reason}`);
  }
  if (!response.ok) {
    throw new Error(`Ошибка скачивания файла из Telegram: HTTP ${response.status}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > MAX_STOCK_FILE_BYTES) {
    throw new StockImportError('Файл превышает допустимый размер 20 МБ.');
  }
  return Buffer.from(arrayBuffer);
}

/**
 * Создаёт и настраивает экземпляр grammY-бота с системой доступа,
 * постоянной клавиатурой, базовыми командами и глобальным обработчиком ошибок.
 */
export function createBot(
  config: AppConfig = getConfig(),
  accessDeps?: AccessDependencies,
  botDeps?: BotDependencies,
): Bot {
  const bot = new Bot(config.botToken);
  const subscriptions = botDeps?.subscriptions ?? defaultSubscriptionStore;
  const searchStore = botDeps?.search ?? defaultSearchStore;
  const digestStore = botDeps?.digest ?? defaultDigestStore;
  const ogfStore = botDeps?.ogf ?? defaultOgfStore;
  const getNow = botDeps?.now ?? (() => new Date());
  const saveStock = botDeps?.replaceStock ?? ((params) => replaceStock(params));
  const fetchDocument =
    botDeps?.downloadDocument ??
    ((ctx, fileId) => downloadTelegramDocument(ctx, fileId, config.botToken));

  const getUserRecord = (telegramId: number): Promise<BotUser | null> =>
    accessDeps?.store
      ? accessDeps.store.getBotUser(telegramId)
      : getBotUser(telegramId);

  /**
   * Проверяет, доступен ли пользователю модуль ОГФ (админы всегда, остальные при ogf_access = true).
   */
  async function checkUserOgfAccess(ctx: Context): Promise<boolean> {
    if (!ctx.from) {
      return false;
    }
    const userStore = accessDeps?.store ?? {
      getBotUser: (telegramId: number) => getBotUser(telegramId),
    };
    return hasOgfAccess(ctx.from.id, config, userStore);
  }

  /**
   * Проверяет, доступны ли пользователю денежные суммы ОГФ (админы или ogf_access + ogf_money).
   */
  async function checkUserOgfMoney(ctx: Context): Promise<boolean> {
    if (!ctx.from) {
      return false;
    }
    const userStore = accessDeps?.store ?? {
      getBotUser: (telegramId: number) => getBotUser(telegramId),
    };
    return hasOgfMoneyAccess(ctx.from.id, config, userStore);
  }

  /**
   * Возвращает состояние подписки пользователя на сводку ОГФ.
   */
  async function getOgfSubscribedStatus(telegramId: number): Promise<boolean> {
    const user = await getUserRecord(telegramId).catch(() => null);
    return Boolean(user?.ogf_subscribed);
  }

  /**
   * Логирует ошибку ОГФ и возвращает нейтральное сообщение пользователю или причину ошибки админу.
   */
  async function handleOgfError(
    ctx: Context,
    logLabel: string,
    error: unknown,
    neutralMessage: string,
    kind: 'reply' | 'callback',
  ): Promise<void> {
    console.error(logLabel, error);
    const isAdmin = Boolean(ctx.from && config.adminIdSet.has(ctx.from.id));
    if (!isAdmin) {
      if (kind === 'callback') {
        await ctx
          .answerCallbackQuery({ text: neutralMessage, show_alert: true })
          .catch(() => {});
      } else {
        await ctx.reply(neutralMessage).catch(() => {});
      }
      return;
    }

    const safeDetail = formatSafeDbErrorForAdmin(error, [
      config.botToken,
      config.supabaseServiceRoleKey,
      config.telegramWebhookSecret,
      config.cronSecret,
    ]);
    const fullAdminText = `${neutralMessage}\n\n${safeDetail}`;
    if (kind === 'callback') {
      const shortAlert =
        fullAdminText.length <= 195
          ? fullAdminText
          : `${fullAdminText.slice(0, 192)}...`;
      await ctx
        .answerCallbackQuery({ text: shortAlert, show_alert: true })
        .catch(() => {});
      if (fullAdminText.length > 195) {
        await ctx.reply(fullAdminText).catch(() => {});
      }
    } else {
      await ctx.reply(fullAdminText).catch(() => {});
    }
  }

  /**
   * Читает метаданные недель и дней анализа ОГФ с безопасной заглушкой в тестах без этих методов.
   */
  async function fetchOgfAnalysisMeta(): Promise<OgfAnalysisMeta> {
    if (ogfStore.getAnalysisMeta) {
      return ogfStore.getAnalysisMeta();
    }
    if (botDeps?.ogf) {
      return {
        complete_weeks: 0,
        covered_days: 0,
        crossed_reports_count: 0,
        last_complete_week_start: null,
        last_complete_week_end: null,
        max_date_to: null,
        week_coverages: [],
      };
    }
    return getOgfAnalysisMeta();
  }

  /**
   * Читает все аномалии ОГФ с безопасной заглушкой в тестах без этого метода.
   */
  async function fetchOgfAnomalies(): Promise<OgfAnomalyRow[]> {
    if (ogfStore.getAnomalies) {
      return ogfStore.getAnomalies();
    }
    if (botDeps?.ogf) {
      return [];
    }
    return getOgfAnomalies();
  }

  /**
   * Читает недельные расходы ОГФ за последние N недель (0 = все) с безопасной заглушкой в тестах.
   */
  async function fetchOgfWeeks(weeks = 8): Promise<OgfWeekEntry[]> {
    if (ogfStore.getWeeks) {
      return ogfStore.getWeeks({ weeks });
    }
    if (botDeps?.ogf) {
      return [];
    }
    return getOgfWeeks({ weeks });
  }

  /**
   * Загружает все отчёты ОГФ с безопасным fallback для тестов.
   */
  async function fetchAllOgfReports(): Promise<OgfReportSummary[]> {
    if (ogfStore.listAllReports) {
      return ogfStore.listAllReports();
    }
    if (ogfStore.listReports) {
      return ogfStore.listReports(200);
    }
    if (botDeps?.ogf) {
      return [];
    }
    return listAllOgfReports();
  }

  /**
   * Загружает строки ogf_ledger по списку ID отчётов с безопасным fallback для тестов.
   */
  async function fetchOgfLedgerByReportIds(
    reportIds: number[],
  ): Promise<OgfFinanceLedgerInput[]> {
    if (ogfStore.getLedgerByReportIds) {
      return ogfStore.getLedgerByReportIds(reportIds);
    }
    if (botDeps?.ogf) {
      return [];
    }
    return getOgfLedgerByReportIds(reportIds);
  }

  /**
   * Загружает каталог номенклатуры ogf_items с безопасным fallback для тестов.
   */
  async function fetchOgfItemsCatalog(): Promise<OgfCatalogItemMeta[]> {
    if (ogfStore.listItems) {
      return ogfStore.listItems();
    }
    if (botDeps?.ogf) {
      return [];
    }
    return listOgfItems();
  }

  /**
   * Читает пороги анализа ОГФ из meta с безопасным fallback для тестов.
   */
  async function fetchOgfParamsSafe(): Promise<OgfParams> {
    if (ogfStore.getOgfParams) {
      return ogfStore.getOgfParams();
    }
    if (botDeps?.ogf) {
      return { ...DEFAULT_OGF_PARAMS };
    }
    return getOgfParams();
  }

  /**
   * Универсальная отправка или редактирование HTML-сообщения с инлайн-клавиатурой.
   */
  async function sendOrEditHtmlView(
    ctx: Context,
    view: { text: string; replyMarkup?: InlineKeyboard },
    mode: 'edit' | 'reply',
  ): Promise<void> {
    if (mode === 'edit') {
      try {
        await ctx.editMessageText(view.text, {
          parse_mode: 'HTML',
          ...(view.replyMarkup ? { reply_markup: view.replyMarkup } : {}),
        });
      } catch (editError) {
        const msg = editError instanceof Error ? editError.message : '';
        if (!/message is not modified/i.test(msg)) {
          await ctx.reply(view.text, {
            parse_mode: 'HTML',
            ...(view.replyMarkup ? { reply_markup: view.replyMarkup } : {}),
          });
        }
      }
      return;
    }

    await ctx.reply(view.text, {
      parse_mode: 'HTML',
      ...(view.replyMarkup ? { reply_markup: view.replyMarkup } : {}),
    });
  }

  /**
   * Готовит данные и аналитику за выбранный период [dateFrom..dateTo] и предшествующий равный период.
   */
  async function prepareOgfPeriodAnalytics(
    dateFrom: string,
    dateTo: string,
    categoryFilter: OgfDynamicsCategoryFilter = 'all',
  ) {
    const periodDays = Math.max(1, countPeriodDaysInclusive(dateFrom, dateTo));
    const prevTo = addDaysIso(dateFrom, -1);
    const prevFrom = addDaysIso(dateFrom, -periodDays);

    const [allReports, itemsCatalog, ogfParams] = await Promise.all([
      fetchAllOgfReports(),
      fetchOgfItemsCatalog(),
      fetchOgfParamsSafe(),
    ]);

    const relevantReportIds = allReports
      .filter(
        (r) =>
          (r.date_from >= dateFrom && r.date_to <= dateTo) ||
          (r.date_from >= prevFrom && r.date_to <= prevTo),
      )
      .map((r) => r.id);

    const ledger = await fetchOgfLedgerByReportIds(relevantReportIds);
    const analytics = computeOgfPeriodAnalytics({
      dateFrom,
      dateTo,
      reports: allReports,
      ledger,
      categoryFilter,
      itemsCatalog,
      ogfMinSum: ogfParams.ogf_min_sum,
    });

    return { analytics, allReports };
  }

  /**
   * Отрисовывает экран раздела «📈 Динамика» для выбранного фильтра категории.
   */
  async function renderOgfDynamicsScreen(
    ctx: Context,
    filter: OgfDynamicsCategoryFilter,
    mode: 'edit' | 'reply',
  ): Promise<void> {
    const [meta, weeks] = await Promise.all([
      fetchOgfAnalysisMeta(),
      fetchOgfWeeks(0),
    ]);
    const dynamics = computeOgfDynamics({
      weeks,
      weekCoverages: meta.week_coverages,
      filter,
    });
    const view = formatOgfDynamicsView(dynamics);
    await sendOrEditHtmlView(ctx, view, mode);
    if (mode === 'edit') {
      await ctx.answerCallbackQuery().catch(() => {});
    }
  }

  /**
   * Отрисовывает экран «💰 Деньги и ABC» («Главное» или «Подробно») за указанный интервал и категорию.
   */
  async function renderOgfMoneyReportScreen(
    ctx: Context,
    options: {
      dateFrom: string;
      dateTo: string;
      categoryFilter: OgfDynamicsCategoryFilter;
      viewMode: OgfMoneyViewMode;
      activePreset?: OgfPeriodPreset | null;
    },
    mode: 'edit' | 'reply',
  ): Promise<void> {
    const [{ analytics }, anomalies] = await Promise.all([
      prepareOgfPeriodAnalytics(
        options.dateFrom,
        options.dateTo,
        options.categoryFilter,
      ),
      options.viewMode === 'main' ? fetchOgfAnomalies() : Promise.resolve([]),
    ]);

    const view =
      options.viewMode === 'main'
        ? formatOgfMoneyMainView(analytics, anomalies.length, {
            activePreset: options.activePreset ?? null,
          })
        : formatOgfMoneyReportView(analytics, {
            activePreset: options.activePreset ?? null,
          });

    await sendOrEditHtmlView(ctx, view, mode);
    if (mode === 'edit') {
      await ctx.answerCallbackQuery().catch(() => {});
    }
  }

  /**
   * Формирует и отправляет 7-листовой Excel-файл ОГФ за указанный интервал дат.
   */
  async function sendOgfExcelReportDocument(
    ctx: Context,
    dateFrom: string,
    dateTo: string,
    kind: 'callback' | 'reply',
  ): Promise<void> {
    const [{ analytics, allReports }, anomalies, analysisMeta] =
      await Promise.all([
        prepareOgfPeriodAnalytics(dateFrom, dateTo, 'all'),
        fetchOgfAnomalies(),
        fetchOgfAnalysisMeta(),
      ]);

    const { buffer, filename } = await buildOgfAnalyticsExcelBuffer({
      analytics,
      allReports,
      anomalies,
      analysisMeta,
    });

    if (kind === 'callback') {
      await ctx
        .answerCallbackQuery({ text: 'Формирую отчёт Excel...' })
        .catch(() => {});
    }
    await ctx.replyWithDocument(new InputFile(buffer, filename));
  }

  /**
   * Включает или выключает подписку пользователя на сводку ОГФ.
   */
  async function updateOgfSubscription(
    telegramId: number,
    subscribed: boolean,
  ): Promise<BotUser | null> {
    const isAdmin = config.adminIdSet.has(telegramId);
    if (ogfStore.setUserOgfSubscribed) {
      return ogfStore.setUserOgfSubscribed({
        telegramId,
        ogfSubscribed: subscribed,
        upsertApproved: isAdmin,
      });
    }
    return setUserOgfSubscribed({
      telegramId,
      ogfSubscribed: subscribed,
      upsertApproved: isAdmin,
    });
  }

  /**
   * Готовит сообщения сводки ОГФ (с суммами для админов и ogf_money=true, без сумм для остальных) по reportId.
   */
  async function prepareOgfSummaryPair(reportId: number): Promise<{
    report: OgfReportSummary;
    maxDateTo: string | null;
    adminMessages: string[];
    userMessages: string[];
  } | null> {
    const getSummaryDataFn = ogfStore.getReportSummaryData
      ? ogfStore.getReportSummaryData
      : botDeps?.ogf
        ? null
        : (id: number) => getOgfReportSummaryData(id);
    if (!getSummaryDataFn) {
      return null;
    }

    const summaryData = await getSummaryDataFn(reportId);
    if (!summaryData) {
      return null;
    }

    const { report, rows, maxDateTo } = summaryData;
    const isSingleDay = report.date_from === report.date_to;
    const topCodes = [...rows]
      .filter((r) => r.expense_qty > 0)
      .sort((a, b) => b.expense_qty - a.expense_qty)
      .slice(0, OGF_SUMMARY_TOP_EXPENSE_LIMIT)
      .map((r) => r.code);

    const getPrevHistoryFn = ogfStore.getPreviousSingleDayHistory
      ? ogfStore.getPreviousSingleDayHistory
      : botDeps?.ogf
        ? async () => ({ singleDayReportsCount: 0, prevExpenseByCode: {} })
        : (p: { beforeDateIso: string; days?: number; codes: string[] }) =>
            getOgfPreviousSingleDayHistory(p);

    const [consumption30, lowDays, prevHistory, anomalies] = await Promise.all([
      ogfStore.getConsumption({ days: 30, category: null }),
      ogfStore.getLowDays(),
      isSingleDay && topCodes.length > 0
        ? getPrevHistoryFn({
            beforeDateIso: report.date_to,
            days: 7,
            codes: topCodes,
          })
        : Promise.resolve({ singleDayReportsCount: 0, prevExpenseByCode: {} }),
      fetchOgfAnomalies(),
    ]);

    const adminMessages = buildOgfSummaryMessages({
      dateFrom: report.date_from,
      dateTo: report.date_to,
      rows,
      consumption30,
      lowDays,
      prevHistory,
      isAdmin: true,
      canSeeMoney: true,
      anomalies,
    });
    const userMessages = buildOgfSummaryMessages({
      dateFrom: report.date_from,
      dateTo: report.date_to,
      rows,
      consumption30,
      lowDays,
      prevHistory,
      isAdmin: false,
      canSeeMoney: false,
      anomalies,
    });

    return {
      report,
      maxDateTo,
      adminMessages,
      userMessages,
    };
  }

  /**
   * Возвращает актуальную reply-клавиатуру для текущего пользователя (с «🏥 ОГФ» или без неё).
   */
  async function getMainKeyboardForCtx(ctx: Context) {
    const canUseOgf = await checkUserOgfAccess(ctx);
    return createMainKeyboard(canUseOgf);
  }

  /**
   * Формирует и отправляет отчёт по истекающим срокам в чат инициатора запроса.
   */
  async function replyWithExpiringDigest(
    ctx: Context,
    options?: { withMainKeyboard?: boolean },
  ): Promise<void> {
    const now = getNow();
    const [digestDays, lastSyncFormatted, lastSyncIso] = await Promise.all([
      digestStore.getDigestDays(),
      digestStore.getLastSync(),
      digestStore.getLastSyncIso(),
    ]);
    const todayAlmatyIso = getAlmatyTodayIso(now);
    const cutoffIso = addDaysIso(todayAlmatyIso, digestDays);
    const rows = await digestStore.getExpiringStockRows(cutoffIso);

    const report = buildDigestReport({
      rows,
      digestDays,
      lastSyncFormatted,
      lastSyncIso,
      now,
    });

    const mainKeyboard = options?.withMainKeyboard
      ? await getMainKeyboardForCtx(ctx)
      : undefined;

    for (let i = 0; i < report.messages.length; i += 1) {
      const isLastTextMessage = i === report.messages.length - 1;
      const attachKeyboardHere = Boolean(
        mainKeyboard && isLastTextMessage && !report.csvBuffer,
      );
      await ctx.reply(report.messages[i], {
        parse_mode: 'HTML',
        ...(attachKeyboardHere ? { reply_markup: mainKeyboard } : {}),
      });
    }
    if (report.csvBuffer) {
      await ctx.replyWithDocument(
        new InputFile(report.csvBuffer, report.csvFilename),
        mainKeyboard ? { reply_markup: mainKeyboard } : undefined,
      );
    }
  }

  /**
   * Обрабатывает нажатия кнопок постоянной клавиатуры (актуальных и устаревших)
   * и отправляет в ответ актуальную клавиатуру с учётом прав доступа пользователя.
   */
  async function handleKeyboardButtonAction(
    ctx: Context,
    action: KeyboardButtonAction,
  ): Promise<void> {
    const canUseOgf = await checkUserOgfAccess(ctx);
    const mainKeyboard = createMainKeyboard(canUseOgf);

    switch (action) {
      case 'search': {
        if (ctx.from) {
          // Возвращаем режим в основной поиск, если пользователь ранее был в поиске ОГФ или статистики ОГФ
          const currentState = await searchStore
            .getUserState(ctx.from.id)
            .catch(() => null);
          if (
            currentState?.search_mode === 'ogf' ||
            currentState?.search_mode === 'ogf_stats' ||
            parseOgfMoneyPeriodMode(currentState?.search_mode) !== null ||
            currentState?.search_mode === 'ogf_excel_period'
          ) {
            await ogfStore
              .setSearchMode({ telegramId: ctx.from.id, mode: 'main' })
              .catch((err) => {
                console.error('Ошибка переключения search_mode на main:', err);
              });
          }
        }
        await ctx.reply(
          'Напишите название препарата, номер серии или код из 1С (минимум 2 символа).',
          { reply_markup: mainKeyboard },
        );
        return;
      }

      case 'expiring': {
        try {
          await replyWithExpiringDigest(ctx, { withMainKeyboard: true });
        } catch (error) {
          console.error(
            'Ошибка формирования отчёта по кнопке «Скоро истекают»:',
            error,
          );
          await ctx.reply(
            'Не удалось сформировать отчёт по срокам годности. Попробуйте позже.',
            { reply_markup: mainKeyboard },
          );
        }
        return;
      }

      case 'ogf': {
        if (!canUseOgf) {
          await ctx.reply('У вас нет доступа к модулю ОГФ.', {
            reply_markup: mainKeyboard,
          });
          return;
        }
        const isOgfSubscribed = ctx.from
          ? await getOgfSubscribedStatus(ctx.from.id)
          : false;
        await ctx.reply(
          '🏥 <b>Склад ОГФ</b>\nВыберите нужный раздел:',
          {
            parse_mode: 'HTML',
            reply_markup: createOgfMenuInlineKeyboard(isOgfSubscribed),
          },
        );
        return;
      }

      case 'subscribe': {
        if (!ctx.from) {
          return;
        }
        try {
          // Устаревшая кнопка «🔔 Подписка» переключает подписку и сообщает текущий статус
          const isSubscribed = await subscriptions.toggleSubscriber(ctx.from.id);
          const statusText = isSubscribed
            ? 'Вы подписались на утреннюю рассылку препаратов с истекающим сроком годности.'
            : 'Вы отписались от утренней рассылки.';
          await ctx.reply(statusText, { reply_markup: mainKeyboard });
        } catch (error) {
          console.error(
            'Ошибка переключения подписки по кнопке «Подписка»:',
            error,
          );
          await ctx.reply(
            'Не удалось изменить статус подписки. Попробуйте позже.',
            { reply_markup: mainKeyboard },
          );
        }
        return;
      }

      case 'help': {
        const isAdmin = Boolean(ctx.from && config.adminIdSet.has(ctx.from.id));
        await ctx.reply(buildHelpText(isAdmin, canUseOgf), {
          reply_markup: mainKeyboard,
        });
        return;
      }
    }
  }

  // Глобальный перехватчик ошибок: бот не падает, пишет ошибку в лог
  // и отвечает пользователю нейтральным сообщением
  bot.catch(async (err) => {
    console.error(
      `Ошибка обработки обновления Telegram (update_id=${err.ctx.update.update_id}):`,
      err.error,
    );

    try {
      if (err.ctx.callbackQuery) {
        await err.ctx
          .answerCallbackQuery({
            text: 'Произошла внутренняя ошибка. Попробуйте позже.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      if (err.ctx.chat) {
        await err.ctx
          .reply('Произошла внутренняя ошибка. Попробуйте позже.')
          .catch(() => {});
      }
    } catch (replyError) {
      console.error('Не удалось отправить сообщение об ошибке пользователю:', replyError);
    }
  });

  // Подключаем систему контроля доступа и админские команды
  registerAccessControl(bot, {
    getConfig: () => config,
    ...accessDeps,
  });

  // Команда /start для одобренных пользователей и администраторов
  bot.command('start', async (ctx: Context) => {
    const keyboard = await getMainKeyboardForCtx(ctx);
    await ctx.reply(buildStartText(), {
      reply_markup: keyboard,
    });
  });

  // Команда /help со справкой (для администраторов и пользователей с ОГФ показываем соответствующие разделы)
  bot.command('help', async (ctx: Context) => {
    const isAdmin = Boolean(ctx.from && config.adminIdSet.has(ctx.from.id));
    const canUseOgf = await checkUserOgfAccess(ctx);
    await ctx.reply(buildHelpText(isAdmin, canUseOgf), {
      reply_markup: createMainKeyboard(canUseOgf),
    });
  });

  // Команда /subscribe — включение утренней рассылки
  bot.command('subscribe', async (ctx: Context) => {
    if (!ctx.from) {
      return;
    }
    await subscriptions.subscribeUser(ctx.from.id);
    await ctx.reply(
      'Вы подписались на утреннюю рассылку препаратов с истекающим сроком годности.',
    );
  });

  // Команда /unsubscribe — отключение утренней рассылки
  bot.command('unsubscribe', async (ctx: Context) => {
    if (!ctx.from) {
      return;
    }
    await subscriptions.unsubscribeUser(ctx.from.id);
    await ctx.reply('Вы отписались от утренней рассылки.');
  });

  // Команда /ping для проверки состояния бота
  bot.command('ping', async (ctx: Context) => {
    await ctx.reply('бот работает');
  });

  // Команда /expiring — ручной запрос отчёта по истекающим срокам
  bot.command('expiring', async (ctx: Context) => {
    try {
      await replyWithExpiringDigest(ctx);
    } catch (error) {
      console.error('Ошибка формирования отчёта /expiring:', error);
      await ctx.reply(
        'Не удалось сформировать отчёт по срокам годности. Попробуйте позже.',
      );
    }
  });

  // Команда админа /digest_test — тестовый отчёт только для админа без изменения digest_last_date
  bot.command('digest_test', async (ctx: Context) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Эта команда доступна только администраторам.');
      return;
    }
    try {
      await replyWithExpiringDigest(ctx);
    } catch (error) {
      console.error('Ошибка выполнения /digest_test:', error);
      await ctx.reply(
        'Не удалось сформировать тестовый отчёт. Попробуйте позже.',
      );
    }
  });

  // Команда админа /setdays N — настройка порога digest_days (от 7 до 365 дней)
  bot.command('setdays', async (ctx: Context) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Эта команда доступна только администраторам.');
      return;
    }

    const days = parseSetDaysArg(ctx.message?.text);
    if (days === null) {
      await ctx.reply(
        `Укажите целое число дней от ${DIGEST_MIN_DAYS} до ${DIGEST_MAX_DAYS}. Пример: /setdays 90`,
      );
      return;
    }

    try {
      await digestStore.setDigestDays(days);
      await ctx.reply(`Порог контроля сроков годности обновлён: ${days} дн.`);
    } catch (error) {
      console.error('Ошибка сохранения digest_days (/setdays):', error);
      await ctx.reply('Не удалось сохранить настройку. Попробуйте позже.');
    }
  });

  // Команда админа /ogf_days N — настройка порога «Скоро закончится» ОГФ (от 1 до 90 дней)
  bot.command('ogf_days', async (ctx: Context) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Эта команда доступна только администраторам.');
      return;
    }

    const days = parseOgfLowDaysArg(ctx.message?.text);
    if (days === null) {
      await ctx.reply(
        `Укажите целое число дней от ${OGF_LOW_MIN_DAYS} до ${OGF_LOW_MAX_DAYS}. Пример: /ogf_days 7`,
      );
      return;
    }

    try {
      await ogfStore.setLowDays(days);
      await ctx.reply(`Порог раздела «Скоро закончится» (ОГФ) обновлён: ${days} дн.`);
    } catch (error) {
      await handleOgfError(
        ctx,
        'Ошибка сохранения ogf_low_days (/ogf_days):',
        error,
        'Не удалось сохранить настройку ОГФ. Попробуйте позже.',
        'reply',
      );
    }
  });

  // Команда админа /ogf_params — просмотр настраиваемых порогов аномалий ОГФ
  bot.command('ogf_params', async (ctx: Context) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Эта команда доступна только администраторам.');
      return;
    }

    try {
      const getParamsFn = ogfStore.getOgfParams
        ? ogfStore.getOgfParams
        : botDeps?.ogf
          ? async () => ({ ...DEFAULT_OGF_PARAMS })
          : () => getOgfParams();
      const params = await getParamsFn();
      await ctx.reply(formatOgfParamsView(params), { parse_mode: 'HTML' });
    } catch (error) {
      await handleOgfError(
        ctx,
        'Ошибка чтения параметров ОГФ (/ogf_params):',
        error,
        'Не удалось загрузить параметры ОГФ.',
        'reply',
      );
    }
  });

  // Команда админа /ogf_set <параметр> <значение> — изменение порогов аномалий в meta
  bot.command('ogf_set', async (ctx: Context) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Эта команда доступна только администраторам.');
      return;
    }

    const parsed = parseOgfSetArg(ctx.message?.text);
    if (!parsed.ok) {
      await ctx.reply(parsed.error);
      return;
    }

    try {
      if (ogfStore.setOgfParam) {
        await ogfStore.setOgfParam(parsed.key, parsed.value);
      } else if (ogfStore.setMeta) {
        await ogfStore.setMeta(parsed.key, String(parsed.value));
      } else if (!botDeps?.ogf) {
        await setOgfParam(parsed.key, parsed.value);
      }
      await ctx.reply(
        `Параметр <code>${parsed.key}</code> обновлён: <b>${parsed.formattedValue}</b>.`,
        { parse_mode: 'HTML' },
      );
    } catch (error) {
      await handleOgfError(
        ctx,
        'Ошибка сохранения параметра ОГФ (/ogf_set):',
        error,
        'Не удалось сохранить параметр ОГФ.',
        'reply',
      );
    }
  });

  // Подписка на сводку ОГФ (для админов и пользователей с ogf_access)
  bot.command('ogf_subscribe', async (ctx: Context) => {
    if (!ctx.from) {
      return;
    }
    if (!(await checkUserOgfAccess(ctx))) {
      await ctx.reply('У вас нет доступа к разделу ОГФ.');
      return;
    }
    try {
      await updateOgfSubscription(ctx.from.id, true);
      await ctx.reply('Вы подписались на ежедневную сводку ОГФ.');
    } catch (error) {
      await handleOgfError(
        ctx,
        'Ошибка подписки на сводку ОГФ (/ogf_subscribe):',
        error,
        'Не удалось оформить подписку на сводку ОГФ. Попробуйте позже.',
        'reply',
      );
    }
  });

  // Отписка от сводки ОГФ
  bot.command('ogf_unsubscribe', async (ctx: Context) => {
    if (!ctx.from) {
      return;
    }
    if (!(await checkUserOgfAccess(ctx))) {
      await ctx.reply('У вас нет доступа к разделу ОГФ.');
      return;
    }
    try {
      await updateOgfSubscription(ctx.from.id, false);
      await ctx.reply('Вы отписались от сводки ОГФ.');
    } catch (error) {
      await handleOgfError(
        ctx,
        'Ошибка отписки от сводки ОГФ (/ogf_unsubscribe):',
        error,
        'Не удалось отменить подписку на сводку ОГФ. Попробуйте позже.',
        'reply',
      );
    }
  });

  // Команда админа /ogf_summary [ДД.ММ.ГГГГ] — отправляет сводку только инициатору без изменения ogf_last_pushed_date
  bot.command('ogf_summary', async (ctx: Context) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Эта команда доступна только администраторам.');
      return;
    }

    const parsed = parseOgfSummaryDateArg(ctx.message?.text);
    if (!parsed.ok) {
      await ctx.reply(
        'Укажите дату в формате ДД.ММ.ГГГГ или вызовите команду без аргументов для последнего отчёта.\nПример: /ogf_summary 03.12.2026',
      );
      return;
    }

    try {
      const getSingleByDateFn =
        ogfStore.getSingleDayReportByDate ??
        ((isoDate: string) => getSingleDayOgfReportByDate(isoDate));
      const getLatestFn =
        ogfStore.getLatestReport ?? (() => getLatestOgfReport());

      const targetReport =
        parsed.dateIso !== null
          ? await getSingleByDateFn(parsed.dateIso)
          : await getLatestFn();

      if (!targetReport) {
        if (parsed.dateIso !== null) {
          await ctx.reply(
            `Однодневный отчёт ОГФ за ${formatIsoDateRu(parsed.dateIso)} не найден.`,
          );
        } else {
          await ctx.reply('Загруженных отчётов ОГФ пока нет.');
        }
        return;
      }

      const prepared = await prepareOgfSummaryPair(targetReport.id);
      if (!prepared) {
        await ctx.reply('Не удалось загрузить данные отчёта ОГФ для сводки.');
        return;
      }

      for (const msgText of prepared.adminMessages) {
        await ctx.reply(msgText, { parse_mode: 'HTML' });
      }
    } catch (error) {
      await handleOgfError(
        ctx,
        'Ошибка формирования сводки ОГФ (/ogf_summary):',
        error,
        'Не удалось сформировать сводку ОГФ. Попробуйте позже.',
        'reply',
      );
    }
  });

  // Команда админа /ogf_reports — список загруженных отчётов ОГФ
  bot.command('ogf_reports', async (ctx: Context) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Эта команда доступна только администраторам.');
      return;
    }

    try {
      const listFn = ogfStore.listReports ?? ((lim?: number) => listOgfReports(lim));
      const reports = await listFn(50);
      if (reports.length === 0) {
        await ctx.reply('Загруженных отчётов ОГФ пока нет.');
        return;
      }

      const header = `<b>Загруженные отчёты ОГФ (${reports.length}):</b>\n`;
      const footer = '\n\nДля удаления отчёта отправьте <code>/ogf_delete номер</code>';
      const chunks: string[] = [];
      let current = header;

      for (const report of reports) {
        const days = countPeriodDaysInclusive(report.date_from, report.date_to);
        const periodStr = `${formatIsoDateRu(report.date_from)}–${formatIsoDateRu(report.date_to)}`;
        const uploadedStr = formatAlmatyDateTimeRu(report.uploaded_at);
        const line = `• <b>№${report.id}</b> · ${periodStr} (${days} дн.) · ${report.items_count} поз. · ${uploadedStr}`;

        if (current.length + line.length + 2 > 3950) {
          chunks.push(current);
          current = line;
        } else {
          current += `\n${line}`;
        }
      }

      if (current.length + footer.length <= 4096) {
        current += footer;
        chunks.push(current);
      } else {
        chunks.push(current, footer.trim());
      }

      for (const chunk of chunks) {
        await ctx.reply(chunk, { parse_mode: 'HTML' });
      }
    } catch (error) {
      console.error('Ошибка получения списка отчётов ОГФ (/ogf_reports):', error);
      await ctx.reply('Не удалось загрузить список отчётов ОГФ. Попробуйте позже.');
    }
  });

  // Команда админа /ogf_delete N — запрос подтверждения удаления отчёта ОГФ
  bot.command('ogf_delete', async (ctx: Context) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Эта команда доступна только администраторам.');
      return;
    }

    const reportId = parseOgfReportIdArg(ctx.message?.text);
    if (reportId === null) {
      await ctx.reply(
        'Укажите номер отчёта из списка /ogf_reports. Пример: /ogf_delete 3',
      );
      return;
    }

    try {
      const getByIdFn =
        ogfStore.getReportById ?? ((id: number) => getOgfReportById(id));
      const report = await getByIdFn(reportId);
      if (!report) {
        await ctx.reply(`Отчёт ОГФ №${reportId} не найден.`);
        return;
      }

      const days = countPeriodDaysInclusive(report.date_from, report.date_to);
      const periodStr = `${formatIsoDateRu(report.date_from)}–${formatIsoDateRu(report.date_to)}`;
      const uploadedStr = formatAlmatyDateTimeRu(report.uploaded_at);

      const confirmKeyboard = new InlineKeyboard()
        .text('Да, удалить', `ogfdel:yes:${report.id}`)
        .text('Отмена', `ogfdel:no:${report.id}`);

      await ctx.reply(
        [
          `Удалить отчёт ОГФ <b>№${report.id}</b>?`,
          `• Период: ${periodStr} (${days} дн.)`,
          `• Позиций: ${report.items_count}`,
          `• Загружен: ${uploadedStr}`,
          '',
          'Связанные строки позиций (ogf_ledger) будут удалены каскадно.',
        ].join('\n'),
        {
          parse_mode: 'HTML',
          reply_markup: confirmKeyboard,
        },
      );
    } catch (error) {
      console.error('Ошибка подготовки удаления отчёта ОГФ (/ogf_delete):', error);
      await ctx.reply('Не удалось найти отчёт ОГФ для удаления. Попробуйте позже.');
    }
  });

  // Подтверждение или отмена удаления отчёта ОГФ администратором: ogfdel:(yes|no):<id>
  bot.callbackQuery(/^ogfdel:(yes|no):(\d+)$/, async (ctx) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx
        .answerCallbackQuery({
          text: 'Эта операция доступна только администраторам.',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }

    const action = ctx.match[1];
    const reportId = Number(ctx.match[2]);

    if (action === 'no') {
      await ctx.editMessageText('Удаление отчёта ОГФ отменено.').catch(async () => {
        await ctx.reply('Удаление отчёта ОГФ отменено.');
      });
      await ctx.answerCallbackQuery({ text: 'Отменено' }).catch(() => {});
      return;
    }

    try {
      const deleteFn = ogfStore.deleteReport ?? ((id: number) => deleteOgfReport(id));
      const deleted = await deleteFn(reportId);
      if (!deleted) {
        const notFoundMsg = `Отчёт ОГФ №${reportId} не найден или уже был удалён.`;
        await ctx.editMessageText(notFoundMsg).catch(async () => {
          await ctx.reply(notFoundMsg);
        });
        await ctx.answerCallbackQuery({ text: 'Отчёт не найден' }).catch(() => {});
        return;
      }

      const days = countPeriodDaysInclusive(deleted.date_from, deleted.date_to);
      const periodStr = `${formatIsoDateRu(deleted.date_from)}–${formatIsoDateRu(deleted.date_to)}`;
      const deletedMsg = `Отчёт ОГФ <b>№${deleted.id}</b> (${periodStr}, ${days} дн., ${deleted.items_count} поз.) удалён.`;

      await ctx
        .editMessageText(deletedMsg, { parse_mode: 'HTML' })
        .catch(async () => {
          await ctx.reply(deletedMsg, { parse_mode: 'HTML' });
        });
      await ctx.answerCallbackQuery({ text: 'Отчёт удалён' }).catch(() => {});
    } catch (error) {
      console.error('Ошибка каскадного удаления отчёта ОГФ (ogfdel:yes):', error);
      await ctx
        .answerCallbackQuery({
          text: 'Не удалось удалить отчёт ОГФ. Попробуйте позже.',
          show_alert: true,
        })
        .catch(() => {});
    }
  });

  // Кнопки постоянной клавиатуры обрабатываются ниже в message:text до логики поиска
  // (через matchKeyboardButtonAction), включая устаревшие кнопки «🔔 Подписка» и «ℹ️ Помощь».

  // Загрузка остатков файлом (.csv/.json — основной склад, .xlsx — ведомость ОГФ) — только для администраторов
  bot.on('message:document', async (ctx: Context) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Нет прав на загрузку данных');
      return;
    }

    const doc = ctx.message?.document;
    if (!doc) {
      return;
    }

    const fileName = doc.file_name ?? '';
    const lowerName = fileName.trim().toLowerCase();
    const isOgfXlsx = lowerName.endsWith('.xlsx');
    const isMainStockExt =
      lowerName.endsWith('.csv') || lowerName.endsWith('.json');
    if (!isOgfXlsx && !isMainStockExt) {
      await ctx.reply(
        'Загрузка отклонена: поддерживаются файлы .csv, .json (основной склад) или .xlsx (ведомость ОГФ).\nСтарые данные остаются без изменений.',
      );
      return;
    }

    if (doc.file_size && doc.file_size > MAX_STOCK_FILE_BYTES) {
      await ctx.reply(
        'Загрузка отклонена: размер файла превышает 20 МБ.\nСтарые данные остаются без изменений.',
      );
      return;
    }

    const caption = ctx.message?.caption?.trim() ?? '';
    const force = /\bforce\b/i.test(caption);
    const pushSummary = /\bpush\b/i.test(caption);

    let fileBuffer: Buffer;
    try {
      fileBuffer = await fetchDocument(ctx, doc.file_id);
    } catch (error) {
      if (error instanceof StockImportError) {
        await ctx.reply(
          `Загрузка отклонена: ${error.message}\nСтарые данные остаются без изменений.`,
        );
        return;
      }
      console.error('Ошибка скачивания документа остатков из Telegram:', error);
      await ctx.reply(
        'Не удалось скачать файл из Telegram. Попробуйте отправить его повторно.\nСтарые данные остаются без изменений.',
      );
      return;
    }

    // Ветка 1: Загрузка «Материальной ведомости» ОГФ (.xlsx)
    if (isOgfXlsx) {
      let ogfReport;
      try {
        ogfReport = await parseOgfXlsxFile(fileBuffer, config.ogfWarehouseName, {
          caption,
        });
      } catch (error) {
        if (error instanceof OgfImportError) {
          await ctx.reply(
            `Загрузка ОГФ отклонена: ${error.message}\nСуществующие отчёты остаются без изменений.`,
          );
          return;
        }
        console.error('Непредвиденная ошибка разбора .xlsx отчёта ОГФ:', error);
        await ctx.reply(
          'Не удалось обработать Excel-файл ОГФ. Проверьте формат файла.\nСуществующие отчёты остаются без изменений.',
        );
        return;
      }

      let dbResult: SaveOgfReportResult;
      try {
        dbResult = await ogfStore.saveReport({
          dateFrom: ogfReport.dateFrom,
          dateTo: ogfReport.dateTo,
          warehouse: ogfReport.warehouse,
          uploadedBy: ctx.from.id,
          rows: ogfReport.rows,
          force,
        });

        let enrichedDbResult = dbResult;
        if (
          typeof dbResult.uncategorized_count !== 'number' &&
          ogfStore.listItems
        ) {
          const catalogItems = await ogfStore.listItems().catch(() => []);
          if (catalogItems.length > 0) {
            const catByCode = new Map<string, string>();
            for (const item of catalogItems) {
              const cat = item.category?.trim();
              if (cat) {
                catByCode.set(item.code, cat);
              }
            }
            const uncat = ogfReport.rows.filter(
              (r) => !r.category?.trim() && !catByCode.has(r.code),
            ).length;
            enrichedDbResult = { ...dbResult, uncategorized_count: uncat };
          }
        }

        await ctx.reply(formatOgfUploadReport(ogfReport, enrichedDbResult));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/OVERLAPPING_PERIOD/i.test(msg)) {
          const detailMatch = /OVERLAPPING_PERIOD:\s*([^|]+)/i.exec(msg);
          const detail = detailMatch
            ? detailMatch[1].trim()
            : 'Период пересекается с уже загруженным отчётом ОГФ. Чтобы сохранить, отправьте файл с подписью force.';
          await ctx.reply(
            `Загрузка ОГФ отклонена: ${detail}\nСуществующие отчёты остаются без изменений.`,
          );
          return;
        }

        console.error('Ошибка записи отчёта ОГФ в Supabase (ogf_save_report):', error);
        const safeDetail = formatSafeDbErrorForAdmin(error, [
          config.botToken,
          config.supabaseServiceRoleKey,
          config.telegramWebhookSecret,
          config.cronSecret,
        ]);
        await ctx.reply(
          `Произошла ошибка при сохранении отчёта ОГФ в базу данных. Существующие отчёты остаются без изменений.\n\n${safeDetail}`,
        );
        return;
      }

      // Автоотправка сводки ОГФ подписчикам после загрузки однодневного отчёта с самой свежей датой
      if (ogfReport.dateFrom === ogfReport.dateTo) {
        try {
          const getMetaFn =
            ogfStore.getMeta ??
            (botDeps?.ogf ? async () => null : (k: string) => getMetaValue(k));
          const setMetaFn =
            ogfStore.setMeta ??
            (botDeps?.ogf
              ? async () => {}
              : (k: string, v: string) => setMetaValue(k, v));

          const lastPushedDate = (
            await getMetaFn(OGF_LAST_PUSHED_DATE_META_KEY)
          )?.trim();

          if (!lastPushedDate || ogfReport.dateTo > lastPushedDate || pushSummary) {
            const prepared = await prepareOgfSummaryPair(dbResult.report_id);
            if (
              prepared &&
              (!prepared.maxDateTo || ogfReport.dateTo >= prepared.maxDateTo)
            ) {
              const listSubsFn =
                ogfStore.listOgfSubscribers ?? (() => listOgfSubscribers());
              const rawSubscribers = await listSubsFn();

              const seenIds = new Set<number>();
              const eligibleRecipients: Array<{
                chatId: number;
                canSeeMoney: boolean;
              }> = [];

              for (const sub of rawSubscribers) {
                if (seenIds.has(sub.telegram_id)) {
                  continue;
                }
                seenIds.add(sub.telegram_id);

                // Перепроверяем актуальный статус, ogf_access и ogf_money перед отправкой
                const fresh = accessDeps?.store
                  ? await getUserRecord(sub.telegram_id).catch(() => null)
                  : sub;
                const isRecipientAdmin = config.adminIdSet.has(sub.telegram_id);
                const hasAccess = isRecipientAdmin
                  ? true
                  : Boolean(
                      fresh &&
                        fresh.status === 'approved' &&
                        fresh.ogf_access &&
                        fresh.ogf_subscribed,
                    );
                if (hasAccess) {
                  eligibleRecipients.push({
                    chatId: sub.telegram_id,
                    canSeeMoney: isRecipientAdmin || Boolean(fresh?.ogf_money),
                  });
                }
              }

              const sleepFn =
                ogfStore.sleep ??
                ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
              let sentCount = 0;

              for (let i = 0; i < eligibleRecipients.length; i += 1) {
                const recipient = eligibleRecipients[i];
                if (i > 0 && OGF_PUSH_PAUSE_MS > 0) {
                  await sleepFn(OGF_PUSH_PAUSE_MS);
                }
                const texts = recipient.canSeeMoney
                  ? prepared.adminMessages
                  : prepared.userMessages;
                try {
                  for (const msgText of texts) {
                    await bot.api.sendMessage(recipient.chatId, msgText, {
                      parse_mode: 'HTML',
                    });
                  }
                  sentCount += 1;
                } catch (sendError) {
                  console.error(
                    `Ошибка рассылки сводки ОГФ пользователю ${recipient.chatId}:`,
                    sendError,
                  );
                  if (isTelegramBlockedError(sendError)) {
                    await updateOgfSubscription(recipient.chatId, false).catch(
                      (resetErr) => {
                        console.error(
                          `Не удалось сбросить ogf_subscribed для ${recipient.chatId}:`,
                          resetErr,
                        );
                      },
                    );
                  }
                }
              }

              if (eligibleRecipients.length === 0 || sentCount > 0) {
                await setMetaFn(OGF_LAST_PUSHED_DATE_META_KEY, ogfReport.dateTo);
              }
            }
          }
        } catch (pushError) {
          console.error('Ошибка автоотправки сводки ОГФ после загрузки:', pushError);
        }
      }
      return;
    }

    // Ветка 2: Загрузка остатков основного склада (.csv / .json)
    let report;
    try {
      report = parseStockFile(fileBuffer, fileName, doc.mime_type);
    } catch (error) {
      if (error instanceof StockImportError) {
        await ctx.reply(
          `Загрузка отклонена: ${error.message}\nСтарые данные остаются без изменений.`,
        );
        return;
      }
      console.error('Непредвиденная ошибка разбора файла остатков:', error);
      await ctx.reply(
        'Не удалось обработать файл остатков. Проверьте формат файла.\nСтарые данные остаются без изменений.',
      );
      return;
    }

    if (report.rows.length === 0) {
      await ctx.reply(
        `Загрузка отклонена: в файле не осталось ни одной позиции с остатком > 0 (строк в файле: ${report.totalSourceRows}, пропущено с ошибками: ${report.skippedCount}, с остатком <= 0: ${report.zeroOrNegativeItems.length}).\nСтарые данные остаются без изменений.`,
      );
      return;
    }

    try {
      const dbResult = await saveStock({
        rows: report.rows,
        uploadedBy: ctx.from.id,
        force,
      });

      const reportText = formatStockUploadReport(report, {
        previousCount: dbResult.previous_count,
        newCount: dbResult.new_count,
        lastSync: dbResult.last_sync,
      });
      await ctx.reply(reportText);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/DROP_PROTECTION/i.test(msg)) {
        await ctx.reply(
          `Загрузка отклонена: новых позиций (${report.rows.length}) меньше 50% от текущего количества в базе.\n` +
            'Чтобы заменить данные принудительно, отправьте файл заново с подписью (caption) force.\n' +
            'Старые данные остаются без изменений.',
        );
        return;
      }
      if (/EMPTY_STOCK/i.test(msg)) {
        await ctx.reply(
          'Загрузка отклонена: файл не содержит строк для обновления.\nСтарые данные остаются без изменений.',
        );
        return;
      }

      console.error('Ошибка записи остатков в Supabase (replace_stock):', error);
      const safeDetail = formatSafeDbErrorForAdmin(error, [
        config.botToken,
        config.supabaseServiceRoleKey,
        config.telegramWebhookSecret,
        config.cronSecret,
      ]);
      await ctx.reply(
        `Произошла ошибка при сохранении остатков в базу данных. Старые данные остаются без изменений.\n\n${safeDetail}`,
      );
    }
  });

  // Листание страниц результатов и возврат к списку: p:<номер страницы>
  bot.callbackQuery(/^p:(\d+)$/, async (ctx) => {
    if (!ctx.from) {
      return;
    }

    const requestedPage = Number(ctx.match[1]);
    if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) {
      await ctx.answerCallbackQuery({ text: 'Некорректный номер страницы.' }).catch(() => {});
      return;
    }

    try {
      const userState = await searchStore.getUserState(ctx.from.id);
      const savedQuery = userState?.last_query?.trim();
      if (!savedQuery) {
        await ctx
          .answerCallbackQuery({
            text: 'История поиска не найдена. Отправьте новый запрос в чат.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      let actualPage = requestedPage;
      let [pageData, digestDays] = await Promise.all([
        searchStore.searchItems({
          query: savedQuery,
          limit: SEARCH_PAGE_SIZE,
          offset: (actualPage - 1) * SEARCH_PAGE_SIZE,
        }),
        searchStore.getDigestDays(),
      ]);

      if (pageData.totalCount === 0) {
        await searchStore.saveUserState({
          telegramId: ctx.from.id,
          lastQuery: savedQuery,
          lastPage: 1,
        });
        const emptyText = `Ничего не найдено по запросу «${savedQuery}». Попробуйте часть названия, номер серии или код.`;
        await ctx.editMessageText(emptyText).catch(async () => {
          await ctx.reply(emptyText);
        });
        await ctx.answerCallbackQuery().catch(() => {});
        return;
      }

      const totalPages = Math.max(
        1,
        Math.ceil(pageData.totalCount / SEARCH_PAGE_SIZE),
      );
      if (actualPage > totalPages) {
        actualPage = totalPages;
        pageData = await searchStore.searchItems({
          query: savedQuery,
          limit: SEARCH_PAGE_SIZE,
          offset: (actualPage - 1) * SEARCH_PAGE_SIZE,
        });
      }

      await searchStore.saveUserState({
        telegramId: ctx.from.id,
        lastQuery: savedQuery,
        lastPage: actualPage,
      });

      const view = formatSearchResultsView({
        query: savedQuery,
        items: pageData.items,
        page: actualPage,
        totalCount: pageData.totalCount,
        isFuzzy: pageData.isFuzzy,
        digestDays,
        now: getNow(),
      });

      try {
        await ctx.editMessageText(view.text, {
          reply_markup: view.replyMarkup,
          parse_mode: 'HTML',
        });
      } catch (editError) {
        const msg = editError instanceof Error ? editError.message : '';
        if (!/message is not modified/i.test(msg)) {
          await ctx.reply(view.text, {
            reply_markup: view.replyMarkup,
            parse_mode: 'HTML',
          });
        }
      }

      await ctx.answerCallbackQuery().catch(() => {});
    } catch (error) {
      console.error('Ошибка пагинации поиска (callback p:):', error);
      await ctx
        .answerCallbackQuery({
          text: 'Произошла ошибка при загрузке результатов. Попробуйте позже.',
          show_alert: true,
        })
        .catch(() => {});
    }
  });

  // Индикатор текущей страницы («Стр. X/Y») не выполняет перехода, но закрывает спиннер Telegram
  bot.callbackQuery('noop', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
  });

  // Открытие карточки препарата по коду: i:<code>
  bot.callbackQuery(/^i:(.+)$/, async (ctx) => {
    if (!ctx.from) {
      return;
    }

    const itemKey = ctx.match[1];
    try {
      const [seriesRows, userState, lastSync, digestDays] = await Promise.all([
        searchStore.getCardRows(itemKey),
        searchStore.getUserState(ctx.from.id),
        searchStore.getLastSync(),
        searchStore.getDigestDays(),
      ]);

      if (seriesRows.length === 0) {
        await ctx
          .answerCallbackQuery({
            text: 'Позиция не найдена или остатки по ней закончились.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      const backToPage =
        userState?.last_page && userState.last_page >= 1
          ? userState.last_page
          : 1;

      const card = formatItemCardView({
        nomenclature: seriesRows[0].nomenclature,
        code: seriesRows[0].code,
        seriesRows,
        lastSync,
        digestDays,
        showPrices: config.showPrices,
        backToPage,
        now: getNow(),
      });

      try {
        await ctx.editMessageText(card.text, {
          reply_markup: card.replyMarkup,
          parse_mode: 'HTML',
        });
      } catch (editError) {
        const msg = editError instanceof Error ? editError.message : '';
        if (!/message is not modified/i.test(msg)) {
          await ctx.reply(card.text, {
            reply_markup: card.replyMarkup,
            parse_mode: 'HTML',
          });
        }
      }

      await ctx.answerCallbackQuery().catch(() => {});
    } catch (error) {
      console.error('Ошибка открытия карточки препарата (callback i:):', error);
      await ctx
        .answerCallbackQuery({
          text: 'Не удалось загрузить карточку препарата. Попробуйте позже.',
          show_alert: true,
        })
        .catch(() => {});
    }
  });

  /**
   * Загружает карточку «📊 Позиция» ОГФ: 7/30/90 дн., спарклайн 14 дн., график 8 недель и аномалии.
   */
  async function sendOgfStatsCard(
    ctx: Context,
    code: string,
    backToPage: number | null,
    mode: 'edit' | 'reply',
  ): Promise<void> {
    const [
      meta,
      items7,
      items30,
      items90,
      dailyRows,
      weeklyAll,
      analysisMeta,
      allAnomalies,
      canSeeMoney,
    ] = await Promise.all([
      ogfStore.getStatsItemMeta(code),
      ogfStore.getConsumption({ days: 7, category: null }),
      ogfStore.getConsumption({ days: 30, category: null }),
      ogfStore.getConsumption({ days: 90, category: null }),
      ogfStore.getDaily({ code, days: 14 }),
      fetchOgfWeeks(8),
      fetchOgfAnalysisMeta(),
      fetchOgfAnomalies(),
      checkUserOgfMoney(ctx),
    ]);

    if (!meta) {
      if (mode === 'edit') {
        await ctx
          .answerCallbackQuery({
            text: 'Позиция ОГФ не найдена в отчётах.',
            show_alert: true,
          })
          .catch(() => {});
      } else {
        await ctx.reply('Позиция ОГФ не найдена в отчётах.');
      }
      return;
    }

    const toWindow = (
      windowDays: 7 | 30 | 90,
      list: OgfConsumptionItem[],
    ): OgfWindowSummary => {
      const found = list.find((item) => item.code === meta.code);
      if (!found) {
        return {
          windowDays,
          expense_qty: 0,
          avg_daily: 0,
          covered_days: 0,
          supply_days: null,
        };
      }
      return {
        windowDays,
        expense_qty: found.expense_qty,
        avg_daily: found.avg_daily,
        covered_days: found.covered_days,
        supply_days: found.supply_days,
      };
    };

    const windows: OgfWindowSummary[] = [
      toWindow(7, items7),
      toWindow(30, items30),
      toWindow(90, items90),
    ];

    const endDateIso =
      meta.latest_date_to ??
      dailyRows.at(-1)?.date_to ??
      analysisMeta.max_date_to ??
      getAlmatyTodayIso(getNow());

    const weeklyForItem = weeklyAll.filter((w) => w.code === meta.code);
    const itemAnomalies = allAnomalies.filter(
      (a) => a.code === meta.code && a.anomaly_type !== 'money_jump',
    );

    const card = formatOgfStatsCardView({
      meta,
      windows,
      dailyRows,
      endDateIso,
      backToPage,
      weeklyRows: weeklyForItem,
      weekCoverages: analysisMeta.week_coverages,
      itemAnomalies,
      canSeeMoney,
    });

    if (mode === 'edit') {
      try {
        await ctx.editMessageText(card.text, {
          reply_markup: card.replyMarkup,
          parse_mode: 'HTML',
        });
      } catch (editError) {
        const msg = editError instanceof Error ? editError.message : '';
        if (!/message is not modified/i.test(msg)) {
          await ctx.reply(card.text, {
            reply_markup: card.replyMarkup,
            parse_mode: 'HTML',
          });
        }
      }
      await ctx.answerCallbackQuery().catch(() => {});
    } else {
      await ctx.reply(card.text, {
        reply_markup: card.replyMarkup,
        parse_mode: 'HTML',
      });
    }
  }

  // Инлайн-кнопки обновлённого меню ОГФ:
  // «🚨 Аномалии», «📈 Динамика», «💰 Деньги и ABC», «📄 Отчёт Excel», «🔍 Остаток ОГФ», «📊 Позиция», «🔔 Сводка ОГФ»
  bot.callbackQuery(
    /^ogf:menu:(home|anomalies|dynamics|money|excel|search|stats|sub)$/,
    async (ctx) => {
      if (!ctx.from) {
        return;
      }
      if (!(await checkUserOgfAccess(ctx))) {
        await ctx
          .answerCallbackQuery({
            text: 'У вас нет доступа к разделу ОГФ.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      const section = ctx.match[1];

      if (section === 'dynamics' || section === 'money' || section === 'excel') {
        if (!(await checkUserOgfMoney(ctx))) {
          await ctx
            .answerCallbackQuery({
              text: 'Раздел доступен руководству',
              show_alert: true,
            })
            .catch(() => {});
          return;
        }

        if (section === 'dynamics') {
          try {
            await renderOgfDynamicsScreen(ctx, 'all', 'edit');
          } catch (error) {
            await handleOgfError(
              ctx,
              'Ошибка раздела ОГФ «Динамика» (ogf:menu:dynamics):',
              error,
              'Не удалось загрузить динамику ОГФ. Попробуйте позже.',
              'callback',
            );
          }
          return;
        }

        if (section === 'money') {
          try {
            await sendOrEditHtmlView(ctx, formatOgfMoneyPeriodPickerView(), 'edit');
            await ctx.answerCallbackQuery().catch(() => {});
          } catch (error) {
            await handleOgfError(
              ctx,
              'Ошибка открытия раздела «Деньги и ABC» (ogf:menu:money):',
              error,
              'Не удалось открыть раздел «Деньги и ABC». Попробуйте позже.',
              'callback',
            );
          }
          return;
        }

        try {
          await sendOrEditHtmlView(ctx, formatOgfExcelPeriodPickerView(), 'edit');
          await ctx.answerCallbackQuery().catch(() => {});
        } catch (error) {
          await handleOgfError(
            ctx,
            'Ошибка открытия раздела «Отчёт Excel» (ogf:menu:excel):',
            error,
            'Не удалось открыть раздел «Отчёт Excel». Попробуйте позже.',
            'callback',
          );
        }
        return;
      }

      if (section === 'home') {
        await ogfStore
          .setSearchMode({ telegramId: ctx.from.id, mode: 'main' })
          .catch(() => {});
        const isOgfSubscribed = await getOgfSubscribedStatus(ctx.from.id);
        const homeText = '🏥 <b>Склад ОГФ</b>\nВыберите нужный раздел:';
        const markup = createOgfMenuInlineKeyboard(isOgfSubscribed);
        try {
          await ctx.editMessageText(homeText, {
            parse_mode: 'HTML',
            reply_markup: markup,
          });
        } catch (editError) {
          const msg = editError instanceof Error ? editError.message : '';
          if (!/message is not modified/i.test(msg)) {
            await ctx.reply(homeText, {
              parse_mode: 'HTML',
              reply_markup: markup,
            });
          }
        }
        await ctx.answerCallbackQuery().catch(() => {});
        return;
      }

      if (section === 'sub') {
        try {
          const currentSubscribed = await getOgfSubscribedStatus(ctx.from.id);
          const nextSubscribed = !currentSubscribed;
          await updateOgfSubscription(ctx.from.id, nextSubscribed);

          const markup = createOgfMenuInlineKeyboard(nextSubscribed);
          try {
            await ctx.editMessageReplyMarkup({ reply_markup: markup });
          } catch (editError) {
            const msg = editError instanceof Error ? editError.message : '';
            if (!/message is not modified/i.test(msg)) {
              await ctx.reply('🏥 <b>Склад ОГФ</b>\nВыберите нужный раздел:', {
                parse_mode: 'HTML',
                reply_markup: markup,
              });
            }
          }
          await ctx
            .answerCallbackQuery({
              text: nextSubscribed
                ? 'Подписка на сводку ОГФ включена'
                : 'Подписка на сводку ОГФ выключена',
            })
            .catch(() => {});
        } catch (error) {
          await handleOgfError(
            ctx,
            'Ошибка переключения подписки на сводку ОГФ (ogf:menu:sub):',
            error,
            'Не удалось изменить подписку на сводку ОГФ. Попробуйте позже.',
            'callback',
          );
        }
        return;
      }

      if (section === 'anomalies') {
        try {
          const [meta, anomalies, canSeeMoney] = await Promise.all([
            fetchOgfAnalysisMeta(),
            fetchOgfAnomalies(),
            checkUserOgfMoney(ctx),
          ]);
          const view = formatOgfAnomaliesView({
            meta,
            anomalies,
            canSeeMoney,
            section: null,
          });
          try {
            await ctx.editMessageText(view.text, {
              parse_mode: 'HTML',
              reply_markup: view.replyMarkup,
            });
          } catch (editError) {
            const msg = editError instanceof Error ? editError.message : '';
            if (!/message is not modified/i.test(msg)) {
              await ctx.reply(view.text, {
                parse_mode: 'HTML',
                reply_markup: view.replyMarkup,
              });
            }
          }
          await ctx.answerCallbackQuery().catch(() => {});
        } catch (error) {
          await handleOgfError(
            ctx,
            'Ошибка раздела ОГФ «Аномалии» (ogf:menu:anomalies):',
            error,
            'Не удалось загрузить аномалии ОГФ. Попробуйте позже.',
            'callback',
          );
        }
        return;
      }

      if (section === 'stats') {
        try {
          await ogfStore.setSearchMode({
            telegramId: ctx.from.id,
            mode: 'ogf_stats',
          });
          await ctx.answerCallbackQuery().catch(() => {});
          await ctx.reply(
            '📊 <b>Позиция ОГФ</b>\nНапишите название препарата, МНН или код (минимум 2 символа).\n\nДля возврата к основному поиску по аптеке нажмите «🔍 Поиск».',
            { parse_mode: 'HTML' },
          );
        } catch (error) {
          await handleOgfError(
            ctx,
            'Ошибка включения режима «Позиция ОГФ» (ogf:menu:stats):',
            error,
            'Не удалось включить поиск по позиции ОГФ. Попробуйте позже.',
            'callback',
          );
        }
        return;
      }

      try {
        await ogfStore.setSearchMode({ telegramId: ctx.from.id, mode: 'ogf' });
        await ctx.answerCallbackQuery().catch(() => {});
        await ctx.reply(
          '🔍 <b>Поиск по остатку склада ОГФ</b>\nНапишите название препарата, МНН или код (минимум 2 символа).\n\nДля возврата к основному поиску по аптеке нажмите «🔍 Поиск».',
          { parse_mode: 'HTML' },
        );
      } catch (error) {
        await handleOgfError(
          ctx,
          'Ошибка включения режима поиска ОГФ (ogf:menu:search):',
          error,
          'Не удалось включить поиск ОГФ. Попробуйте позже.',
          'callback',
        );
      }
    },
  );

  // Переключение категорий в разделе «📈 Динамика»: ogfd:cat:(all|drugs|imn|dis)
  bot.callbackQuery(/^ogfd:cat:(all|drugs|imn|dis)$/, async (ctx) => {
    if (!ctx.from) {
      return;
    }
    if (!(await checkUserOgfAccess(ctx))) {
      await ctx
        .answerCallbackQuery({
          text: 'У вас нет доступа к разделу ОГФ.',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }
    if (!(await checkUserOgfMoney(ctx))) {
      await ctx
        .answerCallbackQuery({
          text: 'Раздел доступен руководству',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }

    const filter = ctx.match[1] as OgfDynamicsCategoryFilter;
    try {
      await renderOgfDynamicsScreen(ctx, filter, 'edit');
    } catch (error) {
      await handleOgfError(
        ctx,
        'Ошибка переключения категории «Динамика» (ogfd:cat:):',
        error,
        'Не удалось загрузить динамику ОГФ. Попробуйте позже.',
        'callback',
      );
    }
  });

  // Выбор категории для «💰 Деньги и ABC»: ogfm:c:(all|drugs|imn|dis)
  bot.callbackQuery(/^ogfm:c:(all|drugs|imn|dis)$/, async (ctx) => {
    if (!ctx.from) {
      return;
    }
    if (!(await checkUserOgfAccess(ctx))) {
      await ctx
        .answerCallbackQuery({
          text: 'У вас нет доступа к разделу ОГФ.',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }
    if (!(await checkUserOgfMoney(ctx))) {
      await ctx
        .answerCallbackQuery({
          text: 'Раздел доступен руководству',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }

    const categoryFilter = ctx.match[1] as OgfDynamicsCategoryFilter;
    const defaultPreset = OGF_MONEY_DEFAULT_PRESET_BY_CATEGORY[categoryFilter];
    try {
      const [allReports, analysisMeta] = await Promise.all([
        fetchAllOgfReports(),
        fetchOgfAnalysisMeta(),
      ]);
      const range = resolvePresetPeriodRange({
        preset: defaultPreset,
        reports: allReports,
        analysisMeta,
      });
      if (!range) {
        await ctx
          .answerCallbackQuery({
            text: 'Загруженных отчётов ОГФ пока нет.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      await renderOgfMoneyReportScreen(
        ctx,
        {
          dateFrom: range.dateFrom,
          dateTo: range.dateTo,
          categoryFilter,
          viewMode: 'main',
          activePreset: defaultPreset,
        },
        'edit',
      );
    } catch (error) {
      await handleOgfError(
        ctx,
        'Ошибка формирования экрана «Главное» раздела «Деньги и ABC» (ogfm:c:):',
        error,
        'Не удалось рассчитать отчёт «Деньги и ABC». Попробуйте позже.',
        'callback',
      );
    }
  });

  // Переключение «Главное»/«Подробно» и периода для «💰 Деньги и ABC»:
  // ogfm:m:(m|d):(all|drugs|imn|dis):(1w|4w|8w|YYYYMMDD:YYYYMMDD)
  bot.callbackQuery(
    /^ogfm:m:(m|d):(all|drugs|imn|dis):(1w|4w|8w|(\d{8}):(\d{8}))$/,
    async (ctx) => {
      if (!ctx.from) {
        return;
      }
      if (!(await checkUserOgfAccess(ctx))) {
        await ctx
          .answerCallbackQuery({
            text: 'У вас нет доступа к разделу ОГФ.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }
      if (!(await checkUserOgfMoney(ctx))) {
        await ctx
          .answerCallbackQuery({
            text: 'Раздел доступен руководству',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      const viewMode: OgfMoneyViewMode = ctx.match[1] === 'm' ? 'main' : 'detail';
      const categoryFilter = ctx.match[2] as OgfDynamicsCategoryFilter;
      const periodArg = ctx.match[3];

      try {
        if (periodArg === '1w' || periodArg === '4w' || periodArg === '8w') {
          const [allReports, analysisMeta] = await Promise.all([
            fetchAllOgfReports(),
            fetchOgfAnalysisMeta(),
          ]);
          const range = resolvePresetPeriodRange({
            preset: periodArg,
            reports: allReports,
            analysisMeta,
          });
          if (!range) {
            await ctx
              .answerCallbackQuery({
                text: 'Загруженных отчётов ОГФ пока нет.',
                show_alert: true,
              })
              .catch(() => {});
            return;
          }
          await renderOgfMoneyReportScreen(
            ctx,
            {
              dateFrom: range.dateFrom,
              dateTo: range.dateTo,
              categoryFilter,
              viewMode,
              activePreset: periodArg,
            },
            'edit',
          );
          return;
        }

        const dateFrom = fromCompactIsoDateToken(ctx.match[4] ?? '');
        const dateTo = fromCompactIsoDateToken(ctx.match[5] ?? '');
        if (!dateFrom || !dateTo || dateFrom > dateTo) {
          await ctx
            .answerCallbackQuery({
              text: 'Некорректный интервал дат.',
              show_alert: true,
            })
            .catch(() => {});
          return;
        }

        await renderOgfMoneyReportScreen(
          ctx,
          {
            dateFrom,
            dateTo,
            categoryFilter,
            viewMode,
            activePreset: null,
          },
          'edit',
        );
      } catch (error) {
        await handleOgfError(
          ctx,
          'Ошибка переключения режима/периода «Деньги и ABC» (ogfm:m:):',
          error,
          'Не удалось рассчитать отчёт «Деньги и ABC». Попробуйте позже.',
          'callback',
        );
      }
    },
  );

  // Выбор периода для «💰 Деньги и ABC»: ogfm:p:(1w|4w|8w|custom) или ogfm:p:<cat>:(1w|4w|8w|custom)
  bot.callbackQuery(
    /^ogfm:p:(?:(all|drugs|imn|dis):)?(1w|4w|8w|custom)$/,
    async (ctx) => {
      if (!ctx.from) {
        return;
      }
      if (!(await checkUserOgfAccess(ctx))) {
        await ctx
          .answerCallbackQuery({
            text: 'У вас нет доступа к разделу ОГФ.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }
      if (!(await checkUserOgfMoney(ctx))) {
        await ctx
          .answerCallbackQuery({
            text: 'Раздел доступен руководству',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      const categoryFilter = (ctx.match[1] ?? 'all') as OgfDynamicsCategoryFilter;
      const choice = ctx.match[2];
      if (choice === 'custom') {
        try {
          const targetMode: UserSearchMode =
            categoryFilter === 'all'
              ? 'ogf_money_period'
              : (`ogf_money_period:${categoryFilter}` as UserSearchMode);
          await ogfStore.setSearchMode({
            telegramId: ctx.from.id,
            mode: targetMode,
          });
          await ctx.answerCallbackQuery().catch(() => {});
          await ctx.reply(
            `💰 <b>Произвольный период для «Деньги и ABC» (${OGF_MONEY_CATEGORY_LABELS[categoryFilter]})</b>\nВведите период в формате <code>ДД.ММ.ГГГГ - ДД.ММ.ГГГГ</code>\nПример: <code>01.11.2026 - 30.11.2026</code>\n\nДля возврата в обычный поиск нажмите «🔍 Поиск».`,
            { parse_mode: 'HTML' },
          );
        } catch (error) {
          await handleOgfError(
            ctx,
            'Ошибка включения ввода периода «Деньги и ABC» (ogfm:p:custom):',
            error,
            'Не удалось включить ввод периода. Попробуйте позже.',
            'callback',
          );
        }
        return;
      }

      const preset = choice as OgfPeriodPreset;
      try {
        const [allReports, analysisMeta] = await Promise.all([
          fetchAllOgfReports(),
          fetchOgfAnalysisMeta(),
        ]);
        const range = resolvePresetPeriodRange({
          preset,
          reports: allReports,
          analysisMeta,
        });
        if (!range) {
          await ctx
            .answerCallbackQuery({
              text: 'Загруженных отчётов ОГФ пока нет.',
              show_alert: true,
            })
            .catch(() => {});
          return;
        }
        await renderOgfMoneyReportScreen(
          ctx,
          {
            dateFrom: range.dateFrom,
            dateTo: range.dateTo,
            categoryFilter,
            viewMode: 'main',
            activePreset: preset,
          },
          'edit',
        );
      } catch (error) {
        await handleOgfError(
          ctx,
          'Ошибка формирования отчёта «Деньги и ABC» (ogfm:p:):',
          error,
          'Не удалось рассчитать отчёт «Деньги и ABC». Попробуйте позже.',
          'callback',
        );
      }
    },
  );

  // Выбор периода для «📄 Отчёт Excel»: ogfe:p:(1w|4w|8w|custom)
  bot.callbackQuery(/^ogfe:p:(1w|4w|8w|custom)$/, async (ctx) => {
    if (!ctx.from) {
      return;
    }
    if (!(await checkUserOgfAccess(ctx))) {
      await ctx
        .answerCallbackQuery({
          text: 'У вас нет доступа к разделу ОГФ.',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }
    if (!(await checkUserOgfMoney(ctx))) {
      await ctx
        .answerCallbackQuery({
          text: 'Раздел доступен руководству',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }

    const choice = ctx.match[1];
    if (choice === 'custom') {
      try {
        await ogfStore.setSearchMode({
          telegramId: ctx.from.id,
          mode: 'ogf_excel_period',
        });
        await ctx.answerCallbackQuery().catch(() => {});
        await ctx.reply(
          '📄 <b>Произвольный период для «Отчёт Excel»</b>\nВведите период в формате <code>ДД.ММ.ГГГГ - ДД.ММ.ГГГГ</code>\nПример: <code>01.11.2026 - 30.11.2026</code>\n\nДля возврата в обычный поиск нажмите «🔍 Поиск».',
          { parse_mode: 'HTML' },
        );
      } catch (error) {
        await handleOgfError(
          ctx,
          'Ошибка включения ввода периода «Отчёт Excel» (ogfe:p:custom):',
          error,
          'Не удалось включить ввод периода. Попробуйте позже.',
          'callback',
        );
      }
      return;
    }

    const preset = choice as OgfPeriodPreset;
    try {
      const [allReports, analysisMeta] = await Promise.all([
        fetchAllOgfReports(),
        fetchOgfAnalysisMeta(),
      ]);
      const range = resolvePresetPeriodRange({
        preset,
        reports: allReports,
        analysisMeta,
      });
      if (!range) {
        await ctx
          .answerCallbackQuery({
            text: 'Загруженных отчётов ОГФ пока нет.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }
      await sendOgfExcelReportDocument(
        ctx,
        range.dateFrom,
        range.dateTo,
        'callback',
      );
    } catch (error) {
      await handleOgfError(
        ctx,
        'Ошибка формирования 7-листового Excel-отчёта ОГФ (ogfe:p:):',
        error,
        'Не удалось сформировать Excel-отчёт ОГФ. Попробуйте позже.',
        'callback',
      );
    }
  });

  // Пагинация и переключение разделов экрана «🚨 Аномалии»: ogfa:overview | ogfa:sec:<type>:<page>
  bot.callbackQuery(
    /^ogfa:(overview|sec:(real_growth|new_or_revived|stop|stale|errors|money_jump):(\d+))$/,
    async (ctx) => {
      if (!ctx.from) {
        return;
      }
      if (!(await checkUserOgfAccess(ctx))) {
        await ctx
          .answerCallbackQuery({
            text: 'У вас нет доступа к разделу ОГФ.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      const isOverview = ctx.match[1] === 'overview';
      const sec = isOverview ? null : (ctx.match[2] as OgfAnomalyType);
      const page = isOverview ? 1 : Number(ctx.match[3]);

      if (!isOverview && (!Number.isSafeInteger(page) || page < 1)) {
        await ctx
          .answerCallbackQuery({ text: 'Некорректный номер страницы.' })
          .catch(() => {});
        return;
      }

      try {
        const canSeeMoney = await checkUserOgfMoney(ctx);
        if (sec === 'money_jump' && !canSeeMoney) {
          await ctx
            .answerCallbackQuery({
              text: 'У вас нет доступа к денежным показателям ОГФ.',
              show_alert: true,
            })
            .catch(() => {});
          return;
        }

        const [meta, anomalies] = await Promise.all([
          fetchOgfAnalysisMeta(),
          fetchOgfAnomalies(),
        ]);

        const view = formatOgfAnomaliesView({
          meta,
          anomalies,
          canSeeMoney,
          section: sec,
          page,
        });

        // При нажатии «Показать N: <тип>» из обзора отправляем список отдельным сообщением, оставляя обзор нетронутым;
        // внутри открытого сообщения с деталями раздела (или при возврате в обзор / перелистывании страниц) редактируем сообщение.
        const cbMsg = ctx.callbackQuery?.message as
          | {
              reply_markup?: {
                inline_keyboard?: Array<Array<{ callback_data?: string }>>;
              };
            }
          | undefined;
        const fromDetailMessage = Boolean(
          cbMsg?.reply_markup?.inline_keyboard?.some((row) =>
            row.some((btn) => btn.callback_data === 'ogfa:overview'),
          ),
        );

        if (!isOverview && page === 1 && !fromDetailMessage) {
          await ctx.reply(view.text, {
            parse_mode: 'HTML',
            reply_markup: view.replyMarkup,
          });
        } else {
          try {
            await ctx.editMessageText(view.text, {
              parse_mode: 'HTML',
              reply_markup: view.replyMarkup,
            });
          } catch (editError) {
            const msg = editError instanceof Error ? editError.message : '';
            if (!/message is not modified/i.test(msg)) {
              await ctx.reply(view.text, {
                parse_mode: 'HTML',
                reply_markup: view.replyMarkup,
              });
            }
          }
        }
        await ctx.answerCallbackQuery().catch(() => {});
      } catch (error) {
        await handleOgfError(
          ctx,
          'Ошибка пагинации раздела «Аномалии» (ogfa:):',
          error,
          'Не удалось загрузить список аномалий ОГФ. Попробуйте позже.',
          'callback',
        );
      }
    },
  );

  // Пагинация поиска для «Статистики ОГФ»: ogfsp:<page>
  bot.callbackQuery(/^ogfsp:(\d+)$/, async (ctx) => {
    if (!ctx.from) {
      return;
    }
    if (!(await checkUserOgfAccess(ctx))) {
      await ctx
        .answerCallbackQuery({
          text: 'У вас нет доступа к разделу ОГФ.',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }

    const requestedPage = Number(ctx.match[1]);
    if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) {
      await ctx
        .answerCallbackQuery({ text: 'Некорректный номер страницы.' })
        .catch(() => {});
      return;
    }

    try {
      const userState = await searchStore.getUserState(ctx.from.id);
      const savedQuery = userState?.ogf_stats_last_query?.trim();
      if (!savedQuery) {
        await ctx
          .answerCallbackQuery({
            text: 'История поиска статистики ОГФ не найдена. Введите новый запрос.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      let actualPage = requestedPage;
      let pageData = await ogfStore.searchAllItems({
        query: savedQuery,
        limit: OGF_SEARCH_PAGE_SIZE,
        offset: (actualPage - 1) * OGF_SEARCH_PAGE_SIZE,
      });

      if (pageData.totalCount === 0) {
        await ogfStore.saveOgfStatsUserState({
          telegramId: ctx.from.id,
          lastQuery: savedQuery,
          lastPage: 1,
        });
        const emptyText = `В отчётах ОГФ ничего не найдено по запросу «${savedQuery}».`;
        await ctx.editMessageText(emptyText).catch(async () => {
          await ctx.reply(emptyText);
        });
        await ctx.answerCallbackQuery().catch(() => {});
        return;
      }

      const totalPages = Math.max(
        1,
        Math.ceil(pageData.totalCount / OGF_SEARCH_PAGE_SIZE),
      );
      if (actualPage > totalPages) {
        actualPage = totalPages;
        pageData = await ogfStore.searchAllItems({
          query: savedQuery,
          limit: OGF_SEARCH_PAGE_SIZE,
          offset: (actualPage - 1) * OGF_SEARCH_PAGE_SIZE,
        });
      }

      await ogfStore.saveOgfStatsUserState({
        telegramId: ctx.from.id,
        lastQuery: savedQuery,
        lastPage: actualPage,
      });

      const view = formatOgfSearchResultsView({
        query: savedQuery,
        items: pageData.items,
        page: actualPage,
        totalCount: pageData.totalCount,
        isFuzzy: pageData.isFuzzy,
        callbackPrefix: {
          page: 'ogfsp',
          item: 'ogfsi',
          titleTag: 'Статистика ОГФ',
        },
      });

      try {
        await ctx.editMessageText(view.text, {
          reply_markup: view.replyMarkup,
          parse_mode: 'HTML',
        });
      } catch (editError) {
        const msg = editError instanceof Error ? editError.message : '';
        if (!/message is not modified/i.test(msg)) {
          await ctx.reply(view.text, {
            reply_markup: view.replyMarkup,
            parse_mode: 'HTML',
          });
        }
      }

      await ctx.answerCallbackQuery().catch(() => {});
    } catch (error) {
      await handleOgfError(
        ctx,
        'Ошибка пагинации поиска позиции ОГФ (ogfsp:):',
        error,
        'Произошла ошибка при загрузке результатов. Попробуйте позже.',
        'callback',
      );
    }
  });

  // Открытие карточки позиции ОГФ: ogfsi:<code>
  bot.callbackQuery(/^ogfsi:(.+)$/, async (ctx) => {
    if (!ctx.from) {
      return;
    }
    if (!(await checkUserOgfAccess(ctx))) {
      await ctx
        .answerCallbackQuery({
          text: 'У вас нет доступа к разделу ОГФ.',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }

    const code = ctx.match[1];
    try {
      const userState = await searchStore.getUserState(ctx.from.id);
      const backToPage =
        userState?.ogf_stats_last_page && userState.ogf_stats_last_page >= 1
          ? userState.ogf_stats_last_page
          : 1;
      await sendOgfStatsCard(ctx, code, backToPage, 'edit');
    } catch (error) {
      await handleOgfError(
        ctx,
        'Ошибка открытия карточки позиции ОГФ (ogfsi:):',
        error,
        'Не удалось загрузить статистику позиции ОГФ. Попробуйте позже.',
        'callback',
      );
    }
  });

  // Выгрузка Excel из карточки позиции ОГФ («Расход по дням»): ogfsx:<code>
  bot.callbackQuery(/^ogfsx:(.+)$/, async (ctx) => {
    if (!ctx.from) {
      return;
    }
    if (!(await checkUserOgfAccess(ctx))) {
      await ctx
        .answerCallbackQuery({
          text: 'У вас нет доступа к разделу ОГФ.',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }

    const code = ctx.match[1];
    try {
      const [meta, dailyRows, canSeeMoney] = await Promise.all([
        ogfStore.getStatsItemMeta(code),
        ogfStore.getDaily({ code, days: null }),
        checkUserOgfMoney(ctx),
      ]);

      if (!meta) {
        await ctx
          .answerCallbackQuery({
            text: 'Позиция ОГФ не найдена в отчётах.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      const { buffer, filename } = await buildOgfItemExcelBuffer({
        meta,
        dailyRows,
        isAdmin: canSeeMoney,
      });

      await ctx
        .answerCallbackQuery({ text: 'Формирую Excel...' })
        .catch(() => {});
      await ctx.replyWithDocument(new InputFile(buffer, filename));
    } catch (error) {
      await handleOgfError(
        ctx,
        'Ошибка выгрузки Excel по позиции ОГФ (ogfsx:):',
        error,
        'Не удалось сформировать Excel-файл. Попробуйте позже.',
        'callback',
      );
    }
  });

  // Листание страниц результатов поиска ОГФ: ogfp:<номер страницы>
  bot.callbackQuery(/^ogfp:(\d+)$/, async (ctx) => {
    if (!ctx.from) {
      return;
    }
    if (!(await checkUserOgfAccess(ctx))) {
      await ctx
        .answerCallbackQuery({
          text: 'У вас нет доступа к разделу ОГФ.',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }

    const requestedPage = Number(ctx.match[1]);
    if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) {
      await ctx
        .answerCallbackQuery({ text: 'Некорректный номер страницы.' })
        .catch(() => {});
      return;
    }

    try {
      const userState = await searchStore.getUserState(ctx.from.id);
      const savedQuery = userState?.ogf_last_query?.trim();
      if (!savedQuery) {
        await ctx
          .answerCallbackQuery({
            text: 'История поиска ОГФ не найдена. Введите новый запрос.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      let actualPage = requestedPage;
      let pageData = await ogfStore.searchItems({
        query: savedQuery,
        limit: OGF_SEARCH_PAGE_SIZE,
        offset: (actualPage - 1) * OGF_SEARCH_PAGE_SIZE,
      });

      if (pageData.totalCount === 0) {
        await ogfStore.saveOgfUserState({
          telegramId: ctx.from.id,
          lastQuery: savedQuery,
          lastPage: 1,
        });
        const emptyText = `На складе ОГФ ничего не найдено по запросу «${savedQuery}».`;
        await ctx.editMessageText(emptyText).catch(async () => {
          await ctx.reply(emptyText);
        });
        await ctx.answerCallbackQuery().catch(() => {});
        return;
      }

      const totalPages = Math.max(
        1,
        Math.ceil(pageData.totalCount / OGF_SEARCH_PAGE_SIZE),
      );
      if (actualPage > totalPages) {
        actualPage = totalPages;
        pageData = await ogfStore.searchItems({
          query: savedQuery,
          limit: OGF_SEARCH_PAGE_SIZE,
          offset: (actualPage - 1) * OGF_SEARCH_PAGE_SIZE,
        });
      }

      await ogfStore.saveOgfUserState({
        telegramId: ctx.from.id,
        lastQuery: savedQuery,
        lastPage: actualPage,
      });

      const view = formatOgfSearchResultsView({
        query: savedQuery,
        items: pageData.items,
        page: actualPage,
        totalCount: pageData.totalCount,
        isFuzzy: pageData.isFuzzy,
      });

      try {
        await ctx.editMessageText(view.text, {
          reply_markup: view.replyMarkup,
          parse_mode: 'HTML',
        });
      } catch (editError) {
        const msg = editError instanceof Error ? editError.message : '';
        if (!/message is not modified/i.test(msg)) {
          await ctx.reply(view.text, {
            reply_markup: view.replyMarkup,
            parse_mode: 'HTML',
          });
        }
      }

      await ctx.answerCallbackQuery().catch(() => {});
    } catch (error) {
      console.error('Ошибка пагинации поиска ОГФ (callback ogfp:):', error);
      await ctx
        .answerCallbackQuery({
          text: 'Произошла ошибка при загрузке результатов ОГФ. Попробуйте позже.',
          show_alert: true,
        })
        .catch(() => {});
    }
  });

  // Открытие карточки позиции ОГФ по коду: ogfi:<code>
  bot.callbackQuery(/^ogfi:(.+)$/, async (ctx) => {
    if (!ctx.from) {
      return;
    }
    if (!(await checkUserOgfAccess(ctx))) {
      await ctx
        .answerCallbackQuery({
          text: 'У вас нет доступа к разделу ОГФ.',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }

    const code = ctx.match[1];
    try {
      const [entry, userState] = await Promise.all([
        ogfStore.getCardEntry(code),
        searchStore.getUserState(ctx.from.id),
      ]);

      if (!entry) {
        await ctx
          .answerCallbackQuery({
            text: 'Позиция ОГФ не найдена или остаток по ней равен 0.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      const backToPage =
        userState?.ogf_last_page && userState.ogf_last_page >= 1
          ? userState.ogf_last_page
          : 1;

      const card = formatOgfCardView({
        entry,
        backToPage,
      });

      try {
        await ctx.editMessageText(card.text, {
          reply_markup: card.replyMarkup,
          parse_mode: 'HTML',
        });
      } catch (editError) {
        const msg = editError instanceof Error ? editError.message : '';
        if (!/message is not modified/i.test(msg)) {
          await ctx.reply(card.text, {
            reply_markup: card.replyMarkup,
            parse_mode: 'HTML',
          });
        }
      }

      await ctx.answerCallbackQuery().catch(() => {});
    } catch (error) {
      console.error('Ошибка открытия карточки ОГФ (callback ogfi:):', error);
      await ctx
        .answerCallbackQuery({
          text: 'Не удалось загрузить карточку ОГФ. Попробуйте позже.',
          show_alert: true,
        })
        .catch(() => {});
    }
  });

  // Текстовые сообщения: сначала проверяем кнопки клавиатуры (актуальные и устаревшие), затем команды и поиск
  bot.on('message:text', async (ctx: Context) => {
    if (!ctx.from || !ctx.message?.text) {
      return;
    }

    const query = ctx.message.text.trim();

    // Кнопки постоянной клавиатуры и сообщения «эмодзи + название кнопки» никогда не уходят в поиск
    const buttonAction = matchKeyboardButtonAction(query);
    if (buttonAction) {
      await handleKeyboardButtonAction(ctx, buttonAction);
      return;
    }

    if (query.startsWith('/')) {
      await ctx.reply(
        'Неизвестная команда. Используйте /help для справки или отправьте запрос для поиска.',
      );
      return;
    }

    // Проверяем активный режим пользователя (произвольный период, ОГФ или основной склад)
    const currentState = await searchStore
      .getUserState(ctx.from.id)
      .catch(() => null);

    const moneyPeriodCategory = parseOgfMoneyPeriodMode(currentState?.search_mode);
    if (
      moneyPeriodCategory !== null ||
      currentState?.search_mode === 'ogf_excel_period'
    ) {
      const canSeeMoney = await checkUserOgfMoney(ctx);
      if (!canSeeMoney) {
        await ogfStore
          .setSearchMode({ telegramId: ctx.from.id, mode: 'main' })
          .catch(() => {});
        await ctx.reply('Раздел доступен руководству');
        return;
      }

      const parsed = parseCustomPeriodRu(query);
      if (!parsed.ok) {
        await ctx.reply(parsed.error, { parse_mode: 'HTML' });
        return;
      }

      const isExcelMode = currentState?.search_mode === 'ogf_excel_period';
      try {
        await ogfStore
          .setSearchMode({ telegramId: ctx.from.id, mode: 'main' })
          .catch(() => {});
        if (isExcelMode) {
          await sendOgfExcelReportDocument(
            ctx,
            parsed.dateFrom,
            parsed.dateTo,
            'reply',
          );
        } else {
          await renderOgfMoneyReportScreen(
            ctx,
            {
              dateFrom: parsed.dateFrom,
              dateTo: parsed.dateTo,
              categoryFilter: moneyPeriodCategory ?? 'all',
              viewMode: 'main',
              activePreset: null,
            },
            'reply',
          );
        }
      } catch (error) {
        await handleOgfError(
          ctx,
          isExcelMode
            ? 'Ошибка формирования Excel-отчёта ОГФ за произвольный период:'
            : 'Ошибка формирования отчёта «Деньги и ABC» за произвольный период:',
          error,
          isExcelMode
            ? 'Не удалось сформировать Excel-отчёт ОГФ. Попробуйте позже.'
            : 'Не удалось рассчитать отчёт «Деньги и ABC». Попробуйте позже.',
          'reply',
        );
      }
      return;
    }

    if (query.length < 2) {
      await ctx.reply(
        'Запрос слишком короткий. Введите минимум 2 символа: название препарата, номер серии или код.',
      );
      return;
    }

    if (currentState?.search_mode === 'ogf') {
      const canUseOgf = await checkUserOgfAccess(ctx);
      if (!canUseOgf) {
        await ogfStore
          .setSearchMode({ telegramId: ctx.from.id, mode: 'main' })
          .catch(() => {});
        await ctx.reply(
          'Доступ к разделу ОГФ отозван. Переключаю на обычный поиск.',
          { reply_markup: createMainKeyboard(false) },
        );
        return;
      }

      try {
        await ogfStore.saveOgfUserState({
          telegramId: ctx.from.id,
          lastQuery: query,
          lastPage: 1,
        });

        const pageData = await ogfStore.searchItems({
          query,
          limit: OGF_SEARCH_PAGE_SIZE,
          offset: 0,
        });

        if (pageData.totalCount === 0 || pageData.items.length === 0) {
          await ctx.reply(
            `На складе ОГФ ничего не найдено по запросу «${query}». Попробуйте часть названия, МНН или код.`,
          );
          return;
        }

        if (!pageData.isFuzzy && pageData.totalCount === 1 && pageData.items.length === 1) {
          const entry = await ogfStore.getCardEntry(pageData.items[0].code);
          if (!entry) {
            await ctx.reply(
              `На складе ОГФ ничего не найдено по запросу «${query}». Попробуйте часть названия, МНН или код.`,
            );
            return;
          }

          const card = formatOgfCardView({
            entry,
            backToPage: null,
          });
          await ctx.reply(card.text, {
            reply_markup: card.replyMarkup,
            parse_mode: 'HTML',
          });
          return;
        }

        const view = formatOgfSearchResultsView({
          query,
          items: pageData.items,
          page: 1,
          totalCount: pageData.totalCount,
          isFuzzy: pageData.isFuzzy,
        });

        await ctx.reply(view.text, {
          reply_markup: view.replyMarkup,
          parse_mode: 'HTML',
        });
      } catch (error) {
        console.error('Ошибка поиска по остаткам ОГФ в Supabase:', error);
        await ctx.reply(
          'Произошла ошибка при поиске в базе данных ОГФ. Попробуйте позже.',
        );
      }
      return;
    }

    if (currentState?.search_mode === 'ogf_stats') {
      const canUseOgf = await checkUserOgfAccess(ctx);
      if (!canUseOgf) {
        await ogfStore
          .setSearchMode({ telegramId: ctx.from.id, mode: 'main' })
          .catch(() => {});
        await ctx.reply(
          'Доступ к разделу ОГФ отозван. Переключаю на обычный поиск.',
          { reply_markup: createMainKeyboard(false) },
        );
        return;
      }

      try {
        await ogfStore.saveOgfStatsUserState({
          telegramId: ctx.from.id,
          lastQuery: query,
          lastPage: 1,
        });

        const pageData = await ogfStore.searchAllItems({
          query,
          limit: OGF_SEARCH_PAGE_SIZE,
          offset: 0,
        });

        if (pageData.totalCount === 0 || pageData.items.length === 0) {
          await ctx.reply(
            `В отчётах ОГФ ничего не найдено по запросу «${query}». Попробуйте часть названия, МНН или код.`,
          );
          return;
        }

        if (!pageData.isFuzzy && pageData.totalCount === 1 && pageData.items.length === 1) {
          await sendOgfStatsCard(ctx, pageData.items[0].code, null, 'reply');
          return;
        }

        const view = formatOgfSearchResultsView({
          query,
          items: pageData.items,
          page: 1,
          totalCount: pageData.totalCount,
          isFuzzy: pageData.isFuzzy,
          callbackPrefix: {
            page: 'ogfsp',
            item: 'ogfsi',
            titleTag: 'Статистика ОГФ',
          },
        });

        await ctx.reply(view.text, {
          reply_markup: view.replyMarkup,
          parse_mode: 'HTML',
        });
      } catch (error) {
        await handleOgfError(
          ctx,
          'Ошибка поиска статистики ОГФ в Supabase:',
          error,
          'Произошла ошибка при поиске статистики ОГФ. Попробуйте позже.',
          'reply',
        );
      }
      return;
    }

    try {
      await searchStore.saveUserState({
        telegramId: ctx.from.id,
        lastQuery: query,
        lastPage: 1,
      });

      const [pageData, digestDays] = await Promise.all([
        searchStore.searchItems({
          query,
          limit: SEARCH_PAGE_SIZE,
          offset: 0,
        }),
        searchStore.getDigestDays(),
      ]);

      if (pageData.totalCount === 0 || pageData.items.length === 0) {
        await ctx.reply(
          `Ничего не найдено по запросу «${query}». Попробуйте часть названия, номер серии или код.`,
        );
        return;
      }

      // Если найдена ровно одна точная позиция — сразу показываем карточку без списка.
      // При нечётком совпадении показываем список с пояснением «Возможно, вы искали:».
      if (!pageData.isFuzzy && pageData.totalCount === 1 && pageData.items.length === 1) {
        const target = pageData.items[0];
        const [seriesRows, lastSync] = await Promise.all([
          searchStore.getCardRows(target.item_key),
          searchStore.getLastSync(),
        ]);

        if (seriesRows.length === 0) {
          await ctx.reply(
            `Ничего не найдено по запросу «${query}». Попробуйте часть названия, номер серии или код.`,
          );
          return;
        }

        const card = formatItemCardView({
          nomenclature: seriesRows[0].nomenclature,
          code: seriesRows[0].code,
          seriesRows,
          lastSync,
          digestDays,
          showPrices: config.showPrices,
          backToPage: null,
          now: getNow(),
        });

        await ctx.reply(card.text, {
          reply_markup: card.replyMarkup,
          parse_mode: 'HTML',
        });
        return;
      }

      const view = formatSearchResultsView({
        query,
        items: pageData.items,
        page: 1,
        totalCount: pageData.totalCount,
        isFuzzy: pageData.isFuzzy,
        digestDays,
        now: getNow(),
      });

      await ctx.reply(view.text, {
        reply_markup: view.replyMarkup,
        parse_mode: 'HTML',
      });
    } catch (error) {
      console.error('Ошибка ручного поиска в Supabase:', error);
      await ctx.reply(
        'Произошла ошибка при поиске в базе данных. Попробуйте позже.',
      );
    }
  });

  // Прочие нетекстовые сообщения (стикеры, фото, голос и т.д.)
  bot.on('message', async (ctx: Context) => {
    await ctx.reply(
      'Для поиска отправьте текстовое сообщение: название препарата, номер серии или код.',
    );
  });

  return bot;
}

/**
 * Безопасно отправляет JSON-ответ, работая как с VercelResponse, так и с обычным ServerResponse.
 */
function sendJson(
  res: VercelResponse | ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  if (res.writableEnded) {
    return;
  }
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

/**
 * Читает и парсит JSON-обновление Telegram из req.body либо напрямую из потока запроса.
 */
async function parseUpdateBody(req: VercelRequest): Promise<Update | null> {
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) {
      const raw = req.body.toString('utf8').trim();
      if (!raw) {
        return null;
      }
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Update) : null;
    }
    if (typeof req.body === 'string') {
      const trimmed = req.body.trim();
      if (!trimmed) {
        return null;
      }
      const parsed = JSON.parse(trimmed) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Update) : null;
    }
    if (typeof req.body === 'object') {
      return req.body as Update;
    }
    return null;
  }

  if ((req as unknown as { readableEnded?: boolean }).readableEnded) {
    return null;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) {
    return null;
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return null;
  }
  const parsed = JSON.parse(raw) as unknown;
  return parsed && typeof parsed === 'object' ? (parsed as Update) : null;
}

let cachedBot: Bot | null = null;
let botInitPromise: Promise<void> | null = null;

/**
 * Возвращает инициализированный экземпляр бота (кешируется между вызовами).
 */
async function getInitializedBot(config: AppConfig): Promise<Bot> {
  if (!cachedBot) {
    cachedBot = createBot(config);
  }
  if (!botInitPromise) {
    botInitPromise = cachedBot.init().catch((error) => {
      // При временной ошибке сети сбрасываем promise, чтобы следующий запрос мог повторить init()
      botInitPromise = null;
      throw error;
    });
  }
  await botInitPromise;
  return cachedBot;
}

/**
 * HTTP-обработчик Vercel Function для webhook Telegram (/api/bot).
 */
export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method Not Allowed' });
    return;
  }

  try {
    const config = getConfig();

    // Проверяем заголовок секрета Telegram до инициализации и обработки обновления
    const rawHeader = req.headers['x-telegram-bot-api-secret-token'];
    const actualSecret = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

    if (!timingSafeEqualStrings(actualSecret, config.telegramWebhookSecret)) {
      console.warn(
        'Отклонён запрос /api/bot: неверный или отсутствует заголовок X-Telegram-Bot-Api-Secret-Token',
      );
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    let update: Update | null = null;
    try {
      update = await parseUpdateBody(req);
    } catch (parseError) {
      console.error('Ошибка разбора тела запроса /api/bot:', parseError);
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return;
    }

    if (!update || typeof update.update_id !== 'number') {
      sendJson(res, 400, { error: 'Invalid Telegram update payload' });
      return;
    }

    const bot = await getInitializedBot(config);
    await bot.handleUpdate(update);

    sendJson(res, 200, { ok: true });
  } catch (error) {
    console.error('Критическая ошибка в webhook /api/bot:', error);
    sendJson(res, 500, { error: 'Internal Server Error' });
  }
}
