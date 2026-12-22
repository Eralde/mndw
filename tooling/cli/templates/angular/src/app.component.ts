// __MNDW_BACKEND_ONLY_START__
import {CUSTOM_ELEMENTS_SCHEMA, Component, InjectionToken, inject, input, signal} from '@angular/core';
import {TRANSLATOR} from '@mndw/sdk/angular';
// __MNDW_BACKEND_ONLY_END__
// __MNDW_NO_BACKEND_START__
import {CUSTOM_ELEMENTS_SCHEMA, Component, InjectionToken, input} from '@angular/core';
// __MNDW_NO_BACKEND_END__
import type {PluginContext} from '@mndw/sdk';

export const PLUGIN_CONTEXT = new InjectionToken<PluginContext>('PLUGIN_CONTEXT');

@Component({
  selector: 'app-root',
  standalone: true,
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <section class="__MNDW_NAME__"
      style="padding:var(--mndw-space-4);font-family:var(--mndw-font-sans);color:var(--mndw-text);background:var(--mndw-surface)">
      <p>Device: {{ deviceName() }}</p>
      <!-- __MNDW_BACKEND_ONLY_START__ -->
      <mndw-button variant="primary" type="button" (click)="load()">
        {{ translator.t('action.call-backend') }}
      </mndw-button>
      <p data-testid="backend-result" role="status" aria-live="polite">
        @if (backendError()) {
          {{ translator.t('error.backend-unavailable') }}
        } @else if (backendMessage() !== undefined) {
          {{ translator.t('status.backend-response') }}: {{ backendMessage() }}
        } @else {
          {{ translator.t('status.backend-response') }}
        }
      </p>
      <!-- __MNDW_BACKEND_ONLY_END__ -->
    </section>
  `,
})
export class AppComponent {
  // __MNDW_BACKEND_ONLY_START__
  private readonly ctx = inject(PLUGIN_CONTEXT);
  protected readonly translator = inject(TRANSLATOR);
  // __MNDW_BACKEND_ONLY_END__
  public readonly deviceName = input('');
  // __MNDW_BACKEND_ONLY_START__
  protected readonly backendMessage = signal<string | undefined>(undefined);
  protected readonly backendError = signal(false);
  // __MNDW_BACKEND_ONLY_END__

  // __MNDW_BACKEND_ONLY_START__
  protected async load(): Promise<void> {
    try {
      const response = await this.ctx.backend.call<{message: string}>('hello', {as: 'json'});

      this.backendMessage.set(response.message);
      this.backendError.set(false);
    } catch {
      this.backendMessage.set(undefined);
      this.backendError.set(true);
    }
  }
  // __MNDW_BACKEND_ONLY_END__
}
