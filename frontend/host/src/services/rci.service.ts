import {type LoginDetails, RciManager, SessionManager, XHRTransport} from '@rci-tools/core';
import {
  EMPTY,
  type Observable,
  Subject,
  Subscription,
  catchError,
  distinctUntilChanged,
  exhaustMap,
  switchMap,
  tap,
  timer,
} from 'rxjs';

export const RCI_HEARTBEAT_INTERVAL_MS = 30_000;

const RCI_HEARTBEAT_QUERY = {path: 'show.system'} as const;

export class RciService {
  private readonly transport: XHRTransport;
  // The authentication methods only report whether the session is alive; the one heartbeat pipeline below
  // owns the polling, so starting and stopping it never depends on who subscribed to which result.
  private readonly sessionAlive$ = new Subject<boolean>();
  private readonly subscriptions = new Subscription();
  public readonly driver: RciManager;
  public readonly auth: SessionManager;
  public readonly authError$: Observable<void>;

  constructor() {
    const host = window.location.origin;

    this.transport = new XHRTransport();
    this.auth = new SessionManager(host, this.transport);
    this.driver = new RciManager(host, this.transport);
    this.authError$ = this.transport.authError$;

    this.subscriptions.add(
      this.sessionAlive$
        .pipe(
          distinctUntilChanged(),
          switchMap((alive) => alive ? this.heartbeat$() : EMPTY),
        )
        .subscribe(),
    );
    // Subscribed before any consumer of `authError$`, so the heartbeat is already stopped when they react.
    this.subscriptions.add(this.authError$.subscribe(() => this.stopHeartbeat()));
  }

  public login(username: string, password: string): Observable<boolean> {
    return this.auth.login(username, password)
      .pipe(
        tap((authenticated) => this.sessionAlive$.next(authenticated)),
      );
  }

  // Same as `login()`, but tells a refusal of the credentials from a router that could not be reached
  // or did not finish the handshake (`login()` reports both as `false`).
  public loginDetailed(username: string, password: string): Observable<LoginDetails> {
    return this.auth.loginDetailed(username, password)
      .pipe(
        tap((details) => this.sessionAlive$.next(details.success)),
      );
  }

  public logout(): Observable<unknown> {
    this.stopHeartbeat();

    return this.auth.logout();
  }

  public isAuthenticated(): Observable<boolean> {
    return this.auth.isAuthenticated()
      .pipe(
        tap((authenticated) => this.sessionAlive$.next(authenticated)),
      );
  }

  public stopHeartbeat(): void {
    this.sessionAlive$.next(false);
  }

  private heartbeat$(): Observable<unknown> {
    return timer(0, RCI_HEARTBEAT_INTERVAL_MS).pipe(exhaustMap(() => this.heartbeatRequest()));
  }

  private heartbeatRequest(): Observable<unknown> {
    return this.driver.queue(RCI_HEARTBEAT_QUERY).pipe(catchError(() => EMPTY));
  }
}

export function createRciService(): RciService {
  return new RciService();
}
