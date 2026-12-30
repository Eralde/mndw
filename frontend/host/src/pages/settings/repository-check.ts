import type {MgmtClient} from '../../services/mgmt-client.js';

type Checker = Pick<MgmtClient, 'refreshRepository'>;

// Kept per client: one device has one, and a test with its own client starts with a clean slate.
const running = new WeakMap<Checker, Promise<void>>();
const askedInVisit = new WeakMap<Checker, number>();
let visit = 0;

/** A new visit to the settings: the tab "mndw update" may ask for one check again. */
export function beginSettingsVisit(): void {
  visit += 1;
}

/**
 * Asks the repository for its catalog. Only one such request runs at a time, whoever asks: a caller that comes while
 * one runs waits for that one instead of starting another.
 */
export function checkRepository(client: Checker): Promise<void> {
  const current = running.get(client);

  if (current !== undefined) {
    return current;
  }

  const started = client.refreshRepository()
    .then(() => undefined)
    .finally(() => {
      running.delete(client);
    });

  running.set(client, started);

  return started;
}

/** The check the tab "mndw update" asks for: one per visit to the settings. `null` when this visit already asked. */
export function checkRepositoryOncePerVisit(client: Checker): Promise<void> | null {
  if (askedInVisit.get(client) === visit) {
    return null;
  }

  askedInVisit.set(client, visit);

  return checkRepository(client);
}
