import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { copyVendorAssets, stripCdnUrls } from './scripts/copy-vendor-assets.mjs';

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self' data:",
  "connect-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

// Relative base so the same build works on GitHub Pages (/letax/) and localhost.
export default defineConfig({
  base: './',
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
    },
  ],
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 4000,
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['pdfjs-dist'],
  },
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
  },
} as never);
