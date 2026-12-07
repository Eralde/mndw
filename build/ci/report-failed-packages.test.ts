import {describe, expect, it} from 'vitest';

import {getFailedPackageDirs} from './report-failed-packages';

describe('getFailedPackageDirs', () => {
  it('lists only the packages whose status is failure', () => {
    const summary = {
      executionStatus: {
        '/repo/a': {status: 'passed', duration: 1},
        '/repo/b': {status: 'failure', duration: 1, message: 'command failed with exit code 1'},
        '/repo/c': {status: 'skipped'},
        '/repo/d': {status: 'failure', duration: 1},
      },
    };

    expect(getFailedPackageDirs(summary)).toEqual(['/repo/b', '/repo/d']);
  });

  it('rejects a file that is not a pnpm summary', () => {
    expect(() => getFailedPackageDirs({})).toThrow('executionStatus');
  });
});
