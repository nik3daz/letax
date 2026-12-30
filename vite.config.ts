import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { copyVendorAssets, stripCdnUrls } from './scripts/copy-vendor-assets.mjs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

const LOCAL_CORPUS_ROOT = resolve(process.cwd(), 'examples/2025/stress-corpus');

type LocalCorpusCategory = 'real' | 'synthetic' | 'blank';

const SYNTHETIC_CORPUS_NAMES = new Set([
  'us_schwab_1099b_sample.pdf',
  'us_morgan_stanley_1099b_sample.pdf',
  'us_ibkr_1099b_sample.pdf',
]);

function classifyLocalCorpusFile(name: string, fullPath: string): LocalCorpusCategory {
  if (/_official\.[a-z0-9]+$/i.test(name) || /_blank/i.test(name)) {
    return 'blank';
  }
  if (
    SYNTHETIC_CORPUS_NAMES.has(name) ||
    /(_acroform|_flattened|_synthetic)/i.test(name)
  ) {
    return 'synthetic';
  }
  if (extname(name).toLowerCase() === '.pdf') {
    try {
      const buf = readFileSync(fullPath);
      // Detect pdf-lib generated fixtures (UTF-8 or UTF-16BE Info dictionary markers)
      if (
        buf.includes(Buffer.from('pdf-lib')) ||
        buf.includes(Buffer.from('p\0d\0f\0-\0l\0i\0b', 'latin1'))
      ) {
        return 'synthetic';
      }
    } catch {
      // Fall through to real
    }
  }
  return 'real';
}

function listLocalCorpusFiles(): Array<{ name: string; size: number; category: LocalCorpusCategory }> {
  if (!existsSync(LOCAL_CORPUS_ROOT)) return [];
  const out: Array<{ name: string; size: number; category: LocalCorpusCategory }> = [];
  const allowed = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.xlsx']);
  for (const entry of readdirSync(LOCAL_CORPUS_ROOT).sort()) {
    if (entry.startsWith('.')) continue;
    const full = join(LOCAL_CORPUS_ROOT, entry);
    const st = statSync(full);
    if (st.isFile() && allowed.has(extname(entry).toLowerCase())) {
      out.push({ name: entry, size: st.size, category: classifyLocalCorpusFile(entry, full) });
    }
  }
  return out;
}

function attachLocalCorpusMiddleware(middlewares: { use: (fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void }) {
  middlewares.use((req, res, next) => {
    const rawUrl = req.url ?? '';
    if (rawUrl === '/__local_corpus/list' || rawUrl.startsWith('/__local_corpus/list?')) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ files: listLocalCorpusFiles() }));
      return;
    }
    if (rawUrl.startsWith('/__local_corpus/file?')) {
      const urlObj = new URL(rawUrl, 'http://localhost');
      const name = urlObj.searchParams.get('name') ?? '';
      const candidate = resolve(LOCAL_CORPUS_ROOT, name);
      const rel = relative(LOCAL_CORPUS_ROOT, candidate);
      if (!name || rel.startsWith('..') || rel.includes('/') || rel.includes('\\') || !existsSync(candidate)) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }
      const ext = extname(candidate).toLowerCase();
      const mime =
        ext === '.pdf'
          ? 'application/pdf'
          : ext === '.png'
            ? 'image/png'
            : ext === '.xlsx'
              ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
              : 'application/octet-stream';
      res.setHeader('Content-Type', mime);
      res.end(readFileSync(candidate));
      return;
    }
    next();
  });
}

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self' data:",
  "connect-src 'self' blob: data: https://huggingface.co https://*.hf.co https://cdn-lfs.huggingface.co https://cdn-lfs-us-1.hf.co https://cdn-lfs-eu-1.hf.co",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const stripCdnPlugin = {
  name: 'letax-strip-cdn-fallbacks',
  transform(code: string, id: string) {
    if (
      id.includes('tesseract.js') ||
      id.includes('zxing-wasm') ||
      id.includes('@huggingface/transformers') ||
      id.includes('onnxruntime-web')
    ) {
      return { code: stripCdnUrls(code), map: null };
    }
    return null;
  },
};

// Relative base so the same build works on GitHub Pages (/letax/) and localhost.
export default defineConfig({
  base: './',
  define: {
    __LETAX_VERSION__: JSON.stringify(pkg.version),
  },
  server: {
    headers: {
      'Content-Security-Policy': CSP_HEADER,
    },
  },
  preview: {
    headers: {
      'Content-Security-Policy': CSP_HEADER,
    },
  },
  plugins: [
    svelte(),
    {
      name: 'letax-copy-vendor-assets',
      buildStart() {
        copyVendorAssets();
      },
    },
    {
      // Strictly local-only dev/preview middleware for loading stress-corpus examples in Debug Mode.
      // Never copied into dist/ and never deployed to GitHub Pages!
      name: 'letax-local-corpus-server',
      configureServer(server: { middlewares: { use: (fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void } }) {
        attachLocalCorpusMiddleware(server.middlewares);
      },
      configurePreviewServer(server: { middlewares: { use: (fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void } }) {
        attachLocalCorpusMiddleware(server.middlewares);
      },
    },
    stripCdnPlugin,
  ],
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 4000,
  },
  worker: {
    format: 'es',
    plugins: () => [stripCdnPlugin],
  },
  optimizeDeps: {
    exclude: ['pdfjs-dist', '@huggingface/transformers', 'onnxruntime-web'],
  },
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
  },
} as never);
