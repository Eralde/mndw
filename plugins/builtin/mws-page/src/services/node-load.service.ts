import {Injectable, type Signal, computed, inject} from '@angular/core';
import {type LoadSettings, type NodeLoadResult, assessNodeLoad} from '../domain/mws/airtime-load';
import type {MwsNode} from '../domain/mws/mws.types';
import {LoadThresholdsStore} from './load-thresholds.store';
import {MwsDataService} from './mws-data.service';

function noLoadResult(): NodeLoadResult {
  return {
    wifi24: {kind: 'no-data'},
    wifi5: {kind: 'no-data'},
    worst: {kind: 'no-data'},
    highlighted: false,
  };
}

const NO_LOAD: NodeLoadResult = noLoadResult();

/**
 * Channel load for every node on the map, computed from the latest sample and
 * the threshold settings. An extender whose persistent session is not live is
 * reported as having no data, so a highlight frozen at the last sample never
 * lingers on a stale node.
 */
@Injectable()
export class NodeLoadService {
  private readonly data = inject(MwsDataService);
  private readonly loadSettings = inject(LoadThresholdsStore);

  public readonly results: Signal<ReadonlyMap<string, NodeLoadResult>> = computed(() => {
    const settings = this.loadSettings.settings();
    const results = new Map<string, NodeLoadResult>();
    const visit = (node: MwsNode): void => {
      results.set(node.id, this.assess(node, settings));
      node.children.forEach((link) => visit(link.node));
    };

    this.data.roots().forEach(visit);

    return results;
  });

  public forNode(id: string): NodeLoadResult {
    return this.results().get(id) ?? NO_LOAD;
  }

  private assess(node: MwsNode, settings: LoadSettings): NodeLoadResult {
    if (!node.isController && node.mwsdStatus?.state !== 'live') {
      return NO_LOAD;
    }

    return assessNodeLoad(node.liveTelemetry?.airtime, settings);
  }
}
