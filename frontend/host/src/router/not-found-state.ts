/**
 * A reason line for the "not found" page, as a host catalog key plus values so it is
 * translated when rendered and survives a locale switch or a reload.
 */
export interface NotFoundReason {
  readonly key: string;
  readonly values?: Readonly<Record<string, string>>;
}

/** The history state that carries a reason; build it with {@link notFoundState}. */
export interface NotFoundRouteState {
  readonly mndwNotFound: NotFoundReason;
}

/**
 * Router navigation state that makes the "not found" page show a reason line:
 * `router.navigate(path, {replace: true, state: notFoundState({key, values})})`.
 * The URL stays as given; without a state the page shows only the generic text.
 */
export function notFoundState(reason: NotFoundReason): NotFoundRouteState {
  return {mndwNotFound: reason};
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return typeof value === 'object'
    && value !== null
    && Object.values(value).every((entry) => typeof entry === 'string');
}

/** Reads a reason back from `router.route.state`; any other state yields `undefined`. */
export function readNotFoundReason(state: unknown): NotFoundReason | undefined {
  const reason = (state as {mndwNotFound?: unknown} | null)?.mndwNotFound;

  if (typeof reason !== 'object' || reason === null) {
    return undefined;
  }

  const {key, values} = reason as {key?: unknown; values?: unknown};

  if (typeof key !== 'string' || key === '') {
    return undefined;
  }

  return isStringRecord(values) ? {key, values} : {key};
}
