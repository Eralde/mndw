import {describe, expect, it, vi} from 'vitest';

import {beginSettingsVisit, checkRepository, checkRepositoryOncePerVisit} from './repository-check.js';

function clientWith(refresh: () => Promise<unknown> = () => Promise.resolve({})) {
  return {refreshRepository: vi.fn(refresh)} as never as {refreshRepository: ReturnType<typeof vi.fn>};
}

describe('repository check', () => {
  it('runs one request at a time and frees the place when it fails', async () => {
    let finish: (value: unknown) => void = () => undefined;
    const client = clientWith(() => new Promise((resolve) => (finish = resolve)));
    const first = checkRepository(client as never);
    const second = checkRepository(client as never);

    expect(client.refreshRepository).toHaveBeenCalledOnce();

    finish({});
    await Promise.all([first, second]);

    client.refreshRepository.mockResolvedValue({});
    client.refreshRepository.mockRejectedValueOnce(new Error('down'));

    await expect(checkRepository(client as never)).rejects.toThrow('down');
    await checkRepository(client as never);

    expect(client.refreshRepository).toHaveBeenCalledTimes(3);
  });

  it('is asked for once per visit to the settings', async () => {
    const client = clientWith();

    await checkRepositoryOncePerVisit(client as never);

    expect(checkRepositoryOncePerVisit(client as never)).toBeNull();

    beginSettingsVisit();
    await checkRepositoryOncePerVisit(client as never);

    expect(client.refreshRepository).toHaveBeenCalledTimes(2);
  });
});
