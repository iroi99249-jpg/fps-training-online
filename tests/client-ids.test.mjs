import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('every DOM id referenced by client JS exists in index.html', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  for (const file of ['main.js', 'menu.js', 'editor.js', 'net.js', 'remote.js']) {
    const src = readFileSync(new URL(`../public/js/${file}`, import.meta.url), 'utf8');
    const refs = new Set([
      ...[...src.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]),
      ...[...src.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]),
    ]);
    for (const ref of refs) assert.ok(ids.has(ref), `${file} references missing #${ref}`);
  }
});
