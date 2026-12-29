import type {RciQuery} from '@rci-tools/core';
import type {ClientAccess} from '@mndw/sdk';

const NO = {no: true} as const;

/**
 * The one `ip hotspot host` row that sets how a client may use the internet, for every writer of it: the clients
 * service and `domain.policies`. The bodies are the native client dialog's. The default policy, a schedule and no
 * internet clear what the others use, so the device never keeps a stale pair. A user policy sets no `conform`: the
 * device drops a stored one itself. "As the segment" leaves the stored schedule alone, as the native dialog does.
 */
export function buildHostAccessQuery(mac: string, access: ClientAccess): RciQuery {
  const host = {mac: mac.toLowerCase()};
  const data = (rest: Record<string, unknown>): RciQuery => ({path: 'ip.hotspot.host', data: {...host, ...rest}});

  switch (access.kind) {
    case 'policy':
      return data({permit: true, policy: access.id, schedule: NO});
    case 'deny':
      return data({deny: true, conform: NO, policy: NO, schedule: NO});
    case 'conform':
      return data({conform: true, permit: true, policy: NO});
    case 'schedule':
      return data({permit: true, conform: NO, policy: NO, schedule: access.id});
    default:
      return data({permit: true, conform: NO, policy: NO, schedule: NO});
  }
}
