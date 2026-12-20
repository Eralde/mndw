import {CUSTOM_ELEMENTS_SCHEMA, Component, inject, input} from '@angular/core';
import type {Translator} from '@mndw/sdk';
import type {ClientDetails} from '../../client-details-source';
import {DASH, formatUptime} from '../../format';
import {TRANSLATOR} from '../../tokens';

@Component({
  selector: 'mws-map-client-drawer',
  standalone: true,
  templateUrl: './client-drawer.component.html',
  styleUrls: ['./client-drawer.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class ClientDrawerComponent {
  private readonly translator = inject<Translator>(TRANSLATOR);

  public readonly details = input<ClientDetails | null>(null);

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  protected uptime(seconds: number | null): string {
    return formatUptime(this.translator, seconds);
  }

  protected lastSeen(seconds: number | null): string {
    const duration = formatUptime(this.translator, seconds);

    return duration === DASH ? DASH : this.t('drawer.last-seen-value', {duration});
  }

  protected value(value: string | null): string {
    return value ?? DASH;
  }
}
