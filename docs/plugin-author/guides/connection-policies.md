# Connection policies

`ctx.device.domain.policies` is the host's typed model for router connection policies and their client and segment
bindings. The host reads and writes these settings through RCI, so plugins use the same policy labels and device
rules without building wire queries themselves.

## Check that the host provides the service

An SDK 0.8 plugin can run on an older mndw host. Call `domainService` once when the plugin mounts and show an update
message when the service is missing:

```ts
import {domainService, type PluginContext, type PluginPolicies} from '@mndw/sdk';

export function getPolicies(ctx: PluginContext, showUpdateMndw: () => void): PluginPolicies | undefined {
  const policies = domainService(ctx, 'policies');

  if (policies === undefined) {
    showUpdateMndw();

    return undefined;
  }

  return policies;
}
```

The service is available for the lifetime of that plugin context. `snapshot` is the latest good read, or `null`
before the first read. `snapshot$` emits each snapshot and completes when the context ends.

Each parsed section is available even if another section is unsupported. When the host cannot parse a section,
that section is `null` and `snapshot.issues` identifies it. A `null` `connections` inventory means the host has not
read interfaces with `ip global` yet, so `UNKNOWN_MEMBER` checks are skipped. Any section issue makes
`snapshot.writable` false; `apply()` then rejects with `PolicyWriteError` code `UNSUPPORTED` before sending writes.
Parsed sections remain read-only while any issue exists.

```ts
import type {PluginContext, PluginPolicies, PolicySnapshot} from '@mndw/sdk';

export async function readPolicies(
  ctx: PluginContext,
  policies: PluginPolicies,
  showPolicies: (snapshot: PolicySnapshot) => void,
  showReadError: () => void,
): Promise<() => void> {
  const subscription = policies.snapshot$.subscribe((snapshot) => showPolicies(snapshot));

  try {
    const snapshot = await policies.refresh({signal: ctx.signal});

    showPolicies(snapshot);
  } catch {
    showReadError();
  }

  return () => subscription.unsubscribe();
}
```

Pass a signal when a request should stop waiting after a view or context closes. A read already sent by the host is
shared with other callers and is not canceled for them.

## Apply typed changes

`PolicyChange` has five kinds:

- `create`: label, multipath, auto-include, and ordered members for a new policy.
- `update`: policy id and any changed label, multipath, auto-include, or members.
- `delete`: policy id. The device moves clients and segments that use it to the default policy.
- `bind-host`: client MAC and choice. A `policy`, `permit` or `deny` choice also removes the schedule the client had
  ("internet by schedule" in `domain.clients`), as the native client dialog does. `conform` leaves a stored schedule alone. `domain.policies` shows a scheduled client as
  `permit`: a page that sends the choice it shows removes the schedule.
- `bind-segment`: segment id and choice. A segment cannot use the `conform` choice.

Choices are `{kind: 'policy', id}`, `{kind: 'permit'}` for the default policy, `{kind: 'deny'}` for no internet, and
`{kind: 'conform'}` for a client to follow its segment. Member order is meaningful inside a policy. Leave out
`rate-limit`; the service keeps limits already configured on the device.

```ts
import type {PolicyApplyResult, PolicyChange, PluginContext, PluginPolicies, PolicySnapshot} from '@mndw/sdk';

export async function updatePolicies(
  ctx: PluginContext,
  policies: PluginPolicies,
  showReadError: () => void,
  handleResult: (result: PolicyApplyResult) => void,
): Promise<void> {
  const changes: readonly PolicyChange[] = [
    {
      kind: 'update',
      id: 'Policy0',
      label: 'Work devices',
      members: [
        {interface: 'ISP0', included: true},
        {interface: 'ISP1', included: false},
      ],
    },
    {kind: 'bind-host', mac: '02:00:00:00:00:01', choice: {kind: 'policy', id: 'Policy0'}},
  ];

  const snapshot: PolicySnapshot | null = policies.snapshot;

  if (snapshot === null) {
    showReadError();

    return;
  }

  const issues = policies.validate(changes, snapshot);

  if (issues.length === 0) {
    const result = await policies.apply(changes, {signal: ctx.signal});

    handleResult(result);
  }
}
```

The host validates again when the queued write reaches its turn, using the newest snapshot. Unknown change kinds and
keys are rejected as `INVALID` with `UNKNOWN_CHANGE`; older hosts do not silently drop fields added by a newer SDK.
Writes are serialized across plugins, saved once, then read again and reconciled.

`PolicyIssue.change` is the zero-based index in the submitted change list. `field` points to the invalid property;
codes without a field refer to the whole change or policy list.

| Code | Field | Meaning |
| --- | --- | --- |
| `LABEL_EMPTY` | `label` | Trimmed label is empty. |
| `LABEL_TOO_LONG` | `label` | Trimmed label exceeds the limit. |
| `LABEL_TAKEN` | `label` | Another policy uses the same label, ignoring case. |
| `TOO_MANY_POLICIES` | — | Change would exceed policy limit. |
| `UNKNOWN_POLICY` | `exists` or `choice` | Policy id is missing from this snapshot or was deleted by an earlier change in this list. |
| `UNKNOWN_MEMBER` | `members` | Interface is absent from the known connection inventory. |
| `DUPLICATE_MEMBER` | `members` | Change names an interface more than once. |
| `CONFORM_NOT_ALLOWED` | `choice` | Segment cannot use the `conform` choice. |
| `UNKNOWN_CHANGE` | — | Change kind or key is unknown to this host. |

## Results and errors

`apply()` resolves with one of these result kinds:

| Kind | Meaning |
| --- | --- |
| `unchanged` | No request was sent. |
| `written` | The host saved and read again. `created` maps create change indexes to device ids; `unconfirmed` lists fields the read did not show. |
| `written-not-reread` | The write and save succeeded, but the next read failed. Keep the saved result visible and offer `refresh()`. |

When `apply()` must read first because no snapshot exists or the last write could not be read back, and that read fails,
it rejects with an error named `PolicyReadError`; no write was sent for this call. Device and transport failures after
writes begin reject with the branded `PolicyWriteError`. Handle its `code`,
`issues`, `failures`, `created`, `snapshot`, and `unconfirmed` fields. `INVALID` and `UNSUPPORTED` mean nothing was
sent. `REFUSED` may be partly applied. `NOT_SAVED` means writes took effect but the device did not save them;
`save()` retries only the save. `created` contains ids for create queries the device accepted before a later write or
save failed. `NO_ANSWER` means state is unknown, so read again before offering another write.

```ts
import {PolicyWriteError, type PolicyChange, type PluginContext, type PluginPolicies} from '@mndw/sdk';

export async function applyPolicies(
  ctx: PluginContext,
  policies: PluginPolicies,
  changes: readonly PolicyChange[],
  showPolicyWriteError: (
    code: string,
    issues: readonly unknown[],
    failures: readonly unknown[],
    created: Readonly<Record<number, string>>,
  ) => void,
  showUnexpectedError: () => void,
): Promise<void> {
  try {
    await policies.apply(changes, {signal: ctx.signal});
  } catch (error) {
    if (error instanceof PolicyWriteError) {
      showPolicyWriteError(error.code, error.issues, error.failures, error.created);
    } else {
      showUnexpectedError();
    }
  }
}
```

For a policy write the service does not model, send it through `ctx.device.rci` and call `refresh()`.

Handle an unknown error code or result kind with a default branch.

