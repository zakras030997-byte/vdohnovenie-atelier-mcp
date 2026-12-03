import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

async function main() {
  const kit = process.argv[2] === '--kit';
  const endpoint = new URL(process.argv[kit ? 3 : 2]);
  if (endpoint.protocol !== 'https:' || endpoint.pathname !== '/mcp' || endpoint.username ||
      endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Для пакета укажите HTTPS-адрес сервера с путём /mcp.');
  }
  const [server, plugin] = await Promise.all(['package.json', 'plugin/plugin.json'].map(async (path) =>
    JSON.parse(await readFile(join(root, path), 'utf8'))));
  if (plugin.version !== server.version) throw new Error('Версии сервера и манифеста должны совпадать.');
  const sample = endpoint.hostname === 'example.com' || endpoint.hostname.endsWith('.example.com');
  const output = kit ? join(root, 'dist', 'vdohnovenie-' + plugin.version + (sample ? '-example' : '')) : join(root, 'dist');
  await mkdir(output, { recursive: true });
  const staging = await mkdtemp(join(output, '.plugin-'));
  const filename = 'vdohnovenie-plugin.zip';
  try {
    await cp(join(root, 'plugin'), staging, { recursive: true });
    await cp(join(root, 'LICENSE'), join(staging, 'LICENSE'));
    const mcp = {
      $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      mcpServers: {
        atelier: {
          type: 'streamable-http', url: endpoint.href,
          extensions: { 'com.openai': { auth: { type: 'oauth' } } },
        },
      },
    };
    await writeFile(join(staging, 'mcp.json'), JSON.stringify(mcp, null, 2) + '\n');
    const zip = spawnSync('zip', ['-q', '-X', '-r', filename, 'plugin.json', 'mcp.json', 'skills', 'LICENSE'],
      { cwd: staging, stdio: 'inherit' });
    if (zip.error || zip.status !== 0) throw zip.error ?? new Error('Не удалось создать ZIP.');
    await rename(join(staging, filename), join(output, filename));
    if (kit) {
      await cp(join(root, 'plugin/skills/atelier-start/SKILL.md'), join(output, 'SKILL.md'));
      await cp(join(root, 'automation/chatgpt-task-prompt.md'), join(output, 'PROMPT.md'));
    }
    console.log(kit ? output : join(output, filename));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
