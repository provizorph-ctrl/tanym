import sharp from 'sharp';

/**
 * Генерирует SVG квадратного логотипа аптеки (640x640):
 * скруглённый зелёный квадрат и белый медицинский крест по центру.
 * Используются только геометрические фигуры без текста (на сервере нет шрифтов).
 */
export function getBotLogoSvg(): string {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640" viewBox="0 0 640 640">',
    '  <rect x="0" y="0" width="640" height="640" rx="140" ry="140" fill="#16A34A"/>',
    '  <rect x="252" y="136" width="136" height="368" rx="28" ry="28" fill="#FFFFFF"/>',
    '  <rect x="136" y="252" width="368" height="136" rx="28" ry="28" fill="#FFFFFF"/>',
    '</svg>',
  ].join('\n');
}

/**
 * Преобразует SVG-логотип аптеки в PNG-буфер размером 640x640 с помощью sharp.
 */
export async function renderBotLogoPng(): Promise<Buffer> {
  const svg = getBotLogoSvg();
  return sharp(Buffer.from(svg, 'utf8')).resize(640, 640).png().toBuffer();
}

/**
 * Конвертирует PNG-логотип в JPEG-буфер (резервный формат для Telegram setMyProfilePhoto).
 */
export async function renderBotLogoJpeg(pngBuffer?: Buffer): Promise<Buffer> {
  const source = pngBuffer ?? (await renderBotLogoPng());
  return sharp(source)
    .flatten({ background: '#16A34A' })
    .jpeg({ quality: 95 })
    .toBuffer();
}
