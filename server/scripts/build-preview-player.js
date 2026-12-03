import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const library = path.join(server, 'node_modules/hls.js');
const pkg = JSON.parse(fs.readFileSync(path.join(library, 'package.json'), 'utf8'));
if (pkg.version !== '1.7.4') throw new Error('PREVIEW_PLAYER_VERSION_MISMATCH');
fs.copyFileSync(path.join(library, 'dist/hls.light.min.js'), path.join(server, 'public/hls.light.min.js'));
fs.copyFileSync(path.join(library, 'LICENSE'), path.join(server, 'public/hls-LICENSE.txt'));
console.log('Pinned HLS light player and Apache license copied.');
