export async function createInstance(container) {
  container.innerHTML = '<p data-csp-e2e-plugin="csp-late-failure">Fails a moment after it opens</p>';

  await new Promise((resolve) => setTimeout(resolve, 1000));

  throw new Error('csp-e2e: this plugin fails after its content is shown');
}
