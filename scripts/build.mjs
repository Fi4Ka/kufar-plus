// Kufar+ build: src/ -> dist/<target>. Pure Node ESM, no dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'src');
const SKIP = new Set(['manifest.base.json']);
const ALL = ['chrome', 'firefox'];

const arg = process.argv.find(a => a.startsWith('--target='));
const targets = arg ? [arg.slice('--target='.length)] : ALL;
for (const t of targets) if (!ALL.includes(t)) { console.error(`Unknown target: ${t}`); process.exit(1); }

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (from === src && SKIP.has(e.name)) continue;
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b); else fs.copyFileSync(a, b);
  }
}

function manifestFor(target) {
  const m = JSON.parse(fs.readFileSync(path.join(src, 'manifest.base.json'), 'utf8'));
  if (target === 'chrome') {
    m.background = { service_worker: 'background.js' };
  } else {
    m.background = { scripts: ['snapshots_db.js', 'background.js'] };
    m.browser_specific_settings = { gecko: { id: 'kufar-plus@example.org', strict_min_version: '128.0' } };
  }
  return JSON.stringify(m, null, 2) + '\n';
}

const CHROME_SW_IMPORT = "importScripts('snapshots_db.js');";

for (const target of targets) {
  const out = path.join(root, 'dist', target);
  fs.rmSync(out, { recursive: true, force: true });
  copyDir(src, out);
  fs.writeFileSync(path.join(out, 'manifest.json'), manifestFor(target));
  if (target === 'chrome') {
    const bgPath = path.join(out, 'background.js');
    const bgCode = fs.readFileSync(bgPath, 'utf8');
    if (!bgCode.startsWith(CHROME_SW_IMPORT)) {
      fs.writeFileSync(bgPath, `${CHROME_SW_IMPORT}\n${bgCode}`);
    }
  }
  console.log(`built dist/${target}`);
}
