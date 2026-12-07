import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {bindLocale} from '@mndw/sdk/bind-locale';
import './index.css';

type NoticeKey = 'restored' | 'saved';

interface Notice {
  readonly key: NoticeKey;
  readonly count: number;
}

export async function createInstance(el: HTMLElement, ctx: PluginContext): Promise<PluginInstance> {
  const i18n = ctx.i18n;
  const saved = await ctx.storage.instance.get('count');
  const parsed = saved === null ? null : Number.parseInt(saved, 10);
  const restored = parsed !== null && Number.isFinite(parsed) ? parsed : null;
  let count = restored ?? 0;
  let notice: Notice | null = restored === null ? null : {key: 'restored', count: restored};

  el.innerHTML = `
    <div class="demo-page">
      <div class="demo-page__content">
        <div class="demo-page__instance">
          <b id="demo-page-instance-label"></b>
          <span id="demo-page-instance-id"></span>
        </div>
        <p id="demo-page-device"></p>
        <p id="demo-page-vendor"></p>
        <div id="demo-page-counter"></div>
        <div id="demo-page-stored" class="demo-page__notice"></div>
      </div>
      <div class="demo-page__actions">
        <mndw-button id="demo-page-save" variant="primary"></mndw-button>
      </div>
    </div>
  `;

  const instanceLabelEl = el.querySelector<HTMLElement>('#demo-page-instance-label');
  const instanceIdEl = el.querySelector<HTMLElement>('#demo-page-instance-id');
  const deviceEl = el.querySelector<HTMLElement>('#demo-page-device');
  const vendorEl = el.querySelector<HTMLElement>('#demo-page-vendor');
  const counterEl = el.querySelector<HTMLElement>('#demo-page-counter');
  const storedEl = el.querySelector<HTMLElement>('#demo-page-stored');
  const saveBtn = el.querySelector<HTMLElement>('#demo-page-save');

  if (!instanceLabelEl || !instanceIdEl || !deviceEl || !vendorEl || !counterEl || !storedEl || !saveBtn) {
    return {unmount() {}};
  }

  const render = (): void => {
    instanceLabelEl.textContent = i18n.t('instance-id');
    instanceIdEl.textContent = ctx.instanceId;
    deviceEl.textContent = `${i18n.t('device')}: ${ctx.device.info.deviceName}`;
    vendorEl.textContent = `${i18n.t('vendor')}: ${ctx.device.info.vendor}`;
    counterEl.textContent = i18n.t('count', {count});
    storedEl.textContent = notice === null ? '' : i18n.t(notice.key, {count: notice.count});
    saveBtn.textContent = i18n.t('save');
  };

  const unsubscribeLocale = bindLocale(i18n, render);

  const ticker = ctx.timers.createTicker();
  const tickerSubscription = ticker.tick$.subscribe(() => {
    count++;
    counterEl.textContent = i18n.t('count', {count});
  });

  ticker.start(1000);

  saveBtn.addEventListener('click', async () => {
    await ctx.storage.instance.set('count', String(count));
    notice = {key: 'saved', count};
    render();
  });

  return {
    unmount() {
      unsubscribeLocale();
      tickerSubscription.unsubscribe();
      el.replaceChildren();
    },
  };
}
