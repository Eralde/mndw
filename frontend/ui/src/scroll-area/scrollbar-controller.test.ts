// @vitest-environment happy-dom
import {LitElement, html} from 'lit';
import {afterEach, describe, expect, it} from 'vitest';
import {isScrollbarActive} from './scrollbar-core.js';
import {ScrollbarController} from './scrollbar-controller.js';

class ViewportHost extends LitElement {
  public withViewport = true;
  public readonly controller = new ScrollbarController(
    this,
    () => this.renderRoot.querySelector<HTMLElement>('.viewport'),
    {overscroll: 'contain'},
  );

  protected override render() {
    return this.withViewport ? html`<div class="viewport"></div>` : html`<p>no viewport</p>`;
  }

  public viewport(): HTMLElement | null {
    return this.renderRoot.querySelector<HTMLElement>('.viewport');
  }
}

customElements.define('scrollbar-controller-host', ViewportHost);

afterEach(() => {
  document.body.innerHTML = '';
});

const mount = async (): Promise<ViewportHost> => {
  const host = document.createElement('scrollbar-controller-host') as ViewportHost;

  document.body.append(host);
  await host.updateComplete;

  return host;
};

describe('ScrollbarController', () => {
  it('attaches the bar to the viewport inside the host\'s shadow root, with its options', async () => {
    const host = await mount();
    const viewport = host.viewport();

    expect(viewport && isScrollbarActive(viewport)).toBe(true);
    expect(viewport?.style.overscrollBehavior).toBe('contain');
  });

  it('follows the viewport when the template replaces it', async () => {
    const host = await mount();
    const first = host.viewport();

    host.withViewport = false;

    host.requestUpdate();
    await host.updateComplete;

    expect(first && isScrollbarActive(first)).toBe(false);

    host.withViewport = true;

    host.requestUpdate();
    await host.updateComplete;

    const second = host.viewport();

    expect(second).not.toBe(first);
    expect(second && isScrollbarActive(second)).toBe(true);
  });

  it('detaches when the host leaves the document and attaches again when it returns', async () => {
    const host = await mount();
    const viewport = host.viewport();

    host.remove();
    expect(viewport && isScrollbarActive(viewport)).toBe(false);

    document.body.append(host);
    await host.updateComplete;

    expect(viewport && isScrollbarActive(viewport)).toBe(true);
  });
});
