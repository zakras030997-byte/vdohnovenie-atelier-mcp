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

const layouts = {
  classic: { margin: 70, gap: 28, photoTop: 382, photoHeight: 900, brandTop: 65,
    titleTop: 145, titleHeight: 190, labelTop: 1330, background: '#fbf7f0' },
  'photo-focus': { margin: 42, gap: 20, photoTop: 290, photoHeight: 1020, brandTop: 40,
    titleTop: 115, titleHeight: 145, labelTop: 1340, background: '#f5eee7' },
};
export const coverLayouts = Object.keys(layouts);

export async function renderCover(headline, format, photos, layout = 'classic') {
  const style = layouts[layout];
  const pair = format === 'before-after';
  const usableWidth = 1200 - style.margin * 2;
  const photoWidth = pair ? (usableWidth - style.gap) / 2 : usableWidth;
  const left = (index) => style.margin + index * (photoWidth + style.gap);
  const images = await Promise.all(photos.slice(0, pair ? 2 : 1).map(async (photo, index) => ({
    input: await sharp(photo.bytes).resize(photoWidth, style.photoHeight, { fit: 'cover' }).toBuffer(),
    left: left(index), top: style.photoTop,
  })));
  const captions = pair
    ? [['До', left(0) + photoWidth / 2], ['После', left(1) + photoWidth / 2]]
    : [[formatNames[format], 600]];
  const [brand, title, ...labels] = await Promise.all([
    line('Вдохновение', 'DejaVu Serif Italic 42', 62, '#695084'),
    line(headline, 'DejaVu Serif 66', style.titleHeight, '#32263e'),
    ...captions.map(([label, center]) => line(label, 'DejaVu Sans 34', 55, '#695084', 480, center)),
  ]);
  return sharp({ create: { width: 1200, height: 1500, channels: 3, background: style.background } })
    .composite([
      { ...brand, top: style.brandTop }, { ...title, top: style.titleTop }, ...images,
      ...labels.map((label) => ({ ...label, top: style.labelTop })),
    ]).png().toBuffer();
}
