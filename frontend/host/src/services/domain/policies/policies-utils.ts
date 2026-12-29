export function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function withSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) {
    return promise;
  }

  return new Promise<T>((resolve, reject) => {
    let onAbort = (): void => undefined;
    const cleanup = (): void => signal.removeEventListener('abort', onAbort);

    onAbort = (): void => {
      cleanup();
      reject(abortError());
    };

    if (signal.aborted) {
      onAbort();

      return;
    }

    signal.addEventListener('abort', onAbort, {once: true});
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error instanceof Error ? error : new Error('Policy operation failed.', {cause: error}));
      },
    );
  });
}

export interface CombinedSignals {
  readonly signal: AbortSignal | undefined;
  readonly dispose: () => void;
}

export function combineSignals(...signals: readonly (AbortSignal | undefined)[]): CombinedSignals {
  const active = [...new Set(signals.filter((signal): signal is AbortSignal => signal !== undefined))];

  if (active.length < 2) {
    return {signal: active[0], dispose: () => undefined};
  }

  const controller = new AbortController();
  const listeners: Array<{readonly signal: AbortSignal; readonly listener: () => void}> = [];
  let disposed = false;

  const dispose = (): void => {
    if (disposed) {
      return;
    }

    disposed = true;

    for (const {signal, listener} of listeners) {
      signal.removeEventListener('abort', listener);
    }

    listeners.length = 0;
  };

  for (const signal of active) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      dispose();

      break;
    }

    const listener = (): void => {
      controller.abort(signal.reason);
      dispose();
    };

    listeners.push({signal, listener});
    signal.addEventListener('abort', listener, {once: true});
  }

  return {signal: controller.signal, dispose};
}

export function withContextSignal<T>(
  contextSignal: AbortSignal,
  optionsSignal: AbortSignal | undefined,
  operation: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  const combined = combineSignals(contextSignal, optionsSignal);

  try {
    return operation(combined.signal).finally(() => combined.dispose());
  } catch (error) {
    combined.dispose();

    return Promise.reject(error instanceof Error ? error : new Error('Domain operation failed.', {cause: error}));
  }
}
