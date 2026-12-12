import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { parse } from 'parse5';

const pages = globSync('dist/**/*.html');
assert(pages.includes('dist/index.html'), 'Run pnpm build before checking images');
let count = 0;

function* elements(node) {
  if (node.tagName) yield node;
  for (const child of node.childNodes ?? []) yield* elements(child);
  if (node.content) yield* elements(node.content);
}

function checkFile(url, page) {
  if (url.startsWith('/')) assert(existsSync('dist' + url), `${page}: missing ${url}`);
}

for (const page of pages) {
  const document = parse(readFileSync(page, 'utf8'));
  let priorities = 0;
  for (const node of elements(document)) {
    if (node.tagName !== 'img' && node.tagName !== 'source') continue;
    const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
    if (attrs.srcset) {
      assert(attrs.sizes, `${page}: missing sizes for ${attrs.srcset}`);
      for (const candidate of attrs.srcset.split(','))
        checkFile(candidate.trim().split(/\s+/)[0], page);
    }
    if (node.tagName !== 'img') continue;
    count++;
    const label = `${page}: ${attrs.src ?? attrs.class}`;
    for (const name of ['width', 'height']) {
      assert(/^[1-9]\d*$/.test(attrs[name]), `${label} needs a positive ${name}`);
    }
    assert('alt' in attrs, `${label} needs alt text`);
    if (attrs.src) checkFile(attrs.src, page);
    if (attrs.fetchpriority === 'high') {
      assert.equal(attrs.loading, 'eager', `${label} should load eagerly`);
      priorities++;
    }
    if (attrs.loading === 'lazy') assert.equal(attrs.decoding, 'async', label);
  }
  assert(priorities <= 1, `${page}: multiple high-priority images`);
}

console.log(`Checked ${count} images across ${pages.length} HTML files.`);
