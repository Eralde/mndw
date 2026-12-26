export function installUnloadPrompt(
  target: Window & typeof globalThis,
  mayUnload: () => boolean,
): () => void {
  const handleBeforeUnload = (event: BeforeUnloadEvent): void => {
    if (mayUnload()) {
      return;
    }

    event.preventDefault();

    event.returnValue = '';
  };

  target.addEventListener('beforeunload', handleBeforeUnload);

  return () => {
    target.removeEventListener('beforeunload', handleBeforeUnload);
  };
}
