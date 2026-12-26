import {Observable, Subject, Subscription, filter, merge, tap} from 'rxjs';
import type {RciService} from './rci.service.js';
import {hostT} from './host-i18n.svelte.js';
import {appState, getAuthRunGeneration} from '../state/app.svelte.js';

/** Call before sending a request; call the returned function when its response is a daemon 401. */
export type SessionGuard = () => () => void;

export interface SessionExpiry {
  /** Emits once per auth run that a daemon 401 ended. */
  readonly expired$: Observable<void>;
  readonly guard: SessionGuard;
}

export interface SessionExpiryDeps {
  getAuthRunGeneration: () => number;
  isAuthenticated: () => boolean;
  isAuthInitInFlight: () => boolean;
}

/** The one stream that ends the session: RCI transport auth errors plus daemon 401s. */
export function sessionLost$(
  rci: Pick<RciService, 'authError$' | 'stopHeartbeat'>,
  expiry: Pick<SessionExpiry, 'expired$'>,
  isAuthenticated: () => boolean = () => appState.authenticated,
): Observable<void> {
  return merge(
    rci.authError$,
    expiry.expired$.pipe(tap(() => rci.stopHeartbeat())),
  ).pipe(filter(() => isAuthenticated()));
}

/** Resets the app and then puts the session-expired message on the login form. */
export function onSessionLost(lost$: Observable<void>, reset: () => void): Subscription {
  return lost$.subscribe(() => {
    reset();

    appState.loginError = hostT('login.session-expired');
  });
}

export function createSessionExpiry(deps: Partial<SessionExpiryDeps> = {}): SessionExpiry {
  const resolvedDeps: SessionExpiryDeps = {
    getAuthRunGeneration: deps.getAuthRunGeneration ?? getAuthRunGeneration,
    isAuthenticated: deps.isAuthenticated ?? (() => appState.authenticated),
    isAuthInitInFlight: deps.isAuthInitInFlight ?? (() => appState.authInitInFlight),
  };
  const expired = new Subject<void>();
  let lastExpiredGeneration: number | undefined;

  const guard: SessionGuard = () => {
    const requestGeneration = resolvedDeps.getAuthRunGeneration();

    return (): void => {
      if (
        !resolvedDeps.isAuthenticated()
        || resolvedDeps.isAuthInitInFlight()
        || requestGeneration !== resolvedDeps.getAuthRunGeneration()
        || requestGeneration === lastExpiredGeneration
      ) {
        return;
      }

      lastExpiredGeneration = requestGeneration;

      expired.next();
    };
  };

  return {expired$: expired.asObservable(), guard};
}
