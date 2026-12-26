import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {bindLocale} from '@mndw/sdk/bind-locale';

/**
 * Minimal vanilla widget: a live ticking clock rendered with plain DOM against host tokens.
 * No framework, no backend, no RCI — the vanilla tile for the four-framework dashboard and a
 * clean mount/unmount reference.
 */
export function createInstance(el: HTMLElement, ctx: PluginContext): PluginInstance {
  const i18n = ctx.i18n;
  // The root fills the tile body and is an inline-size container, so `cqw` in the time style follows the tile
  // width. A size container would lose its height where the body takes its content height (the mobile flow).
  const containerStyle = `
    display: flex;
    align-items: center;
    justify-content: safe center;
    container-type: inline-size;
    height: 100%;
    color: var(--mndw-text-subtle);
  `;

  // The caption-size floor fits the 12-character time at the minimum tile; 13cqw scales it up, and the clamp reaches
  // 28px at a width of about 215px. The height is not a term: a 2-row tile body is taller than the 28px × 1.15 line.
  // type-exception: adaptive-metric
  const timeStyle = `font-size: clamp(var(--mndw-type-caption-size), 13cqw, var(--mndw-type-metric-size));
    font-weight: var(--mndw-type-metric-weight);
    line-height: 1.15;
    font-family: var(--mndw-font-mono, sans-serif);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  `;

  el.innerHTML = `
    <div style="${containerStyle}">
      <time data-mndw-clock style="${timeStyle}"></time>
    </div>
  `;

  const timeEl = el.querySelector<HTMLTimeElement>('[data-mndw-clock]');

  const render = (): void => {
    if (ctx.kind === 'widget') {
      ctx.tile.setTitle(i18n.t('title'));
    }

    if (timeEl) {
      timeEl.textContent = i18n.formatDate(new Date(), {timeStyle: 'medium'});

      timeEl.setAttribute('aria-label', i18n.t('title'));
    }
  };

  const unsubscribeLocale = bindLocale(i18n, render);

  const ticker = ctx.timers.createTicker();
  const subscription = ticker.tick$.subscribe(() => {
    render();
  });

  ticker.start(1000);

  return {
    unmount(): void {
      subscription.unsubscribe();
      unsubscribeLocale();
      ticker.destroy();

      el.innerHTML = '';
    },
  };
}
