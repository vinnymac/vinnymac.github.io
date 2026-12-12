/**
 * Lab Core Web Vitals for the built site.
 *
 * Builds the site (unless --no-build), serves dist/ the way GitHub Pages does
 * (gzip, `Cache-Control: max-age=600`, directory index, 404.html), runs
 * Lighthouse against each route for each preset, and prints the median of
 * every metric. Raw Lighthouse reports and a summary.json land in --out.
 *
 * Lighthouse is fetched with `pnpm dlx`, so it is not a project dependency.
 * It needs a local Chrome or Chromium; set CHROME_PATH to pick one.
 *
 * Presets:
 *   mobile   Lighthouse default: Moto G Power, slow 4G, 4x CPU slowdown (simulated)
 *   desktop  Lighthouse --preset=desktop: 10 Mbps, 40 ms RTT, no CPU slowdown
 *
 * Chrome follows the OS light/dark setting unless told otherwise, and the two
 * themes have different colors, so --scheme pins prefers-color-scheme. Run
 * both: accessibility (contrast) results differ between them.
 *
 * Lab runs cannot measure INP (it needs real interactions). TBT is the lab
 * proxy. A localhost run also has no CDN latency; TTFB here is server time only.
 *
 * Usage:
 *   pnpm vitals [--no-build] [--runs=3] [--preset=mobile,desktop] [--scheme=light|dark]
 *               [--routes=/,/projects/] [--out=.vitals/<timestamp>]
 *               [--compare=path/to/summary.json]
 */
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createGzip } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const LIGHTHOUSE = 'lighthouse@13.8.0';

const DEFAULT_ROUTES = [
  '/',
  // Long, image-heavy post.
  '/posts/hackintosh-z390i-9900k/',
  // Short post.
  '/posts/blog-performance/',
  // Code-heavy post (largest Shiki output).
  '/posts/ecmascript-6-harmony/',
  '/projects/',
  '/tag/apple/',
];

const PRESETS = ['mobile', 'desktop'] as const;
/** Values of Blink's preferredColorScheme setting. */
const SCHEMES = { dark: 0, light: 1 } as const;
type Preset = (typeof PRESETS)[number];

const AUDITED = ['lcp', 'cls', 'tbt', 'fcp', 'ttfb', 'si', 'bytes'] as const;
type Audited = (typeof AUDITED)[number];
const METRICS = [...AUDITED, 'requests'] as const;
type Metric = (typeof METRICS)[number];

const SCORES = ['performance', 'accessibility', 'best-practices', 'seo'] as const;
type Score = (typeof SCORES)[number];

type RunResult = Record<Metric, number> & Record<Score, number>;
type Summary = Record<string, Partial<Record<Preset, RunResult>>>;

const AUDIT_FOR: Record<Audited, string> = {
  lcp: 'largest-contentful-paint',
  cls: 'cumulative-layout-shift',
  tbt: 'total-blocking-time',
  fcp: 'first-contentful-paint',
  ttfb: 'server-response-time',
  si: 'speed-index',
  bytes: 'total-byte-weight',
};

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff2': 'font/woff2',
};
const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.json', '.xml', '.txt', '.svg', '.ico']);

const { values: args } = parseArgs({
  allowNegative: true,
  options: {
    build: { type: 'boolean', default: true },
    runs: { type: 'string', default: '3' },
    preset: { type: 'string', default: PRESETS.join(',') },
    scheme: { type: 'string', default: 'light' },
    routes: { type: 'string', default: DEFAULT_ROUTES.join(',') },
    out: {
      type: 'string',
      default: join('.vitals', new Date().toISOString().replace(/[:.]/g, '-')),
    },
    compare: { type: 'string' },
  },
});

const runs = Number(args.runs);
if (!Number.isInteger(runs) || runs < 1)
  throw new Error(`--runs must be a positive integer, got ${args.runs}`);
const presets = args.preset.split(',').map(parsePreset);
const scheme = parseScheme(args.scheme);
const routes = args.routes.split(',').map((r) => r.trim());
const outDir = resolve(ROOT, args.out);

function parseScheme(value: string): keyof typeof SCHEMES {
  if (value === 'light' || value === 'dark') return value;
  throw new Error(`Unknown scheme "${value}". Expected light or dark`);
}

function parsePreset(value: string): Preset {
  const preset = PRESETS.find((p) => p === value.trim());
  if (!preset) throw new Error(`Unknown preset "${value}". Expected one of: ${PRESETS.join(', ')}`);
  return preset;
}

// --- static server that mimics GitHub Pages --------------------------------

async function resolveFile(
  urlPath: string,
): Promise<{ file: string; status: number } | { redirect: string }> {
  const pathname = decodeURIComponent(urlPath);
  const candidate = normalize(join(DIST, pathname));
  if (candidate !== DIST && !candidate.startsWith(DIST + sep))
    return { file: join(DIST, '404.html'), status: 404 };
  const info = await stat(candidate).catch(() => null);
  if (info?.isFile()) return { file: candidate, status: 200 };
  if (info?.isDirectory()) {
    if (!pathname.endsWith('/')) return { redirect: `${pathname}/` };
    const index = join(candidate, 'index.html');
    if (await stat(index).catch(() => null)) return { file: index, status: 200 };
  }
  const html = `${candidate}.html`;
  if (await stat(html).catch(() => null)) return { file: html, status: 200 };
  return { file: join(DIST, '404.html'), status: 404 };
}

async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const target = await resolveFile(url.pathname);
  if ('redirect' in target) {
    res.writeHead(301, { Location: target.redirect }).end();
    return;
  }
  const ext = extname(target.file);
  const gzip = COMPRESSIBLE.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
  res.writeHead(target.status, {
    'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control': 'max-age=600',
    ...(gzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
  });
  const stream = createReadStream(target.file);
  (gzip ? stream.pipe(createGzip()) : stream).pipe(res);
}

function startServer(): Promise<Server> {
  const server = createServer((req, res) => {
    serve(req, res).catch((error: unknown) => {
      res.writeHead(500).end(String(error));
    });
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done(server)));
}

// --- Lighthouse report parsing (external data: validate, don't trust) -------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(value: unknown, key: string, where: string): unknown {
  if (!isRecord(value) || !(key in value))
    throw new Error(`Lighthouse report: missing ${where}.${key}`);
  return value[key];
}

function numberAt(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Lighthouse report: ${where} is not a finite number (${String(value)})`);
  }
  return value;
}

function parseReport(json: unknown, label: string): RunResult {
  if (isRecord(json) && isRecord(json.runtimeError)) {
    throw new Error(`Lighthouse failed for ${label}: ${String(json.runtimeError.message)}`);
  }
  const audits = field(json, 'audits', 'report');
  const categories = field(json, 'categories', 'report');
  const audit = (id: string) => field(field(audits, id, 'audits'), 'numericValue', `audits.${id}`);
  const items = field(
    field(field(audits, 'network-requests', 'audits'), 'details', 'network-requests'),
    'items',
    'details',
  );
  if (!Array.isArray(items))
    throw new Error('Lighthouse report: network-requests items is not an array');

  return buildResult((key) => {
    if (key === 'requests') return items.length;
    if (isScore(key))
      return numberAt(field(field(categories, key, 'categories'), 'score', key), key) * 100;
    return numberAt(audit(AUDIT_FOR[key]), AUDIT_FOR[key]);
  });
}

function isScore(key: Metric | Score): key is Score {
  return SCORES.some((s) => s === key);
}

function buildResult(get: (key: Metric | Score) => number): RunResult {
  return {
    lcp: get('lcp'),
    cls: get('cls'),
    tbt: get('tbt'),
    fcp: get('fcp'),
    ttfb: get('ttfb'),
    si: get('si'),
    bytes: get('bytes'),
    requests: get('requests'),
    performance: get('performance'),
    accessibility: get('accessibility'),
    'best-practices': get('best-practices'),
    seo: get('seo'),
  };
}

// --- running ----------------------------------------------------------------

// Async on purpose: the static server lives in this process, so a blocking
// spawnSync would stall every request Lighthouse makes.
function run(command: string, commandArgs: string[], label: string): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(command, commandArgs, {
      cwd: ROOT,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.on('error', fail);
    child.on('exit', (code, signal) => {
      if (code === 0) done();
      else fail(new Error(`${label} failed (exit ${String(code)}, signal ${String(signal)})`));
    });
  });
}

function lighthouse(url: string, preset: Preset, outputPath: string): Promise<void> {
  return run(
    'pnpm',
    [
      'dlx',
      LIGHTHOUSE,
      url,
      '--output=json',
      `--output-path=${outputPath}`,
      '--quiet',
      '--only-categories=performance,accessibility,best-practices,seo',
      `--chrome-flags=--headless=new --no-first-run --disable-extensions --blink-settings=preferredColorScheme=${SCHEMES[scheme]}`,
      ...(preset === 'desktop' ? ['--preset=desktop'] : []),
    ],
    `Lighthouse ${preset} ${url}`,
  );
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function slug(route: string): string {
  return route.replace(/^\/|\/$/g, '').replace(/\//g, '_') || 'home';
}

// --- output -----------------------------------------------------------------

const ms = (v: number) => `${Math.round(v)} ms`;
const FORMAT: Record<Metric | Score, (v: number) => string> = {
  lcp: ms,
  fcp: ms,
  tbt: ms,
  ttfb: ms,
  si: ms,
  cls: (v) => v.toFixed(3),
  bytes: (v) => `${(v / 1024).toFixed(1)} KiB`,
  requests: (v) => String(v),
  performance: (v) => String(Math.round(v)),
  accessibility: (v) => String(Math.round(v)),
  'best-practices': (v) => String(Math.round(v)),
  seo: (v) => String(Math.round(v)),
};
const COLUMNS = [
  'lcp',
  'cls',
  'tbt',
  'fcp',
  'ttfb',
  'si',
  'bytes',
  'requests',
  'performance',
  'accessibility',
  'best-practices',
  'seo',
] as const;
const HEADERS: Record<(typeof COLUMNS)[number], string> = {
  lcp: 'LCP',
  cls: 'CLS',
  tbt: 'TBT',
  fcp: 'FCP',
  ttfb: 'TTFB',
  si: 'SI',
  bytes: 'Transfer',
  requests: 'Reqs',
  performance: 'Perf',
  accessibility: 'A11y',
  'best-practices': 'BP',
  seo: 'SEO',
};

function cell(key: (typeof COLUMNS)[number], value: number, before: number | undefined): string {
  const text = FORMAT[key](value);
  if (before === undefined || before === value) return text;
  const delta = value - before;
  const sign = delta > 0 ? '+' : '−';
  return `${text} (${sign}${FORMAT[key](Math.abs(delta))})`;
}

function printTable(summary: Summary, baseline: Summary | undefined): void {
  for (const preset of presets) {
    console.log(`\n### ${preset}, ${scheme} theme (median of ${runs})\n`);
    console.log(`| Route | ${COLUMNS.map((c) => HEADERS[c]).join(' | ')} |`);
    console.log(`| --- | ${COLUMNS.map(() => '---:').join(' | ')} |`);
    for (const route of routes) {
      const row = summary[route]?.[preset];
      if (!row) throw new Error(`No result for ${preset} ${route}`);
      const base = baseline?.[route]?.[preset];
      console.log(`| ${route} | ${COLUMNS.map((c) => cell(c, row[c], base?.[c])).join(' | ')} |`);
    }
  }
}

async function readSummary(path: string): Promise<Summary> {
  const json: unknown = JSON.parse(await readFile(resolve(ROOT, path), 'utf8'));
  if (!isRecord(json)) throw new Error(`${path} is not a vitals summary`);
  const summary: Summary = {};
  for (const [route, byPreset] of Object.entries(json)) {
    if (!isRecord(byPreset)) throw new Error(`${path}: ${route} is not an object`);
    const parsed: Partial<Record<Preset, RunResult>> = {};
    for (const preset of PRESETS) {
      const row = byPreset[preset];
      if (row === undefined) continue;
      if (!isRecord(row)) throw new Error(`${path}: ${route}.${preset} is not an object`);
      parsed[preset] = buildResult((key) => numberAt(row[key], `${route}.${preset}.${key}`));
    }
    summary[route] = parsed;
  }
  return summary;
}

// --- main -------------------------------------------------------------------

const baseline = args.compare ? await readSummary(args.compare) : undefined;
if (args.build) await run('pnpm', ['build'], 'pnpm build');

const server = await startServer();
const address = server.address();
if (address === null || typeof address === 'string')
  throw new Error(`Unexpected server address: ${String(address)}`);
const origin = `http://127.0.0.1:${address.port}`;

try {
  for (const route of routes) {
    const response = await fetch(origin + route);
    if (response.status !== 200)
      throw new Error(`${route} returned HTTP ${response.status}; fix --routes`);
  }

  const summary: Summary = {};
  for (const preset of presets) {
    const dir = join(outDir, preset);
    await mkdir(dir, { recursive: true });
    for (const route of routes) {
      const results: RunResult[] = [];
      for (let i = 1; i <= runs; i++) {
        const outputPath = join(dir, `${slug(route)}-${i}.json`);
        console.log(`[vitals] ${preset} ${route} run ${i}/${runs}`);
        await lighthouse(origin + route, preset, outputPath);
        results.push(
          parseReport(JSON.parse(await readFile(outputPath, 'utf8')), `${preset} ${route}`),
        );
      }
      summary[route] = {
        ...summary[route],
        [preset]: buildResult((key) => median(results.map((r) => r[key]))),
      };
    }
  }

  await writeFile(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  printTable(summary, baseline);
  console.log(`\nRaw reports and summary.json: ${outDir}`);
} finally {
  server.close();
}
