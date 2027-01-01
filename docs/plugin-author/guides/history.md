# History

A plugin can record numbers and events on the device and read them back later: an hour, a week or three months after.
This is the plugin's **history**. The backend writes it. The page reads it with `ctx.history` and draws a chart.

The guide builds one plugin from the manifest to the chart: a **connection monitor**. Its backend pings a host once a
minute and records whether the host answered and how long it took. It also records an event when the connection goes
down or comes back. Its page shows the round trip time of the last 24 hours, the share of time the host was up and the
list of outages.

## When to use it

| You need | Use |
| --- | --- |
| The value the device has now | The live data: [RCI](/guides/rci-api), [network interfaces](/guides/interfaces), [clients](/guides/clients), [mesh nodes](/guides/mws). Nothing is recorded; ask again when you need it. |
| The plugin's settings or its last state, read whole and replaced whole | `storage`: [`ctx.storage`](/guides/frontend-lifecycle) in the page, `storage` in a [backend](/reference/host-api#storage). |
| What a number was at 3 am yesterday, or how it changed over a week | History. |

Use history for numbers that you measure over time and events that you want to list: round trip time, signal level,
bytes per client, the times when a link went down. Do not use it for settings, for files, or for data that you need
exactly: it keeps a summary of the samples, not each sample, and a gauge value is stored with about 7 digits.

Three things to know before you start:

- **The backend writes, the page only reads.** History needs a [service backend](/guides/backends) that runs all the
  time. A plugin with no backend cannot declare history.
- **The person decides.** History is written only while **Background telemetry** is on in Settings → General. It is
  off until the person turns it on, and it needs a Background device access session first. See [What the person can change](#what-the-person-can-change).
- **The device decides how much is kept.** The space is shared by all plugins and the person sets its size. Old
  detailed records are deleted first. See [Steps and retention](#steps-and-retention).

## Start

Make the plugin in your plugins project (see [project setup](/guides/project-setup)), and add `@mndw/ui` for the type
that the page imports:

```sh
npx mndw create connection-monitor --type page --framework vanilla --backend lua
cd connection-monitor
npm i -D @mndw/ui
```

The files you write are `manifest.json`, `backend/main.lua` and `src/index.ts`; the blocks below replace the starter's
files. The starter also has `src/l10n.test.ts` and `check/hello.js`, which test the starter's code. Delete both, and the
`check-backend` script in `package.json` that runs `hello.js`.

The backend runs `ping`. It is an Entware program, and mndw does not use the device's own `ping`: install it with
Entware on the device, as [Programs](/reference/host-api#programs) says.

## Declare the series

A **series** is one stream of records with a name. Declare each series in `manifest.json`, under `history.series`.
There are three kinds:

| Kind | What the backend writes | What a bucket keeps |
| --- | --- | --- |
| `gauge` | The value now: a round trip time, a signal level, a temperature. | The average, the smallest, the largest and the last value, and how many samples there were. |
| `counter` | The total so far: bytes sent since the device started. It only grows. | How much the total grew during the bucket. |
| `event` | A single record: "the link went down". | The record as it is, with its time. |

A **bucket** holds the records of one step: for a `1m` series, one minute.

The connection monitor has a gauge `wan` and an event series `outages`. A hosted backend (Lua, C, C++ or Nim) also
lists the `history` service in `hostServices`. Pinging needs the `process` service and the `exec:ping` capability. A
hosted backend needs at least one route: `state` answers what the last ping said, so that you can check the backend by
hand. The page does not call it.

<!-- history-guide: manifest -->
```json
{
  "manifestVersion": 1,
  "name": "connection-monitor",
  "version": "0.1.0",
  "type": "page",
  "label": "Connection monitor",
  "route": "/connection-monitor",
  "entry": "index.js",
  "capabilities": ["exec:ping"],
  "history": {
    "series": [
      {
        "id": "wan",
        "kind": "gauge",
        "step": "1m",
        "fields": [{"name": "up"}, {"name": "rtt", "unit": "ms"}]
      },
      {"id": "outages", "kind": "event", "types": ["down", "up"]}
    ]
  },
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "runtime": "embedded-lua",
    "hostServices": {"history": 1, "process": 1},
    "command": "backend/main.lua",
    "routes": [{"id": "state", "transport": "http", "method": "GET", "path": "state"}]
  }
}
```

A backend that is its own program (Go, or any language, `native-standalone`) has no `hostServices`. It declares the
series in the same way and talks to the history over a socket; see [Service backend](/guides/service-backend#history).

What each key means:

| Key | Meaning |
| --- | --- |
| `id` | The name of the series: a lowercase letter, then lowercase letters, digits and `-`, up to 32 characters. |
| `kind` | `gauge`, `counter` or `event`. |
| `step` | The width of the finest bucket: `1m` or `5m`. Not for events. Samples that arrive in the same step become one bucket. |
| `fields` | The numbers of one sample, 1 to 8. A field has a `name` (lowercase letter, then lowercase letters, digits and `_`, up to 32 characters) and an optional `unit`. Not for events. |
| `unit` | A label for people, such as `ms` or `bytes`, 1 to 16 characters. The store does not use it. It is part of the layout, see [What happens at an update](#what-happens-at-an-update). |
| `keyed` | `true`: the series keeps a separate row for each key, such as a client's MAC address. Not for events. |
| `maxKeys` | The most keys that a keyed series keeps at once, 1 to 1024. 64 when left out. Needs `keyed`. |
| `types` | The names of the events the backend may write, 1 to 32, written like an `id`. Events only. |

A plugin declares 1 to 16 series. A series that counts traffic for every client looks like this:

<!-- history-guide: traffic-series -->
```json
{
  "id": "traffic",
  "kind": "counter",
  "step": "5m",
  "keyed": true,
  "maxKeys": 256,
  "fields": [{"name": "rx", "unit": "bytes"}, {"name": "tx", "unit": "bytes"}]
}
```

The approval screen tells the person how many series the plugin keeps.

## Write from a backend

A backend writes with one call for samples and one for events. The call, the language and the arguments change; the
rules do not.

**Samples.** A sample has a value for **every** field of the series, and for a keyed series a `key`: 1 to 64 characters
of letters, digits and `. : _ -`. A MAC address is fine. A call carries 1 to 1,024 samples, and they all get the time
at which the call arrives. You may write more often than the step: the samples of one step are merged.

- A gauge sample holds the value now. A field that has no value this time is written as JSON `null` (`mndw.json.null`
  in Lua). That is not the same as 0, see [No value and 0](#no-value-and-0). A sample in which every field is `null`
  is refused, and a field that is left out is refused too.
- A counter sample holds the **total so far**, as the device reports it, a whole number from 0 to 2^53. The store
  keeps the last total of each key, on disk too, and records the difference:
  - The first sample of a key, and the first one after more than 24 hours without a sample of that key, only sets the
    starting point: it adds 0.
  - A total that is lower than the stored one is a reset, for example when an interface was restarted or the device
    rebooted and counts from 0 again: the new total counts in full as gained, and the bucket gets `reset: true`.
  - Any other sample adds the difference to the stored total, all in the bucket of that sample. This holds after mndw or
    the device restarts too, so a chart can show one high bucket after a pause. If a rebooted device is already above
    the stored total when its first sample comes, only the difference counts and `reset` stays `false`.

  When the pause is longer than a step, the buckets before the high one are empty (`sum` is `null`). A page that draws
  a rate can divide the high bucket by the pause and its own step, or leave it out of the scale of the chart and say
  that it covers a pause.

**Events.** An event has a `type` that the series declares. It may have a `key` and a number `value`. `agoMs`, from 0
to 600,000, says that it happened that many milliseconds ago, for the case where you learn about it late. A series
accepts 60 events a minute.

Here is the backend of the connection monitor. It runs `ping` every minute and writes one sample. It writes an event
when the state changes. It must keep working when a write fails, so it keeps the state that the history holds: the
newest event tells it after a restart, and an event that could not be written is tried again at the next tick. An event
that was late gets the time of the next successful try. When telemetry has been off for an hour, that is the time when
it is turned on again. A missing `ping` is not an outage: the backend logs it and records nothing.

<!-- lua-example: connection-monitor -->
```lua
local mndw = require("mndw")

local HOST = "1.1.1.1"
local DAYS_100_MS = 100 * 24 * 60 * 60 * 1000

local up = nil           -- what the last ping said, for GET /state
local rtt = nil
local recorded = nil     -- the state that the newest event in the history tells
local last_problem = nil -- the last problem in the log, so that it is logged once

local function log_once(problem)
  if problem ~= nil and problem ~= last_problem then
    mndw.log(problem)
  end

  last_problem = problem
end

-- One ping. Returns true and the round trip time in milliseconds, false when the host did not answer, or nil and a
-- text when ping itself could not run. That is not an outage.
local function ping()
  local result, code, message = mndw.process.capture({path = "ping", args = {"-c", "1", "-W", "2", HOST}, timeout = 5})

  if result == nil then
    return nil, "ping: " .. code .. ": " .. message
  end

  if result.code ~= 0 then
    return false
  end

  return true, tonumber(result.stdout:match("time=([%d%.]+)"))
end

-- After a start the plugin does not know what it recorded last. The newest event tells.
local function read_recorded()
  local now_ms = math.floor(mndw.time() * 1000)
  local answer, code, message = mndw.history.events("outages", {
    fromMs = math.max(0, now_ms - DAYS_100_MS), toMs = now_ms + 1, limit = 1,
  })

  if answer == nil then
    return nil, code, message
  end

  recorded = answer.events[1] == nil or answer.events[1].type == "up"

  return true
end

local function record()
  local answered, detail = ping()

  if answered == nil then
    log_once(detail)

    return
  end

  up = answered
  rtt = answered and detail or nil

  local ok, code, message = mndw.history.write_samples("wan", {
    {values = {up = up and 1 or 0, rtt = rtt or mndw.json.null}},
  })

  if ok and recorded == nil then
    ok, code, message = read_recorded()
  end

  if ok and recorded ~= up then
    ok, code, message = mndw.history.write_event("outages", {type = up and "up" or "down"})

    -- Only now: when the write fails, the next minute tries again.
    if ok then
      recorded = up
    end
  end

  log_once(not ok and "history: " .. code .. ": " .. message or nil)
end

mndw.http("GET", "/state", function()
  return {json = {up = up == nil and mndw.json.null or up, rtt = rtt or mndw.json.null}}
end)

mndw.every(60, record)
mndw.after(1, record)
```

When the host does not answer, the sample says `up = 0` and `rtt = null`. A missing round trip time is not a round trip
time of 0 ms, so it must not pull the average down.

The calls in each language:

| Backend | Where |
| --- | --- |
| Lua | [`mndw.history`](/guides/lua-backend#history) and the [host API reference](/reference/host-api#history) |
| C and C++ | [History in the C++ guide](/guides/cpp-backend#history) |
| Nim | [History in the Nim guide](/guides/nim-backend#history) |
| Go and other programs | [History in the service guide](/guides/service-backend#history) |

If a write fails, keep running. The next tick tries again. [Errors](#errors) says what each failure means.

## Read in the page

The page reads with `ctx.history`. It has three calls:

| Call | Reads |
| --- | --- |
| `query(series, options)` | The buckets of a gauge or counter series. |
| `events(series, options)` | The records of an event series, newest first, at most 1,000. |
| `status()` | Whether the plugin may write now, how much space it uses and what the store had to drop. |

Every time is **UTC milliseconds** since 1970, what `Date.now()` returns. A `from` in seconds is rejected with
`INVALID`. A call that is made after the page has unmounted rejects with an `AbortError`, not a `HistoryError`.

A gauge answer holds, for each key and each field, five arrays with one entry for each time in `times`: `avg`, `min`,
`max`, `last` and `count`. A series without keys has the one key `''`. A counter answer holds `sum`, `count` and
`reset`. Check `kind` to tell them apart.

The page below reads the last 24 hours in 5-minute steps and draws the round trip time with the
[line chart](/ui/line-chart) of `@mndw/ui`. It works out the share of time up, and lists the outages. It asks again once
a minute with `ctx.timers`.

<!-- history-guide: page -->
```ts
import {HistoryError, type PluginContext, type PluginInstance} from '@mndw/sdk';
import type {MndwChartPoint} from '@mndw/ui';

const HOUR = 60 * 60 * 1000;

interface Day {
  readonly from: number;
  readonly to: number;
  readonly rtt: MndwChartPoint[];
  readonly uptime: number;
  readonly outages: readonly {readonly timeMs: number; readonly type: string}[];
}

async function loadDay(ctx: PluginContext, signal: AbortSignal): Promise<Day> {
  const to = Date.now();
  const from = to - 24 * HOUR;
  const [wan, outages] = await Promise.all([
    ctx.history.query('wan', {from, to, step: '5m', signal}),
    ctx.history.events('outages', {from, to, limit: 20, signal}),
  ]);

  if (wan.kind !== 'gauge') {
    throw new Error('The series "wan" is not a gauge.');
  }

  const up = wan.keys['']?.up;
  const rtt = wan.keys['']?.rtt;
  let weighted = 0;
  let samples = 0;

  // A bucket with no samples has the average NaN and the count 0. Skip it, and weight the others by their count.
  for (const [index, count] of (up?.count ?? []).entries()) {
    if (count > 0) {
      weighted += (up?.avg[index] ?? 0) * count;
      samples += count;
    }
  }

  return {
    from,
    to,
    // NaN stays NaN: the chart leaves a gap where the host did not answer, and draws no zero.
    rtt: wan.times.map((time, index) => ({time, value: rtt?.avg[index] ?? NaN})),
    uptime: samples === 0 ? NaN : weighted / samples,
    outages: outages.events,
  };
}

export function createInstance(container: HTMLElement, ctx: PluginContext): PluginInstance {
  const summary = document.createElement('p');
  const chart = document.createElement('mndw-line-chart');
  const list = document.createElement('ul');

  chart.setAttribute('aria-label', 'Round trip time, last 24 hours');
  chart.style.width = '100%';
  chart.valueFormatter = (value) => `${value.toFixed(1)} ms`;
  container.append(summary, chart, list);

  const loop = ctx.timers.createRefreshLoop({
    intervalMs: 60_000,
    load: (signal) => loadDay(ctx, signal),
    onSuccess: (day) => {
      summary.textContent = Number.isNaN(day.uptime)
        ? 'No data yet.'
        : `Up ${(day.uptime * 100).toFixed(1)} % of the last 24 hours.`;
      chart.series = [{id: 'rtt', label: 'Round trip time', color: 'accent', data: day.rtt}];
      chart.domain = {start: day.from, end: day.to};
      list.replaceChildren(
        ...day.outages.map((event) => {
          const item = document.createElement('li');

          item.textContent = `${new Date(event.timeMs).toLocaleString()}: ${event.type}`;

          return item;
        }),
      );
    },
    onError: (error) => {
      summary.textContent = error instanceof HistoryError && error.code === 'UNAVAILABLE'
        ? 'History is not ready yet. Trying again in a minute.'
        : 'History could not be read.';
    },
  });

  loop.start({immediate: true});

  return {
    unmount: (): void => {
      loop.stop();
      container.replaceChildren();
    },
  };
}
```

Things the page above relies on:

- **The uptime is weighted by `count`.** A bucket that holds 5 samples counts more than a bucket that holds 1. Adding
  the averages and dividing by the number of buckets gives the wrong answer.
- **An empty bucket is `NaN`, never `0`.** A gauge answer has `NaN` in `avg`, `min`, `max` and `last` and `0` in
  `count`. `NaN !== NaN`, so test with `Number.isNaN`. A line chart ends the line at a non-finite value, so a gap in the
  data is a gap in the chart.
- **The first bucket can start before `from`.** Times are aligned to the step. In steps of `1m`, `5m` and `1h` that
  bucket is then empty. A `1d` bucket holds the hours from `from` on.
- **The page does not poll by itself.** Every call is one request that is never cached. Use `ctx.timers` for a
  refresh, as the page does.
- **The page can read when writing is paused.** With Background telemetry off the page still gets what was recorded.
  `status().enabled` tells whether the backend may write now, so the page can say "history is paused".

A series that is not keyed has the key `''`. For a keyed series, pass `keys` to ask for some of them. Without `keys`
you get every key that has data. A traffic series then reads like this:

```ts
const day = 24 * 60 * 60 * 1000;
const to = Date.now();
const traffic = await ctx.history.query('traffic', {from: to - 7 * day, to, step: '1h', keys: ['aa:bb:cc:dd:ee:ff']});

if (traffic.kind === 'counter') {
  const rx = traffic.keys['aa:bb:cc:dd:ee:ff']?.rx;
  const received = rx?.sum.reduce<number>((total, value) => total + (value ?? 0), 0) ?? 0;
  const wasReset = rx?.reset.some(Boolean) ?? false;
}
```

### Test the page

`@mndw/sdk/testing` has a fake of `ctx.history`. Seed the series that the page reads. The fake does not roll up finer
buckets: seed the step the page asks for. With `step: 'auto'`, it chooses by the daemon's rules, including declared
fields, selected keys or `maxKeys`, retention and the 200,000-value limit. A keyed query with no active keys in the last
24 hours uses `maxKeys` for its size check. Set `nowMs` when a test queries a past range and has no newer seeded bucket;
otherwise the fake uses the range end and newest seeded bucket to keep the clock deterministic. A wrong time, undeclared
series or unsupported rollup fails the test as it does in the browser.

```ts
import {createTestPluginContext} from '@mndw/sdk/testing';

const fixture = createTestPluginContext({
  history: {
    series: {
      wan: {
        kind: 'gauge',
        step: '1m',
        fields: ['up', 'rtt'],
        buckets: [{timeMs: 1_800_000_000_000, values: {up: 1, rtt: 12.5}}],
      },
      outages: {kind: 'event', types: ['down', 'up'], events: [{timeMs: 1_800_000_030_000, type: 'down'}]},
    },
  },
});

const answer = await fixture.context.history.query('wan', {from: 1_800_000_000_000, to: 1_800_000_060_000, step: '1m'});

fixture.history.setAvailable(false); // The next call rejects with UNAVAILABLE, as before the store is open.
```

A fixture without `series` stands for a plugin with no `history` in its manifest: every call rejects with `NOT_FOUND`.

## Install and look

Check the files and make the upload archive, as in [Validation and packaging](/guides/validation-and-packaging):

```sh
npx mndw validate .
npx mndw zip .
```

Install `connection-monitor.zip` with **Settings → Plugins → Add plugin → Install from file** and approve it. Then turn
on **Background telemetry** in Settings → General. It asks for a Background device access session first; the same place
links to where you set it up. Wait a few minutes, and open the plugin's page. The summary line says "Up … % of the last
24 hours", the chart draws the round trip time, and the list holds the outages. Until the first sample the line says
"No data yet.". A host that was never down has an empty list.

## Steps and retention

A series is stored in three layers, from fine to coarse. The finest layer is the `step` of the series.

| Step of the answer | Kept for | Notes |
| --- | --- | --- |
| `1m` | 2 days | Only a series with `step: "1m"` has it. |
| `5m` | 35 days | |
| `1h` | 100 days | |
| `1d` | 100 days | Built from the hourly rows. A day is a **UTC** day. For bars per local day, ask for `1h` and group them yourself. |

Events are kept for 100 days, at most 10,000 for each series. When this month's events reach that number, new ones are
dropped although the write succeeds; `status().dropped.events` counts them. Samples are written to the disk every 15
minutes, so a power cut can lose that much. When the space is full, the oldest detailed rows go first, so the 1-minute rows can be gone before 2 days.

`step` of a query is `1m`, `5m`, `1h`, `1d` or `auto`. A step finer than the series' own is refused (`1m` for a series
that has `step: "5m"`). With `auto`, the daemon picks the finest step whose answer fits in 200,000 values and whose rows
still reach back to `from`. The `step` of the answer says what it chose. A week of the `wan` series answers with `5m`.
**When you compare two series, name the step**, because `auto` can pick another one for each.

**What a coarser step does to the values.** A coarser bucket is made from the finer ones:

| | Gauge | Counter |
| --- | --- | --- |
| Main value | `avg` is the mean of all samples: the finer averages weighted by their `count`. | `sum` is the sum of the finer sums. |
| Other values | `min` is the smallest, `max` the largest, `last` the latest, `count` the total. | `count` is the total. `reset` is `true` if any finer bucket had a reset. |

Nothing is lost by asking for a coarser step, except the detail. If you add buckets yourself, do the same: weight `avg`
by `count`, add the sums.

## No value and 0

These are different, and the answer keeps them apart.

| | Gauge | Counter |
| --- | --- | --- |
| The backend writes | A number, or `null` for a field with no value. | A whole number. There is no "no value". |
| A bucket with samples | `avg`, `min`, `max`, `last` are numbers, `count` is above 0. | `sum` is a number, possibly `0`. |
| A bucket where every sample had `null`, or no sample came | `avg`, `min`, `max`, `last` are `NaN` and `count` is `0`. | `sum` is `null`, `count` is `0`, `reset` is `false`. |
| What `0` means | A real value: the line was down, the temperature was 0. | Nothing was counted during the bucket. |

So `up = 0` means "the host did not answer", and `NaN` means "the monitor did not run". The chart of the page draws
`rtt`, so both are a gap there. `up` tells them apart: it is 0 in the first case and has no value in the second.

A backend gets the same data as JSON, where `NaN` is `null`, and a bucket with no sample has `null` in all its arrays,
`count` too.

## Limits

| What | Limit |
| --- | --- |
| Series for one plugin | 16 |
| Fields of a series | 8 |
| Event types of a series | 32 |
| Keys of a keyed series | `maxKeys`, up to 1024; 64 when left out |
| Key | 1 to 64 characters of letters, digits and `. : _ -` |
| Samples in one write call | 1,024, and 256 KiB of request |
| History calls of a backend | 10 a second for each plugin, reads and writes together |
| Events written | 60 a minute for each event series |
| `agoMs` of an event | 0 to 600,000 |
| A gauge value | A number whose size fits a 32-bit float (up to about 3.4e38); it is stored with about 7 digits |
| A counter total | A whole number, 0 to 2^53 |
| Values in one answer | 200,000: buckets × keys × fields |
| Events in one answer | 1 to 1,000 (1,000 when left out) |
| An answer to a hosted backend | 256 KiB of JSON |
| One call of a hosted backend | 30 seconds |
| Rows kept | 1 minute: 2 days. 5 minutes: 35 days. 1 hour and 1 day: 100 days. Events: 100 days, 10,000 for each series |
| Space | Set by the person, 4 to 256 MB for all plugins, 16 MB at first |

A keyed series that has had no sample for a key during 24 hours stops counting that key against `maxKeys`. A sample of
a key beyond `maxKeys` is dropped, although the write succeeds, and counted in `status().dropped.keys`.

How many values an answer holds: for one series, the number of buckets × the number of keys × the number of fields.
Without `keys`, a named step counts the keys of the last 24 hours, or `maxKeys` when no key had a sample; `auto` counts
`maxKeys`. Plan for `maxKeys`: a query that works with 10 clients can be refused with 200. A traffic series with 256
keys and 2 fields in 5-minute
buckets fits 390 buckets, which is 32 hours. For a longer range ask for named `keys` or a coarser step, or read it in
parts and add the answers up.

## Errors

**In the page**, a call rejects with a `HistoryError`. Its `code` tells what to do:

| `code` | What happened | What the page does |
| --- | --- | --- |
| `INVALID` | The arguments are wrong: a time in seconds or that is not a whole number, `to` not after `from`, an empty `keys` list, an unknown `step` or a `limit` outside 1 to 1,000. Nothing was sent. | Fix the code. |
| `REFUSED` | The daemon refused it: a series, field or event type that the manifest does not declare, a malformed key, `keys` on a series that is not keyed, `query` on an event series or `events` on a gauge, or a step finer than the series. (An unknown key is not refused: it gives empty buckets.) | Fix the code or the manifest. |
| `TOO_LARGE` | The range holds more than 200,000 values. | Ask for a coarser step, fewer keys or fields, or a shorter range. |
| `NOT_FOUND` | The plugin declares no history, or is not installed. | Fix the manifest. In `mndw dev`, restart it after you edit the manifest. |
| `UNAVAILABLE` | The store is not open yet (just after the device started), is down, did not answer, or this computer cannot record history (`mndw dev` on macOS). | Say that history is not available now. Try again later; the refresh loop does. |
| `SESSION_ENDED` | The login ended. | Stop. The host shows the login. |
| `SHAPE` | The answer is not one that this SDK knows. | Update `@mndw/sdk`. |

An `AbortError` is not a `HistoryError`. It means that the page ended, or that your own `signal` was aborted. Ignore it.

**In a backend**, a failed call has one of these codes. The codes are the same in every kind of backend: `not_permitted`
in Lua, in Nim and on the history socket of a service, `MNDW_E_NOT_PERMITTED` in C. Branch on the code; the message is
for people.

| Code | What happened | What the backend does |
| --- | --- | --- |
| `bad_request` | The data does not match the declaration: an unknown series, field or event type, a field missing from a sample, a bad key, a value that is not a number, a negative or fractional counter, a gauge value that does not fit a 32-bit float, an `agoMs` outside 0 to 600,000, or a wrong query. | Fix the code. Do not retry. |
| `not_permitted` | The history may not be used now: Background telemetry is off, the history of an older install of the same plugin is still being deleted, `history` is missing from `hostServices`, or the manifest declares no `history` series. | Keep running and write nothing. Try again at the next tick, and no faster than once a minute. It passes by itself, except for the last two: fix the manifest. Log it once, not at every tick. |
| `busy` | More than 10 calls a second, or 60 events a minute. Also: the store is not open yet. | Try again later. |
| `limit` | The request or the answer is too big (more than 1,024 samples, 256 KiB of request, or, in a hosted backend, 256 KiB of answer), the range is too large, or the history is full. The message says which. | Send less, or ask for less: a coarser step, fewer keys or fields, a shorter range. When the history is full, wait: the person can raise the limit. |
| `unsupported` | Only the test host gives this code. On a device, a plugin that needs a history service that `mndwd` does not have does not start. | Use a newer test host. |
| `timeout`, `canceled`, `internal` | The call took more than 30 seconds, the backend is stopping, or something failed on the device. | Try again later. |

## What the person can change

All of it is in Settings → General → Background telemetry, and in the dialogs for plugins.

| The person | What the plugin sees | What the plugin should do |
| --- | --- | --- |
| Turns Background telemetry off | Writes and reads of the backend fail with `not_permitted`; its `status` call works. Reads of the page work. `status().enabled` is `false`. | Stop writing, keep the page working, say "history is paused". Start again by itself: the next tick succeeds when it is turned on again. |
| Turns the plugin off | The backend is stopped. Reads of the page work. | Nothing. |
| Lowers the size limit (4, 8, 16, 32, 64, 128 or 256 MB; 16 at first) | The oldest detailed rows are deleted at once, and when the history is full, writes fail with `limit`. | Show less data without an error. Do not try to save what the store refused. |
| Deletes a plugin and chooses to delete its history | All of its history is gone. | Nothing. A plugin that is installed again starts empty, and cannot write until the old history is gone. |
| Deletes a plugin and keeps its history | It is kept on the device. The person can delete it later from the list in Settings. | Nothing. |

Because of this, a page must work with no data at all: no series has any data until the first sample, a deleted history
is empty, and a chart that shows nothing is not an error.

## The device clock

A device with no clock set
(just after it started, with no network time) cannot place records in time. The store keeps up to 12 hours of recent
detail in memory and places it when the clock is set. Until then `clock.anchored` is `false` in the answers, and
what was recorded since the start is missing from them. The times of the rows that are there are right. Do not warn
about the data you have; say that the data since the start is missing.

## What happens at an update

The layout of a series is its `kind`, `step`, `keyed`, its fields (names, order and units) and its event types (names
and order). An update that changes its layout hides records written under the old layout; nothing is deleted by
the update. They stay until they are old or the limit needs the space; if the old layout returns, they become readable
again. The update screen says this, so change a series rarely, and use a new `id` for a new meaning.

| The update | The records that are kept |
| --- | --- |
| Adds a series | Nothing changes. |
| Changes `maxKeys` | Nothing changes. |
| Changes `kind`, `step`, `keyed`, fields or event types | The records written before are hidden. They stay on the device until they are old or the limit needs the space; if the old layout returns, the records are readable again. |
| Removes a series, or renames it | The series stops taking writes. What it recorded can still be read until it is old. A new name starts empty. |

## `mndw dev` and `mndw test-backend`

**`mndw test-backend`** runs a hosted backend (Lua, C, C++ or Nim) against a real history store in a temporary folder,
with the fake clock of the test host and Background telemetry on. The clock starts at the Unix epoch and moves only when
the test steps it. The rate limits follow the same clock, so step it between repeated calls. To make `ping` answer, give
it this scenario (see [`mndw test-backend`](/reference/cli#mndw-test-backend)):

```json
{
  "program": "ping",
  "output": [{"afterMs": 0, "stdout": "64 bytes from 1.1.1.1: seq=0 ttl=57 time=12.3 ms\n"}],
  "exit": {"afterMs": 0, "code": 0}
}
```

Save it as `check/scenario.json` and run `npx mndw test-backend . --scenario check/scenario.json`. It prints the socket of
the test host; send `GET /state` to it, and step the clock as [the CLI reference](/reference/cli#the-test-host) says.

**`mndw dev`** starts its own `mndwd`. A few things to know:

- History needs Linux. On another system, such as macOS, every call of the page rejects with `UNAVAILABLE`, and the
  message says why. Background telemetry cannot be turned on there, so a backend's reads and writes fail with
  `not_permitted`. To try the page, use the fake of `@mndw/sdk/testing`.
- The store is in `.dev-data/rrd` in the plugin folder, together with the samples of Background telemetry. `--fresh`
  deletes both. To keep them somewhere else, set `MNDW_RRD_DIR` before you start `mndw dev`; `--fresh` does not touch
  that folder.
- The daemon declares the series of the manifest when it starts. After you change `history` in the manifest, stop
  `mndw dev` and start it again.
- History is written only while Background telemetry is on (Settings → General). That needs a Background device access
  session, which needs a device: start `mndw dev` with `--addr` or `MNDW_HOST_DEVICE`, and turn on Background device
  access as well. Without them, writes fail with `not_permitted` and the page shows no data. To try a backend without a
  device, use `mndw test-backend`.
- A new series is empty. Write some samples first, or seed the data with the fake of `@mndw/sdk/testing`.
- `ctx.history` reads only the history of the plugin itself.
