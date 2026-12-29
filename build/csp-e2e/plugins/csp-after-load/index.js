const foreignOrigin = '__CSP_E2E_FOREIGN_ORIGIN__';

export function createInstance(container) {
  container.innerHTML = `
    <section data-csp-e2e-plugin="csp-after-load">
      <button type="button" data-csp-run>Run CSP actions</button>
      <output data-csp-fetch></output>
      <img data-csp-image alt="Foreign image">
    </section>
  `;

  const button = container.querySelector('[data-csp-run]');
  const fetchResult = container.querySelector('[data-csp-fetch]');
  const image = container.querySelector('[data-csp-image]');
  const pluginRoot = container.querySelector('[data-csp-e2e-plugin]');

  button.addEventListener('click', () => {
    try {
      eval('globalThis.__cspEvalRan = true');
    } catch (_error) {
      pluginRoot.dataset.evalBlocked = 'true';
    }

    const inline = document.createElement('button');
    inline.type = 'button';
    inline.textContent = 'Inline action';
    inline.setAttribute('onclick', 'globalThis.__cspInlineRan = true');
    container.append(inline);
    inline.click();

    import(`${foreignOrigin}/foreign.js`).catch(() => {
      pluginRoot.dataset.importBlocked = 'true';
    });

    void fetch(`${foreignOrigin}/foreign.txt`).then(async (response) => {
      fetchResult.textContent = await response.text();
      fetchResult.dataset.loaded = 'true';
    });

    image.addEventListener('load', () => {
      image.dataset.loaded = 'true';
    }, {once: true});
    image.src = `${foreignOrigin}/foreign.png`;
  });

  return {unmount: () => container.replaceChildren()};
}
