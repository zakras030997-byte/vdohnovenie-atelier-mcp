import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import service from '../package.json' with { type: 'json' };
import { maxPhotoBytes } from './artwork.mjs';
import { planSchema, referenceSchema } from './atelier.mjs';
import { formats, textSchema } from './editorial.mjs';

const date = z.iso.date();
const revision = z.number().int().positive();
const id = z.string().regex(/^[a-f0-9]{64}$/);
export const photoInput = z.object({
  label: z.string().trim().min(2).max(160),
  usage: z.enum(['reference', 'post']),
});

export async function fetchPhoto(downloadUrl, origins, fetcher = fetch) {
  const url = new URL(downloadUrl);
  if (url.protocol !== 'https:' || url.username || url.password || !origins.includes(url.origin)) {
    throw new Error('Адрес вложения отсутствует в списке разрешённых источников.');
  }
  const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(15000) })
    .catch(() => { throw new Error('Не удалось получить вложение. Попробуйте прикрепить его снова.'); });
  if (!response.ok || !response.body) throw new Error('Вложение недоступно.');
  if (Number(response.headers.get('content-length')) > maxPhotoBytes) {
    await response.body.cancel();
    throw new Error('Фото должно быть до 10 МБ.');
  }
  const chunks = [];
  let length = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > maxPhotoBytes) {
        await reader.cancel();
        throw new Error('Фото должно быть до 10 МБ.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export function createMcp(atelier, media, config) {
  const server = new McpServer({ name: 'vdohnovenie-atelier', version: service.version });
  const securitySchemes = config.oauth ? [{ type: 'oauth2', scopes: [config.oauth.scope] }] : [{ type: 'noauth' }];

  function register(name, title, description, inputSchema, action, flags = {}) {
    const { read = false, idempotent = read, external = false, meta = {} } = flags;
    server.registerTool(name, {
      title, description, inputSchema,
      annotations: { readOnlyHint: read, idempotentHint: idempotent, destructiveHint: false, openWorldHint: external },
      _meta: { securitySchemes, ...meta },
    }, async (input) => {
      const output = await action(input);
      return {
        structuredContent: output,
        content: [{ type: 'text', text: JSON.stringify(output) }],
      };
    });
  }

  register('list_references', 'Референсы ателье', 'Показать примеры текстов и оформления. Ссылки на графику временные.',
    z.object({ format: z.enum(formats).optional() }), ({ format }) => ({
      references: atelier.references(format).map((item) => item.asset_id
        ? { ...item, download_url: media.link(item.asset_id) }
        : item),
    }), { read: true });
  register('save_reference', 'Добавить референс', 'Сохранить пример подачи или оформления. Графическому референсу можно назначить шаблон classic или photo-focus.',
    referenceSchema, atelier.addReference);
  register('list_photos', 'Фото ателье', 'Найти ID фотографий для плана или графического референса.',
    z.object({}), () => ({ photos: atelier.photos() }), { read: true });
  if (config.uploadOrigins.length) {
    register('upload_photo', 'Добавить фото из чата',
      'Сохранить явно выбранное пользователем вложение как референс или фото для публикации. Используй файл только с разрешения пользователя.',
      photoInput.extend({ file: z.object({
        download_url: z.string().max(8000), file_id: z.string(),
        mime_type: z.string().optional(), file_name: z.string().optional(),
      }).strict() }),
      async ({ file, label, usage }) => atelier.importPhoto(await fetchPhoto(file.download_url, config.uploadOrigins), label, usage),
      { idempotent: true, external: true, meta: { 'openai/fileParams': ['file'] } });
  }
  register('save_plan_item', 'Добавить день в план',
    'Сохрани тему, факты и фото на дату. Укажи trend_id для выбранного сигнала или use_daily_trend для подбора сервером. graphic_reference_id задаёт оформление той же рубрики.',
    planSchema, atelier.savePlan);
  register('list_plan', 'Контент-план', 'Показать темы с датами и текущим состоянием их черновиков.', z.object({}),
    () => ({ today: atelier.slot().date,
      items: atelier.plans().map((item) => ({ ...item, state: atelier.current(item.date)?.state ?? 'planned' })) }),
    { read: true });
  register('get_editorial_context', 'Материалы для черновика',
    'Получить тему, факты и правила подачи или узнать, каких материалов не хватает.',
    z.object({ date }), ({ date }) => atelier.getContext(date), { read: true });

  const withCover = (draft) => draft?.cover_id ? { ...draft, cover_download_url: media.link(draft.cover_id) } : draft;
  register('get_draft', 'Открыть пост', 'Получить текущий черновик, прошлую версию и свежую ссылку на обложку.',
    z.object({ date }), ({ date }) => ({
      draft: withCover(atelier.current(date)), previous: withCover(atelier.previous(date)),
    }), { read: true });
  register('prepare_draft', 'Подготовить пост', 'Создать черновик по плану с помощью серверной модели. Если пост уже есть, верни его.',
    z.object({ date }), async ({ date }) => withCover(await atelier.prepare(date)), { idempotent: true, external: true });
  register('save_draft', 'Сохранить текст и собрать обложку',
    'Сохранить предложенный ChatGPT текст по фактам из get_editorial_context. Для нового поста expected_revision равна 0.',
    z.object({ date, expected_revision: z.number().int().nonnegative(), text: textSchema }),
    async ({ date, expected_revision, text }) => withCover(await atelier.saveDraft(date, expected_revision, text)));
  register('request_edit', 'Внести правку',
    'Переработать конкретную версию серверной моделью по ясному запросу пользователя и сохранить новую версию.',
    z.object({ date, revision, instruction: z.string().trim().min(3).max(1000) }),
    async ({ date, revision, instruction }) => withCover(await atelier.revise(date, revision, instruction)), { external: true });
  register('approve_draft', 'Одобрить пост', 'Зафиксировать явное одобрение конкретной версии. Публикация выполняется пользователем.',
    z.object({ date, revision }), ({ date, revision }) => withCover(atelier.approve(date, revision)), { idempotent: true });
  register('get_media', 'Скачать изображение', 'Получить временную ссылку на фото или обложку по ID.',
    z.object({ id }), ({ id }) => ({ download_url: media.link(id) }), { read: true });
  register('scan_trends', 'Найти свежие тренды', 'Собрать сигналы для свадебного ателье из заданных публичных источников. Результат кэшируется на день.',
    z.object({}), () => atelier.scan(), { external: true, idempotent: true });
  register('list_trends', 'Посмотреть сохранённые тренды', 'Показать сохранённые сигналы, даты, ссылки и идеи постов.',
    z.object({}), () => ({ scans: atelier.trends() }), { read: true });
  return server;
}
