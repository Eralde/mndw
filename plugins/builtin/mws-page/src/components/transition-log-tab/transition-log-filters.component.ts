import {CUSTOM_ELEMENTS_SCHEMA, Component, inject, input} from '@angular/core';
import type {MndwInput, MndwSelect} from '@mndw/ui';
import {ALL_TRANSITION_EVENT_TYPES} from '../../domain/transition-log/transition-log-filters';
import type {TransitionEventType} from '../../domain/transition-log/transition-log.types';
import {TRANSLATOR} from '../../tokens';
import type {TransitionLogFilterState, TransitionLogTextFilter} from './transition-log-filter-state';

export const EVENT_TYPE_LABELS: Record<TransitionEventType, string> = {
  'connected': 'transition-log.connected',
  'left': 'transition-log.left',
  'transition': 'transition-log.transition',
  'pmk-cache': 'transition-log.pmk-cache',
  'fast-transition': 'transition-log.fast-transition',
};

/**
 * The filter fields and the event types of the transition log. They edit a state the tab owns, so the same form
 * serves the panel in the page and the window of a phone.
 */
@Component({
  selector: 'mws-transition-log-filters',
  standalone: true,
  templateUrl: './transition-log-filters.component.html',
  styleUrls: ['./transition-log-filters.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class TransitionLogFiltersComponent {
  private readonly translator = inject(TRANSLATOR);

  public readonly state = input.required<TransitionLogFilterState>();
  /** The phone arrangement: the fields in two columns, a Reset button and the count, for a window of its own. */
  public readonly windowed = input(false);
  /** The count of entries that match, shown while the list behind the window is out of sight. */
  public readonly count = input<() => string>(() => '');
  /** What the hidden status region of the window speaks: the tab's own text, which new entries never change. */
  public readonly announcement = input<() => string>(() => '');

  protected readonly eventTypes = ALL_TRANSITION_EVENT_TYPES;

  protected t(key: string): string {
    return this.translator.t(key);
  }

  protected eventLabel(type: TransitionEventType): string {
    return this.t(EVENT_TYPE_LABELS[type]);
  }

  protected onText(field: TransitionLogTextFilter, event: Event): void {
    this.state().setText(field, (event.currentTarget as MndwInput).value);
  }

  protected onTime(event: Event): void {
    this.state().setCurrentOnly((event.currentTarget as MndwSelect).value === 'current');
  }
}
