import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import sharp from 'sharp';
import { createAtelier } from '../src/atelier.mjs';
import { extractSignals } from '../src/editorial.mjs';
import { fetchPhoto } from '../src/mcp-tools.mjs';
import { createHttpServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

const day = '2026-12-02';
const post = { headline: 'Как я исправила посадку платья', vk: 'Показываю результат подгонки лифа.', telegram: 'Подогнала лиф. Смотрите два кадра.' };
const signal = { title: 'Съёмные детали', observation: 'В свежем материале видны съёмные детали.', idea: 'Показать съёмную деталь на своей примерке.', source_url: 'https://brides.com/accessories', published_date: day };
const photo = (color) => sharp({ create: { width: 900, height: 1100, channels: 3, background: color } }).jpeg().toBuffer();

test('MCP: photos, plan, one scheduled post, revision, approval and protected cover', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'atelier-e2e-'));
  const filename = join(temp, 'db.sqlite');
  const store = openStore(filename);
  let server;
  let client;
  t.after(async () => {
    await client?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    store.close();
    await rm(temp, { recursive: true, force: true });
  });

  let generations = 0;
  let scans = 0;
  let instant = new Date('2026-12-02T06:00:00Z');
  const atelier = createAtelier(store, {
    async write() { generations++; return post; },
    async scan() { scans++; return [signal]; },
  }, { now: () => instant });
  const first = await atelier.importPhoto(await photo('#d9b7a2'), 'До', 'post');
  const second = await atelier.importPhoto(await photo('#ebe9e5'), 'После', 'post');
  const ref = await atelier.importPhoto(await photo('#e2d5ee'), 'Пример графики', 'reference');

  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(publicKey), kid: 'test-signing-key', alg: 'ES256' };
  const oauth = { issuer: 'https://identity.example.test/', subjects: ['atelier-owner'], scope: 'atelier' };
  const publicUrl = new URL('http://127.0.0.1');
  server = createHttpServer({ config: { publicUrl, oauth, uploadOrigins: ['https://files.example.test'], models: { domains: ['brides.com'] },
    downloadSecret: 'test-only-download-secret-at-least-32-bytes' }, atelier, store,
    keys: createLocalJWKSet({ keys: [jwk] }), now: () => instant.getTime() });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  publicUrl.port = String(server.address().port);
  const local = new URL('/mcp', publicUrl);
  const resource = 'http://127.0.0.1/mcp';
  const jwt = (subject, scope, audience = resource) => new SignJWT({ scope })
    .setProtectedHeader({ alg: 'ES256', kid: jwk.kid }).setIssuer(oauth.issuer).setAudience(audience)
    .setSubject(subject).setExpirationTime('5m').sign(privateKey);

  const unauthorized = await fetch(local, { method: 'POST' });
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
  const metadata = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', local)).then((r) => r.json());
  assert.equal(metadata.resource, resource);
  for (const [subject, scope, audience, status] of [
    ['other-user', 'atelier', resource, 403],
    ['atelier-owner', 'different-scope', resource, 403],
    ['atelier-owner', 'atelier', 'https://wrong.example.test/mcp', 401],
  ]) {
    const response = await fetch(local, { method: 'POST', headers: { authorization: 'Bearer ' + await jwt(subject, scope, audience) } });
    assert.equal(response.status, status);
    await response.body.cancel();
  }

  client = new Client({ name: 'atelier-test', version: '0.1.0' });
  const headers = { authorization: 'Bearer ' + await jwt('atelier-owner', 'atelier') };
  await client.connect(new StreamableHTTPClientTransport(local, { requestInit: { headers } }));
  assert.match(client.getInstructions(), /get_atelier_guide/);
  const tools = (await client.listTools()).tools;
  const upload = tools.find(({ name }) => name === 'upload_photo');
  assert.deepEqual(upload._meta.securitySchemes, [{ type: 'oauth2', scopes: ['atelier'] }]);
  assert.deepEqual(upload._meta['openai/fileParams'], ['file']);
  assert.deepEqual(upload.inputSchema.properties.file.required, ['download_url', 'file_id']);
  const invoke = (name, args = {}) => client.callTool({ name, arguments: args });
  const call = async (name, args) => {
    const result = await invoke(name, args);
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  };

  assert.equal((await call('list_photos')).photos.length, 3);
  assert.equal((await call('list_references')).references.length, 4);
  const guide = await call('get_atelier_guide');
  assert.equal(guide.references.demo, 4);
  assert.equal(guide.references.atelier, 0);
  assert.equal(guide.references.tool, 'list_references');
  assert.deepEqual(guide.trends.domains, ['brides.com']);
  assert.equal(guide.capabilities.chat_upload, true);
  assert.equal(guide.trends.live_scan, false);
  assert.equal(guide.capabilities.scheduled_run, false);
  await call('save_reference', { kind: 'post', format: 'before-after', title: 'Подача мастера',
    body: 'Сначала показываю фото, затем рассказываю про работу.' });
  assert.equal((await call('get_atelier_guide')).references.atelier, 1);
  await call('save_reference', { kind: 'graphic', format: 'detail', title: 'Оформление',
    body: 'Светлый спокойный фон для обложки.', asset_id: ref.id });
  const entry = { date: day, topic: 'Подгонка лифа', format: 'before-after',
    facts: ['Подогнали лиф по фигуре.'], asset_ids: [first.id, second.id] };
  assert.equal((await invoke('save_plan_item', { ...entry, asset_ids: [first.id, ref.id] })).isError, true);
  await call('save_plan_item', { ...entry, asset_ids: [] });
  assert.equal((await call('get_editorial_context', { date: day })).state, 'needs_input');
  await call('save_plan_item', { ...entry, use_daily_trend: true });
  assert.equal((await call('get_editorial_context', { date: day })).state, 'awaiting_trend');
  await Promise.all([
    atelier.tick({ draftAt: '09:00', trendsAt: '08:30' }),
    atelier.tick({ draftAt: '09:00', trendsAt: '08:30' }),
  ]);
  assert.equal(generations, 1);
  assert.equal(scans, 1);
  assert.equal((await call('list_trends')).scans[0].signals[0].source_url, signal.source_url);

  const { draft } = await call('get_draft', { date: day });
  assert.equal(draft.vk, post.vk);
  assert.equal(draft.revision, 1);
  assert.equal(draft.trend_source_url, signal.source_url);
  assert.match(draft.prompt_version, /^[a-f0-9]{12}$/);
  const cover = await fetch(draft.cover_download_url);
  assert.equal(cover.headers.get('content-type'), 'image/png');
  const metadataImage = await sharp(Buffer.from(await cover.arrayBuffer())).metadata();
  assert.equal(metadataImage.width, 1200);
  assert.equal(metadataImage.height, 1500);
  assert.equal((await fetch(new URL(new URL(draft.cover_download_url).pathname, local))).status, 404);
  const tampered = new URL(draft.cover_download_url);
  tampered.searchParams.set('sig', 'a'.repeat(64));
  assert.equal((await fetch(tampered)).status, 404);

  const revised = await call('save_draft', { date: day, expected_revision: 1, text: {
    ...post, vk: 'Показываю, как платье выглядит после примерки.',
  } });
  assert.equal(revised.revision, 2);
  assert.equal((await invoke('save_draft', { date: day, expected_revision: 1, text: post })).isError, true);
  assert.equal((await call('get_draft', { date: day })).previous.revision, 1);
  assert.equal((await call('approve_draft', { date: day, revision: 2 })).state, 'approved');
  assert.equal((await call('list_plan')).items[0].state, 'approved');
  instant = new Date('2026-12-02T06:15:00Z');
  assert.equal((await fetch(draft.cover_download_url)).status, 404);
  const reopened = openStore(filename);
  try { assert.equal(reopened.get('draft', day).state, 'approved'); } finally { reopened.close(); }
});

test('scans retain only fresh signals matched to consulted sources', () => {
  const response = { output: [{ type: 'web_search_call', action: { sources: [
    { url: 'https://brides.com/accessories?ref=example' }, { url: 'https://brides.com/archive' },
  ] } }] };
  const data = { signals: [signal, { ...signal, source_url: signal.source_url + '#example' },
    { ...signal, source_url: 'https://brides.com/archive', published_date: '2025-01-03' },
    { ...signal, source_url: 'https://brides.com/not-consulted' }] };
  assert.deepEqual(extractSignals(response, data, ['brides.com'], day), [signal]);
});

test('attachments require the configured HTTPS origin and enforce the transfer limit', async () => {
  const origins = ['https://files.example.test'];
  await assert.rejects(() => fetchPhoto('https://files.example.test.evil.test/example', origins, () => {
    throw new Error('Request should never be made.');
  }), /списке разрешённых/);
  await assert.rejects(() => fetchPhoto('https://files.example.test/example', origins,
    async () => new Response(new Uint8Array(10 * 1024 * 1024 + 1))), /до 10 МБ/);
  const bytes = await fetchPhoto('https://files.example.test/example', origins, async (_url, init) => {
    assert.equal(init.redirect, 'error');
    return new Response('пример');
  });
  assert.equal(bytes.toString(), 'пример');
});
