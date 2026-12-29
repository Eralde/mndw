import {DestroyRef, Injectable, computed, effect, inject, signal, untracked} from '@angular/core';
import type {
  ClientAccessOption,
  ClientChange,
  ClientSettings,
  PluginClients,
  PolicySnapshot,
  Translator,
} from '@mndw/sdk';
import {DEVICE_CLIENTS, DEVICE_POLICIES, TRANSLATOR} from '../../tokens';
import {
  SPEED_DRAFT_KEYS,
  accessDraftOf,
  accessDraftOffered,
  accessFromKey,
  priorityDraftOf,
  speedChange,
  speedDraftsError,
  storedSpeedDrafts,
} from './client-access';

export type ClientAccessField = 'access' | 'priority' | 'speed-limit';

export interface ClientAccessChange {
  readonly field: ClientAccessField;
  readonly change: ClientChange;
}

export type ClientAccessDrafts = Readonly<Record<string, string>>;

const DRAFT_KEYS = ['access', 'priority', ...SPEED_DRAFT_KEYS] as const;

type DraftKey = (typeof DRAFT_KEYS)[number];
type StoredDrafts = Readonly<Record<DraftKey, string>>;

/** A client without a stored name gets the default policy, priority 6 and no limit with its first name. */
function effectiveSettings(settings: ClientSettings): ClientSettings {
  return settings.name === null
    ? {...settings, access: {kind: 'permit'}, priority: 6, speedLimit: {kind: 'none'}}
    : settings;
}

/** The segment's policy as the choice "As the segment" names it; null when it is not known. */
export function segmentPolicyLabelOf(
  snapshot: PolicySnapshot | null,
  segmentId: string | null,
  translator: Translator,
): string | null {
  const binding = snapshot === null || segmentId === null
    ? undefined
    : snapshot.segments?.find((entry) => entry.segment === segmentId);

  if (snapshot === null || binding === undefined) {
    return null;
  }

  const choice = binding.choice;

  if (choice.kind === 'policy') {
    return snapshot.policies?.find(({id}) => id === choice.id)?.label ?? choice.id;
  }

  if (choice.kind === 'permit') {
    return translator.t('client-access.access-default');
  }

  return choice.kind === 'deny' ? translator.t('client-access.access-deny') : null;
}

/**
 * The drafts of the access, priority and speed limit of the client in the drawer. They follow the settings of the
 * device until the person types; what was typed stays when the settings are read again.
 */
@Injectable()
export class ClientAccessStore {
  private readonly clients = inject<PluginClients>(DEVICE_CLIENTS);
  private readonly policies = inject(DEVICE_POLICIES);
  private readonly translator = inject<Translator>(TRANSLATOR);
  private readonly mac = signal<string | null>(null);
  private readonly policiesSnapshot = signal<PolicySnapshot | null>(this.policies?.snapshot ?? null);
  /** A choice made by hand is sent even when it equals what a client without a name is shown. */
  private pickedForNew = false;

  /** A host older than the client settings API has no priorities: the drawer shows no section then. */
  public readonly supported = Array.isArray((this.clients as unknown as Record<string, unknown>).priorities);
  public readonly settings = signal<ClientSettings | null>(null);
  public readonly drafts = signal<ClientAccessDrafts>(Object.fromEntries(DRAFT_KEYS.map((key) => [key, ''])));
  public readonly displaySettings = computed(() => {
    const settings = this.settings();

    return settings === null ? null : effectiveSettings(settings);
  });
  public readonly segmentPolicyLabel = computed(() => {
    const settings = this.settings();
    const mac = this.mac()?.toLowerCase();
    const snapshot = this.clients.snapshot;
    const found = settings === null || snapshot === null || snapshot === undefined
      ? undefined
      : [...snapshot.clients, ...snapshot.extenders].find((entry) => entry.mac.toLowerCase() === mac);

    return segmentPolicyLabelOf(this.policiesSnapshot(), found?.segment?.id ?? null, this.translator);
  });
  public readonly accessOptions = computed<readonly ClientAccessOption[]>(() => {
    const shown = this.displaySettings();

    return shown === null
      ? []
      : this.clients.accessOptions(
        shown,
        {
          policies: this.policiesSnapshot(),
          segmentPolicyLabel: this.segmentPolicyLabel(),
        },
      );
  });
  /** The access of the client cannot be written from here: its row is unknown, or no choice is open. */
  public readonly locked = computed(() => {
    const shown = this.displaySettings();

    if (shown === null || !this.supported) {
      return false;
    }

    if (shown.access === null) {
      return true;
    }

    const options = this.accessOptions();

    return options.length === 0 || options.every(({disabled}) => disabled);
  });

  public constructor() {
    const subscription = this.policies?.snapshot$.subscribe((snapshot) => {
      this.policiesSnapshot.set(snapshot);
    });

    inject(DestroyRef).onDestroy(() => subscription?.unsubscribe());

    // A choice or a schedule that the device no longer offers goes back to what the device holds.
    effect(() => {
      const current = this.settings();

      if (current === null || !this.supported) {
        return;
      }

      const locked = this.locked();
      const drafts = untracked(() => this.drafts());
      const stored = this.storedDrafts(current);
      const next: Record<string, string> = {...drafts};

      if (locked || !accessDraftOffered(drafts.access ?? '', current)) {
        next.access = stored.access;
        this.pickedForNew = false;
      }

      const limit = effectiveSettings(current).speedLimit;
      const storedSchedule = limit?.kind === 'limited' ? limit.schedule ?? '' : '';
      const schedule = drafts['speed-schedule'] ?? '';

      if (schedule !== '' && schedule !== storedSchedule && !current.schedules.some(({id}) => id === schedule)) {
        next['speed-schedule'] = storedSchedule;
      }

      if (DRAFT_KEYS.some((key) => next[key] !== drafts[key])) {
        this.drafts.set(next);
      }
    });
  }

  public draft(key: string): string {
    return this.drafts()[key] ?? '';
  }

  public setDraft(key: string, value: string): void {
    if (key === 'access' && this.settings()?.name === null) {
      this.pickedForNew = true;
    }

    this.drafts.update((drafts) => ({...drafts, [key]: value}));
  }

  /**
   * The settings of the device. `keepTyped`: a draft that differs from what the previous settings stored stays, the
   * others take the new ones.
   */
  public use(mac: string, next: ClientSettings, keepTyped: boolean): void {
    const previous = this.settings();
    const stored = this.storedDrafts(next);

    this.mac.set(mac);

    if (previous === null || !keepTyped) {
      this.drafts.set(stored);

      this.pickedForNew = false;
    } else {
      const before = this.storedDrafts(previous);
      const drafts = this.drafts();

      this.drafts.set(
        Object.fromEntries(
          DRAFT_KEYS.map((key) => [key, this.typed(key, drafts, before, previous) ? drafts[key] ?? '' : stored[key]]),
        ),
      );
    }

    this.settings.set(next);
  }

  /** Puts every draft back to what the device holds. */
  public reset(): void {
    const settings = this.settings();

    if (settings !== null) {
      this.drafts.set(this.storedDrafts(settings));

      this.pickedForNew = false;
    }
  }

  /** The changes the drafts stand for; none while the client has no name to hold them. */
  public changes(registered: boolean): readonly ClientAccessChange[] {
    const settings = this.settings();

    if (settings === null || !this.supported || !registered) {
      return [];
    }

    const drafts = this.drafts();
    const stored = this.storedDrafts(settings);
    const range = this.clients.speedLimitRange;
    const shown = effectiveSettings(settings);
    const list: ClientAccessChange[] = [];
    const access = (settings.name === null && this.pickedForNew) || drafts.access !== stored.access;

    if (access && !this.locked()) {
      list.push({field: 'access',
        change: {kind: 'access', access: accessFromKey(drafts.access ?? '') ?? {kind: 'conform'}}});
    }

    if ((drafts.priority ?? '').trim() !== stored.priority.trim()) {
      list.push({field: 'priority', change: {kind: 'priority', priority: Number(drafts.priority)}});
    }

    const limit = speedChange(drafts, shown, range);

    if (limit !== null) {
      list.push({field: 'speed-limit', change: {kind: 'speed-limit', limit}});
    }

    return list;
  }

  /** The message of a speed that cannot be written; Save stays off while it is not empty. */
  public speedError(registered: boolean): string {
    return registered && this.supported
      ? speedDraftsError(this.drafts(), this.clients.speedLimitRange, this.translator)
      : '';
  }

  private storedDrafts(settings: ClientSettings): StoredDrafts {
    const shown = effectiveSettings(settings);

    return {
      access: accessDraftOf(shown),
      priority: priorityDraftOf(shown),
      ...storedSpeedDrafts(shown, this.translator),
    };
  }

  private typed(key: DraftKey, drafts: ClientAccessDrafts, before: StoredDrafts, previous: ClientSettings): boolean {
    if (key === 'access') {
      return (previous.name === null && this.pickedForNew) || drafts.access !== before.access;
    }

    return (drafts[key] ?? '').trim() !== before[key].trim();
  }
}
