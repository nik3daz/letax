import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Non-network XML/W3C namespace URIs and static library doc/spec strings
 * that appear inside bundled open-source libraries (PDF.js, pdf-lib, ExcelJS, Svelte)
 * and are never fetched at runtime.
 */
const ALLOWED_URL_PREFIXES = [
  // W3C / XML / SVG / MathML / XHTML namespaces
  'http://www.w3.org/',
  'https://www.w3.org/',
  // OpenXML / Office / Dublin Core / Adobe XMP namespaces (ExcelJS, pdf-lib, PDF.js)
  'http://schemas.openxmlformats.org/',
  'https://schemas.openxmlformats.org/',
  'http://schemas.microsoft.com/',
  'http://purl.org/',
  'http://ns.adobe.com/',
  'http://www.aiim.org/',
  'http://www.npes.org/',
  'http://www.pdfa.org/',
  'http://www.xfa.org/schema/',
  'http://www.apache.org/licenses/',
  'https://www.apache.org/licenses/',
  'http://iptc.org/',
  'http://ns.useplus.org/',
  'http://prismstandard.org/',
  // OSS library error/reference message URLs (never fetched)
  'https://svelte.dev/',
  'https://www.npmjs.com/package/hash-wasm',
  'https://tinyurl.com/y2uuvskb',
  'http://bit.ly/2kdckMn',
  'http://stuartk.com/jszip',
  'https://raw.github.com/Stuk/jszip/',
  'https://stuk.github.io/jszip/',
  'https://github.com/nodeca/pako/',
  'https://github.com/mholt/PapaParse',
  'https://github.com/markedjs/marked',
  'https://github.com/Hopding/pdf-lib',
  'https://mozilla.github.io/pdf.js',
  'https://github.com/mozilla/pdf.js',
  'http://www.adobe.com/',
  'https://www.adobe.com/',
  'http://partners.adobe.com/',
  'http://www.color.org/',
  'http://www.irs.gov/',
  'https://www.irs.gov/',
  'https://www.impots.gouv.fr/',
  // Static HuggingFace model weight downloads (read-only ONNX weights cached in browser; zero document data sent)
  'https://huggingface.co',
  'https://cdn-lfs.huggingface.co',
  'https://cdn-lfs-us-1.hf.co',
  'https://cdn-lfs-eu-1.hf.co',
  'https://*.hf.co',
  'https://hf.co',
  'https://github.com/huggingface/',
  'https://onnxruntime.ai/',
  'https://web.dev/cross-origin-isolation-guide/',
  'https://developer.mozilla.org/en-US/docs/',
  'https://gist.github.com/hollance/',
  'http://localhost',
  'https://localhost',
  'http://127.0.0.1',
];

const FORBIDDEN_SUBSTRINGS = [
  'cdn.jsdelivr.net',
  'cdnjs.cloudflare.com',
  'unpkg.com',
  'esm.run',
  'esm.sh',
  'tessdata.projectnaptha.com',
  'google-analytics.com',
  'googletagmanager.com',
  'sentry.io',
];

const TEXT_EXTS = new Set(['.html', '.htm', '.js', '.mjs', '.cjs', '.css', '.json', '.svg', '.xml']);

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export function validateIndexCsp(html) {
  const errors = [];
  const metaMatch = html.match(/<meta\s+[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i);
  if (!metaMatch) {
    errors.push('index.html is missing <meta http-equiv="Content-Security-Policy">');
    return errors;
  }
  const contentMatch = metaMatch[0].match(/content=(?:"([^"]+)"|'([^']+)')/i);
  if (!contentMatch) {
    errors.push('CSP meta tag is missing content attribute');
    return errors;
  }
  const csp = contentMatch[1] ?? contentMatch[2] ?? '';
  const requiredDirectives = [
    "default-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ];
  for (const req of requiredDirectives) {
    if (!csp.includes(req)) {
      errors.push(`CSP is missing required directive fragment: ${req}`);
    }
  }
  // Allow external https: origins ONLY inside connect-src and ONLY for static HuggingFace model-weight hosts
  const directives = csp.split(';').map((d) => d.trim()).filter(Boolean);
  const allowedConnectHosts = new Set([
    'https://huggingface.co',
    'https://*.hf.co',
    'https://cdn-lfs.huggingface.co',
    'https://cdn-lfs-us-1.hf.co',
    'https://cdn-lfs-eu-1.hf.co',
  ]);
  for (const dir of directives) {
    const tokens = dir.split(/\s+/);
    const name = tokens[0]?.toLowerCase();
    for (const tok of tokens.slice(1)) {
      if (!/^https?:/i.test(tok)) continue;
      if (name !== 'connect-src' || !allowedConnectHosts.has(tok.toLowerCase())) {
        errors.push(`CSP disallows external origin "${tok}" in directive "${name}"`);
      }
    }
  }
  return errors;
}

export function scanDistForExternalUrls(distDir) {
  const violations = [];
  if (!fs.existsSync(distDir)) {
    violations.push(`Build directory does not exist: ${distDir}`);
    return violations;
  }

  const indexHtmlPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    violations.push('dist/index.html is missing');
  } else {
    const html = fs.readFileSync(indexHtmlPath, 'utf8');
    for (const err of validateIndexCsp(html)) {
      violations.push(`index.html: ${err}`);
    }
    // Check external script/link/img tags in HTML
    if (/<(?:script|link|img|iframe)\b[^>]*(?:src|href)=["'](?:https?:)?\/\//i.test(html)) {
      violations.push('index.html contains an external src/href attribute');
    }
  }

  const files = walkFiles(distDir);
  const urlRegex = /https?:\/\/[^\s"'`<>\\)\]]+/g;

  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    if (!TEXT_EXTS.has(ext)) continue;
    const rel = path.relative(distDir, file);
    const content = fs.readFileSync(file, 'utf8');

    for (const bad of FORBIDDEN_SUBSTRINGS) {
      if (content.toLowerCase().includes(bad)) {
        violations.push(`${rel}: contains forbidden external/proxy reference "${bad}"`);
      }
    }

    const matches = content.match(urlRegex) ?? [];
    for (const rawUrl of matches) {
      const cleaned = rawUrl.replace(/[.,;:!?]+$/, '');
      if (cleaned.startsWith('http://${') || cleaned.startsWith('https://${')) continue;
      const allowed = ALLOWED_URL_PREFIXES.some((prefix) => cleaned.startsWith(prefix));
      if (!allowed) {
        violations.push(`${rel}: disallowed external URL "${cleaned}"`);
      }
    }
  }

  return violations;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = path.resolve(process.cwd(), process.argv[2] || 'dist');
  const violations = scanDistForExternalUrls(target);
  if (violations.length > 0) {
    console.error(`External URL / CSP check FAILED (${violations.length} violation(s)):`);
    for (const v of violations.slice(0, 50)) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }
  console.log(`External URL & CSP check passed cleanly on ${target}`);
}
