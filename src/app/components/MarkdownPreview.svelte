<script lang="ts">
  import { renderMarkdownPreviewHtml, renderRawMarkdownHighlightedHtml } from '../markdown';

  interface Props {
    markdown: string;
    title?: string;
    defaultMode?: 'rendered' | 'raw';
    highlightTags?: boolean;
    emptyText?: string;
    showModeToggle?: boolean;
  }

  let {
    markdown,
    title = 'Markdown Preview',
    defaultMode,
    highlightTags = true,
    emptyText = 'Nothing to preview yet.',
    showModeToggle = true,
  }: Props = $props();

  let userMode = $state<'rendered' | 'raw' | null>(null);
  const mode = $derived(userMode ?? defaultMode ?? 'rendered');

  const renderedHtml = $derived(renderMarkdownPreviewHtml(markdown, highlightTags));
  const rawHtml = $derived(renderRawMarkdownHighlightedHtml(markdown, highlightTags));
</script>

<div class="md-preview-shell">
  <div class="md-preview-toolbar">
    <span class="md-preview-title">{title}</span>
    {#if showModeToggle}
      <div class="md-preview-toggle" role="group" aria-label="Preview display mode">
        <button
          type="button"
          class:active={mode === 'rendered'}
          onclick={() => (userMode = 'rendered')}
        >
          Rendered
        </button>
        <button
          type="button"
          class:active={mode === 'raw'}
          onclick={() => (userMode = 'raw')}
        >
          Raw Markdown
        </button>
      </div>
    {/if}
  </div>

  <div class="md-preview-body">
    {#if !markdown.trim()}
      <p style="margin: 0; color: var(--text-muted); font-size: 0.84rem;">{emptyText}</p>
    {:else if mode === 'rendered'}
      <div class="md-rendered">{@html renderedHtml}</div>
    {:else}
      <pre class="md-raw">{@html rawHtml}</pre>
    {/if}
  </div>
</div>
