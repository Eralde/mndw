import MarkdownIt from 'markdown-it';
import {describe, expect, it} from 'vitest';

import {mermaidFence} from '../../docs/plugin-author/.vitepress/mermaid-fence.js';

describe('Mermaid fence renderer', () => {
  it('passes the diagram source as data so Vue does not parse or interpolate it', () => {
    const source = 'sequenceDiagram\n    B ->> D: fetch {{ route }} <id>\n';
    const markdown = new MarkdownIt();

    mermaidFence(markdown);

    const rendered = markdown.render(`\`\`\`mermaid\n${source}\`\`\`\n`);

    expect(rendered).toBe(`<MermaidDiagram encoded-source="${encodeURIComponent(source)}" />\n`);
  });

  it('leaves other fences to the previous renderer', () => {
    const markdown = new MarkdownIt();

    mermaidFence(markdown);

    expect(markdown.render('```text\nmermaid\n```\n')).toBe(
      '<pre><code class="language-text">mermaid\n</code></pre>\n',
    );
  });
});
