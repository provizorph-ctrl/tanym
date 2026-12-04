/**
 * Определяет ошибку Telegram 403 (бот заблокирован пользователем или аккаунт удалён).
 */
export function isTelegramBlockedError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    if (rec.error_code === 403 || rec.status === 403 || rec.statusCode === 403) {
      return true;
    }
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /\b403\b|Forbidden: bot was blocked|Forbidden: user is deactivated/i.test(
    msg,
  );
}
