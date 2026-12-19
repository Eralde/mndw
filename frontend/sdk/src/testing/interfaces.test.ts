import {describe, expect, it} from 'vitest';
import {createTestInterfaceReplies, createTestPluginContext} from './index.js';

const replies = createTestInterfaceReplies({show: {}, sc: {}});

describe('createTestPluginContext device.interfaces', () => {
  it('serves the replies, rejects what the test did not describe and records the calls', async () => {
    const fixture = createTestPluginContext();
    const {interfaces} = fixture.context.device;

    expect(interfaces.replies).toBeNull();
    await expect(interfaces.refresh()).rejects.toThrow('no replies');
    await expect(interfaces.apply([])).resolves.toEqual({kind: 'unchanged', replies: null});
    await expect(interfaces.apply([{path: 'interface.description'}])).rejects.toThrow('not configured');

    fixture.interfaces.setReplies(replies);

    await expect(interfaces.refresh({maxAgeMs: 100})).resolves.toBe(replies);
    expect(interfaces.replies).toBe(replies);
    expect(fixture.interfaces.refreshCalls).toEqual([undefined, {maxAgeMs: 100}]);
    expect(fixture.interfaces.applyCalls).toEqual([[{path: 'interface.description'}]]);
    expect(Object.isFrozen(replies.show)).toBe(true);
    fixture.unmount();
  });

  it('ends replies$ and aborts calls when the context ends', async () => {
    const answer = {kind: 'written', replies} as const;
    const fixture = createTestPluginContext({device: {interfaces: {replies, apply: () => answer}}});
    const {interfaces} = fixture.context.device;
    const seen: unknown[] = [];
    let completed = false;

    interfaces.replies$.subscribe({next: (value) => seen.push(value), complete: () => (completed = true)});

    await expect(interfaces.apply([{path: 'interface.description'}])).resolves.toBe(answer);

    fixture.unmount();

    expect(seen).toEqual([replies]);
    expect(completed).toBe(true);
    expect(interfaces.replies).toBe(replies);
    await expect(interfaces.refresh()).rejects.toMatchObject({name: 'AbortError'});
    await expect(interfaces.apply([{path: 'interface.description'}])).rejects.toMatchObject({name: 'AbortError'});
  });
});
