import {Component, type OnDestroy, effect, inject, signal} from '@angular/core';
import {type ExtraFeaturesPopoverController, openExtraFeaturesPopover} from './extra-features-popover';
import {HOST_NAVIGATION, OVERLAY, TRANSLATOR} from '../tokens';
import {MwsDataService} from '../services/mws-data.service';

@Component({
  selector: 'mws-extra-features-badge',
  standalone: true,
  templateUrl: './extra-features-badge.component.html',
  styleUrls: ['./extra-features-badge.component.scss'],
})
export class ExtraFeaturesBadgeComponent implements OnDestroy {
  protected readonly data = inject(MwsDataService);
  protected readonly navigation = inject(HOST_NAVIGATION);
  protected readonly popoverOpen = signal(false);
  private readonly overlay = inject(OVERLAY);
  private readonly translator = inject(TRANSLATOR);
  private popoverController: ExtraFeaturesPopoverController | null = null;

  public constructor() {
    effect(() => {
      const availability = this.data.extraFeaturesAvailability();
      const setupReasons = this.data.extraFeaturesSetupReasons();

      this.popoverController?.update(availability, setupReasons);
    });
  }

  public ngOnDestroy(): void {
    this.popoverController?.close();

    this.popoverController = null;
  }

  protected extraFeaturesTone(): 'neutral' | 'info' | 'success' | 'warning' {
    const state = this.data.extraFeaturesPresentation();

    return state === 'active'
      ? 'success'
      : state === 'incompatible' || state === 'taking-longer'
      ? 'warning'
      : state === 'checking' || state === 'starting'
      ? 'info'
      : 'neutral';
  }

  protected extraFeaturesBadgeText(): string {
    return this.t(`extra-features.badge.${this.data.extraFeaturesPresentation()}`);
  }

  protected extraFeaturesIcon(): string {
    const state = this.data.extraFeaturesPresentation();

    return state === 'active'
      ? '✓'
      : state === 'incompatible' || state === 'taking-longer'
      ? '!'
      : state === 'checking' || state === 'starting'
      ? '…'
      : 'i';
  }

  protected openExtraFeatures(event: Event): void {
    const anchor = event.currentTarget;

    if (!(anchor instanceof HTMLElement)) {
      return;
    }

    if (this.popoverController !== null) {
      this.popoverController.close();

      return;
    }

    const controller = openExtraFeaturesPopover(
      this.overlay,
      anchor,
      this.data.extraFeaturesAvailability(),
      (key, values) => this.t(key, values),
      this.navigation,
      this.data.extraFeaturesSetupReasons(),
    );

    this.popoverController = controller;

    this.popoverOpen.set(true);
    void controller.closed.then(() => {
      if (this.popoverController === controller) {
        this.popoverController = null;

        this.popoverOpen.set(false);
      }
    });
  }

  private t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }
}
