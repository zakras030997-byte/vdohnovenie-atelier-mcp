import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { coverLayouts, digest, normalisePhoto, renderCover } from './artwork.mjs';
import { formats, sampleReferences, textSchema } from './editorial.mjs';
import { promptVersions, voice } from './prompts.mjs';

const zone = (timeZone) => new Intl.DateTimeFormat('sv-SE', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
export function localSlot(now, timeZone) {
  const parts = Object.fromEntries(zone(timeZone).formatToParts(now).map(({ type, value }) => [type, value]));
  return { date: [parts.year, parts.month, parts.day].join('-'), time: parts.hour + ':' + parts.minute };
}

export const planSchema = z.object({
  date: z.iso.date(),
  topic: z.string().trim().min(3).max(180),
  format: z.enum(formats),
  facts: z.array(z.string().trim().min(1).max(450)).max(12),
  asset_ids: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(2),
  trend_id: z.string().max(100).optional(),
  use_daily_trend: z.boolean().optional(),
  graphic_reference_id: z.string().min(1).max(100).optional(),
}).strict();
export const referenceSchema = z.object({
  kind: z.enum(['post', 'graphic']),
  format: z.enum(formats),
  title: z.string().trim().min(3).max(160),
  body: z.string().trim().min(10).max(2000),
  asset_id: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  cover_layout: z.enum(coverLayouts).optional(),
}).strict();
const draftId = (date, revision) => date + ':' + revision;

export function createAtelier(store, models, options = {}) {
  const { timeZone = 'Europe/Moscow', demo = false, now = () => new Date() } = options;
  for (const reference of sampleReferences) {
    if (!store.get('reference', reference.id)) store.put('reference', reference.id, reference);
  }
  const slot = () => localSlot(now(), timeZone);
  const current = (date) => store.get('draft', date);
  const demoReferences = new Set([...sampleReferences.map(({ id }) => id), 'ref-visual']);
  const references = (format) => store.list('reference')
    .filter((reference) => !format || format === reference.format)
    .map((reference) => ({ ...reference, origin: demoReferences.has(reference.id) ? 'demo' : 'atelier' }));
  const trends = () => store.list('trend-scan').reverse().slice(0, 7);
  const previous = (date) => store.get('revision', draftId(date, (current(date)?.revision ?? 0) - 1));

  const findTrend = (id) => store.get('trend-scan', id.split(':')[0])?.signals.find((signal) => signal.id === id);
  const dailyTrend = (date) => store.get('trend-scan', date);

  function bindDailyTrend(date) {
    return store.transaction(() => {
      const plan = store.get('plan', date);
      if (!plan?.use_daily_trend || plan.trend_id || current(date)) return plan;
      const selection = dailyTrend(date)?.signals[0];
      if (!selection) return plan;
      const saved = { ...plan, trend_id: selection.id, version: plan.version + 1 };
      store.put('plan', date, saved);
      return saved;
    });
  }

  function getContext(date, plan = store.get('plan', date)) {
    if (!plan) return { state: 'missing_plan', date };
    const trend = plan.trend_id ? findTrend(plan.trend_id) : null;
    if (plan.trend_id && !trend) return { state: 'missing_trend', date, trend_id: plan.trend_id };
    if (plan.use_daily_trend && !trend) {
      const scan = dailyTrend(date);
      if (!scan?.signals.length) return { state: scan ? 'no_trend' : 'awaiting_trend', date };
    }
    const selectedTrend = trend ?? (plan.use_daily_trend ? dailyTrend(date).signals[0] : null);
    const graphic = plan.graphic_reference_id ? store.get('reference', plan.graphic_reference_id) : null;
    const requiredPhotos = plan.format === 'before-after' ? 2 : 1;
    const missing = [];
    if (!plan.facts.length) missing.push('Подтверждённые факты о теме');
    if (plan.asset_ids.length !== requiredPhotos) {
      missing.push(requiredPhotos === 2 ? 'Два фото в порядке до и после' : 'Одно фото ателье');
    }
    if (missing.length) return { state: 'needs_input', date, missing, trend: selectedTrend };
    const postReferences = references(plan.format).filter((ref) => ref.kind === 'post');
    const atelierReferences = postReferences.filter((ref) => ref.origin === 'atelier');
    return {
      state: 'ready_to_write',
      plan,
      reference_posts: (atelierReferences.length ? atelierReferences : postReferences).slice(-6),
      trend: selectedTrend,
      graphic_reference: graphic,
      cover_layout: graphic?.cover_layout ?? 'classic',
      voice,
    };
  }

  function savePlan(value) {
    const plan = planSchema.parse(value);
    if (new Set(plan.asset_ids).size !== plan.asset_ids.length) throw new Error('В плане повторяется одно и то же фото.');
    if (plan.format !== 'before-after' && plan.asset_ids.length > 1) throw new Error('Для этого формата выберите одно фото.');
    for (const id of plan.asset_ids) {
      const asset = store.getAsset(id);
      if (!asset || (asset.usage !== 'post' && !(demo && asset.usage === 'demo'))) {
        throw new Error('В план можно добавить только фото, разрешённые для постов.');
      }
    }
    if (plan.trend_id && !findTrend(plan.trend_id)) {
      throw new Error('Выберите сохранённый сигнал из списка трендов.');
    }
    if (plan.graphic_reference_id) {
      const graphic = store.get('reference', plan.graphic_reference_id);
      if (graphic?.kind !== 'graphic' || graphic.format !== plan.format) {
        throw new Error('Для обложки выберите графический референс той же рубрики.');
      }
    }
    return store.transaction(() => {
      if (current(plan.date)) throw new Error('На эту дату уже есть пост. Используйте правки черновика.');
      const saved = { ...plan, version: (store.get('plan', plan.date)?.version ?? 0) + 1 };
      store.put('plan', plan.date, saved);
      return saved;
    });
  }

  function addReference(value) {
    const item = referenceSchema.parse(value);
    if (item.kind !== 'graphic' && item.cover_layout) throw new Error('Шаблон назначается графическому референсу.');
    if (item.asset_id && !['reference', 'demo', 'post'].includes(store.getAsset(item.asset_id)?.usage)) {
      throw new Error('Графический референс не найден.');
    }
    const id = randomUUID();
    const reference = { id, ...item };
    store.put('reference', id, reference);
    return reference;
  }

  async function importPhoto(bytes, label, usage) {
    const image = await normalisePhoto(bytes);
    const id = digest(Buffer.concat([Buffer.from(usage + '\0'), image]));
    store.addAsset(id, label, usage, image);
    return { id, label: store.getAsset(id).label, usage };
  }

  async function saveDraft(date, expectedRevision, input, context, promptVersion) {
    context ??= getContext(date, bindDailyTrend(date));
    if (context.state !== 'ready_to_write') return context;
    const { plan } = context;
    const text = textSchema.parse(input);
    const cover = await renderCover(text.headline, plan.format, plan.asset_ids.map(store.getAsset), context.cover_layout);
    const coverId = digest(cover);
    return store.transaction(() => {
      if ((current(date)?.revision ?? 0) !== expectedRevision) throw new Error('Версия изменилась. Откройте свежий черновик.');
      if (store.get('plan', date)?.version !== plan.version) throw new Error('План изменился. Запустите подготовку снова.');
      const revision = expectedRevision + 1;
      const draft = { date, revision, state: 'draft', format: plan.format,
        ...text, cover_id: coverId, cover_layout: context.cover_layout, updated_at: now().toISOString(),
        ...(plan.graphic_reference_id ? { graphic_reference_id: plan.graphic_reference_id } : {}),
        ...(context.trend ? { trend_id: context.trend.id, trend_source_url: context.trend.source_url } : {}),
        ...(promptVersion ? { prompt_version: promptVersion } : {}) };
      store.addAsset(coverId, text.headline, 'cover', cover);
      store.put('revision', draftId(date, revision), draft);
      store.put('draft', date, draft);
      return draft;
    });
  }

  async function runOnce(key, action) {
    const token = randomUUID();
    const timestamp = now().getTime();
    if (!store.claimRun(key, token, timestamp, timestamp + 240000)) return { state: 'pending_or_retry', key };
    try {
      const value = await action();
      store.releaseRun(key, token);
      return value;
    } catch (error) {
      store.deferRun(key, token, now().getTime() + 15 * 60 * 1000);
      throw error;
    }
  }

  async function prepare(date, { scheduled = false } = {}) {
    const existing = current(date);
    if (existing) return existing;
    const context = getContext(date, bindDailyTrend(date));
    if (context.state !== 'ready_to_write') return context;
    return runOnce('draft:' + date, async () => {
      const completed = current(date);
      if (completed) return completed;
      const text = await models.write(context, { scheduled });
      const versionKey = scheduled ? 'scheduledWriting' : 'writing';
      const promptVersion = models.promptVersions?.[versionKey] ?? promptVersions[versionKey];
      return current(date) ?? await saveDraft(date, 0, text, context, promptVersion);
    });
  }

  async function revise(date, revision, instruction) {
    const draft = current(date);
    if (!draft || draft.revision !== revision) throw new Error('Откройте актуальную версию черновика.');
    const context = getContext(date);
    if (context.state !== 'ready_to_write') return context;
    const { headline, vk, telegram } = draft;
    const revised = await models.write({ ...context, current: { headline, vk, telegram }, requested_edit: instruction });
    return saveDraft(date, revision, revised, context, models.promptVersions?.writing ?? promptVersions.writing);
  }

  function approve(date, revision) {
    return store.transaction(() => {
      const draft = current(date);
      if (!draft || draft.revision !== revision) throw new Error('Откройте актуальную версию черновика.');
      const approved = { ...draft, state: 'approved' };
      store.put('draft', date, approved);
      store.put('revision', draftId(date, revision), approved);
      return approved;
    });
  }

  async function scan({ scheduled = false } = {}) {
    const { date } = slot();
    const cached = store.get('trend-scan', date);
    if (cached) return cached;
    return runOnce('trend:' + date, async () => {
      const completed = store.get('trend-scan', date);
      if (completed) return completed;
      const signals = (await models.scan(date, { scheduled })).map((signal, index) => ({ id: date + ':' + (index + 1), ...signal }));
      const versionKey = scheduled ? 'scheduledTrends' : 'trends';
      const result = { date, checked_at: now().toISOString(), signals,
        prompt_version: models.promptVersions?.[versionKey] ?? promptVersions[versionKey] };
      store.put('trend-scan', date, result);
      return result;
    });
  }

  async function tick({ draftAt, trendsAt }) {
    const { date, time } = slot();
    const jobs = [];
    if (time >= trendsAt) jobs.push(...await Promise.allSettled([scan({ scheduled: true })]));
    if (time >= draftAt && store.get('plan', date)) jobs.push(...await Promise.allSettled([prepare(date, { scheduled: true })]));
    return jobs;
  }

  return { slot, references, trends, current, previous, getContext, savePlan, addReference,
    importPhoto, prepare, revise, saveDraft, approve, scan, tick,
    photos: store.listAssets, plans: store.list.bind(null, 'plan') };
}
