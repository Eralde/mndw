import type {TileSize, WidgetTile} from '@mndw/sdk';
import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  DestroyRef,
  type OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {HOST_NAVIGATION, TRANSLATOR} from '../../tokens';
import {MwsSummaryWidgetService} from '../../services/mws-summary-widget.service';
import type {MwsWidgetSummary} from '../../domain/mws/widget-summary';

function nodeTableMinimumHeight(summary: MwsWidgetSummary, width: number): number {
  const charactersPerLine = Math.max(12, Math.floor(width / 24));
  const rowHeight = summary.nodes.reduce(
    (height, node) => {
      const lines = Math.ceil((node.name?.length ?? 10) / charactersPerLine);

      return height + Math.max(48, lines * 20 + 8);
    },
    0,
  );

  return 200 + rowHeight;
}

@Component({
  selector: 'mws-summary-widget',
  standalone: true,
  templateUrl: './mws-summary-widget.component.html',
  styleUrls: ['./mws-summary-widget.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class MwsSummaryWidgetComponent implements OnInit {
  public readonly tile = input.required<WidgetTile>();
  protected readonly data = inject(MwsSummaryWidgetService);
  private readonly navigation = inject(HOST_NAVIGATION);
  private readonly translator = inject(TRANSLATOR);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly tileSize = signal<TileSize | null>(null);
  protected readonly summary = computed<MwsWidgetSummary | null>(() => {
    const state = this.data.state();

    return state.kind === 'ready' ? state.summary : null;
  });
  protected readonly compactSummary = computed<boolean>(() => {
    const size = this.tileSize();

    return size?.layout === 'grid' && size.grid?.h === 2;
  });
  protected readonly showProblemLine = computed<boolean>(() => {
    const summary = this.summary();

    if (summary === null || (summary.updates === 0 && summary.offline > 0)) {
      return false;
    }

    const size = this.tileSize();

    return size?.layout !== 'grid' || size.height === null || size.height >= 132;
  });
  protected readonly showNodeTable = computed<boolean>(() => {
    const summary = this.summary();
    const size = this.tileSize();

    if (summary === null || size?.layout !== 'grid' || size.height === null) {
      return false;
    }

    return size.width >= 360 && size.height >= nodeTableMinimumHeight(summary, size.width);
  });

  constructor() {
    effect(() => {
      this.tile().setTitle(this.t('title'));
    });
  }

  public ngOnInit(): void {
    this.tileSize.set(this.tile().size);
    this.tile().size$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((size) => this.tileSize.set(size));
    this.data.start();
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  protected problemLine(summary: MwsWidgetSummary): string {
    if (summary.updates > 0) {
      return this.t('widget.updates', {count: summary.updates});
    }

    return this.t('widget.all-fine');
  }

  protected percent(value: number | null): string {
    return value === null ? '—' : `${Math.round(value)}%`;
  }

  protected openPage(): void {
    this.navigation.navigate({kind: 'plugin-page', plugin: 'mws-page'});
  }
}
