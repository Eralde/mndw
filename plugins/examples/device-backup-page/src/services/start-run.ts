import type {Translator} from '@mndw/sdk';
import type {BackupClient} from './backup-client';

export interface StartedRun {
  /** The sentence for a refused start, worded; null when the run started or was already going. */
  problem: string | null;
  /** Whether the status should be read again: false when the request itself failed or was cut off with the plugin. */
  refresh: boolean;
}

/**
 * Asks the backend to start a backup, for the page's "Back up now" and the tile's. A run that is already going is not
 * an error. A refusal the backend names (`no-disk`, `no-access`) gets its `run.error.*` sentence, any other failure the
 * generic one.
 */
export async function startRun(client: BackupClient, i18n: Translator, signal: AbortSignal): Promise<StartedRun> {
  try {
    const reply = await client.run(signal);

    if (!reply.ok && reply.failure.code !== 'already-running') {
      const known = ['no-disk', 'no-access'].includes(reply.failure.code) ? reply.failure.code : 'unknown';

      return {problem: i18n.t(`run.error.${known}`), refresh: true};
    }

    return {problem: null, refresh: true};
  } catch {
    return signal.aborted ? {problem: null, refresh: false} : {problem: i18n.t('run.error.unknown'), refresh: false};
  }
}
