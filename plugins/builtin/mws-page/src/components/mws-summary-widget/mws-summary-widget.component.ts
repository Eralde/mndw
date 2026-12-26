import type {WidgetTile} from '@mndw/sdk';
import {CUSTOM_ELEMENTS_SCHEMA, Component, type OnInit, computed, effect, inject, input} from '@angular/core';
import {HOST_NAVIGATION, TRANSLATOR} from '../../tokens';
import {MwsSummaryWidgetService} from '../../services/mws-summary-widget.service';
import type {MwsWidgetSummary} from '../../domain/mws/widget-summary';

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
  protected readonly summary = computed<MwsWidgetSummary | null>(() => {
    const state = this.data.state();

    return state.kind === 'ready' ? state.summary : null;
  });

  constructor() {
    effect(() => {
      this.tile().setTitle(this.t('title'));
    });
  }

  public ngOnInit(): void {
    this.data.start();
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  protected problemLine(summary: MwsWidgetSummary): string {
    const problems: string[] = [];

    if (summary.offline > 0) {
      problems.push(this.t('widget.offline', {count: summary.offline}));
    }

    if (summary.updates > 0) {
      problems.push(this.t('widget.updates', {count: summary.updates}));
    }

    return problems.length > 0 ? problems.join(' · ') : this.t('widget.all-fine');
  }

  protected openPage(): void {
    this.navigation.navigate({kind: 'plugin-page', plugin: 'mws-page'});
  }
}
