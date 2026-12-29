import {describe, expect, it} from 'vitest';
import {ClientsWriteMemory} from './clients-write-memory.js';

const MAC = '02:00:00:00:00:01';

function memory(): {readonly memory: ClientsWriteMemory; readonly advance: (ms: number) => void} {
  let now = 0;

  return {memory: new ClientsWriteMemory(() => now, 1_000), advance: (ms) => void (now += ms)};
}

describe('the write memory', () => {
  it('shows the written value over a read that still differs, for fields of one client only', () => {
    const {memory: writes} = memory();

    writes.remember(MAC, 'fixed-ip', '192.168.1.50');

    expect(writes.resolve(MAC, 'fixed-ip', null)).toBe('192.168.1.50');
    expect(writes.resolve(MAC, 'name', null)).toBeNull();
    expect(writes.resolve('02:00:00:00:00:02', 'fixed-ip', null)).toBeNull();
  });

  it('forgets the value once a read agrees with it', () => {
    const {memory: writes} = memory();

    writes.remember(MAC, 'fixed-ip', '192.168.1.50');

    expect(writes.resolve(MAC, 'fixed-ip', '192.168.1.50')).toBe('192.168.1.50');
    expect(writes.resolve(MAC, 'fixed-ip', null)).toBeNull();
  });

  it('forgets the value after its time is up', () => {
    const {memory: writes, advance} = memory();

    writes.remember(MAC, 'fixed-ip', '192.168.1.50');
    advance(999);

    expect(writes.resolve(MAC, 'fixed-ip', null)).toBe('192.168.1.50');

    advance(1);

    expect(writes.resolve(MAC, 'fixed-ip', null)).toBeNull();
  });

  it('compares with the given rule and can be cleared', () => {
    const {memory: writes} = memory();
    const sameSet = (left: readonly string[], right: readonly string[]): boolean => {
      return left.length === right.length && left.every((item) => right.includes(item));
    };

    writes.remember(MAC, 'nodes', ['a', 'b']);

    expect(writes.resolve(MAC, 'nodes', ['b', 'a'], sameSet)).toEqual(['b', 'a']);

    writes.remember(MAC, 'nodes', ['a']);
    writes.clear();

    expect(writes.resolve(MAC, 'nodes', [], sameSet)).toEqual([]);
  });
});
