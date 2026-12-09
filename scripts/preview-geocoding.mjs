import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {assets, build} from '../build.mjs';

const port = 38168;
const keyPath = process.argv[2];
const key = keyPath ? (await readFile(keyPath, 'utf8')).trim() : '';
if (keyPath && !/^[a-zA-Z0-9_-]{16,128}$/.test(key)) throw Error('Файл должен содержать один браузерный ключ Geoapify.');
await build();

const contentTypes = {html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml'};
createServer(async (request, response) => {
  try {
    const asset = new URL(request.url, `http://127.0.0.1:${port}`).pathname.slice(1) || 'index.html';
    if (!assets.includes(asset)) return response.writeHead(404).end();
    let bytes = await readFile(new URL('../dist/' + asset, import.meta.url));
    if (asset === 'index.html' && key) {
      bytes = bytes.toString().replace('name="vv-geoapify-key" content=""', `name="vv-geoapify-key" content="${key}"`);
    }
    response.writeHead(200, {
      'Content-Type': (contentTypes[asset.split('.').at(-1)] ?? 'text/plain') + '; charset=utf-8',
      'Cache-Control': 'no-store',
    }).end(bytes);
  } catch {
    response.writeHead(500).end();
  }
}).listen(port, '127.0.0.1', () => {
  console.log(`Предпросмотр http://127.0.0.1:${port}/ · ${key ? 'Geoapify включён' : 'доступен ручной выбор места'}`);
});
