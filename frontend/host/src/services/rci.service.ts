import {type LoginDetails, RciManager, SessionManager, XHRTransport} from '@rci-tools/core';
import {EMPTY, type Observable, Subscription, catchError, exhaustMap, tap, timer} from 'rxjs';

export const RCI_HEARTBEAT_INTERVAL_MS = 30_000;

const RCI_HEARTBEAT_QUERY = {path: 'show.system'} as const;

export class RciService {
  private readonly transport: XHRTransport;
  private heartbeatSubscription: Subscription | null = null;
  public readonly driver: RciManager;
  public readonly auth: SessionManager;

  constructor() {
    const host = window.location.origin;

    this.transport = new XHRTransport();
    this.auth = new SessionManager(host, this.transport);
    this.driver = new RciManager(host, this.transport);
  }

  public login(username: string, password: string): Observable<boolean> {
    return this.auth.login(username, password)
      .pipe(
        tap((authenticated) => {
          if (authenticated) {
            this.startHeartbeat();
          } else {
            this.stopHeartbeat();
          }
        }),
      );
  }

  // Same as `login()`, but tells a refusal of the credentials from a router that could not be reached
  // or did not finish the handshake (`login()` reports both as `false`).
  public loginDetailed(username: string, password: string): Observable<LoginDetails> {
    return this.auth.loginDetailed(username, password)
      .pipe(
        tap((details) => {
          if (details.success) {
            this.startHeartbeat();
          } else {
            this.stopHeartbeat();
          }
        }),
      );
  }

  public logout(): Observable<unknown> {
    this.stopHeartbeat();

    return this.auth.logout();
  }

  public isAuthenticated(): Observable<boolean> {
    return this.auth.isAuthenticated()
      .pipe(
        tap((authenticated) => {
          if (authenticated) {
            this.startHeartbeat();
          } else {
            this.stopHeartbeat();
          }
        }),
      );
  }

  public get authError$(): Observable<void> {
    return this.transport.authError$
      .pipe(tap(() => this.stopHeartbeat()));
  }

  private startHeartbeat(): void {
    if (this.heartbeatSubscription !== null) {
      return;
    }

    this.heartbeatSubscription = timer(0, RCI_HEARTBEAT_INTERVAL_MS)
      .pipe(exhaustMap(() => this.heartbeatRequest()))
      .subscribe();
  }

  public stopHeartbeat(): void {
    this.heartbeatSubscription?.unsubscribe();

    this.heartbeatSubscription = null;
  }

  private heartbeatRequest(): Observable<unknown> {
    return this.driver.queue(RCI_HEARTBEAT_QUERY).pipe(catchError(() => EMPTY));
  }
}

export function createRciService(): RciService {
  return new RciService();
}
