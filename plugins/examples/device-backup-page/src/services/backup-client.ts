import type {BackendClient} from '@mndw/sdk';
import type {
  ApiFailure,
  CloudChecked,
  CloudInput,
  CloudSettings,
  CopiesAnswer,
  DiskInfo,
  Preview,
  Reply,
  Settings,
  Status,
} from '../model/api';
import {
  decodeCloudAnswer,
  decodeCloudChecked,
  decodeCopies,
  decodeDisks,
  decodeFailure,
  decodePreview,
  decodeSavedSettings,
  decodeStatus,
} from '../model/decode';

/** The plugin's name in the manifest; the daemon serves its routes under `/api/plugins/<name>/`. */
export const PLUGIN_NAME = 'device-backup-page';

/** The backend refused or garbled a request that has no failure of its own to show (status, preview). */
export class BackupAnswerError extends Error {
  public readonly failure: ApiFailure;

  constructor(failure: ApiFailure) {
    super(`backup backend answered ${failure.status}: ${failure.code}`);
    this.name = 'BackupAnswerError';
    this.failure = failure;
  }
}

async function readBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** The link that downloads one copy; the browser's own download manager takes it from there. */
export function downloadUrl(name: string): string {
  return `/api/plugins/${PLUGIN_NAME}/download?name=${encodeURIComponent(name)}`;
}

/** The backend's routes as typed calls. A request the gateway cannot deliver rejects, as `backend.fetch` does. */
export class BackupClient {
  private readonly backend: BackendClient;

  constructor(backend: BackendClient) {
    this.backend = backend;
  }

  public async status(signal?: AbortSignal): Promise<Status> {
    const response = await this.backend.fetch('status', {signal});
    const body = await readBody(response);

    if (!response.ok) {
      throw new BackupAnswerError(decodeFailure(response.status, body));
    }

    return decodeStatus(body);
  }

  public async disks(signal?: AbortSignal): Promise<Reply<DiskInfo[]>> {
    return await this.reply('disks', {signal}, decodeDisks);
  }

  public async copies(signal?: AbortSignal): Promise<Reply<CopiesAnswer>> {
    return await this.reply('copies', {signal}, decodeCopies);
  }

  public async saveSettings(settings: Settings, signal?: AbortSignal): Promise<Reply<Settings>> {
    return await this.reply('settings', {body: {...settings}, signal}, decodeSavedSettings);
  }

  /** The parser's answer for a cron text; an error in the text is an answer, not a failure. */
  public async preview(cron: string, signal?: AbortSignal): Promise<Preview> {
    const response = await this.backend.fetch('schedule-preview', {body: {cron}, signal});
    const body = await readBody(response);

    if (!response.ok) {
      throw new BackupAnswerError(decodeFailure(response.status, body));
    }

    return decodePreview(body);
  }

  public async run(signal?: AbortSignal): Promise<Reply<null>> {
    return await this.reply('run', {signal}, () => null);
  }

  public async deleteCopy(name: string, signal?: AbortSignal): Promise<Reply<null>> {
    return await this.reply('delete-copy', {body: {name}, signal}, () => null);
  }

  /** Saves the destination as it is, without a check (`force`). */
  public async saveCloud(input: CloudInput, signal?: AbortSignal): Promise<Reply<CloudSettings>> {
    return await this.reply('cloud-settings', {body: {...input, force: true}, signal}, decodeCloudAnswer);
  }

  /** Checks the values as they are and saves nothing; a failed check is a 422 reply. */
  public async checkCloud(input: CloudInput, signal?: AbortSignal): Promise<Reply<CloudChecked>> {
    return await this.reply(
      'cloud-settings',
      {body: {...input, check: true}, signal},
      decodeCloudChecked,
    );
  }

  /** Sends the newest copy now; the refusals (`busy`, `cloud-off`, …) come back as failures. */
  public async sendNow(signal?: AbortSignal): Promise<Reply<null>> {
    return await this.reply('cloud-upload', {signal}, () => null);
  }

  /** Erases the stored keys and the cloud state; the answer holds the defaults. */
  public async forgetCloud(signal?: AbortSignal): Promise<Reply<CloudSettings>> {
    return await this.reply('cloud-forget', {signal}, decodeCloudAnswer);
  }

  private async reply<T>(
    route: string,
    options: {body?: Record<string, unknown>; signal?: AbortSignal},
    decode: (body: unknown) => T,
  ): Promise<Reply<T>> {
    const response = await this.backend.fetch(route, options);
    const body = await readBody(response);

    if (!response.ok) {
      return {ok: false, failure: decodeFailure(response.status, body)};
    }

    return {ok: true, value: decode(body)};
  }
}
