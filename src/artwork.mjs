import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { formatNames } from './editorial.mjs';

export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const maxPhotoBytes = 10 * 1024 * 1024;
const escapeText = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export async function normalisePhoto(bytes) {
  if (!bytes.length || bytes.length > maxPhotoBytes) throw new Error('Фото должно быть до 10 МБ.');
  const input = sharp(bytes, { limitInputPixels: 36_000_000, failOn: 'warning' });
  const { format, width, height, pages } = await input.metadata();
  if (!['jpeg', 'png', 'webp'].includes(format) || !width || !height || (pages ?? 1) !== 1) {
    throw new Error('Поддерживаются отдельные фотографии JPEG, PNG и WebP.');
  }
  return input.autoOrient().flatten({ background: '#fbf7f0' })
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 87 }).toBuffer();
}

async function line(value, font, maxHeight, colour, width = 1020, center = 600) {
  const rendered = sharp({ text: {
    text: `<span foreground="${colour}">${escapeText(value)}</span>`,
    font, width, height: maxHeight, align: 'centre', rgba: true,
  } });
  const { data, info } = await rendered.png().toBuffer({ resolveWithObject: true });
  return { input: data, left: Math.floor(center - info.width / 2) };
}

export async function renderCover(headline, format, photos) {
  const pair = format === 'before-after';
  const photoWidth = pair ? 516 : 1060;
  const images = await Promise.all(photos.slice(0, pair ? 2 : 1).map(async (photo, index) => ({
    input: await sharp(photo.bytes).resize(photoWidth, 900, { fit: 'cover' }).toBuffer(),
    left: 70 + index * 544, top: 382,
  })));
  const captions = pair ? [['До', 328], ['После', 872]] : [[formatNames[format], 600]];
  const [brand, title, ...labels] = await Promise.all([
    line('Вдохновение', 'DejaVu Serif Italic 42', 62, '#695084'),
    line(headline, 'DejaVu Serif 66', 190, '#32263e'),
    ...captions.map(([label, center]) => line(label, 'DejaVu Sans 34', 55, '#695084', 480, center)),
  ]);
  return sharp({ create: { width: 1200, height: 1500, channels: 3, background: '#fbf7f0' } })
    .composite([{ ...brand, top: 65 }, { ...title, top: 145 }, ...images, ...labels.map((label) => ({ ...label, top: 1330 }))])
    .png().toBuffer();
}
