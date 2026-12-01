import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.SENTRY_BROWSER_DSN) {
  const envFile = path.join(root, '.env');
  try {
    const line = (await import('node:fs')).readFileSync(envFile, 'utf8')
      .split(/\r?\n/).find((entry) => entry.trim().startsWith('SENTRY_BROWSER_DSN='));
    const value = line?.slice(line.indexOf('=') + 1).trim();
    if (value) process.env.SENTRY_BROWSER_DSN = value.replace(/^(["'])(.*)\1$/, '$2');
  } catch {}
}
const dsn = process.env.SENTRY_BROWSER_DSN;
if (!dsn) throw new Error('Set SENTRY_BROWSER_DSN to the Emberstage browser project DSN.');
const parsed = new URL(dsn);
if (parsed.protocol !== 'https:' || !parsed.pathname.match(/^\/\d+$/)
    || parsed.hostname !== 'o4512528699752448.ingest.de.sentry.io') {
  throw new Error('SENTRY_BROWSER_DSN must be a valid HTTPS Sentry project DSN.');
}

await build({
  absWorkingDir: root,
  entryPoints: ['src/sentry-browser.js'],
  outfile: 'public/sentry-browser.js',
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: ['es2020'],
  minify: true,
  legalComments: 'eof',
  define: { 'process.env.SENTRY_BROWSER_DSN': JSON.stringify(dsn) }
});
