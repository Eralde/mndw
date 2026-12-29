import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {
  type ClientAccess,
  type ClientAccessLabel,
  type ClientIssue,
  type ClientPriorityLevel,
  type ClientSchedule,
  type PluginClients,
  type Translator,
} from '@mndw/sdk';
import type {MndwCheckbox, MndwInput, MndwSelect} from '@mndw/ui';
import {take} from 'rxjs';
import {MwsApiService, type ScheduleDefinition} from '../../api/mws-api.service';
import {DEVICE_CLIENTS, TRANSLATOR} from '../../tokens';
import {formatSchedulePreview} from '../settings-tab/schedule-preview';
import {
  accessChoiceKey,
  accessKey,
  accessOptionKey,
  parseSpeedText,
  scheduleIdOf,
  speedIsAsymmetric,
  speedLimitStateOf,
  speedRangeMessage,
  speedTextErrorMessage,
  storedSpeedDrafts,
} from './client-access';
import {ClientAccessStore} from './client-access.store';

interface AccessChoice {
  readonly key: string;
  readonly label: string;
  readonly disabled: boolean;
  readonly access: ClientAccess | null;
}

type RatePart = 'download' | 'upload';

interface RateField {
  readonly part: RatePart;
  readonly label: string;
  readonly text: string;
  readonly error: string;
}

function scheduleLabel(entry: ClientSchedule): string {
  return entry.label === null || entry.label === entry.id ? entry.id : `${entry.label} (${entry.id})`;
}

/**
 * Internet access, traffic priority and speed limit of the client in the drawer: the same fields, words and rules as
 * the client dialog of the Clients card. The drafts live in `ClientAccessStore`; the drawer's one Save sends them.
 */
@Component({
  selector: 'mws-client-access',
  standalone: true,
  templateUrl: './client-access.component.html',
  styleUrls: ['./client-access.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class ClientAccessComponent {
  private readonly translator = inject<Translator>(TRANSLATOR);
  private readonly clients = inject<PluginClients>(DEVICE_CLIENTS);
  private readonly api = inject(MwsApiService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly definitions = signal<Readonly<Record<string, ScheduleDefinition>> | null>(null);
  private readonly speedTouched = signal(false);
  private definitionsRequested = false;

  protected readonly store = inject(ClientAccessStore);

  public readonly busy = input(false);
  public readonly registered = input(true);
  public readonly speedIssue = input<ClientIssue | undefined>(undefined);
  public readonly enter = output<void>();
  /** The person changed a field: the drawer drops the message of the last save. */
  public readonly edited = output<void>();

  protected readonly choices = computed<readonly AccessChoice[]>(() =>
    this.store.accessOptions().map((option) => ({
      key: accessOptionKey(option.access),
      label: this.accessLabel(option.label),
      disabled: option.disabled,
      access: option.access,
    }))
  );
  protected readonly selectedAccessKey = computed(() => accessChoiceKey(this.store.draft('access')));
  protected readonly accessHint = computed(() =>
    this.store.locked()
      ? this.t('client-access.access-unwritable')
      : (this.store.displaySettings()?.schedules.length ?? 0) === 0
      ? this.t('client-access.no-schedules')
      : ''
  );
  protected readonly scheduleId = computed(() => scheduleIdOf(this.store.draft('access')));
  protected readonly scheduleChoices = computed(() =>
    (this.store.displaySettings()?.schedules ?? []).map((entry) => ({value: entry.id, label: scheduleLabel(entry)}))
  );
  protected readonly schedulePreview = computed(() => {
    const id = this.scheduleId();
    const definitions = this.definitions();

    return id === null || definitions === null ? '' : formatSchedulePreview(this.translator, definitions[id] ?? null);
  });
  protected readonly priorityValue = computed(() => this.store.draft('priority'));
  protected readonly priorities = computed(() =>
    this.clients.priorities.map((level) => ({value: String(level.value), label: this.priorityLabel(level)}))
  );
  protected readonly speedChecked = computed(() => this.store.draft('speed-limit') === 'on');
  protected readonly speedUnknown = computed(() => this.store.draft('speed-limit') === 'unknown');
  protected readonly speedAsymmetric = computed(() => speedIsAsymmetric(this.store.drafts()));
  protected readonly speedScheduleId = computed(() => this.store.draft('speed-schedule'));
  protected readonly speedScheduleChoices = computed<readonly {value: string; label: string}[]>(() => {
    const choices = this.scheduleChoices().slice();
    const current = this.speedScheduleId();

    if (current !== '' && !choices.some(({value}) => value === current)) {
      choices.push({value: current, label: current});
    }

    return [{value: '', label: this.t('client-access.speed-schedule-always')}, ...choices];
  });
  protected readonly showSpeedSchedule = computed(() =>
    this.speedChecked() && ((this.store.displaySettings()?.schedules.length ?? 0) > 0 || this.speedScheduleId() !== '')
  );
  protected readonly speedScheduleHint = computed(() =>
    this.speedScheduleId() === '' ? '' : this.t('client-access.speed-schedule-hint')
  );
  protected readonly rateFields = computed<readonly RateField[]>(() => {
    if (!this.speedChecked()) {
      return [];
    }

    const asymmetric = this.speedAsymmetric();
    const parts: readonly RatePart[] = asymmetric ? ['download', 'upload'] : ['download'];

    return parts.map((part) => ({
      part,
      label: part === 'download'
        ? this.t(asymmetric ? 'client-access.speed-download' : 'client-access.speed-download-upload')
        : this.t('client-access.speed-upload'),
      text: this.store.draft(part === 'download' ? 'speed-download' : 'speed-upload'),
      error: this.rateError(part),
    }));
  });

  public constructor() {
    // The preview needs the definitions of the schedules, which only the page's own read of them has.
    effect(() => {
      if (this.scheduleId() !== null && !this.definitionsRequested) {
        this.definitionsRequested = true;

        this.readDefinitions();
      }
    });
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  protected onAccessChange(event: Event): void {
    if (this.busy()) {
      return;
    }

    const value = (event.currentTarget as MndwSelect).value;
    const choice = this.choices().find((entry) => entry.key === value);

    if (choice === undefined || choice.disabled || choice.access === null) {
      return;
    }

    this.store.setDraft('access', accessKey(choice.access));
    this.edited.emit();
  }

  protected onScheduleChange(event: Event): void {
    if (!this.busy()) {
      this.store.setDraft('access', `schedule:${(event.currentTarget as MndwSelect).value}`);
      this.edited.emit();
    }
  }

  protected onPriorityChange(event: Event): void {
    if (!this.busy()) {
      this.store.setDraft('priority', (event.currentTarget as MndwSelect).value);
      this.edited.emit();
    }
  }

  protected onSpeedToggle(event: Event): void {
    if (this.busy()) {
      return;
    }

    const settings = this.store.displaySettings();

    this.speedTouched.set(false);
    this.store.setDraft(
      'speed-limit',
      (event.currentTarget as MndwCheckbox).checked
        ? 'on'
        : settings !== null && speedLimitStateOf(settings) === 'unknown'
        ? 'unknown'
        : 'off',
    );
    this.edited.emit();
  }

  /** Ticking brings back the stored upload rate while the download is the stored one; unticking makes them equal. */
  protected onAsymmetricToggle(event: Event): void {
    if (this.busy()) {
      return;
    }

    const settings = this.store.displaySettings();
    const checked = (event.currentTarget as MndwCheckbox).checked;
    const download = this.store.draft('speed-download');
    const limit = settings?.speedLimit;
    const parsed = parseSpeedText(download, this.clients.speedLimitRange);
    const restore = checked && settings !== null && limit?.kind === 'limited'
      && parsed.kind === 'value' && parsed.kbps === limit.downloadKbps;

    this.store.setDraft('speed-asymmetric', checked ? '1' : '0');
    this.store.setDraft(
      'speed-upload',
      restore ? storedSpeedDrafts(settings, this.translator)['speed-upload'] : download,
    );
    this.edited.emit();
  }

  protected onRateInput(part: RatePart, event: Event): void {
    if (this.busy()) {
      return;
    }

    this.speedTouched.set(true);
    this.store.setDraft(
      part === 'download' ? 'speed-download' : 'speed-upload',
      (event.currentTarget as MndwInput).value,
    );
    this.edited.emit();
  }

  protected onRateBlur(): void {
    this.speedTouched.set(true);
  }

  protected onRateKey(event: Event): void {
    event.preventDefault();

    this.enter.emit();
  }

  protected onSpeedScheduleChange(event: Event): void {
    if (!this.busy()) {
      this.store.setDraft('speed-schedule', (event.currentTarget as MndwSelect).value);
      this.edited.emit();
    }
  }

  private accessLabel(label: ClientAccessLabel): string {
    switch (label.kind) {
      case 'segment':
        return label.policy === null
          ? this.t('client-access.access-as-segment')
          : this.t('client-access.access-as-segment-policy', {policy: label.policy});
      case 'default':
        return this.t('client-access.access-default');
      case 'schedule':
        return this.t('client-access.access-schedule');
      case 'deny':
        return this.t('client-access.access-deny');
      case 'policy':
        return label.text;
      default:
        return (label as {readonly text?: string}).text ?? '';
    }
  }

  private priorityLabel(level: ClientPriorityLevel): string {
    return level.value >= 1 && level.value <= 7
      ? this.t(`client-access.priority-${level.value}`)
      : String(level.value);
  }

  private rateError(part: RatePart): string {
    const range = this.clients.speedLimitRange;
    const text = this.store.draft(part === 'download' ? 'speed-download' : 'speed-upload');

    if (!this.speedTouched() && text === '') {
      return '';
    }

    const local = speedTextErrorMessage(text, range, this.translator);

    if (local !== '') {
      return local;
    }

    const issue = this.speedIssue();

    if (issue?.code !== 'SPEED_INVALID' || (this.speedAsymmetric() && (issue.part ?? 'download') !== part)) {
      return '';
    }

    return speedRangeMessage(range, this.translator);
  }

  private readDefinitions(): void {
    this.api.showSystemSettings().pipe(take(1), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (system) => this.definitions.set(system.schedules),
        // The preview is a help only; the choice works without it.
        error: () => undefined,
      });
  }
}
