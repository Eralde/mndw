import type {RciQuery} from '@rci-tools/core';
import type {ClientAccess} from '@mndw/sdk';
import {describe, expect, it} from 'vitest';
import nativeBodies from './fixtures/native-hotspot-host-bodies.json';
import {buildHostAccessQuery} from './hotspot-host-queries.js';

const MAC = 'aa:bb:cc:dd:ee:ff';

function nativeBody(query: RciQuery): unknown {
  return query.path.split('.').reduceRight<unknown>((inner, key) => ({[key]: inner}), query.data ?? {});
}

const CHOICES: readonly {readonly name: keyof typeof nativeBodies; readonly access: ClientAccess}[] = [
  {name: 'deny', access: {kind: 'deny'}},
  {name: 'schedule', access: {kind: 'schedule', id: 'schedule0'}},
  {name: 'conform', access: {kind: 'conform'}},
  {name: 'policy', access: {kind: 'policy', id: 'Policy0'}},
  {name: 'default', access: {kind: 'permit'}},
];

describe('ip hotspot host access builder', () => {
  it.each(CHOICES)('sends the native $name body', ({name, access}) => {
    expect([nativeBody(buildHostAccessQuery(MAC.toUpperCase(), access))]).toEqual(nativeBodies[name]);
  });
});
