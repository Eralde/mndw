import {CUSTOM_ELEMENTS_SCHEMA, Component, computed, inject, input, output} from '@angular/core';
import type {MndwCheckbox, MndwInput, MndwSelect} from '@mndw/ui';
import type {MwsNode} from '../../domain/mws/mws.types';
import {
  type PortPicture,
  type PortPictureColumn,
  parsePortAppearance,
  portPictureColumn,
} from '../../domain/mws/port-appearance';
import type {MwsMemberPort} from '../../api/rci.types';
import {type MwsPortRole, isWritableWlanId} from '../../api/mws-rci-write';
import {isValidIpv4} from '../../api/ipv4';
import {PRIMARY_SEGMENT_ID} from '../../api/node-edit-state';
import {type MwsWriteResult, MwsWriteService} from '../../services/mws-write.service';
import {
  type NodeEditDraft,
  type NodeSettingsNetwork,
  type NodeSettingsSegment,
  NodeSettingsStore,
  networkField,
} from '../../services/node-settings.store';
import {TRANSLATOR} from '../../tokens';
import {settingsBands} from './settings-networks';

interface SaveTask {
  field: string;
  /** What a message without device text calls the field; defaults to the field key. */
  label?: string;
  run: () => Promise<MwsWriteResult>;
  commit: () => void;
  /** The re-read is wanted whenever the commands changed the running config, not only after a failed flash save. */
  alwaysReconcile?: boolean;
}

const BAND_LABEL_KEYS: Record<string, 'edit-dialog.band-24' | 'edit-dialog.band-5'> = {
  0: 'edit-dialog.band-24',
  1: 'edit-dialog.band-5',
};

function roleEquals(left: MwsPortRole | undefined, right: MwsPortRole | undefined): boolean {
  if (left === right) {
    return true;
  }

  return typeof left === 'object'
    && left !== null
    && typeof right === 'object'
    && right !== null
    && left.segment === right.segment;
}

function roleValue(role: MwsPortRole): string {
  if (typeof role === 'string') {
    return role;
  }

  return role.segment === PRIMARY_SEGMENT_ID ? 'primary' : `segment:${role.segment}`;
}

function parseRole(value: string): MwsPortRole {
  if (value === 'disabled' || value === 'primary') {
    return value;
  }

  return {segment: value.startsWith('segment:') ? value.slice('segment:'.length) : value};
}

function hasFailedSave(result: MwsWriteResult): boolean {
  return result.steps.some((step) => step.step === 'save' && !step.ok);
}

/** Some command of the write took effect in the running config, even when the flash save or a later command failed. */
function changedRunningConfig(result: MwsWriteResult): boolean {
  return result.ok || result.steps.some((step) => step.step !== 'save' && step.ok);
}

@Component({
  selector: 'mws-node-settings',
  standalone: true,
  templateUrl: './node-settings.component.html',
  styleUrls: ['./node-settings.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class NodeSettingsComponent {
  private readonly translator = inject(TRANSLATOR);
  private readonly write = inject(MwsWriteService);
  protected readonly store = inject(NodeSettingsStore);

  public readonly node = input<MwsNode | null>(null);
  public readonly retryRequested = output<void>();
  public readonly retryNetworksRequested = output<void>();
  public readonly reconcileRequested = output<void>();
  /** At least one field changed the device's running config (the flash save may still have failed). */
  public readonly saved = output<void>();
  protected readonly pictureColumn = computed<PortPictureColumn>(() => portPictureColumn(this.node()?.ports ?? []));

  protected saving = false;
  protected saveSuccess = false;

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  protected draft(): NodeEditDraft | null {
    return this.store.draft();
  }

  protected segmentOptions(): NodeSettingsSegment[] {
    return this.store.segments();
  }

  protected portOptionValue(segmentId: string): string {
    return segmentId === PRIMARY_SEGMENT_ID ? 'primary' : `segment:${segmentId}`;
  }

  protected channelOptions(): string[] {
    const options = this.node()?.fwUpdateSandboxes.map((sandbox) => sandbox.name) ?? [];
    const current = this.draft()?.updateChannel;

    if (current !== null && current !== undefined && current !== '' && !options.includes(current)) {
      options.push(current);
    }

    return options;
  }

  protected picture(port: MwsMemberPort): PortPicture {
    return parsePortAppearance(port.appearance);
  }

  protected networks(): NodeSettingsNetwork[] {
    return this.store.networks();
  }

  /** Bands with a checkbox. None: the extender reports no band list, and the networks are read only. */
  protected bands(): string[] {
    return settingsBands(this.node()?.wirelessBands ?? []);
  }

  protected bandLabel(band: string): string {
    const key = BAND_LABEL_KEYS[band];

    return key === undefined ? band : this.t(key);
  }

  protected networkField(network: NodeSettingsNetwork): string {
    return networkField(network.id);
  }

  /**
   * Retry resends the draft, so it only makes sense while the draft still differs from the device. After a partial
   * write the re-read can win and leave nothing to send: the error stays, and switching a box asks again.
   */
  protected networkRetryable(network: NodeSettingsNetwork): boolean {
    return this.store.fieldDirty(networkField(network.id));
  }

  protected networkEditable(network: NodeSettingsNetwork): boolean {
    return isWritableWlanId(network.id) && this.bands().length > 0;
  }

  protected bandOn(network: NodeSettingsNetwork, band: string): boolean {
    return !this.store.networkDisabledBands(network.id).includes(band);
  }

  /** Every band is off, in the draft: the extender will not broadcast this network at all. */
  protected networkSilent(network: NodeSettingsNetwork): boolean {
    const bands = this.bands();

    return bands.length > 0 && bands.every((band) => !this.bandOn(network, band));
  }

  protected networkStatusKey(
    network: NodeSettingsNetwork,
  ): 'edit-dialog.network-active' | 'edit-dialog.network-off' | 'edit-dialog.network-off-schedule' {
    return network.status === 'active'
      ? 'edit-dialog.network-active'
      : network.status === 'off'
      ? 'edit-dialog.network-off'
      : 'edit-dialog.network-off-schedule';
  }

  protected portRole(port: number): string {
    const role = this.draft()?.portRoles.find((entry) => entry.port === port)?.role ?? 'primary';

    return roleValue(role);
  }

  protected fieldError(field: string): string | null {
    return this.store.fieldState(field).error;
  }

  protected fieldSucceeded(field: string): boolean {
    return this.store.fieldState(field).success;
  }

  protected fieldSaving(field: string): boolean {
    return this.store.fieldState(field).saving;
  }

  protected hasFieldErrors(): boolean {
    return Object.values(this.store.fieldStates()).some((state) => state.error !== null);
  }

  public saveChanges(): void {
    void this.save();
  }

  public cancelChanges(): void {
    this.reset();
  }

  public isSaving(): boolean {
    return this.saving;
  }

  protected onNameInput(event: Event): void {
    this.store.setName((event.currentTarget as MndwInput).value);
    this.clearStatus('name');
  }

  protected onStaticIpToggle(event: Event): void {
    this.store.setStaticIpEnabled((event.currentTarget as MndwCheckbox).checked);
    this.clearStatus('static-ip');
  }

  protected onStaticIpInput(event: Event): void {
    this.store.setStaticIp((event.currentTarget as MndwInput).value);
    this.clearStatus('static-ip');
  }

  protected onChannelChange(event: Event): void {
    const value = (event.currentTarget as MndwSelect).value;

    this.store.setUpdateChannel(value === '' ? null : value);
    this.clearStatus('update-channel');
  }

  protected onPortChange(port: number, event: Event): void {
    this.store.setPortRole(port, parseRole((event.currentTarget as MndwSelect).value));
    this.clearStatus(`port-${port}`);
  }

  protected onBandChange(network: NodeSettingsNetwork, band: string, event: Event): void {
    this.store.setNetworkBand(network.id, band, (event.currentTarget as MndwCheckbox).checked);
    this.clearStatus(networkField(network.id));
  }

  protected retry(): void {
    this.retryRequested.emit();
  }

  protected retryNetworks(): void {
    this.retryNetworksRequested.emit();
  }

  protected retryField(field: string): void {
    if (!this.saving && this.store.reconciliation() === 'idle') {
      void this.save(field);
    }
  }

  protected retryReconciliation(): void {
    this.store.retryReconciliation();
    this.reconcileRequested.emit();
  }

  protected reset(): void {
    if (!this.saving && this.store.reconciliation() === 'idle') {
      this.store.resetDraft();

      this.saveSuccess = false;
    }
  }

  public saveDisabled(): boolean {
    const draft = this.draft();

    return this.saving
      || draft === null
      || this.store.loadState() !== 'ready'
      || this.store.segmentsState() !== 'ready'
      || this.store.reconciliation() !== 'idle'
      || !this.store.hasChanges();
  }

  protected async save(onlyField?: string): Promise<void> {
    const node = this.node();
    const baseline = this.store.baseline();
    const draft = this.draft();

    if (node === null || baseline === null || draft === null || this.saveDisabled()) {
      return;
    }

    if (
      (onlyField === undefined || onlyField === 'static-ip')
      && draft.staticIpEnabled
      && !isValidIpv4(draft.staticIp ?? '')
    ) {
      this.store.fail('static-ip', this.t('edit-dialog.ip-invalid'));

      return;
    }

    this.saveSuccess = false;

    const tasks: SaveTask[] = [];
    const name = draft.name.trim();

    if ((onlyField === undefined || onlyField === 'name') && draft.name !== baseline.name) {
      tasks.push({
        field: 'name',
        run: () => this.write.setName(node.mac, name === '' ? null : name),
        commit: () => {
          this.store.setName(name);
          this.store.commit('name');
        },
      });
    }

    if (
      (onlyField === undefined || onlyField === 'static-ip')
      && (draft.staticIpEnabled !== baseline.staticIpEnabled || draft.staticIp !== baseline.staticIp)
    ) {
      const staticIp = draft.staticIp?.trim() ?? '';

      tasks.push({
        field: 'static-ip',
        run: () => this.write.setStaticIP(node.mac, draft.staticIpEnabled ? staticIp : undefined),
        commit: () => {
          this.store.setStaticIp(staticIp);
          this.store.commit('static-ip');
        },
      });
    }

    if (onlyField === undefined || onlyField === 'update-channel') {
      if (draft.updateChannel !== baseline.updateChannel) {
        tasks.push({
          field: 'update-channel',
          run: () => this.write.setUpdateChannel(node.mac, draft.updateChannel ?? undefined),
          commit: () => this.store.commit('update-channel'),
        });
      }
    }

    const baselineRoles = new Map(baseline.portRoles.map((entry) => [entry.port, entry.role]));
    const draftRoles = new Map(draft.portRoles.map((entry) => [entry.port, entry.role]));

    for (const port of node.ports) {
      const previous = baselineRoles.get(port.index) ?? 'primary';
      const next = draftRoles.get(port.index) ?? 'primary';

      if ((onlyField === undefined || onlyField === `port-${port.index}`) && !roleEquals(previous, next)) {
        tasks.push({
          field: `port-${port.index}`,
          run: () => this.write.setPortRole(node.mac, String(port.index), previous, next),
          commit: () => this.store.commit(`port-${port.index}`),
        });
      }
    }

    const bands = this.bands();

    for (const network of this.store.networks()) {
      const field = networkField(network.id);

      if (
        (onlyField !== undefined && onlyField !== field)
        || bands.length === 0
        || !isWritableWlanId(network.id)
        || !this.store.fieldDirty(field)
      ) {
        continue;
      }

      // A band the extender does not report cannot be sent. It is dropped from the draft too, so the re-read is
      // compared with what was sent.
      for (const band of this.store.networkDisabledBands(network.id)) {
        if (!bands.includes(band)) {
          this.store.setNetworkBand(network.id, band, true);
        }
      }

      const previous = this.store.networkDisabledBands(network.id, true);
      const next = this.store.networkDisabledBands(network.id);

      tasks.push({
        field,
        label: network.name,
        run: () => this.write.setNetworkBands(node.mac, network.id, previous, next, bands),
        commit: () => this.store.commit(field),
        alwaysReconcile: true,
      });
    }

    if (tasks.length === 0) {
      return;
    }

    this.saving = true;

    tasks.forEach((task) => this.store.markSaving(task.field));

    const results = await Promise.allSettled(tasks.map((task) => task.run()));
    const reconciliationFields: string[] = [];
    let failed = false;

    results.forEach((result, index) => {
      const task = tasks[index];

      if (task === undefined) {
        return;
      }

      if (result.status === 'fulfilled' && result.value.ok) {
        task.commit();
      } else {
        failed = true;

        const message = result.status === 'fulfilled'
          ? this.writeError(result.value, task.label ?? task.field)
          : result.reason instanceof Error
          ? result.reason.message
          : this.t('edit-dialog.save-partial');

        this.store.fail(task.field, message);
      }

      if (
        result.status === 'fulfilled'
        && (task.alwaysReconcile === true ? changedRunningConfig(result.value) : hasFailedSave(result.value))
      ) {
        reconciliationFields.push(task.field);
      }
    });

    this.saving = false;
    this.saveSuccess = !failed && !this.hasFieldErrors();

    if (results.some((result) => result.status === 'fulfilled' && changedRunningConfig(result.value))) {
      this.saved.emit();
    }

    if (reconciliationFields.length > 0) {
      this.store.beginReconciliation(reconciliationFields);
      this.reconcileRequested.emit();
    }
  }

  private clearStatus(field: string): void {
    this.store.clearField(field);

    this.saveSuccess = false;
  }

  private writeError(result: MwsWriteResult, field: string): string {
    const message = result.steps
      .flatMap((step) => step.status)
      .find((status) => status.status === 'error' && status.message.trim() !== '')?.message;

    return message ?? this.t('edit-dialog.field-error', {field});
  }
}
