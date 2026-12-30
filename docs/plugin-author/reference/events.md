# Events

Events are the notes that mndw makes about the device and about itself: the connection went down, an extender came back,
storage is low, a plugin stopped. This page lists every event: when it comes, how late it can be, what it needs, and
what is in it. How to read events is in the guide of your kind of plugin. This page does not repeat those guides.

An event is a JSON object with five fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | A 26-character identifier that is unique. Keep the `id` of the last event you dealt with: it is the cursor for catching up. Do not sort by it. |
| `ts` | integer | The time of the event in milliseconds since 1970. See [Time and order](#time-and-order). |
| `topic` | string | Two words with a dot, such as `wan.connected`. The first word is the root. |
| `source` | string | Where mndw learned about it: `hook`, `log` or `internal`. |
| `payload` | object | The facts of the event. The tables below list them. |

`source` says how the event reached mndw:

- `hook`: a script of the device calls mndw at once. The scripts are in the mndw package. A hook event is the fastest.
  mndw must be running and listening at that moment: nobody keeps a hook event for later.
- `log`: mndw reads the log of the device every few seconds and finds a line that matches. It needs **Background router
  access**. A log event comes a few seconds late, and its `ts` is the time written in the log.
- `internal`: mndw makes the event itself: a plugin was installed, storage is low, an extender went away.

A field that is not in the payload is not known. It is never `null`. A field that is a name, such as a host name, is
text that a stranger on the network may have chosen: do not trust it, and escape it before you show it.

## Read events

An approved capability gives the right to read. It is `events:` and one or more roots, for example `events:wan,mws`.
`events:*` gives every topic. A root grants every topic below it, and a topic that mndw adds below an approved root
needs no new approval. A capability with a dot, such as `events:wan.connected`, is not valid.

The person sees the roots when they approve the plugin. A backend that runs as a service gets the heading **Events the
background process receives**, with one line for each group of roots:

| Roots | The line in the approval window |
| --- | --- |
| `auth` | logins: user names and IP addresses (a warning) |
| `wan`, `net` | Internet, network, names and addresses of clients |
| `wifi` | Wi-Fi clients |
| `mws` | Wi-Fi system extenders |
| `port` | network ports |
| `usb`, `fs`, `storage` | drives and storage |
| `plugin`, `daemon`, `telemetry` | mndw and plugins |
| `firewall`, `clock`, `schedule`, `button` | device state |
| `*` | all events, including logins with user names and IP addresses (a warning) |

A root that is not in this list shows under its own name. A page plugin shows the capability as it is written in the
manifest.

Where to read events:

- A page or a tile reads them with `ctx.events`: see [Context streams](/guides/frontend-lifecycle#context-streams).
- A Lua backend reads them with `mndw.events`: see [Events](/reference/host-api#events) in the Lua host API and the
  [Lua backend guide](/guides/lua-backend#events).
- A C backend, a C++ backend and a Nim backend: see [Events in C, C++ and
  Nim](/reference/host-api#events-in-c-c-and-nim), the [C++ guide](/guides/cpp-backend#events-in-c) and the [Nim
  guide](/guides/nim-backend#events).
- A Go backend connects to the Unix socket in `MNDW_EVENTS_SOCKET`. The
  [Go service guide](/guides/service-backend#events) has the protocol, the limits, the error codes and a program that
  reads one root and sends a notice. The
  [event socket contract](https://github.com/Eralde/mndw/blob/master/contracts/events/BACKEND_SOCKET.md) is the full
  reference.

Every kind of plugin gets the same events. A plugin sends its own message to the event log with a
[notice](/reference/host-api#notices).

<!-- The class keeps the names in the first column of a table whole: see custom.css. -->
<div class="runtime-table">

## All events

The column **Needs** says what has to be there, or the event never comes:

- **Hook**: the hook script of mndw, which the mndw package puts on the device. It needs nothing else.
- **Router access**: **Background router access** is on.
- **Wi-Fi system**: **Background router access** is on, and the device is the controller of a Wi-Fi system (router mode,
  with the MWS component). Some events also need the controller to be signed in to the extender.
- **Nothing**: mndw makes the event, and it needs no setting.

| Topic | When | Needs |
| --- | --- | --- |
| [`wan.connected`](#wan-connected) | A connection gets its address | Hook |
| [`wan.disconnected`](#wan-disconnected) | A connection stops | Hook |
| [`wan.internet_lost`](#wan-internet-lost) | The device finds that it has no internet | Router access |
| [`wan.internet_restored`](#wan-internet-restored) | The device finds internet again | Router access |
| [`net.ip_changed`](#net-ip-changed) | An interface gets another address or link state | Hook |
| [`net.dhcp_lease`](#net-dhcp-lease) | A client gets or gives back an address | Router access |
| [`net.client_new`](#net-client-new) | A client that mndw has not seen in 90 days comes | Router access |
| [`wifi.client_join`](#wifi-client-join) | A Wi-Fi client connects | Router access |
| [`wifi.client_leave`](#wifi-client-leave) | A Wi-Fi client disconnects | Router access |
| [`wifi.client_move`](#wifi-client-move) | A Wi-Fi client moves to another access point | Wi-Fi system |
| [`mws.extender_connected`](#mws-extender-connected) | An extender is back in the system | Wi-Fi system |
| [`mws.extender_disconnected`](#mws-extender-disconnected) | An extender left the system | Wi-Fi system |
| [`mws.session_up`](#mws-session-up) | mndw signed in to an extender | Wi-Fi system |
| [`mws.session_down`](#mws-session-down) | mndw lost its sign-in to an extender | Wi-Fi system |
| [`mws.extender_added`](#mws-extender-added) | A new extender joined the system | Wi-Fi system |
| [`mws.extender_removed`](#mws-extender-removed) | An extender was removed from the system | Wi-Fi system |
| [`port.link_up`](#port-link-up) | A network port gets a link | Router access |
| [`port.link_down`](#port-link-down) | A network port loses its link | Router access |
| [`firewall.rebuilt`](#firewall-rebuilt) | The device rebuilt a firewall table | Hook |
| [`usb.attached`](#usb-attached) | A drive is plugged in | Hook |
| [`usb.detached`](#usb-detached) | A drive is taken out | Hook |
| [`fs.mounted`](#fs-mounted) | A file system is mounted | Hook |
| [`fs.unmounted`](#fs-unmounted) | A file system is unmounted | Hook |
| [`clock.synced`](#clock-synced) | The device set its clock | Hook |
| [`schedule.fired`](#schedule-fired) | A schedule of the device starts or stops | Hook |
| [`button.pressed`](#button-pressed) | A button of the device is pressed | Hook |
| [`auth.login`](#auth-login) | Someone signs in to the device | Router access |
| [`plugin.installed`](#plugin-installed) | A plugin was installed or updated | Nothing |
| [`plugin.approved`](#plugin-approved) | The person approved a plugin | Nothing |
| [`plugin.removed`](#plugin-removed) | A plugin was deleted | Nothing |
| [`plugin.notice`](#plugin-notice) | A plugin sent a notice | Nothing |
| [`plugin.started`](#plugin-started) | The backend of a plugin was started | Nothing |
| [`plugin.stopped`](#plugin-stopped) | The backend of a plugin was stopped or gave up | Nothing |
| [`daemon.started`](#daemon-started) | mndw started | Nothing |
| [`daemon.stopping`](#daemon-stopping) | mndw is going to stop | Nothing |
| [`daemon.updated`](#daemon-updated) | mndw started after an update of itself | Nothing |
| [`storage.low`](#storage-low) | Free space on `/opt` is low | Nothing |
| [`storage.ok`](#storage-ok) | Free space on `/opt` is back to normal | Nothing |
| [`telemetry.gathering_changed`](#telemetry-gathering-changed) | The person turned background telemetry on or off | Nothing |

The tables of the payloads say **always** for a field that is in every event of the topic, and **optional** for a field
that can be missing. Each topic has one example.

## `wan`: connections and internet {#wan}

`wan.connected` and `wan.disconnected` come from the hooks of the device. They tell what the connection does, not
whether the internet works. `wan.internet_lost` and `wan.internet_restored` come from the check that the device makes
itself, and they tell whether the internet works. A connection can be up while the internet is lost.

Do not treat the events as pairs. mndw keeps no memory of an earlier `wan.connected`. A device can have more than one
connection, and both events name the connection. After mndw or the device restarts, you get a `wan.disconnected` for a
connection that you never saw connect.

A change of the DNS settings of the device takes the connection down for about 4 seconds. You get one
`wan.disconnected` and, about 4 seconds later, one `wan.connected`. The internet works before and after. So do not tell
a person at once that the connection is lost: wait some seconds, or use `wan.internet_lost`.

### `wan.connected` {#wan-connected}

The `wan.d` hook runs with the action `start` when a connection gets its address. It comes at once. The event is lost if
mndw is not running at that moment. The same event twice within 5 seconds is sent once. When the device starts, the
hook runs before the clock of the device is set, so the `ts` of this event can be wrong: see [Time and
order](#time-and-order).

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `interface` | string | always | The name of the connection that the hook gives, such as `ppp0`. |
| `label` | string | optional | The description that the person gave the connection. It needs **Background router access**, and it is missing while mndw does not know the connection yet. At most 160 characters. |
| `address` | string | always | The address of the connection. |
| `mask` | string | optional | The network mask. |
| `gateway` | string | optional | The gateway. |

After a person renames a connection, one event may still carry the old `label` until mndw has read the interface table
again.

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F01",
  "ts": 1700000000123,
  "topic": "wan.connected",
  "source": "hook",
  "payload": {
    "interface": "ppp0",
    "label": "Provider",
    "address": "192.0.2.10",
    "mask": "255.255.255.0",
    "gateway": "192.0.2.1"
  }
}
```

### `wan.disconnected` {#wan-disconnected}

The `wan.d` hook runs with the action `stop`. It comes at once, and it has the same limits as `wan.connected`.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `interface` | string | optional | The connection that stopped. The hook gives no name for a stop, so mndw uses the name of the last connection that started. It is missing when there is none. |
| `label` | string | optional | The description of the connection, as in `wan.connected`. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F02",
  "ts": 1700000000123,
  "topic": "wan.disconnected",
  "source": "hook",
  "payload": {
    "interface": "ppp0",
    "label": "Provider"
  }
}
```

### `wan.internet_lost` {#wan-internet-lost}

mndw finds the line "Internet access lost" in the log of the device. It comes up to a few seconds after the line, with
the time of the line. It needs **Background router access**. When a loss and its recovery happen in one read of the log,
which is about 3 seconds, neither event is sent. If the internet is already down when mndw starts, nothing is sent until
it comes back.

The payload is an empty object.

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F03",
  "ts": 1700000000000,
  "topic": "wan.internet_lost",
  "source": "log",
  "payload": {}
}
```

### `wan.internet_restored` {#wan-internet-restored}

mndw finds the line "Internet access detected". It has the same limits as `wan.internet_lost`.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `down_ms` | integer | optional | How long the internet was down, in milliseconds. mndw measures it from the read that saw the loss to the read that saw the recovery, so it is right to about 3 seconds. |

A missing `down_ms` means that mndw did not see the loss: mndw started, the log of the device started again, or mndw
missed a part of the log. It does not mean zero. mndw does not keep this state when it restarts, so an event of this
topic can come without an earlier `wan.internet_lost`.

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F04",
  "ts": 1700000000000,
  "topic": "wan.internet_restored",
  "source": "log",
  "payload": {
    "down_ms": 42000
  }
}
```

## `net`: addresses and clients {#net}

The names and addresses of the clients of the network are personal data. Ask only for what your plugin needs, and do not
keep them longer than you must.

### `net.ip_changed` {#net-ip-changed}

The `ifipchanged.d` hook runs when an interface gets another address or another link state. It is for every interface of
the device, not only for the connection to the provider: bridges, Wi-Fi stations and tunnels come too. It comes at once.
The same payload twice within 5 seconds is sent once.

When the main bridge `br0` gets a new address, the hook script also restarts mndw so that it listens on the new address.
After that restart, the kept events are gone.

Note that `systemName` is written in camel case, unlike the other fields.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `interface` | string | always | The identifier of the interface in the device, such as `Bridge0`. |
| `systemName` | string | always | The name of the interface in the system, such as `br0`. |
| `address` | string | always | The address. It can be the last address when `connected` is `false`. |
| `mask` | string | always | The network mask. |
| `link` | string | always | The link state as the device writes it, such as `up` or `down`. |
| `connected` | boolean | always | Whether the interface is connected. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F05",
  "ts": 1700000000123,
  "topic": "net.ip_changed",
  "source": "hook",
  "payload": {
    "interface": "Bridge0",
    "systemName": "br0",
    "address": "192.0.2.1",
    "mask": "255.255.255.0",
    "link": "up",
    "connected": true
  }
}
```

### `net.dhcp_lease` {#net-dhcp-lease}

mndw reads the DHCP lines of the device log. It needs **Background router access**, and it comes a few seconds late. A
new lease gives `add`. A client that gives its address back gives `remove`. A renewal gives nothing, and a lease that
runs out gives nothing. mndw ignores a repeat of the same acknowledgement or release within 5 seconds.

Two kinds of log line give an `add`. The `mac` is in lower case when it comes from the DHCP server line, and in the case
of the log when it comes from the other line, so compare addresses without case. A `hostname` of the DHCP server line is
cleaned and cut to 128 characters. Treat a host name as untrusted text.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `mac` | string | always | The hardware address of the client. |
| `ip` | string | always | The address of the lease. |
| `hostname` | string | optional | The name that the client gave. |
| `action` | string | always | `add` or `remove`. |

Use `net.client_new` to learn that a client is new. A lease is not a new client.

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F06",
  "ts": 1700000000000,
  "topic": "net.dhcp_lease",
  "source": "log",
  "payload": {
    "mac": "02:00:00:00:00:01",
    "ip": "192.0.2.42",
    "hostname": "Phone",
    "action": "add"
  }
}
```

### `net.client_new` {#net-client-new}

It comes once for a client that mndw has not seen in the last 90 days. mndw reads the client list of the device every 5
minutes, so the event can be up to 5 minutes late. It needs **Background router access**.

mndw stays silent, and only learns the clients, in these cases:

- The client is registered on the device. A person gave it a place already.
- It is the first read that finds any client after the memory of mndw was empty: a first start, or after the memory was
  cleared.
- It is the first read after more than 24 hours without a read.
- More than 10 new clients come in one read. That looks like a lost memory, not like people who arrive.
- The memory is full. It holds 500 clients. When more come, the oldest are forgotten, and until the last forgotten
  client would have expired anyway, which is up to 90 days, mndw cannot tell a returning client from a new one. A
  network with more than 500 clients in 90 days gets no `net.client_new`.

A client with a random address (`random_mac` is `true`) may use another address next time, and then it comes again as
new. mndw saves the client before it announces it, so a restart does not send the event twice. A restart between the
two steps can lose it.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `mac` | string | always | The hardware address, in lower case. |
| `random_mac` | boolean | always | `true` when the address has the locally administered bit, which phones use for a private address. |
| `name` | string | optional | The name that the client gave. It is cleaned and cut to 128 characters. |
| `ip` | string | optional | The address of the client. |
| `link` | string | optional | `wifi` or `wired`. |
| `band` | string | optional | The Wi-Fi band, such as `2.4GHz`, `5GHz` or `6GHz`. |
| `node` | string | optional | The `cid` of the extender that the client uses. It is missing when the client uses the main device. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F07",
  "ts": 1700000000123,
  "topic": "net.client_new",
  "source": "internal",
  "payload": {
    "mac": "02:00:00:00:00:02",
    "random_mac": true,
    "name": "Phone",
    "ip": "192.0.2.43",
    "link": "wifi",
    "band": "5GHz",
    "node": "21"
  }
}
```

## `wifi`: Wi-Fi clients {#wifi}

A `wifi` event names a client by its `mac`. It is personal data. A client with a random address can use another address
each time.

On a device that is the controller of a Wi-Fi system, mndw reads the client log of the Wi-Fi system. Then the events say
which extender the client uses (`node` and `node_name`), and `wifi.client_move` exists. On other devices mndw reads the
log of the device. It sees the interface and the band, but no extender, and it cannot tell a move from a leave and a
join. If the log of the Wi-Fi system fails three times in a row, mndw goes back to the log of the device until it works
again. All of them need **Background router access** and come a few seconds late.

The band comes from the radio of the interface. It is `2.4GHz` or `5GHz`, and it is missing for another radio.

### `wifi.client_join` {#wifi-client-join}

A client connected to an access point.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `mac` | string | always | The hardware address of the client, in lower case. |
| `iface` | string | optional | The access point interface, such as `WifiMaster1/AccessPoint0`. |
| `band` | string | optional | The band of the access point. |
| `node` | string | optional | The `cid` of the extender. It is missing for the main device. |
| `node_name` | string | optional | The name of the extender, when it has one. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F08",
  "ts": 1700000000000,
  "topic": "wifi.client_join",
  "source": "log",
  "payload": {
    "mac": "02:00:00:00:00:02",
    "iface": "WifiMaster1/AccessPoint0",
    "band": "5GHz"
  }
}
```

### `wifi.client_leave` {#wifi-client-leave}

A client disconnected. The fields are the same as in `wifi.client_join`, and they tell where the client was.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `mac` | string | always | The hardware address of the client, in lower case. |
| `iface` | string | optional | The access point interface that the client left. |
| `band` | string | optional | The band that the client left. |
| `node` | string | optional | The `cid` of the extender that the client left. |
| `node_name` | string | optional | The name of the extender, when it has one. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F09",
  "ts": 1700000000000,
  "topic": "wifi.client_leave",
  "source": "log",
  "payload": {
    "mac": "02:00:00:00:00:02",
    "iface": "WifiMaster1/AccessPoint0",
    "band": "5GHz"
  }
}
```

### `wifi.client_move` {#wifi-client-move}

A client went from one access point or band to another. It comes only from the log of the Wi-Fi system. Without it you
get a `wifi.client_leave` and a `wifi.client_join`.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `mac` | string | always | The hardware address of the client, in lower case. |
| `iface` | string | optional | The access point interface after the move. |
| `band` | string | optional | The band after the move. |
| `node` | string | optional | The `cid` of the extender after the move. |
| `node_name` | string | optional | The name of the extender after the move. |
| `from_iface` | string | optional | The access point interface before the move. |
| `from_band` | string | optional | The band before the move. |
| `from_node` | string | optional | The `cid` of the extender before the move. |
| `from_node_name` | string | optional | The name of the extender before the move. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0A",
  "ts": 1700000000000,
  "topic": "wifi.client_move",
  "source": "log",
  "payload": {
    "mac": "02:00:00:00:00:02",
    "iface": "WifiMaster1/AccessPoint0",
    "band": "5GHz",
    "node": "21",
    "node_name": "Hall",
    "from_iface": "WifiMaster0/AccessPoint0",
    "from_band": "2.4GHz"
  }
}
```

## `mws`: the Wi-Fi system {#mws}

These events are for the extenders of a Wi-Fi system. They come only on the controller, and they need **Background
router access**. When the access is turned off, mndw stops watching and starts again from nothing when it is turned on.

mndw watches an extender through the member list of the controller, the log of the controller, the log of the extender,
and its own sign-in to the extender. It decides after it has seen enough, so these events are late on purpose, and their
`ts` is the time of the first sign, which is earlier than the moment you get the event.

At the start, mndw learns the extenders that are in the system and says nothing about them. So you get no
`mws.extender_added` and no `mws.session_up` for them. Read the current state with `ctx.device.domain.mws` (see
[Read mesh nodes](/guides/mws)).

The fields `cid` and `name` are the identifier of the extender in the system and its name. Use `cid` (or `mac`) to know
an extender. The name is a text that the owner chose, and it can change.

### `mws.extender_connected` {#mws-extender-connected}

An extender is back in the system after `mws.extender_disconnected`. It comes within seconds of the signs. If the
extender restarted while mndw did not see it leave, mndw sees it by the uptime that goes down, and then it sends a
`mws.extender_disconnected` and this event together, with `rebooted` set to `true` and no `down_ms`.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `mac` | string | always | The hardware address of the extender, in lower case. |
| `cid` | string | optional | The identifier of the extender in the system. |
| `name` | string | optional | The name of the extender. |
| `link` | string | optional | How the extender is connected: `wifi` or `wired`. |
| `iface` | string | optional | The interface of the Wi-Fi link, when mndw saw it in the log. |
| `band` | string | optional | The band of the Wi-Fi link. |
| `down_ms` | integer | optional | How long the extender was away, in milliseconds. It is missing when mndw cannot tell. |
| `rebooted` | boolean | optional | `true` when mndw is sure that the extender restarted. It is never `false`. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0B",
  "ts": 1700000000123,
  "topic": "mws.extender_connected",
  "source": "internal",
  "payload": {
    "mac": "02:00:00:00:00:21",
    "cid": "21",
    "name": "Hall",
    "link": "wifi",
    "iface": "WifiMaster1/Backhaul0",
    "band": "5GHz",
    "down_ms": 7000
  }
}
```

### `mws.extender_disconnected` {#mws-extender-disconnected}

An extender left the system. mndw waits up to 90 seconds for a sign that the extender is back before it says that it is
gone, so a short loss of the link gives no event. After an extender is gone, mndw says nothing more about it until it
comes back.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `mac` | string | always | The hardware address of the extender, in lower case. |
| `cid` | string | optional | The identifier of the extender in the system. |
| `name` | string | optional | The name of the extender. |
| `link` | string | optional | How the extender was connected: `wifi` or `wired`. |
| `iface` | string | optional | The interface of the Wi-Fi link it used. |
| `band` | string | optional | The band of the Wi-Fi link it used. |
| `reason` | string | optional | `restart` when mndw itself sent a restart command to the extender, so the loss is expected. Otherwise it is missing. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0C",
  "ts": 1700000000123,
  "topic": "mws.extender_disconnected",
  "source": "internal",
  "payload": {
    "mac": "02:00:00:00:00:21",
    "cid": "21",
    "name": "Hall",
    "reason": "restart"
  }
}
```

### `mws.session_up` {#mws-session-up}

mndw signed in to an extender, which it needs for the logs and the commands of that extender. It comes when a sign-in
returns after `mws.session_down`, and for an extender that is new. It does not come for the extenders that were there
when mndw started.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `cid` | string | always | The identifier of the extender in the system. |
| `mac` | string | always | The hardware address of the extender. |
| `name` | string | optional | The name of the extender. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0D",
  "ts": 1700000000123,
  "topic": "mws.session_up",
  "source": "internal",
  "payload": {
    "cid": "21",
    "mac": "02:00:00:00:00:21",
    "name": "Hall"
  }
}
```

### `mws.session_down` {#mws-session-down}

mndw lost its sign-in to an extender. The extender may still work. A short break is not reported: the event comes 2
seconds after the loss, or 15 seconds when the reason is `auth`, and at once when the reason is `restart`.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `cid` | string | always | The identifier of the extender in the system. |
| `mac` | string | always | The hardware address of the extender. |
| `name` | string | optional | The name of the extender. |
| `reason` | string | always | `disabled` (the access was turned off), `auth` (the extender refused the sign-in), `unreachable` (no answer), or `restart` (mndw sent a restart command). New reasons may be added, so keep a branch for a value you do not know. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0E",
  "ts": 1700000000123,
  "topic": "mws.session_down",
  "source": "internal",
  "payload": {
    "cid": "21",
    "mac": "02:00:00:00:00:21",
    "name": "Hall",
    "reason": "unreachable"
  }
}
```

### `mws.extender_added` {#mws-extender-added}

A member that was not in the list of the controller before is still in it at the next read that is at least 10 seconds
later. It does not come for the extenders that were there when mndw started.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `cid` | string | always | The identifier of the extender in the system. |
| `mac` | string | always | The hardware address of the extender. |
| `name` | string | optional | The name of the extender. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0F",
  "ts": 1700000000123,
  "topic": "mws.extender_added",
  "source": "internal",
  "payload": {
    "cid": "21",
    "mac": "02:00:00:00:00:21",
    "name": "Hall"
  }
}
```

### `mws.extender_removed` {#mws-extender-removed}

A member that was in the list of the controller is still missing at the next read that is at least 10 seconds later. A
member that is only offline stays in the list, so this is not the same as `mws.extender_disconnected`.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `cid` | string | always | The identifier of the extender in the system. |
| `mac` | string | always | The hardware address of the extender. |
| `name` | string | optional | The name of the extender. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0G",
  "ts": 1700000000123,
  "topic": "mws.extender_removed",
  "source": "internal",
  "payload": {
    "cid": "21",
    "mac": "02:00:00:00:00:21",
    "name": "Hall"
  }
}
```

## `port`: network ports {#port}

`port` events come from the log of the device. They need **Background router access**. On the controller of a Wi-Fi
system, mndw also reads the log of each extender it is signed in to, every 10 seconds, so the events of an extender are
later than the events of the main device. The events of an extender have `node`.

mndw names the port with the label that the device gives it. It reads the labels from the interface table of the device.
An event whose interface has no label is dropped, and so is every event that waits more than 30 seconds for the table.
A port that flaps gives one event for each change, and mndw does not merge them.

### `port.link_up` {#port-link-up}

A port got a link.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `iface` | string | always | The identifier of the interface in the device. |
| `port` | string | always | The label of the port. |
| `speed` | integer | optional | The speed of the link in megabits per second, when the log line has it. |
| `node` | string | optional | The `cid` of the extender. It is missing for the main device. |
| `node_name` | string | optional | The name of the extender, when it has one. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0H",
  "ts": 1700000000000,
  "topic": "port.link_up",
  "source": "log",
  "payload": {
    "iface": "GigabitEthernet0/1",
    "port": "1",
    "speed": 1000
  }
}
```

### `port.link_down` {#port-link-down}

A port lost its link.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `iface` | string | always | The identifier of the interface in the device. |
| `port` | string | always | The label of the port. |
| `node` | string | optional | The `cid` of the extender. It is missing for the main device. |
| `node_name` | string | optional | The name of the extender, when it has one. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0J",
  "ts": 1700000000000,
  "topic": "port.link_down",
  "source": "log",
  "payload": {
    "iface": "GigabitEthernet0/1",
    "port": "1"
  }
}
```

## `firewall`, `usb`, `fs`, `clock`, `schedule` and `button`: the device {#device}

These events come from hooks of the device. They need nothing but the hook scripts of mndw, and they come at once. The
same hook with the same payload twice within 5 seconds is sent once.

Four of these events follow the documentation of the device, and mndw has not seen them on a device: `usb.detached`,
`fs.unmounted`, `button.pressed` and `firewall.rebuilt`. Guard every field of them.

### `firewall.rebuilt` {#firewall-rebuilt}

The device rebuilt a firewall table. It can come often, so do not do heavy work for each one.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `table_type` | string | always | The type of the table, as the hook gives it. |
| `table` | string | always | The name of the table. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0K",
  "ts": 1700000000123,
  "topic": "firewall.rebuilt",
  "source": "hook",
  "payload": {
    "table_type": "filter",
    "table": "forward"
  }
}
```

### `usb.attached` {#usb-attached}

A drive was plugged in. The hook runs many times for one drive, once for each part of it: a USB stick gave ten calls.
Only the call for the part `block` has the name of the drive, and only that call makes an event. A printer or a modem
gives none. Do not rely on the order of this event and `fs.mounted`.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `device` | string | always | The name of the drive that the hook gives, such as `sda`. It has no `/dev/` and no partition number. |
| `model` | string | optional | The model of the drive. It is text that the drive reports. |
| `vendor` | string | optional | The vendor of the drive. It is text that the drive reports. |
| `port` | string | always | The USB port of the device. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0M",
  "ts": 1700000000123,
  "topic": "usb.attached",
  "source": "hook",
  "payload": {
    "device": "sda",
    "model": "Disk",
    "vendor": "Example",
    "port": "usb1"
  }
}
```

### `usb.detached` {#usb-detached}

A drive was taken out. The same limits apply as for `usb.attached`. This event follows the documentation and has not
been seen on a device, so do not rely on its fields.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `device` | string | always | The name of the drive, as in `usb.attached`. |
| `port` | string | always | The USB port of the device. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0N",
  "ts": 1700000000123,
  "topic": "usb.detached",
  "source": "hook",
  "payload": {
    "device": "sda",
    "port": "usb1"
  }
}
```

### `fs.mounted` {#fs-mounted}

A file system was mounted. Check that the directory is really there before you use it.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `fs_type` | string | optional | The type of the file system, as the device writes it. It is in capitals, such as `EXT4`, so compare it without case. |
| `label` | string | optional | The label of the file system. It is missing when the file system has none. Whoever formatted the drive chose it, so it can be any text. |
| `directory` | string | always | The directory where it is mounted. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0P",
  "ts": 1700000000123,
  "topic": "fs.mounted",
  "source": "hook",
  "payload": {
    "fs_type": "EXT4",
    "directory": "/tmp/mnt/data"
  }
}
```

### `fs.unmounted` {#fs-unmounted}

A file system was unmounted.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `label` | string | optional | The label of the file system. |
| `directory` | string | always | The directory where it was mounted. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0Q",
  "ts": 1700000000123,
  "topic": "fs.unmounted",
  "source": "hook",
  "payload": {
    "label": "DATA",
    "directory": "/tmp/mnt/data"
  }
}
```

### `clock.synced` {#clock-synced}

The device set its clock. After this event, the times of earlier events may be wrong: see [Time and
order](#time-and-order). When the device starts, the hook is called twice within a few seconds. The filter for repeats
makes one event of them.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `offset_ms` | integer | optional | How far the clock moved, in milliseconds. The hook script of mndw sends no offset, so the field is not there today. Do not wait for it. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0R",
  "ts": 1700000000123,
  "topic": "clock.synced",
  "source": "hook",
  "payload": {}
}
```

### `schedule.fired` {#schedule-fired}

A schedule of the device started or stopped. The same schedule and action twice within 15 seconds is sent once,
whatever `elapsed` says.

When the device starts, the hook comes with `start` for a schedule that began long ago, and `elapsed` is not `0`. The
hook can be called several times within a few seconds (three calls were seen), and you get one event: the first.
So `start` can mean that the schedule is running, and not that it begins now. Use `elapsed` to tell the two cases apart.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `name` | string | always | The name of the schedule. |
| `action` | string | always | `start` or `stop`. |
| `elapsed` | integer | always | The number that the hook gives in `elapsed`, as it is. It is `0` when the hook gives none or gives something that is not a whole number. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0S",
  "ts": 1700000000123,
  "topic": "schedule.fired",
  "source": "hook",
  "payload": {
    "name": "night",
    "action": "start",
    "elapsed": 0
  }
}
```

### `button.pressed` {#button-pressed}

A button of the device was pressed. The same button and gesture twice within 5 seconds is sent once, so a fast second
click is lost.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `button` | string | always | The name of the button, as the device gives it. |
| `gesture` | string | always | What the person did. The device names `click`, `double-click` and `hold`. mndw passes the word on and uses `click` when the device gives none, so keep a branch for a word you do not know. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0T",
  "ts": 1700000000123,
  "topic": "button.pressed",
  "source": "hook",
  "payload": {
    "button": "reset",
    "gesture": "click"
  }
}
```

## `auth`: sign-ins {#auth}

The user names and addresses in these events are personal data. The approval window shows `auth` with a warning.

### `auth.login` {#auth-login}

mndw finds a line about a session in the log of the device. It needs **Background router access**, and it comes a few
seconds late. A session with the method `none` gives no event.

mndw also reports a refused sign-in, with `success` set to `false`, when the device writes the line "authentication
failed". Keenetic devices are not known to write such a line, so do not rely on a failed sign-in being reported. A
failed sign-in carries a user name that a stranger typed.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `user` | string | always | The name of the user. |
| `ip` | string | always | The address that the person came from. For a successful sign-in it is an IPv4 address. |
| `success` | boolean | always | `true` when the session started. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0V",
  "ts": 1700000000000,
  "topic": "auth.login",
  "source": "log",
  "payload": {
    "user": "admin",
    "ip": "192.0.2.50",
    "success": true
  }
}
```

## `plugin`: plugins {#plugin}

These events come from mndw itself, at the moment the action is done. They need nothing. They are about what happened:
do not use them to list the installed plugins. A start of mndw does not repeat them. The `name` is the identifier of the
plugin and does not change. The `label` is its name for people, taken from the manifest in the default language, and it
can change.

### `plugin.installed` {#plugin-installed}

A first install that the person approved, or an update that was applied. An upload that still waits for approval gives
no event. A first install gives this event and `plugin.approved` together.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `name` | string | always | The identifier of the plugin. |
| `label` | string | optional | The name for people. |
| `version` | string | always | The version that is now active. |
| `previous_version` | string | optional | The version before an update. It is missing for a first install. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0W",
  "ts": 1700000000123,
  "topic": "plugin.installed",
  "source": "internal",
  "payload": {
    "name": "example-plugin",
    "label": "Example",
    "version": "1.1.0",
    "previous_version": "1.0.0"
  }
}
```

### `plugin.approved` {#plugin-approved}

The person approved a plugin: a first install, or an update that asked for more than the old version. An update that
needs no approval gives only `plugin.installed`.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `name` | string | always | The identifier of the plugin. |
| `label` | string | optional | The name for people. |
| `version` | string | always | The version that was approved. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0X",
  "ts": 1700000000123,
  "topic": "plugin.approved",
  "source": "internal",
  "payload": {
    "name": "example-plugin",
    "label": "Example",
    "version": "1.0.0"
  }
}
```

### `plugin.removed` {#plugin-removed}

A plugin was deleted. It comes after its backend stopped. A delete that failed gives no event.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `name` | string | always | The identifier of the plugin. |
| `label` | string | optional | The name for people. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0Y",
  "ts": 1700000000123,
  "topic": "plugin.removed",
  "source": "internal",
  "payload": {
    "name": "example-plugin",
    "label": "Example"
  }
}
```

### `plugin.notice` {#plugin-notice}

A plugin sent a message to the event log. mndw adds `plugin` and `label` itself, so a plugin cannot sign as another one.
A plugin may send 10 notices a minute. How to send one, and the rules for the text, are in
[Notices](/reference/host-api#notices).

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `plugin` | string | always | The identifier of the plugin that sent it. |
| `label` | string | always | The name of the plugin for people. |
| `key` | string | always | A short name of the kind of message, such as `backup.failed`. Use it to tell a repeat from a new problem. |
| `level` | string | always | `info`, `warning` or `error`. |
| `text` | string | always | The message, at most 240 characters. |
| `texts` | object | optional | The message in other languages, by language tag. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F0Z",
  "ts": 1700000000123,
  "topic": "plugin.notice",
  "source": "internal",
  "payload": {
    "plugin": "example-plugin",
    "label": "Example",
    "key": "backup.failed",
    "level": "error",
    "text": "Backup failed",
    "texts": {
      "en": "Backup failed"
    }
  }
}
```

### `plugin.started` {#plugin-started}

An action that starts a plugin finished: a start, an enable, a restart, an update or an approval. The event reports the
action, not a watch over the process, so a plugin that has no backend can give it too. A restart gives only this event,
and no `plugin.stopped`. When the process crashes and mndw starts it again, nothing is sent until mndw gives up. When
mndw starts, it starts the enabled backends again, and each gives this event.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `name` | string | always | The identifier of the plugin. |
| `label` | string | optional | The name for people. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F10",
  "ts": 1700000000123,
  "topic": "plugin.started",
  "source": "internal",
  "payload": {
    "name": "example-plugin",
    "label": "Example"
  }
}
```

### `plugin.stopped` {#plugin-stopped}

A stop of a backend finished, or mndw gave up on it. Do not treat it as the end of a running process: it can come for a
plugin that was never running.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `name` | string | always | The identifier of the plugin. |
| `label` | string | optional | The name for people. |
| `reason` | string | always | Why: see the list below. |
| `error` | string | optional | What ended the last try, at most 300 characters. It is always there when `reason` is `failed`, and not there otherwise. |

The values of `reason`:

- `failed`: the process ended 5 times in a row, each time before it had run for a minute, with growing pauses between
  the tries, and mndw stopped trying. It is the only reason that means a failure.
- `disabled`: the plugin was turned off.
- `removed`: the plugin is being deleted.
- `shutdown`: mndw is stopping. The event is made while mndw stops, so a reader may not get it, and the kept events are
  gone after the restart.
- `reconciled`: the plugin was uploaded and waits for approval, so it does not run.
- `updated`: a plugin that was turned off was updated. An update of a plugin that runs gives `plugin.started`.
- `restarted`: it is in the list of values, but mndw does not send it today. Keep a branch for it.

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F11",
  "ts": 1700000000123,
  "topic": "plugin.stopped",
  "source": "internal",
  "payload": {
    "name": "example-plugin",
    "label": "Example",
    "reason": "failed",
    "error": "exit status 1"
  }
}
```

## `daemon`: mndw itself {#daemon}

### `daemon.started` {#daemon-started}

mndw started. The kept events of the run before are gone, so a reader that sees this event knows that it may have missed
events. If mndw updated itself, `daemon.updated` comes right before this event.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `version` | string | always | The version of mndw. |
| `device_uptime_ms` | integer | optional | How long the device has run, in milliseconds. It is missing when mndw cannot read it. |
| `device_rebooted` | boolean | optional | `true` when the device restarted since the last start of mndw. It is missing for the first start that mndw records, and when it cannot read or write the boot identifier. |

When `device_rebooted` is `false`, only mndw restarted. A plugin that wants to tell a restart of the device from a
restart of mndw checks this field and treats a missing field as "not known".

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F12",
  "ts": 1700000000123,
  "topic": "daemon.started",
  "source": "internal",
  "payload": {
    "version": "0.9.0",
    "device_uptime_ms": 120000,
    "device_rebooted": false
  }
}
```

### `daemon.stopping` {#daemon-stopping}

mndw got the signal to stop. It is sent first, and then the connections of the readers are closed, so a reader may not
get it. It does not come when mndw is killed, or the device loses power.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `reason` | string | always | Why. Today it is always `shutdown`. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F13",
  "ts": 1700000000123,
  "topic": "daemon.stopping",
  "source": "internal",
  "payload": {
    "reason": "shutdown"
  }
}
```

### `daemon.updated` {#daemon-updated}

mndw started after it had updated itself. It comes once, right before `daemon.started`.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `version` | string | always | The version that mndw updated to. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F14",
  "ts": 1700000000123,
  "topic": "daemon.updated",
  "source": "internal",
  "payload": {
    "version": "0.9.0"
  }
}
```

## `storage` and `telemetry`: storage and settings {#storage}

### `storage.low` {#storage-low}

Free space on `/opt` fell below 5 MiB. mndw looks every 30 seconds, so it can be up to 30 seconds late. It comes once,
and not again until `storage.ok` came. After mndw restarts it looks again, and it sends the event again if the space is
still low.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `path` | string | always | Always `/opt`. |
| `available_bytes` | integer | always | Free space, in bytes. |
| `threshold_bytes` | integer | always | The limit that was passed, in bytes. |
| `total_bytes` | integer | optional | The size of the storage, in bytes. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F15",
  "ts": 1700000000123,
  "topic": "storage.low",
  "source": "internal",
  "payload": {
    "path": "/opt",
    "available_bytes": 4000000,
    "threshold_bytes": 5242880,
    "total_bytes": 67108864
  }
}
```

### `storage.ok` {#storage-ok}

Free space on `/opt` rose above 10 MiB after a `storage.low`. It never comes without an earlier `storage.low` since mndw
started. Between 5 and 10 MiB nothing is sent.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `path` | string | always | Always `/opt`. |
| `available_bytes` | integer | always | Free space, in bytes. |
| `total_bytes` | integer | optional | The size of the storage, in bytes. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F16",
  "ts": 1700000000123,
  "topic": "storage.ok",
  "source": "internal",
  "payload": {
    "path": "/opt",
    "available_bytes": 20000000,
    "total_bytes": 67108864
  }
}
```

### `telemetry.gathering_changed` {#telemetry-gathering-changed}

The person turned background telemetry on or off in the settings. It comes at that moment. It does not come when mndw
starts, and it does not come when gathering stops because **Background router access** went away.

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `enabled` | boolean | always | `true` when gathering is on now. |

```json
{
  "id": "01ARZ3NDEKTSV4RRFFQ69G5F17",
  "ts": 1700000000123,
  "topic": "telemetry.gathering_changed",
  "source": "internal",
  "payload": {
    "enabled": true
  }
}
```

## What to rely on {#rely-on}

### Time and order {#time-and-order}

- Events arrive in the order in which mndw published them. Rely on that order. Do not sort by `ts` or by `id`.
- `ts` is not always rising. A `log` event has the time of its log line, which is whole seconds, and it can be older
  than an event that came before it. An `mws` event has the time of the first sign. The `id` is made from `ts` and
  random numbers, so it follows `ts`.
- A device that has just started may have a clock that is not set. A hook event of that time has a wrong `ts`, and the
  time jumps when the clock is set. `clock.synced` marks the jump.
- When the log of the device starts again (for example after the device restarts), mndw reads the whole new log, so the
  events of the first seconds come with the times of the log.

### Kept events, `replay` and `resync` {#kept-events}

- mndw keeps the newest 1024 events in memory. They are gone when mndw restarts, and a busy network can push an old
  event out within minutes. Do not use the kept events as a log.
- A page can ask for the newest events when it subscribes: `ctx.events.select$(topics, {replay: n})`. Without `replay`,
  a subscription gets only the events that come after it starts. A backend gives the `id` of the last event it dealt
  with, and gets what came after.
- When the cursor is not in the kept events any more, because mndw restarted or too many events came, the reader is told
  to `resync`: a page gets `ctx.events.resync$`, and a Lua backend gets `nil, "resync", "cursor_expired"`. Some events
  are lost then. Read the current state again from the device or from `ctx.device`, and go on with the live events.
- A reader that is too slow, with more than 64 events waiting, loses its connection and must catch up in the same way.
- The details of the connection are in the [event socket
  contract](https://github.com/Eralde/mndw/blob/master/contracts/events/README.md).

### Write readers that survive change {#change}

- A payload is at most 4 KiB.
- Take what you need and ignore the rest. A topic that you do not know is not an error, and a field that you do not know
  is not an error. mndw may add a topic below a root that you have, and a field to a payload. A page does not see an
  event that its host does not know, because the host checks the shape of each event.
- A root that mndw has no topic for, such as `firmware`, is a valid capability, and it shows under its own name in the
  approval window. Nothing comes for it.
- A value that is a list of choices, such as `level` or `reason`, can get a new value. Keep a branch for the rest.
- Do not use an event as the only source of a state. An event is lost when mndw is not running at that moment, and the
  list above says where. Read the state when your plugin starts, and when you get `resync`.

</div>
