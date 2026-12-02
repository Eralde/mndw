// An empty widget: the prototype is measured through its backend routes only.
export function createInstance(container) {
  container.textContent = 'host-proto';

  return {
    unmount() {
      container.textContent = '';
    },
  };
}
