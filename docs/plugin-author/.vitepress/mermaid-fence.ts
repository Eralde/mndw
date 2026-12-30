import type MarkdownIt from 'markdown-it';

/**
 * Turns a ```` ```mermaid ```` block into a `<MermaidDiagram>` component. The diagram source travels URI-encoded, so
 * Vue does not interpolate `{{ }}` or parse tags inside it. The component draws the diagram in the browser.
 */
export function mermaidFence(markdown: Pick<MarkdownIt, 'renderer'>): void {
  const originalFence = markdown.renderer.rules.fence;

  markdown.renderer.rules.fence = (tokens, index, options, env, renderer) => {
    const token = tokens[index];

    if (token?.info.trim() !== 'mermaid') {
      return originalFence?.(tokens, index, options, env, renderer) ?? renderer.renderToken(tokens, index, options);
    }

    return `<MermaidDiagram encoded-source="${encodeURIComponent(token.content)}" />\n`;
  };
}
