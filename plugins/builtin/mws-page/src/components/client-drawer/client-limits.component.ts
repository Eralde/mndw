import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import {type Translator} from '@mndw/sdk';
import type {ClientDetails} from '../../client-details-source';
import {type ClientBandSegment, type ClientLimitNode, ClientLimitsStore} from './client-limits.store';
import {TRANSLATOR} from '../../tokens';

let nextClientLimitsId = 0;

@Component({
  selector: 'mws-client-limits',
  standalone: true,
  templateUrl: './client-limits.component.html',
  styleUrls: ['./client-limits.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class ClientLimitsComponent {
  private readonly translator = inject<Translator>(TRANSLATOR);
  private readonly injector = inject(Injector);
  private readonly idPrefix = `mws-client-limits-${++nextClientLimitsId}`;
  private readonly retryLoadingStatus = viewChild<ElementRef<HTMLElement>>('retryLoadingStatus');

  public readonly store = inject(ClientLimitsStore);
  public readonly details = input.required<ClientDetails>();
  public readonly pending = input(false);
  public readonly retryRequested = output<void>();

  protected readonly nodeHeadingId = `${this.idPrefix}-nodes-heading`;
  protected readonly nodeHintId = `${this.idPrefix}-nodes-hint`;
  protected readonly bandHeadingId = `${this.idPrefix}-bands-heading`;
  protected readonly bandHintId = `${this.idPrefix}-bands-hint`;

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  protected sectionLabel(): string {
    return this.store.bandSegments().length > 0
      ? `${this.t('client-limits.nodes')}, ${this.t('client-limits.bands')}`
      : this.t('client-limits.nodes');
  }

  protected bandSelectLabel(segment: ClientBandSegment): string {
    return this.store.multipleSegments()
      ? this.t('client-limits.segment', {name: segment.label})
      : this.t('client-limits.bands');
  }

  protected nodeConnectedNow(node: ClientLimitNode): boolean {
    const current = this.details();

    return current.connected && current.node.mac.toLowerCase() === node.mac.toLowerCase();
  }

  protected showControls(): boolean {
    return this.store.snapshot() !== null
      && (this.store.state() === 'ready' || this.store.state() === 'loading');
  }

  protected onNodeChange(cid: string, event: Event): void {
    const checked = (event.currentTarget as HTMLInputElement & {checked: boolean}).checked;

    this.store.setNodeChecked(cid, checked);
  }

  protected onBandChange(segment: string, event: Event): void {
    this.store.setBandValue(segment, (event.currentTarget as HTMLSelectElement & {value: string}).value);
  }

  protected retryLimits(): void {
    this.retryRequested.emit();

    if (this.store.state() === 'loading') {
      afterNextRender(() => this.retryLoadingStatus()?.nativeElement.focus(), {injector: this.injector});
    }
  }
}
