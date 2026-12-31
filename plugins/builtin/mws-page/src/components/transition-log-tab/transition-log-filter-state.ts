import {type Signal, computed, signal} from '@angular/core';
import {
  ALL_TRANSITION_EVENT_TYPES,
  type TransitionLogFilters,
  countActiveTransitionLogFilters,
} from '../../domain/transition-log/transition-log-filters';
import type {TransitionEventType} from '../../domain/transition-log/transition-log.types';

/** The filters the person types into. */
export type TransitionLogTextFilter = 'client' | 'source' | 'target';

/**
 * What the person typed and chose in the filters. The tab owns one, and both places that show the fields (the panel
 * in the page, the window on a phone) edit this same object, so turning the phone never loses a value.
 */
export class TransitionLogFilterState {
  public readonly selectedEventTypes = signal<readonly TransitionEventType[]>(ALL_TRANSITION_EVENT_TYPES);
  public readonly client = signal('');
  public readonly source = signal('');
  public readonly target = signal('');
  public readonly currentSince = signal<number | null>(null);

  public readonly filters: Signal<TransitionLogFilters> = computed(() => ({
    eventTypes: this.selectedEventTypes(),
    client: this.client(),
    source: this.source(),
    target: this.target(),
    currentSince: this.currentSince(),
  }));
  public readonly activeCount: Signal<number> = computed(() => countActiveTransitionLogFilters(this.filters()));

  /** `onChange` runs after every change the person makes, for the status region that speaks the new count. */
  constructor(private readonly onChange: () => void) {}

  public isEventTypeSelected(type: TransitionEventType): boolean {
    return this.selectedEventTypes().includes(type);
  }

  public toggleEventType(type: TransitionEventType): void {
    this.selectedEventTypes.update((types) =>
      types.includes(type) ? types.filter((entry) => entry !== type) : [...types, type]
    );

    this.onChange();
  }

  public setText(field: TransitionLogTextFilter, value: string): void {
    this[field].set(value);

    this.onChange();
  }

  /** "Current" keeps the entries since now; "all" lifts the limit. */
  public setCurrentOnly(currentOnly: boolean): void {
    this.currentSince.set(currentOnly ? Date.now() : null);

    this.onChange();
  }

  public reset(): void {
    this.client.set('');
    this.source.set('');
    this.target.set('');
    this.currentSince.set(null);
    this.selectedEventTypes.set(ALL_TRANSITION_EVENT_TYPES);

    this.onChange();
  }
}
