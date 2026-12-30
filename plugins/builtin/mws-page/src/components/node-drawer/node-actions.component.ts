import {
  ApplicationRef,
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  ElementRef,
  type OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import {BackendError, type OverlayService} from '@mndw/sdk';
import {REBOOT_WAIT_LIMIT_MS} from '../../domain/mws/connection-state';
import {computeNodeImpact} from '../../domain/mws/node-impact';
import type {MwsNode} from '../../domain/mws/mws.types';
import {openNodeRemoveDialog} from '../../open-node-remove-dialog';
import {MwsDataService} from '../../services/mws-data.service';
import {type MwsRebootResult, type MwsWriteResult, MwsWriteService} from '../../services/mws-write.service';
import {OVERLAY, TRANSLATOR} from '../../tokens';
import {impactSentences, impactText} from './node-impact-text';

type RebootPhase = 'idle' | 'confirming' | 'sending' | 'waiting';
type RemovePhase = 'idle' | 'choosing' | 'removing';
type NoticeTone = 'info' | 'warning' | 'error';

interface Notice {
  readonly tone: NoticeTone;
  readonly key: string;
  /** A second sentence that says why, as another catalog key. */
  readonly reasonKey?: string;
  /** The extender's own words (device language), appended after the catalog text. */
  readonly deviceMessage?: string;
}

const REBOOT_STARTED_NOTICE: Notice = {tone: 'info', key: 'node-actions.reboot-started'};

/** The first message a failed step carries. `mwsd`'s own error text is never passed through here. */
function failedStepMessage(result: MwsWriteResult): string | null {
  const steps = Array.isArray(result.steps) ? result.steps : [];

  for (const step of steps) {
    if (step.ok) {
      continue;
    }

    for (const status of Array.isArray(step.status) ? step.status : []) {
      if (typeof status.message === 'string' && status.message.trim() !== '') {
        return status.message;
      }
    }
  }

  return null;
}

/** Backend failures that come after the request left: the extender may already be restarting. */
const TRANSPORT_CODES: ReadonlySet<string> = new Set(['REQUEST_TIMEOUT', 'BAD_GATEWAY', 'INVALID_RESPONSE']);

/**
 * Whether a thrown error leaves it open that the reboot command was sent. A timeout, a bad gateway answer, an
 * unreadable answer, or a dropped connection (the browser's `TypeError`) can all follow a request that left. The
 * gate errors of the backend client (not approved, blocked, unknown route, ...) and the service's own `Error`s are
 * raised before anything is sent.
 */
function mayHaveReachedExtender(error: unknown): boolean {
  if (error instanceof BackendError) {
    return TRANSPORT_CODES.has(error.code);
  }

  return error instanceof TypeError;
}

/**
 * The drawer's "Actions" section for an extender: reboot (through `mwsd`) and remove from the Wi-Fi System. The
 * controller never gets this section.
 */
@Component({
  selector: 'mws-node-actions',
  standalone: true,
  templateUrl: './node-actions.component.html',
  styleUrls: ['./node-actions.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class NodeActionsComponent implements OnDestroy {
  private readonly translator = inject(TRANSLATOR);
  private readonly overlay = inject<OverlayService>(OVERLAY);
  private readonly appRef = inject(ApplicationRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly data = inject(MwsDataService);
  private readonly write = inject(MwsWriteService);

  private observedMac: string | null = null;
  private sawOffline = false;
  private sawRebootingState = false;
  private waitTimer: ReturnType<typeof setTimeout> | null = null;
  private focusTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  public readonly node = input.required<MwsNode>();
  /** A settings save or a re-read is running: the actions wait for it. */
  public readonly busy = input(false);
  /** The extender has a fixed IP address, which the remove form may release. */
  public readonly hasFixedIp = input(false);
  /** The extender was removed (its member entry is gone from the controller's list). */
  public readonly removed = output<void>();

  protected readonly rebootPhase = signal<RebootPhase>('idle');
  protected readonly removePhase = signal<RemovePhase>('idle');
  protected readonly notice = signal<Notice | null>(null);
  protected readonly removeError = signal<Notice | null>(null);

  /**
   * `mwsd` knows about a reboot the local phase does not: after a page reload, or when another browser started it.
   * The button then behaves as during the local phase.
   */
  private readonly rebootingByMwsd = computed(() => this.node().connectionState === 'rebooting');
  /**
   * What the drawer says under the button. A notice of this component wins: it may be a stronger one (the reboot
   * failed, or is not confirmed). Without one, the text of a started reboot stays for as long as `mwsd` reports the
   * reboot, so it is there after the drawer was closed and opened again, after a page reload, and in another browser.
   */
  protected readonly visibleNotice = computed<Notice | null>(() => {
    return this.notice() ?? (this.rebootingByMwsd() ? REBOOT_STARTED_NOTICE : null);
  });
  protected readonly rebootHint = computed<string | null>(() => {
    if (this.rebootPhase() !== 'idle' || this.rebootingByMwsd()) {
      return null;
    }

    if (this.data.extraFeaturesAvailability() !== 'active') {
      return this.t('node-actions.reboot-needs-extra');
    }

    return this.node().isOnline ? null : this.t('node-actions.offline');
  });
  protected readonly rebootDisabled = computed(() => {
    const node = this.node();

    return this.busy()
      || node.deleted
      || node.cid === null
      || this.rebootHint() !== null
      || this.rebootPhase() !== 'idle'
      || this.rebootingByMwsd()
      || this.removePhase() !== 'idle';
  });
  protected readonly removeDisabled = computed(() => {
    return this.busy()
      || this.node().deleted
      || this.removePhase() !== 'idle'
      || this.rebootPhase() === 'confirming'
      || this.rebootPhase() === 'sending';
  });

  public constructor() {
    effect(() => {
      const node = this.node();

      untracked(() => this.observeNode(node));
    });
  }

  protected rebootLabel(): string {
    const phase = this.rebootPhase();

    const rebooting = phase === 'sending' || phase === 'waiting' || this.rebootingByMwsd();

    return this.t(rebooting ? 'node-actions.rebooting' : 'node-actions.reboot');
  }

  protected removeLabel(): string {
    return this.t(this.removePhase() === 'removing' ? 'node-actions.removing' : 'node-actions.remove');
  }

  protected noticeText(notice: Notice): string {
    return [
      this.t(notice.key),
      notice.reasonKey === undefined ? null : this.t(notice.reasonKey),
      notice.deviceMessage ?? null,
    ].filter((part): part is string => part !== null).join(' ');
  }

  protected async reboot(): Promise<void> {
    const node = this.node();
    const cid = node.cid;

    if (this.rebootDisabled() || cid === null) {
      return;
    }

    this.notice.set(null);
    this.rebootPhase.set('confirming');

    const impact = computeNodeImpact(this.data.roots(), node.id);
    const message = [
      this.t('node-actions.reboot-message', {name: node.name}),
      ...impactSentences(
        impactText(impact, (key, values) => this.t(key, values)),
      ),
    ].join(' ');
    const confirmed = await this.overlay.confirm({
      title: this.t('node-actions.reboot-title', {name: node.name}),
      message,
      confirmLabel: this.t('node-actions.reboot'),
      cancelLabel: this.t('drawer.cancel'),
      danger: true,
    });

    if (this.destroyed) {
      return;
    }

    if (!confirmed) {
      this.rebootPhase.set('idle');

      return;
    }

    this.rebootPhase.set('sending');
    this.focusHeading();

    let outcome: MwsRebootResult;

    try {
      outcome = await this.write.rebootNode(cid);
    } catch (error: unknown) {
      if (this.destroyed) {
        return;
      }

      this.rebootPhase.set('idle');
      this.notice.set(
        mayHaveReachedExtender(error)
          ? {tone: 'warning', key: 'node-actions.reboot-unconfirmed'}
          : {tone: 'error', key: 'node-actions.reboot-failed'},
      );

      return;
    }

    if (this.destroyed) {
      return;
    }

    this.applyRebootOutcome(outcome);
  }

  protected async remove(): Promise<void> {
    if (this.removeDisabled()) {
      return;
    }

    const node = this.node();

    this.removeError.set(null);
    this.removePhase.set('choosing');

    const hasFixedIp = this.hasFixedIp();
    const decision = await openNodeRemoveDialog(
      this.overlay,
      this.appRef,
      this.t('node-actions.remove-title', {name: node.name}),
      {node, impact: computeNodeImpact(this.data.roots(), node.id), hasFixedIp},
    );

    if (this.destroyed) {
      return;
    }

    if (decision === null) {
      this.removePhase.set('idle');

      return;
    }

    this.removePhase.set('removing');
    this.focusHeading();

    const current = this.node();

    try {
      const result = await this.write.removeExtender(current, {...decision, hasFixedIp});
      const steps = Array.isArray(result.steps) ? result.steps : [];

      if (steps.some((step) => step.step === 'remove-member' && step.ok)) {
        if (!this.destroyed) {
          this.removePhase.set('idle');
          this.removed.emit();
        }

        return;
      }

      this.failRemove(failedStepMessage(result));
    } catch {
      // The reason is mndw's own technical text, or the device's; the user gets the catalog sentence.
      this.failRemove(null);
    } finally {
      this.data.refreshNow();
    }
  }

  public ngOnDestroy(): void {
    this.destroyed = true;

    this.clearWaitTimer();

    if (this.focusTimer !== null) {
      clearTimeout(this.focusTimer);

      this.focusTimer = null;
    }
  }

  /**
   * The host gives focus back to the button that opened the confirm, and that button turns disabled while the action
   * runs. Focus moves to the section heading so keyboard users keep their place. It waits a tick so it comes after the
   * host's own restore.
   */
  private focusHeading(): void {
    if (this.focusTimer !== null) {
      clearTimeout(this.focusTimer);
    }

    this.focusTimer = setTimeout(
      () => {
        this.focusTimer = null;

        this.host.nativeElement.querySelector<HTMLElement>('[data-focus-target]')?.focus({preventScroll: true});
      },
      0,
    );
  }

  private failRemove(deviceMessage: string | null): void {
    if (this.destroyed) {
      return;
    }

    this.removePhase.set('idle');
    this.removeError.set({
      tone: 'error',
      key: 'node-actions.remove-failed',
      ...(deviceMessage === null ? {} : {deviceMessage}),
    });
  }

  private applyRebootOutcome(outcome: MwsRebootResult): void {
    switch (outcome.kind) {
      case 'started':
        this.sawOffline = false;
        this.sawRebootingState = false;

        this.rebootPhase.set('waiting');
        this.notice.set(REBOOT_STARTED_NOTICE);
        this.armWaitTimer();
        this.data.refreshNow();

        return;
      case 'rejected': {
        const deviceMessage = failedStepMessage(outcome.result);

        this.fail({
          tone: 'error',
          key: 'node-actions.reboot-failed',
          ...(deviceMessage === null ? {} : {deviceMessage}),
        });

        return;
      }
      case 'in-progress':
        this.fail({tone: 'info', key: 'node-actions.reboot-busy'});

        return;
      case 'unconfirmed':
        this.fail({tone: 'warning', key: 'node-actions.reboot-unconfirmed'});

        return;
      case 'session-unavailable':
        this.fail({tone: 'error', key: 'node-actions.reboot-failed', reasonKey: 'status.power-disabled-session'});

        return;
      case 'not-permitted':
        this.fail({
          tone: 'error',
          key: 'node-actions.reboot-failed',
          reasonKey: 'extra-features.popover.blocked.capability.body',
        });

        return;
      case 'failed':
        // `mwsd`'s message is English technical text, so it is not shown.
        this.fail({tone: 'error', key: 'node-actions.reboot-failed'});

        return;
    }
  }

  private fail(notice: Notice): void {
    this.rebootPhase.set('idle');
    this.notice.set(notice);
  }

  /**
   * The reboot button stays disabled for as long as the node's connection state says "rebooting", the same state the
   * map, the labels and the power sliders read. The state ends when the page has proved the reboot over (the uptime
   * fell, or `mwsd` saw the session come back) or after `REBOOT_WAIT_LIMIT_MS`. Until the first poll shows the
   * state, the local waiting phase bridges the gap. A node that went offline and came back also ends it.
   */
  private observeNode(node: MwsNode): void {
    if (this.observedMac !== node.mac) {
      this.observedMac = node.mac;

      this.clearWaitTimer();
      this.rebootPhase.set('idle');
      this.removePhase.set('idle');
      this.notice.set(null);
      this.removeError.set(null);

      return;
    }

    if (this.rebootPhase() !== 'waiting') {
      return;
    }

    if (node.connectionState === 'rebooting') {
      this.sawRebootingState = true;
    } else if (this.sawRebootingState && this.data.extraFeaturesAvailability() === 'active') {
      // A failed poll clears the state too, which says nothing about the reboot.
      this.endReboot();

      return;
    }

    if (!node.isOnline) {
      this.sawOffline = true;
    } else if (this.sawOffline) {
      this.endReboot();
    }
  }

  private armWaitTimer(): void {
    this.clearWaitTimer();

    this.waitTimer = setTimeout(() => this.endReboot(), REBOOT_WAIT_LIMIT_MS);
  }

  private endReboot(): void {
    this.clearWaitTimer();
    this.rebootPhase.set('idle');
    this.notice.set(null);
  }

  private clearWaitTimer(): void {
    if (this.waitTimer !== null) {
      clearTimeout(this.waitTimer);

      this.waitTimer = null;
    }
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }
}
