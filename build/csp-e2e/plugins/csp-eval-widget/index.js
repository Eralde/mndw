eval('globalThis.__cspEvalWidgetLoaded = true');

export function createInstance(container) {
  container.textContent = 'T7';

  return {unmount: () => container.replaceChildren()};
}
