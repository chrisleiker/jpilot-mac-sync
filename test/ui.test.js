// The settings page is one HTML file with its script inline; a merge once dropped an element the
// script needs, which broke the whole Status tab. This checks the page without a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const page = fs.readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
const [html, script] = [page.split('<script>')[0], page.split('<script>')[1].split('</script>')[0]];

test('every element the script looks up by id exists in the page', () => {
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  // Elements the script creates itself are listed here.
  const dynamic = new Set(['update-msg']);
  const used = [...script.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]);
  const missing = [...new Set(used)].filter((id) => !ids.has(id) && !dynamic.has(id));
  assert.deepEqual(missing, []);
});

test('every tab button has a section, and the script parses', () => {
  for (const [, tab] of html.matchAll(/data-tab="([^"]+)"/g)) assert.ok(html.includes(`id="tab-${tab}"`), `tab ${tab}`);
  assert.doesNotThrow(() => new Function(script));
});

test('no merge conflict markers are left in the shipped source', () => {
  // The shipped source: src/ and the config template.
  const root = new URL('../', import.meta.url);
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(new URL(dir, root), { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${dir}${e.name}/`);
      else if (/\.(js|html|json)$/.test(e.name)) files.push(`${dir}${e.name}`);
    }
  };
  walk('src/');
  for (const f of fs.readdirSync(root).filter((n) => /^config.*\.json$/.test(n))) files.push(f);
  assert.ok(files.length > 20, 'found the source files');
  for (const f of files) assert.doesNotMatch(fs.readFileSync(new URL(f, root), 'utf8'), /^(<<<<<<<|>>>>>>>) /m, f);
});
