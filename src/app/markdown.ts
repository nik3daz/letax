import { Marked } from 'marked';

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const safeMarked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    // Never allow raw HTML inside untrusted PDF/OCR/LLM text to execute in the DOM
    html({ text }) {
      return escapeHtml(text);
    },
    // Never emit <img src="..."> that could attempt external fetches or violate CSP
    image({ text }) {
      return `<span class="md-muted">[Image: ${escapeHtml(text || 'embedded')}]</span>`;
    },
    // Render links as non-navigating inline text to preserve strict air-gapped UX
    link({ text, href }) {
      const safeLabel = escapeHtml(text || href || '');
      return `<span class="md-link" title="${escapeHtml(href || '')}">${safeLabel}</span>`;
    },
  },
});

/**
 * Highlight `[[TAGS]]`, generalized attributes (`[age at ...]`, `[state: ...]`),
 * and `[DOC-n]` citations inside text nodes (skipping HTML tag attributes).
 */
export function decorateAnonymizedBadgesInHtml(html: string): string {
  return html
    .split(/(<[^>]+>)/g)
    .map((chunk) => {
      if (chunk.startsWith('<')) return chunk;
      return chunk
        .replace(/(\[\[[^\]]+\]\])/g, '<mark class="md-tag">$1</mark>')
        .replace(/(\[DOC-\d+[a-z]?\])/g, '<span class="md-doc-ref">$1</span>')
        .replace(
          /(\[(?:age at 31 Dec \d{4}: \d+|state: [A-Z]{2}|département: [0-9AB]{2,3}|country: [A-Z]{2})\])/g,
          '<span class="md-gen">$1</span>',
        );
    })
    .join('');
}

export function renderMarkdownPreviewHtml(markdown: string, highlightTags = true): string {
  if (!markdown.trim()) return '';
  const parsed = safeMarked.parse(markdown, { async: false }) as string;
  return highlightTags ? decorateAnonymizedBadgesInHtml(parsed) : parsed;
}

export function renderRawMarkdownHighlightedHtml(markdown: string, highlightTags = true): string {
  const escaped = escapeHtml(markdown);
  return highlightTags ? decorateAnonymizedBadgesInHtml(escaped) : escaped;
}
