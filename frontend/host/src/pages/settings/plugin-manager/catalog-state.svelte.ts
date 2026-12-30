import type {MgmtClient} from '../../../services/mgmt-client.js';
import type {RepositoryCatalog} from '../../../services/repository-schema.js';
import {checkRepository} from '../repository-check.js';
import {isCheckFailure} from './repository-status-view.js';

type CatalogClient = Pick<MgmtClient, 'getRepositoryCatalog' | 'refreshRepository'>;

interface CatalogStateOptions {
  client: () => CatalogClient;
  /** The words for a failed request, in the language active when the failure happens. */
  describe: (error: unknown) => string;
  /**
   * Called once after the latest check the daemon answered, whatever its result: the page reads the installed list
   * again so its rows see the stored index. Not called when the request itself failed. `opening` is true for the
   * check that opening the tab starts, false for every later one.
   */
  onChecked: (opening: boolean) => void;
  /** True while an upload or another install runs, so the dialog's install buttons are off. */
  busy: () => boolean;
  /** Names of the installed plugins that wait for their first approval: such a row does not say "Installed". */
  waiting: () => ReadonlySet<string>;
}

/**
 * What the page knows about the repository catalog, kept apart from the dialog that shows it: the check runs when the
 * tab opens, long before anyone opens "Add plugin", and an install started in the dialog must go on after the dialog
 * is closed.
 */
export class CatalogState {
  public catalog = $state.raw<RepositoryCatalog | null>(null);
  public loading = $state(true);
  public loadError = $state('');
  public checking = $state(false);
  public checkError = $state('');
  /** The plugin whose download and check run now; only one install goes at a time. */
  public installing = $state<string | null>(null);
  /** Why the last install of a plugin failed, shown under its row until its next install. */
  public rowErrors = $state<Record<string, string>>({});

  private readonly options: CatalogStateOptions;
  private latestLoad = 0;
  private latestCheck = 0;
  private settling = $state(false);
  private disposed = false;

  public constructor(options: CatalogStateOptions) {
    this.options = options;
  }

  public get busy(): boolean {
    return this.options.busy();
  }

  public get waiting(): ReadonlySet<string> {
    return this.options.waiting();
  }

  /**
   * True when the last check failed: the request itself, or its result names a problem. Not while a check runs, not with
   * no repository set, and not before the first check has an answer. A check that has ended counts only once the
   * stored result it left has been read: until then the old result would say what the check just overturned.
   */
  public get checkFailed(): boolean {
    if (this.checking || this.settling || this.catalog?.result === 'not-configured') {
      return false;
    }

    return this.checkError !== '' || (this.catalog !== null && isCheckFailure(this.catalog.result));
  }

  /** Reads the stored catalog; it never asks the repository, so it is safe after every plugin list change. */
  public async reload(): Promise<void> {
    const request = ++this.latestLoad;

    try {
      const loaded = await this.options.client().getRepositoryCatalog();

      if (request === this.latestLoad && !this.disposed) {
        this.catalog = loaded;
        this.loadError = '';
      }
    } catch (caught) {
      if (request === this.latestLoad && !this.disposed) {
        this.loadError = this.options.describe(caught);
      }
    } finally {
      if (request === this.latestLoad && !this.disposed) {
        this.loading = false;
      }
    }
  }

  /** `force` starts a check even while another runs: a saved setting must be checked, not skipped. */
  public async check(force = false, opening = false): Promise<void> {
    if (this.checking && !force) {
      return;
    }

    const run = ++this.latestCheck;

    this.checking = true;
    this.checkError = '';

    let finished = true;

    try {
      const client = this.options.client();

      // A forced check is a saved setting: it must not join a check of the old one. Any other waits for a running one.
      await (force ? client.refreshRepository() : checkRepository(client));
    } catch (caught) {
      finished = false;

      if (!this.disposed && run === this.latestCheck) {
        this.checkError = this.options.describe(caught);
      }
    }

    if (this.disposed) {
      return;
    }

    if (run === this.latestCheck) {
      this.checking = false;
      this.settling = true;
    }

    await this.reload();

    if (run === this.latestCheck) {
      this.settling = false;
    }

    // The daemon reports a repository it could not reach as a result of a finished check, and keeps the stored copy;
    // either way the rows read the stored index again, once, for the check that is the latest.
    if (finished && run === this.latestCheck && !this.disposed) {
      this.options.onChecked(opening);
    }
  }

  /** What opening the tab does: the stored copy shows at once, so an offline device still has a catalog meanwhile. */
  public open(): void {
    void this.reload();
    void this.check(false, true);
  }

  public dispose(): void {
    this.disposed = true;
  }
}
