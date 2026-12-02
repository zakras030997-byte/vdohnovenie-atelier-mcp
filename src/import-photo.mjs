import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createAtelier } from './atelier.mjs';
import { maxPhotoBytes } from './artwork.mjs';
import { photoInput } from './mcp-tools.mjs';
import { openStore } from './store.mjs';

async function main() {
  const [path, label, usage] = process.argv.slice(2);
  if (!path || !label || !usage) throw new Error('Укажите путь, подпись и назначение (reference или post).');
  const input = photoInput.parse({ label, usage });
  const file = await stat(path);
  if (!file.isFile() || file.size > maxPhotoBytes) throw new Error('Выберите файл изображения до 10 МБ.');
  const store = openStore(resolve(process.env.ATELIER_DATA_DIR || 'data', 'atelier.sqlite'));
  try {
    const atelier = createAtelier(store, {});
    console.log(JSON.stringify(await atelier.importPhoto(await readFile(path), input.label, input.usage)));
  } finally {
    store.close();
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
