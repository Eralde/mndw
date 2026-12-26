// @vitest-environment happy-dom

import 'zone.js';
import '@angular/compiler';
import {Component, InjectionToken, inject, signal} from '@angular/core';
import {afterEach, describe, expect, it} from 'vitest';
import type {PagePluginContext} from '../context.js';
import {createTestPluginContext} from '../testing/plugin-context.js';
import {createAngularPluginInstance} from './mount-plugin-instance.js';

const CONTEXT = new InjectionToken<PagePluginContext>('context');
const macrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

@Component({selector: 'leave-probe', standalone: true, template: '<span>{{ state() }}</span>'})
class LeaveProbe {
  protected readonly state = signal('idle');

  constructor() {
    inject(CONTEXT).navigation.guard({
      canLeave: () => {
        this.state.set('asked');

        return Promise.resolve(false);
      },
    });
  }
}

describe('an Angular page that registers a leave guard', () => {
  let host: HTMLElement | undefined;

  afterEach(() => host?.remove());

  it('shows the state a canLeave call set, without a manual change detection', async () => {
    const fixture = createTestPluginContext({kind: 'page'});

    host = document.createElement('div');

    document.body.append(host);

    const instance = await createAngularPluginInstance(
      host,
      {
        rootComponent: LeaveProbe,
        providers: [{provide: CONTEXT, useValue: fixture.context}],
      },
    );

    await macrotask();
    expect(host.textContent).toBe('idle');

    // The host asks from outside Angular, not from a handler Angular knows about.
    await expect(fixture.requestLeave()).resolves.toBe(false);
    await macrotask();

    expect(host.textContent).toBe('asked');

    void instance.unmount();
    fixture.unmount();
  });
});
