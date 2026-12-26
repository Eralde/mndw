import {type PluginRciManager, RciResponseHelper} from '@mndw/sdk';
import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  type OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import type {MndwCheckbox} from '@mndw/ui';
import {parseZoneEntries} from '../../api/client-wifi-limits';
import type {NodeImpact} from '../../domain/mws/node-impact';
import type {MwsNode} from '../../domain/mws/mws.types';
import {RCI_MANAGER, TRANSLATOR} from '../../tokens';
import {impactText} from '../node-drawer/node-impact-text';

/** What the dialog needs to know about the extender it is about to remove. */
export type NodeRemoveTarget = Pick<MwsNode, 'name' | 'model' | 'isOnline' | 'cid'>;

/** The clean-ups the user chose. A confirmed removal always removes the member; `null` means the user backed out. */
export interface RemoveDecision {
  readonly forgetName: boolean;
  readonly releaseIp: boolean;
}

const EMPTY_IMPACT: NodeImpact = {clients: [], extenders: []};

/**
 * The remove-extender form. The host overlay owns the shell, focus trap and Escape handling; this component only
 * collects the choices and reports them. The drawer does the write, so a failure shows where the user can retry.
 */
@Component({
  selector: 'mws-node-remove-dialog',
  standalone: true,
  templateUrl: './node-remove-dialog.component.html',
  styleUrls: ['./node-remove-dialog.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class NodeRemoveDialogComponent implements OnDestroy {
  private readonly translator = inject(TRANSLATOR);
  private readonly rci = inject<PluginRciManager>(RCI_MANAGER);
  private zoneRead: AbortController | null = null;

  public readonly node = input.required<NodeRemoveTarget>();
  public readonly impact = input<NodeImpact>(EMPTY_IMPACT);
  /** The extender has a fixed IP address, so releasing it is an option. */
  public readonly hasFixedIp = input(false);
  public readonly decided = output<RemoveDecision | null>();

  protected readonly forgetName = signal(false);
  protected readonly releaseIpChoice = signal(false);
  /** Clients that are allowed on this node only. Null until read, and when the read fails: the line is left out. */
  protected readonly pinnedClients = signal<number | null>(null);
  protected readonly impactLines = computed(() => {
    void this.translator.locale;

    return impactText(this.impact(), (key, values) => this.t(key, values));
  });
  /** The native dialog ticks and locks the IP box with the registration: the registration needs the IP released. */
  protected readonly releaseIpChecked = computed(() => this.forgetName() || this.releaseIpChoice());

  public constructor() {
    effect(() => {
      const cid = this.node().cid;

      untracked(() => void this.readPinnedClients(cid));
    });
  }

  protected modelText(): string {
    return this.node().model ?? this.t('drawer.unknown');
  }

  protected onForgetNameChange(event: Event): void {
    this.forgetName.set((event.currentTarget as MndwCheckbox).checked);
  }

  protected onReleaseIpChange(event: Event): void {
    this.releaseIpChoice.set((event.currentTarget as MndwCheckbox).checked);
  }

  protected confirm(): void {
    this.decided.emit({
      forgetName: this.forgetName(),
      releaseIp: this.hasFixedIp() && this.releaseIpChecked(),
    });
  }

  protected cancel(): void {
    this.decided.emit(null);
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  public ngOnDestroy(): void {
    this.zoneRead?.abort();
  }

  /** The firmware drops these entries itself on removal; the line only tells the user what changes for them. */
  private async readPinnedClients(cid: string | null): Promise<void> {
    this.zoneRead?.abort();
    this.pinnedClients.set(null);

    if (cid === null) {
      return;
    }

    const controller = new AbortController();

    this.zoneRead = controller;

    try {
      const responses = await this.rci.query([{path: 'show.sc.mws.zone'}], {signal: controller.signal});
      const answer = Array.isArray(responses) ? responses[0] : undefined;

      if (controller.signal.aborted || answer === undefined || RciResponseHelper.hasErrors(answer)) {
        return;
      }

      // Only a client whose every entry is this node is let onto all nodes by the removal. One that is also allowed
      // on another node stays limited to that one.
      const nodesByMac = new Map<string, Set<string>>();

      for (const entry of parseZoneEntries(answer)) {
        nodesByMac.set(entry.mac, (nodesByMac.get(entry.mac) ?? new Set<string>()).add(entry.cid));
      }

      const pinned = [...nodesByMac.values()].filter((cids) => cids.size === 1 && cids.has(cid));

      this.pinnedClients.set(pinned.length);
    } catch {
      // A failed read leaves the line out; the removal itself does not depend on it.
    }
  }
}
