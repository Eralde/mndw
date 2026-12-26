import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {bindLocale} from '@mndw/sdk/bind-locale';
import './index.css';

type NoticeKey = 'restored' | 'saved';

interface Notice {
  readonly key: NoticeKey;
  readonly count: number;
}

const PLUGIN_NAME = 'demo-page';

const mountTile = (el: HTMLElement, ctx: PluginContext): PluginInstance => {
  const i18n = ctx.i18n;

  el.innerHTML = `
    <div class="demo-page demo-page--tile">
      <div class="demo-page__instance">
        <b id="demo-tile-instance-label"></b>
        <span id="demo-tile-instance-id"></span>
      </div>
      <p id="demo-tile-hint" class="demo-page__hint"></p>
      <div class="demo-page__actions">
        <mndw-button id="demo-tile-open" variant="primary"></mndw-button>
      </div>
    </div>
  `;

  const instanceLabelEl = el.querySelector<HTMLElement>('#demo-tile-instance-label');
  const instanceIdEl = el.querySelector<HTMLElement>('#demo-tile-instance-id');
  const hintEl = el.querySelector<HTMLElement>('#demo-tile-hint');
  const openBtn = el.querySelector<HTMLElement>('#demo-tile-open');

  if (!instanceLabelEl || !instanceIdEl || !hintEl || !openBtn) {
    return {unmount() {}};
  }

  const render = (): void => {
    instanceLabelEl.textContent = i18n.t('instance-id');
    instanceIdEl.textContent = ctx.instanceId;
    hintEl.textContent = i18n.t('tile-hint');
    openBtn.textContent = i18n.t('open-page');
  };

  const unsubscribeLocale = bindLocale(i18n, render);
  const onOpen = (): void => {
    ctx.navigation.navigate({kind: 'plugin-page', plugin: PLUGIN_NAME});
  };

  openBtn.addEventListener('click', onOpen);

  return {
    unmount() {
      unsubscribeLocale();
      openBtn.removeEventListener('click', onOpen);
      el.replaceChildren();
    },
  };
};

const mountPage = async (el: HTMLElement, ctx: PluginContext): Promise<PluginInstance> => {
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

  saveBtn.addEventListener(
    'click',
    async () => {
      await ctx.storage.instance.set('count', String(count));

      notice = {key: 'saved', count};

      render();
    },
  );

  return {
    unmount() {
      unsubscribeLocale();
      tickerSubscription.unsubscribe();
      el.replaceChildren();
    },
  };
};

export async function createInstance(el: HTMLElement, ctx: PluginContext): Promise<PluginInstance> {
  if (ctx.kind === 'widget') {
    return mountTile(el, ctx);
  }

  return mountPage(el, ctx);
}
