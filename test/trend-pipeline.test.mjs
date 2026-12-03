import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { createAtelier } from '../src/atelier.mjs';
import { openStore } from '../src/store.mjs';
import { makeModels } from '../src/editorial.mjs';
import { promptVersions } from '../src/prompts.mjs';

const day = '2026-12-02';
const trend = {
  title: 'Съёмные аксессуары', observation: 'В примере платье дополнено съёмной деталью.',
  idea: 'Показать два варианта с одним платьем.', source_url: 'https://brides.com/accessories', published_date: day,
};
const text = { headline: 'Два варианта для примерки', vk: 'Показываю варианты одной работы.', telegram: 'Два варианта для примерки.' };
function fixture(t, models) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  let now = new Date(day + 'T06:10:00Z');
  return { store, atelier: createAtelier(store, models, { now: () => now }), setTime: (date) => { now = new Date(date); } };
}
async function photograph(atelier) {
  const bytes = await sharp({ create: { width: 900, height: 1100, channels: 3, background: '#ded3c6' } }).jpeg().toBuffer();
  return { bytes, post: await atelier.importPhoto(bytes, 'Демонстрационное фото платья', 'post') };
}
const plan = (asset_ids, extra = {}) => ({ date: day, topic: 'Детали свадебного платья',
  format: 'detail', facts: ['Два способа примерить одну деталь.'], asset_ids, ...extra });
const schedule = { draftAt: '09:00', trendsAt: '08:30' };

test('trend-dependent schedule waits for a successful scan and creates one versioned draft', async (t) => {
  let finishScan;
  const gate = new Promise((resolve) => { finishScan = resolve; });
  let calls = 0;
  let received;
  const { atelier } = fixture(t, {
    async scan(_date, { scheduled }) { assert.equal(scheduled, true); return gate; },
    async write(context, { scheduled }) { assert.equal(scheduled, true); calls++; received = context; return text; },
  });
  const { post } = await photograph(atelier);
  atelier.savePlan(plan([post.id], { use_daily_trend: true }));
  const confirmed = atelier.addReference({
    kind: 'post', format: 'detail', title: 'Подача мастерской', body: 'На фото крупным планом показываю швы и отделку.',
  });
  const first = atelier.tick(schedule);
  await atelier.tick(schedule);
  assert.equal(calls, 0);
  assert.equal(atelier.getContext(day).state, 'awaiting_trend');
  finishScan([trend]);
  await first;
  assert.equal(calls, 1);
  assert.equal(received.trend.source_url, trend.source_url);
  assert.deepEqual(received.reference_posts.map(({ id }) => id), [confirmed.id]);
  assert.equal(atelier.current(day).trend_id, day + ':1');
  assert.equal(atelier.current(day).prompt_version, promptVersions.scheduledWriting);
  assert.equal(atelier.trends()[0].prompt_version, promptVersions.scheduledTrends);
});

test('older planned references resolve after they leave the recent trend list', async (t) => {
  const { store, atelier } = fixture(t, { async scan() { return [trend]; } });
  const { post } = await photograph(atelier);
  const selection = (await atelier.scan()).signals[0];
  atelier.savePlan(plan([post.id], { trend_id: selection.id }));
  for (let i = 3; i <= 9; i++) {
    const date = '2026-12-0' + i;
    store.put('trend-scan', date, { date, signals: [{ ...trend, id: date + ':1' }] });
  }
  assert.equal(atelier.trends().some((run) => run.date === day), false);
  assert.equal(atelier.getContext(day).trend.source_url, trend.source_url);
});

test('daily trend is saved as an idea when the plan has no facts or photos', async (t) => {
  const { atelier } = fixture(t, { async scan() { return [trend]; },
    async write() { assert.fail('Генерация без подтверждённых материалов'); } });
  atelier.savePlan(plan([], { facts: [], use_daily_trend: true }));
  await atelier.tick(schedule);
  const context = atelier.getContext(day);
  assert.equal(context.state, 'needs_input');
  assert.equal(context.trend.id, day + ':1');
  assert.equal(atelier.plans()[0].trend_id, day + ':1');
  assert.equal(atelier.current(day), null);
});

test('a selected graphic reference changes the cover layout without using its image as post material', async (t) => {
  const { atelier } = fixture(t, {});
  const { post, bytes } = await photograph(atelier);
  const referenceImage = await atelier.importPhoto(bytes, 'Композиция', 'reference');
  const ref = atelier.addReference({ kind: 'graphic', format: 'detail', title: 'Фото крупным планом',
    body: 'Больше пространства для кадра.', asset_id: referenceImage.id, cover_layout: 'photo-focus' });
  assert.throws(() => atelier.savePlan(plan([referenceImage.id], { graphic_reference_id: ref.id })));
  const classic = '2026-12-03';
  atelier.savePlan(plan([post.id], { graphic_reference_id: ref.id }));
  atelier.savePlan(plan([post.id], { date: classic }));
  const focused = await atelier.saveDraft(day, 0, text);
  const standard = await atelier.saveDraft(classic, 0, text);
  assert.equal(focused.cover_layout, 'photo-focus');
  assert.equal(standard.cover_layout, 'classic');
  assert.notEqual(focused.cover_id, standard.cover_id);
});

test('a failed search never creates a trend-dependent post, and the next eligible attempt recovers', async (t) => {
  let searches = 0;
  let writes = 0;
  const { atelier, setTime } = fixture(t, {
    async scan() {
      if (++searches === 1) throw new Error('Временная недоступность поиска.');
      return [trend];
    },
    async write() { writes++; return text; },
  });
  const { post } = await photograph(atelier);
  atelier.savePlan(plan([post.id], { use_daily_trend: true }));
  assert.equal((await atelier.tick(schedule))[0].status, 'rejected');
  assert.equal(atelier.getContext(day).state, 'awaiting_trend');
  await atelier.tick(schedule);
  assert.equal(searches, 1);
  assert.equal(writes, 0);
  setTime(day + 'T06:26:00Z');
  await atelier.tick(schedule);
  assert.equal(searches, 2);
  assert.equal(writes, 1);
  assert.equal(atelier.current(day).trend_source_url, trend.source_url);
});

test('empty scans are cached and surface an explicit no_trend result', async (t) => {
  let scans = 0;
  const { atelier } = fixture(t, {
    async scan() { scans++; return []; },
    async write() { assert.fail('Генерация без выбранного тренда'); },
  });
  const { post } = await photograph(atelier);
  atelier.savePlan(plan([post.id], { use_daily_trend: true }));
  await atelier.tick(schedule);
  await atelier.tick(schedule);
  assert.equal(scans, 1);
  assert.equal(atelier.getContext(day).state, 'no_trend');
  assert.equal(atelier.current(day), null);
});

test('Responses API receives the timer instructions only for scheduled calls', async () => {
  const calls = [];
  const models = makeModels({
    apiKey: 'fixture-only', writingModel: 'stub-writer', trendModel: 'stub-search', domains: ['brides.com'],
    async fetcher(_url, options) {
      const body = JSON.parse(options.body);
      calls.push(body);
      const answer = body.model === 'stub-writer' ? text : { signals: [trend] };
      return Response.json({ status: 'completed', output: [
        { type: 'web_search_call', action: { sources: [{ url: trend.source_url }] } },
        { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answer) }] },
      ] });
    },
  });
  assert.deepEqual(await models.scan(day, { scheduled: true }), [trend]);
  await models.write({ plan: { topic: 'Примерка' } }, { scheduled: true });
  await models.write({ plan: { topic: 'Примерка' } });
  assert.match(calls[0].instructions, /Текущий этап: исследование/);
  assert.match(calls[1].instructions, /Текущий этап: подготовка черновика/);
  assert.doesNotMatch(calls[2].instructions, /Режим планового запуска/);
  assert.notEqual(promptVersions.writing, promptVersions.scheduledWriting);
});
