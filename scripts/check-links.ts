/**
 * Fails when a built page links to an internal URL that GitHub Pages would
 * not serve directly.
 *
 * - A directory link without a trailing slash (`/posts/foo`) gets a 301 to
 *   `http://…/posts/foo/` behind Cloudflare, then a second 301 back to https.
 *   Two extra round trips on every click.
 * - A link to a path that is not in dist/ is a 404.
 *
 * Run after `pnpm build`. Usage: pnpm check:links
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import siteConfig from '../src/site.config.ts';

const DIST = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');
const SITE = new URL(siteConfig.url);

type Problem = 'redirect' | 'missing';

async function* htmlFiles(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* htmlFiles(path);
    else if (entry.name.endsWith('.html')) yield path;
  }
}

async function kind(path: string): Promise<'file' | 'dir' | null> {
  const info = await stat(path).catch(() => null);
  if (!info) return null;
  return info.isDirectory() ? 'dir' : 'file';
}

/** How GitHub Pages answers a request for `pathname`. */
async function classify(pathname: string): Promise<Problem | null> {
  const target = join(DIST, decodeURIComponent(pathname));
  const found = await kind(target);
  if (found === 'file') return null;
  if (found === 'dir') {
    if (!pathname.endsWith('/')) return 'redirect';
    return (await kind(join(target, 'index.html'))) === 'file' ? null : 'missing';
  }
  return (await kind(`${target}.html`)) === 'file' ? null : 'missing';
}

const problems = new Map<string, { problem: Problem; pages: Set<string> }>();
const cache = new Map<string, Problem | null>();
let checked = 0;

for await (const file of htmlFiles(DIST)) {
  const html = await readFile(file, 'utf8');
  const page = `/${relative(DIST, file)}`;
  for (const match of html.matchAll(/<a\b[^>]*?\shref="([^"]+)"/g)) {
    const url = new URL(match[1].replaceAll('&amp;', '&'), new URL(page, SITE));
    if (url.origin !== SITE.origin) continue;
    checked++;
    const pathname = url.pathname;
    if (!cache.has(pathname)) cache.set(pathname, await classify(pathname));
    const problem = cache.get(pathname);
    if (!problem) continue;
    const entry = problems.get(pathname) ?? { problem, pages: new Set<string>() };
    entry.pages.add(page);
    problems.set(pathname, entry);
  }
}

if (checked === 0) throw new Error(`No internal links found under ${DIST}. Run pnpm build first.`);

if (problems.size > 0) {
  for (const [pathname, { problem, pages }] of problems) {
    const fix = problem === 'redirect' ? `use ${pathname}/` : 'not in dist/';
    const sample = [...pages].slice(0, 3).join(', ');
    console.error(
      `${problem}: ${pathname} (${fix}) — linked from ${pages.size} page(s), e.g. ${sample}`,
    );
  }
  console.error(`\n${problems.size} internal link target(s) would not be served directly.`);
  process.exit(1);
}

console.log(`Checked ${checked} internal links: every target is served without a redirect.`);
