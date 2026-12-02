import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createAtelier } from './atelier.mjs';
import { configuration } from './config.mjs';
import { makeModels } from './editorial.mjs';
import { createMcp } from './mcp-tools.mjs';
import { openStore } from './store.mjs';

const mediaPath = /^\/media\/([a-f0-9]{64})$/;
const maxBody = 96 * 1024;
const TTL = 15 * 60;

export function createMedia(store, publicUrl, secret, now = Date.now) {
  const sign = (id, exp) => createHmac('sha256', secret).update(id + ':' + exp).digest('hex');
  return {
    link(id) {
      if (!store.getAsset(id)) throw new Error('Изображение не найдено.');
      const exp = Math.floor(now() / 1000) + TTL;
      const url = new URL('/media/' + id, publicUrl);
      url.search = new URLSearchParams({ exp: String(exp), sig: sign(id, exp) }).toString();
      return url.href;
    },
    read(id, params) {
      const expiration = params.get('exp') ?? '';
      const signature = params.get('sig') ?? '';
      if (!/^\d{1,12}$/.test(expiration) || !/^[a-f0-9]{64}$/.test(signature)) return null;
      const exp = Number(expiration);
      const time = Math.floor(now() / 1000);
      if (exp <= time || exp > time + TTL) return null;
      if (!timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(id, exp), 'hex'))) return null;
      return store.getAsset(id) ?? null;
    },
  };
}

export function createAuth(oauth, resource, keys = createRemoteJWKSet(oauth.jwks)) {
  return async (header) => {
    const token = /^Bearer ([!-~]+)$/i.exec(header ?? '')?.[1];
    if (!token || token.length > 12000) return { status: 401 };
    let payload;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        issuer: oauth.issuer, audience: resource, requiredClaims: ['sub', 'exp'],
        algorithms: ['RS256', 'ES256'],
      }));
    } catch {
      return { status: 401 };
    }
    const scopes = typeof payload.scope === 'string' ? payload.scope.split(/\s+/) : payload.scp;
    if (!oauth.subjects.includes(payload.sub) || !Array.isArray(scopes) || !scopes.includes(oauth.scope)) {
      return { status: 403 };
    }
    return { status: 200 };
  };
}

const writeJson = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
};

async function readJson(req) {
  const buffers = [];
  let size = 0;
  if (Number(req.headers['content-length']) > maxBody) return { tooLarge: true };
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) return { tooLarge: true };
    buffers.push(chunk);
  }
  try {
    return { body: JSON.parse(Buffer.concat(buffers).toString('utf8')) };
  } catch {
    return { invalid: true };
  }
}

export function createHttpServer({ config, atelier, store, keys, now }) {
  const media = createMedia(store, config.publicUrl, config.downloadSecret || randomBytes(32), now);
  const resource = new URL('/mcp', config.publicUrl).href;
  const metadata = new URL('/.well-known/oauth-protected-resource/mcp', config.publicUrl);
  const auth = config.oauth ? createAuth(config.oauth, resource, keys) : null;

  async function handle(req, res) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    if ((req.headers.origin && req.headers.origin !== config.publicUrl.origin)
        || (config.demo && req.headers.host !== config.publicUrl.host)) {
      return writeJson(res, 403, { error: 'origin_not_allowed' });
    }
    const url = new URL(req.url, config.publicUrl);
    const { pathname, searchParams } = url;
    if (pathname === '/health' && req.method === 'GET') return writeJson(res, 200, { ok: true });
    if (config.oauth && req.method === 'GET' &&
        ['/.well-known/oauth-protected-resource', metadata.pathname].includes(pathname)) {
      return writeJson(res, 200, {
        resource, authorization_servers: [config.oauth.issuer],
        scopes_supported: [config.oauth.scope], bearer_methods_supported: ['header'],
      });
    }
    const assetMatch = req.method === 'GET' && mediaPath.exec(pathname);
    if (assetMatch) {
      const asset = media.read(assetMatch[1], searchParams);
      if (!asset) return writeJson(res, 404, { error: 'image_unavailable' });
      const extension = asset.usage === 'cover' ? 'png' : 'jpg';
      res.writeHead(200, {
        'content-type': extension === 'png' ? 'image/png' : 'image/jpeg',
        'content-length': asset.bytes.length,
        'content-disposition': 'attachment; filename="vdohnovenie.' + extension + '"',
      });
      return res.end(asset.bytes);
    }
    if (pathname !== '/mcp') return writeJson(res, 404, { error: 'not_found' });
    if (auth) {
      const { status } = await auth(req.headers.authorization);
      if (status !== 200) {
        const challenge = 'Bearer resource_metadata="' + metadata.href + '", scope="' + config.oauth.scope + '"';
        return writeJson(res, status, { error: status === 401 ? 'unauthorized' : 'forbidden' },
          { 'www-authenticate': challenge });
      }
    }
    if (req.method !== 'POST') return writeJson(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return writeJson(res, 415, { error: 'expected_json' });
    }
    const { body, tooLarge, invalid } = await readJson(req);
    if (tooLarge) return writeJson(res, 413, { error: 'request_too_large' }, { connection: 'close' });
    if (invalid) return writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });

    const mcp = createMcp(atelier, media, config);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => { void mcp.close().catch(() => {}); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  return createServer({ headersTimeout: 10000, requestTimeout: 20000 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) writeJson(res, 500, { error: 'server_error' });
      else res.destroy();
    });
  });
}

const demoModels = {
  async write({ plan, current, requested_edit }) {
    const headline = current?.headline ?? plan.topic.slice(0, 60);
    const text = plan.facts.join(' ');
    return {
      headline,
      vk: (current?.vk ?? text) + (requested_edit ? '\n\nТестовая правка получена.' : '\n\nДемонстрационный черновик.'),
      telegram: text.slice(0, 500) + '\n\nДемонстрационный черновик.',
    };
  },
  async scan() { return []; },
};

async function main() {
  const config = configuration();
  const store = openStore(config.database);
  const models = config.demo ? demoModels : makeModels(config.models);
  const atelier = createAtelier(store, models, config);

  if (!store.get('reference', 'ref-visual')) {
    const bytes = await readFile(new URL('../example/veil-comparison.jpg', import.meta.url));
    const { id } = await atelier.importPhoto(bytes, 'Демонстрация: две фаты на одном образе', 'reference');
    store.put('reference', 'ref-visual', {
      id: 'ref-visual', kind: 'graphic', format: 'detail', title: 'Сравнение двух вариантов фаты',
      body: 'Иллюстрация для примера оформления. Два сопоставимых кадра показывают отличие одной детали.',
      asset_id: id, cover_layout: 'photo-focus',
    });
  }

  const server = createHttpServer({ config, atelier, store });
  let timer;
  let running;
  function tick() {
    if (running) return;
    running = atelier.tick(config.schedule).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') console.error('Задание не выполнено:', result.reason.message);
      }
    }).catch(() => { console.error('Не удалось проверить расписание.'); })
      .finally(() => { running = undefined; });
  }
  server.listen(config.port, config.host, () => {
    console.log('MCP готов:', new URL('/mcp', config.publicUrl).href);
    if (config.automation) {
      tick();
      timer = setInterval(tick, 60000);
    }
  });
  const stop = () => {
    clearInterval(timer);
    server.close(async () => {
      await running;
      store.close();
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
