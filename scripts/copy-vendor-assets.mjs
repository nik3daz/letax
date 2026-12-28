import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function copyDirRecursive(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

export function stripCdnUrls(code) {
  return code
    .replace(/https?:\/\/(?:cdn|fastly)\.jsdelivr\.net\/[^\s"'`\\)]*/g, './__local_only_cdn_disabled__')
    .replace(/https?:\/\/tessdata\.projectnaptha\.com\/[^\s"'`\\)]*/g, './__local_only_cdn_disabled__')
    .replace(/https?:\/\/unpkg\.com\/[^\s"'`\\)]*/g, './__local_only_cdn_disabled__');
}

export function copyVendorAssets(rootDir = ROOT) {
  const vendorRoot = path.join(rootDir, 'public', 'vendor');
  fs.mkdirSync(vendorRoot, { recursive: true });

  // 1. PDF.js worker, cmaps, and standard fonts
  const pdfjsSrc = path.join(rootDir, 'node_modules', 'pdfjs-dist');
  const pdfjsDest = path.join(vendorRoot, 'pdfjs');
  fs.mkdirSync(pdfjsDest, { recursive: true });
  const pdfWorkerSrc = path.join(pdfjsSrc, 'build', 'pdf.worker.min.mjs');
  if (fs.existsSync(pdfWorkerSrc)) {
    fs.copyFileSync(pdfWorkerSrc, path.join(pdfjsDest, 'pdf.worker.min.mjs'));
  }
  copyDirRecursive(path.join(pdfjsSrc, 'cmaps'), path.join(pdfjsDest, 'cmaps'));
  copyDirRecursive(path.join(pdfjsSrc, 'standard_fonts'), path.join(pdfjsDest, 'standard_fonts'));

  // 2. Tesseract.js worker (with CDN fallback URLs stripped)
  const tessWorkerSrc = path.join(rootDir, 'node_modules', 'tesseract.js', 'dist', 'worker.min.js');
  const tessDest = path.join(vendorRoot, 'tesseract');
  fs.mkdirSync(tessDest, { recursive: true });
  if (fs.existsSync(tessWorkerSrc)) {
    const raw = fs.readFileSync(tessWorkerSrc, 'utf8');
    fs.writeFileSync(path.join(tessDest, 'worker.min.js'), stripCdnUrls(raw), 'utf8');
  }

  // 3. Tesseract.js WASM LSTM cores
  const tessCoreSrc = path.join(rootDir, 'node_modules', 'tesseract.js-core');
  const tessCoreDest = path.join(vendorRoot, 'tesseract-core');
  fs.mkdirSync(tessCoreDest, { recursive: true });
  const coreFiles = [
    'tesseract-core-simd-lstm.wasm.js',
    'tesseract-core-simd-lstm.wasm',
    'tesseract-core-lstm.wasm.js',
    'tesseract-core-lstm.wasm',
    'tesseract-core-simd.wasm.js',
    'tesseract-core-simd.wasm',
    'tesseract-core.wasm.js',
    'tesseract-core.wasm',
  ];
  for (const f of coreFiles) {
    const p = path.join(tessCoreSrc, f);
    if (fs.existsSync(p)) {
      const content = f.endsWith('.js') ? stripCdnUrls(fs.readFileSync(p, 'utf8')) : null;
      if (content !== null) {
        fs.writeFileSync(path.join(tessCoreDest, f), content, 'utf8');
      } else {
        fs.copyFileSync(p, path.join(tessCoreDest, f));
      }
    }
  }

  // 4. ZXing-WASM reader binary (for QR & French 2D-Doc barcode detection)
  const zxingWasmSrc = path.join(rootDir, 'node_modules', 'zxing-wasm', 'dist', 'reader', 'zxing_reader.wasm');
  const zxingDest = path.join(vendorRoot, 'zxing');
  fs.mkdirSync(zxingDest, { recursive: true });
  if (fs.existsSync(zxingWasmSrc)) {
    fs.copyFileSync(zxingWasmSrc, path.join(zxingDest, 'zxing_reader.wasm'));
  }

  // 4b. ONNX Runtime Web WASM binaries (vendored locally so no executable WASM is fetched from external CDNs)
  const ortSrc = path.join(rootDir, 'node_modules', 'onnxruntime-web', 'dist');
  const ortDest = path.join(vendorRoot, 'ort');
  fs.mkdirSync(ortDest, { recursive: true });
  const ortFiles = [
    'ort-wasm-simd-threaded.jsep.mjs',
    'ort-wasm-simd-threaded.jsep.wasm',
    'ort-wasm-simd-threaded.asyncify.mjs',
    'ort-wasm-simd-threaded.asyncify.wasm',
    'ort-wasm-simd-threaded.mjs',
    'ort-wasm-simd-threaded.wasm',
  ];
  for (const f of ortFiles) {
    const p = path.join(ortSrc, f);
    if (fs.existsSync(p)) {
      fs.copyFileSync(p, path.join(ortDest, f));
    }
  }

  // 5. Local tessdata folder placeholder (network downloads skipped in offline builds)
  const tessdataDest = path.join(vendorRoot, 'tessdata');
  fs.mkdirSync(tessdataDest, { recursive: true });
  const readmePath = path.join(tessdataDest, 'README.txt');
  if (!fs.existsSync(readmePath)) {
    fs.writeFileSync(
      readmePath,
      [
        'Place self-hosted Tesseract traineddata files in this folder for offline OCR:',
        '  - eng.traineddata.gz',
        '  - fra.traineddata.gz',
        '',
        'letax never fetches traineddata from external CDNs.',
        'If these files are absent, native PDF & AcroForm extraction works normally and OCR reports missing local language files.',
      ].join('\n') + '\n',
      'utf8',
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  copyVendorAssets();
  console.log('Copied local vendor assets into public/vendor/');
}
