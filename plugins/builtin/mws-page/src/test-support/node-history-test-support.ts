import {type Provider, signal} from '@angular/core';
import {vi} from 'vitest';
import {ParentHistoryService} from '../services/parent-history.service';
import {HOST_NAVIGATION} from '../tokens';

/**
 * Providers that let the drawer render its "Connection history" section in tests that are about something else: the
 * history never loads and there is no settings link. Tests of the section itself use the real service.
 */
export function idleNodeHistoryProviders(): Provider[] {
  return [
    {
      provide: HOST_NAVIGATION,
      useValue: {href: () => undefined, navigate: () => false},
    },
    {
      provide: ParentHistoryService,
      useValue: {
        status: signal('idle'),
        history: signal(null),
        watch: () => () => undefined,
        refresh: vi.fn(),
        nodeChanged: vi.fn(),
      },
    },
  ];
}
