export function createInstance(container) {
  container.innerHTML = '<p data-csp-e2e-plugin="csp-late-violation">Evaluates a string a moment after it opens</p>';

  const timer = setTimeout(() => {
    try {
      eval('globalThis.__cspLateEvalRan = true');
    } catch (_error) {
      container.dataset.evalBlocked = 'true';
    }
  }, 700);

  return {
    unmount: () => {
      clearTimeout(timer);
      container.replaceChildren();
    },
  };
}
