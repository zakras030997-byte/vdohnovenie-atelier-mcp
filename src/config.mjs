import { resolve } from 'node:path';
import { z } from 'zod';

const clockTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const names = (value) => [...new Set((value ?? '').split(',').map((part) => part.trim()).filter(Boolean))];

function httpsUrl(value, label) {
  if (!value) throw new Error('Укажите ' + label + '.');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(label + ' должен быть HTTPS URL без учётных данных, query или fragment.');
  }
  return url;
}

export function configuration(env = process.env) {
  const demo = env.ATELIER_DEMO === '1';
  const host = env.ATELIER_HOST || '127.0.0.1';
  const port = z.coerce.number().int().min(1).max(65535).parse(env.ATELIER_PORT || 8080);
  if (demo && host !== '127.0.0.1') throw new Error('Демо доступно только на 127.0.0.1.');
  const publicUrl = demo ? new URL('http://127.0.0.1:' + port) : httpsUrl(env.ATELIER_PUBLIC_URL, 'ATELIER_PUBLIC_URL');
  if (publicUrl.pathname !== '/') throw new Error('ATELIER_PUBLIC_URL должен содержать только origin.');
  const apiKey = env.OPENAI_API_KEY;
  const writingModel = env.ATELIER_WRITING_MODEL;
  const trendModel = env.ATELIER_TREND_MODEL;
  const automation = env.ATELIER_AUTOMATION === '1';
  if (automation && (demo || !apiKey || !writingModel || !trendModel)) {
    throw new Error('Для расписания нужны облачный режим, API-ключ и обе модели.');
  }
  const timeZone = env.ATELIER_TIME_ZONE || 'Europe/Moscow';
  new Intl.DateTimeFormat('ru', { timeZone });
  const domains = names(env.ATELIER_TREND_DOMAINS || 'brides.com,vogue.com');
  if (domains.some((domain) => !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(domain))) {
    throw new Error('ATELIER_TREND_DOMAINS должен содержать имена доменов.');
  }
  const uploadOrigins = names(env.ATELIER_UPLOAD_ORIGINS).map((value) => {
    const url = httpsUrl(value, 'ATELIER_UPLOAD_ORIGINS');
    if (url.pathname !== '/' || url.port || !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(url.hostname)) {
      throw new Error('Укажите точные публичные HTTPS origins для загрузки файлов.');
    }
    return url.origin;
  });

  const oauth = demo ? null : {
    issuer: env.ATELIER_OAUTH_ISSUER,
    jwks: httpsUrl(env.ATELIER_OAUTH_JWKS, 'ATELIER_OAUTH_JWKS'),
    scope: z.string().regex(/^[A-Za-z0-9:_-]+$/).parse(env.ATELIER_OAUTH_SCOPE || 'atelier'),
    subjects: names(env.ATELIER_OAUTH_SUBJECTS),
  };
  if (oauth) {
    httpsUrl(oauth.issuer, 'ATELIER_OAUTH_ISSUER');
    if (!oauth.subjects.length) throw new Error('Укажите разрешённые OAuth subject в ATELIER_OAUTH_SUBJECTS.');
  }
  const downloadSecret = env.ATELIER_DOWNLOAD_SECRET;
  if (!demo && (!downloadSecret || Buffer.byteLength(downloadSecret) < 32)) {
    throw new Error('ATELIER_DOWNLOAD_SECRET должен содержать не менее 32 байт.');
  }
  return {
    demo, host, port, publicUrl, oauth, downloadSecret, uploadOrigins, timeZone, automation,
    database: resolve(env.ATELIER_DATA_DIR || 'data', 'atelier.sqlite'),
    schedule: {
      draftAt: clockTime.parse(env.ATELIER_DRAFT_AT || '09:00'),
      trendsAt: clockTime.parse(env.ATELIER_TRENDS_AT || '08:30'),
    },
    models: { apiKey, writingModel, trendModel, domains },
  };
}
