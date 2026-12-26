import {TILE_SIZE_BREAKPOINTS_REM, type TileSize, type WidgetPluginContext} from '@mndw/sdk';
import {bindLocale} from '@mndw/sdk/bind-locale';

export interface TileSizeWidget {
  unmount(): void;
}

type View = 'stat' | 'list' | 'chart';

// The chart's track runs from 0 to this width, so both width cut-offs sit inside it.
const CHART_TRACK_REM = 60;
const DEFAULT_ROOT_FONT_PX = 16;

// JS route: the width class picks what the widget draws. The host measures the tile before `createInstance`, so the
// first render already has the real size.
function viewFor(size: TileSize): View {
  if (size.widthClass === 'narrow') {
    return 'stat';
  }

  return size.widthClass === 'medium' ? 'list' : 'chart';
}

function rootFontPx(): number {
  const px = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);

  return Number.isFinite(px) && px > 0 ? px : DEFAULT_ROOT_FONT_PX;
}

export function mountTileSizeWidget(container: HTMLElement, ctx: WidgetPluginContext): TileSizeWidget {
  const i18n = ctx.i18n;
  const root = document.createElement('div');

  root.className = 'tile-size-widget';

  container.replaceChildren(root);

  let size = ctx.tile.size;

  const renderStat = (): HTMLElement => {
    const stat = document.createElement('div');
    const value = document.createElement('span');
    const caption = document.createElement('span');

    stat.className = 'stat';
    value.className = 'value';
    value.textContent = `${size.width} px`;
    caption.className = 'caption';
    caption.textContent = size.widthClass;

    stat.append(value, caption);

    return stat;
  };

  const renderList = (): HTMLElement => {
    const list = document.createElement('dl');
    const rows: Array<[string, string]> = [
      [i18n.t('layout'), size.layout],
      [i18n.t('width'), `${size.width} px`],
      [i18n.t('height'), size.height === null ? i18n.t('by-content') : `${size.height} px`],
      [i18n.t('grid'), size.grid === null ? i18n.t('none') : `${size.grid.w} × ${size.grid.h}`],
      [i18n.t('width-class'), size.widthClass],
      [i18n.t('height-class'), size.heightClass],
    ];

    list.className = 'list';

    for (const [term, description] of rows) {
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');

      dt.textContent = term;
      dd.textContent = description;

      list.append(dt, dd);
    }

    return list;
  };

  const renderChart = (): HTMLElement => {
    const chart = document.createElement('div');
    const fill = document.createElement('div');
    const trackPx = CHART_TRACK_REM * rootFontPx();
    const percent = (px: number): string => `${Math.min(100, (px / trackPx) * 100)}%`;

    chart.className = 'chart';

    chart.setAttribute('role', 'img');
    chart.setAttribute('aria-label', i18n.t('chart'));

    fill.className = 'fill';
    fill.style.width = percent(size.width);

    chart.append(fill);

    for (const cutOff of Object.values(TILE_SIZE_BREAKPOINTS_REM.width)) {
      const mark = document.createElement('div');

      mark.className = 'mark';
      mark.style.left = percent(cutOff * rootFontPx());

      chart.append(mark);
    }

    return chart;
  };

  const renderNote = (): HTMLElement => {
    const note = document.createElement('p');

    note.className = 'note';
    note.textContent = i18n.t('note');

    return note;
  };

  const render = (): void => {
    const view = viewFor(size);
    const sections = [view === 'stat' ? renderStat() : renderList()];

    if (view === 'chart') {
      sections.push(renderChart());
    }

    sections.push(renderNote());

    root.dataset.view = view;

    root.replaceChildren(...sections);
  };

  const unbindLocale = bindLocale(
    i18n,
    () => {
      ctx.tile.setTitle(i18n.t('title'));
      render();
    },
  );
  const sizeSubscription = ctx.tile.size$.subscribe((next) => {
    size = next;

    render();
  });

  return {
    unmount(): void {
      sizeSubscription.unsubscribe();
      unbindLocale();
      container.replaceChildren();
    },
  };
}
