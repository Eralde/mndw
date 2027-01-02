# Changelog

All notable changes to mndw. One version covers the daemon, the IPK and every `@mndw/*` npm package.

Each version has up to two parts:

- **For users:** what changed on the dashboard and in the builtin plugins.
- **For plugin authors:** what changed in the SDK, `@mndw/ui`, the CLI and the manifest. Breaking changes come
  first.

A part with nothing in it is left out.

## Unreleased

### For users

- **After the update, reload the mndw pages that are still open in your browser.** A page opened before the update no
  longer gets live events, and it does not say so.
- The dashboard has a logo and a tab icon. The header and the sign-in page show the logo, and only its mark on a narrow
  phone. The documentation site and the README show the logo too.
- The device name in the header is larger and easier to read, and a thin line separates it from the logo. A long name
  is cut with "…" and shows in full when you hover, tap or focus it; it no longer makes the header taller.
- On a phone, the header stays in place when you pull the page past its edge in Safari on an iPhone, as the side menu
  already did.
- On a phone, the language list in the header shows "English" and "Русский" instead of "EN" and "RU". The button itself
  keeps the short form, so that more of the device name fits.
- On a phone, a tap outside an open window only closes it. Before, the same tap also pressed the button behind it, for
  example the one that changes the theme or signs you out.
- The Clients card reads the device's client list through the same shared read as the MWS page. On an extender it no
  longer sends a command the device does not support; one broken row no longer empties the table; an online Wi-Fi
  client shows as online instead of unavailable; a link the device does not describe shows as unknown. The smallest
  refresh interval is now 3 seconds (a saved 1 or 2 seconds counts as 3).
- The Clients card: click a client's row to change its name, fixed IP address, internet access, traffic priority and
  speed limit. Access and the speed limit can follow a schedule, and download and upload can have different limits. The
  dialog asks before it removes a name, and says when the device refused the change, did not save it or did not answer.
- The Clients card shows how an offline client was connected the last time: a pale cable or Wi-Fi icon, with a tooltip
  such as “Last time: Wi-Fi, node “Kitchen”, 3 days ago”. The window of the client shows the same line, so a phone has
  it too. This needs Background device access.
- With Background device access on, mndw remembers for 90 days how each client was connected. **Forget remembered
  connections**, at the end of that block in Settings, deletes this memory.
- You can select and copy the text next to a switch, a checkbox and a radio button. Selecting it does not change the
  setting.
- The window of an extender on the MWS page says through which node it is connected and how: the speed, the duplex mode
  and the port of a cable, or the band, speed, standard and signal of Wi-Fi.
- The buttons in the header of a page have borders and stand further apart, so on a phone it is clear where to press.
- On a phone, the line at the top of a window or a list at the bottom of the screen no longer fades out at its corners.
- The chevron of a drop-down list points up while the list is open.
- On a phone, the rows of a drop-down list stand as far from the right edge as from the left one.
- In Settings, the palette is folded into one row and opens with a click. It opens by itself when the palette cannot be
  loaded, read or saved, so you see the message.
- The rows of the plugin list in Settings are a little taller, so on a phone it is easier to press the right switch.
- On a touch screen, the buttons in the header of a dashboard card no longer cover its border.
- The gray dot of a state such as "Offline" or "Off" is paler in the light theme and darker in the dark one. It was the
  strongest dot on the page.
- On a phone, each service on the Entware page has three buttons that keep their places: start, stop and restart. Those
  that make no sense now are pale. The "Autostart" switch stands in the same row and has a label, which it did not have
  before. "Protected" stands beside the state of the service.
- On a wide screen, the Entware services have the same three buttons instead of buttons with words, and "Protected"
  stands under the state.
- The list of Entware services no longer jumps when you start or stop a service.
- On a phone, the arrow that opens an Entware package stands further from the button beside it.
- On a phone, the list of Entware packages no longer jumps when you tick a package. The row above it keeps its height
  and has three icon buttons with the number of packages: install, update and remove.
- The button that removes the ticked Entware packages is red.
- When you change the tab over the Entware packages, the first package no longer stands half hidden under the header of
  the table.
- With a mouse, the check box in the header of the Entware packages stands level with the headings beside it.
- The age of the Entware package list and the button that checks for updates stand in one row without a colored box. On
  a phone the button is an icon, and the row takes half the height. When a check fails, the row says so.
- The row over the Entware packages says "updated just now" after a check for updates. It kept the warning that the list
  is old, because it took the time of the files on the package server.
- On a phone, the state of a page or of a client stands on a line of its own under the title. Before, a short one stood
  beside the title and a long one under it, so the page moved when the state changed.
- In the Internet card, a long state such as "Internet access check failed" no longer squeezes the name of the
  connection to one letter per line. It goes under the name.
- Switches are larger on a touch screen, and so are the chevrons that open a row.
- On a phone, the switches in the settings of mndw and of its cards stand at the end of the row, after the text, as in
  iOS and Android. On the settings tab of the Wi-Fi system page they stand before the title on a wide screen.
- Fields that depend on a switch, a checkbox or a choice above them have a line beside them: in the settings of a client,
  of an extender and of the Wi-Fi system's map. The IP address of an extender is always shown, and can be changed while
  "Static IP" is on.
- Settings that act at once are switches everywhere now, also in lists and filters: in the settings of the Internet,
  Clients, Device and Temperature cards, and over the Clients table.
- The System Log page fits a phone: the log takes most of the screen, where it had a single line, and the filters stand in
  rows. The log keeps following new lines when you open the filters or the connection is lost.
- On a phone the System Log scrolls under your finger right after it opens. Before, the pull moved the whole page, and a
  new line could take the log back to its end while you were dragging it.
- An extender that is offline is gray everywhere on the page of the Wi-Fi system, and its frame on the map is dashed.
  The frame was red there and looked like the one of a node with high load.
- On a phone, the map of the Wi-Fi system is a column with text of normal size: the controller first, and each extender
  under the node it is connected through. A swipe moves it up and down, and the button with the target goes back to the
  controller. **Rearrange** is on a wide map only; what you arranged there is kept.
- On the map of the Wi-Fi system a node takes three lines instead of five: the name, the number of clients and the
  Wi-Fi load with its band, for example "2.4 GHz load: 86%" ("Both" shows a line for each band). The model is in the
  window of the node. Where there is no value yet, the map shows a dash instead of "Too little data".
- All nodes on the map are equally high, so the map no longer jumps when a node goes offline or gets its first client.
- With a large text size in the browser, the lines of a node on the map no longer overlap.
- The settings of the Wi-Fi system's map fit on a phone; some fields ran past the edge of the screen.
- In the settings of the Wi-Fi system's map, the choice of bands has a visible label, "Bands on the map", and shorter
  texts: "Busier one" and "Both". The two choices are equally wide.
- On a phone the side menu is as wide as the screen, with larger text and icons and taller rows. The menu button
  turns into a cross while it is open, and the page behind it stays out of reach. The menu opens at the current page and
  closes with the Back button.
- In tables, the heading of a column of numbers stands over the numbers. It stood at the other side of the column when the
  table could be sorted by it.
- On a phone, the "Extra features active" badge beside the title of the MWS page is only a round icon, so the page starts
  higher. A screen reader still reads the full text.
- On a phone, only the entries of the MWS page's transition log scroll: the page header, the tabs, the buttons and the
  column headings stay. New entries no longer move the ones you are reading. "Filters" opens in a window, which shows
  how many entries match.
- The Clients tab of the MWS page also lists the clients that are not online, below the online ones, with their last
  connection when mndw remembers it. Tap one to open its settings. A line under the search counts both groups.
- The Clients tab of the MWS page has a switch "Show offline": turn it off to hide the clients that are not online.
  The choice is remembered.
- The Clients tab of the MWS page shows how long a client is connected as time, such as "1h", and not in seconds.
- On a phone, the MWS card on the dashboard shows the number of nodes and clients again, and not only its button.
- When the MWS plugin only lacks a permission, "Open settings" on its page leads to the Plugins tab, where you grant it.
- On a phone the Nodes and Clients tabs of the MWS page show each node and each client as a card instead of a table row.
  A card says in words what it stands for: "5 clients", "Via Living room · Cable 100 Mb/s", "Update available",
  "Internet via modem", "Offline", and for a client limited to some nodes, which ones. Nothing is cut off, and a whole
  card opens the node or the client.
- Above the cards there are a search field and a list of orders: for nodes "As on the map", "By name", "Most clients"
  and "Problems first", for clients "By name", "By node", "By link" and "By IP address". With five nodes or fewer, the
  Nodes tab has neither. The search and the order stay when you open another tab or turn the phone. The table on a
  wide screen is the same as before.
- The Transition log of the MWS page fits a phone: each event takes two lines, and nothing scrolls sideways. On every
  screen the filters are behind one **Filters** button, which shows how many are on, and **Reset** clears them. The event
  types are buttons with a check mark; with all of them off the list is empty, where it showed every event. The log
  starts with the newest event, and sorting by a column works. A phone shows 200 events and adds more with **Show more**;
  the count and the CSV file always include all of them.
- The Transition log of the MWS page shows the controller by its name on both bands and in the guest network, and
  clients that are not online by their names. They used to show as MAC addresses.
- The Ports card no longer lists a device cabled to an extender under the device's own port with the same number. Two
  devices with the same name on one port are now both listed.
- A state such as "Connected" is now a colored dot with plain words, without a box around it, so it no longer looks like a
  button. Information such as the type and the source of a plugin is plain muted text.
- The event log uses plain words: "Internet connection is up" instead of "WAN connected", the names of plugins instead
  of their ids, and the reason a plugin stopped. It says how long an extender was away or that it restarted, when
  there is enough space on the storage again, and shows messages that plugins send.
- The event log also shows when the device lost access to the internet and when it came back (needs Background device
  access), and when a client got or released its address. Drives and internet connections that the device describes
  only in part are no longer missing.
- The event log shows a client that mndw has not seen on your network in the last 90 days ("New client", needs
  Background device access; up to 5 minutes late). Clients that are registered on the device are never reported as
  new.
- The dialog that approves a plugin says that a plugin which receives events of the network also gets the names and
  addresses of clients.
- The Ports card marks every port of the internet connection, and no longer marks a port that only carries IPTV or VoIP.
- The Internet card calls a WireGuard connection "WireGuard", and when none of its peers is connected it says "No peer
  is connected" in red, where it said "Status unknown".
- On a phone, the buttons beside the title of a page show only their icons, so the title has room.
- The Internet card no longer shows a running time for a connection when the device reports none.
- In the Nodes and Clients tabs of the MWS page on a narrow screen, a short name starts next to its dot instead of in
  the middle of the row.
- The diagnostics file has a new last section, `browser content security policy violations`: what the browser blocked
  or reported on the open page under mndw's security policy. It is printed also when nothing was reported.
- An update from the plugin repository by the same author needs only a confirmation, unless it asks for new
  permissions or changes how the backend runs; the dialog still lists the changed files. An update from another author
  or another source (repository or file) always gets the full review and says why. Install and update dialogs say when
  a plugin comes from the repository and name its author.
- Settings → Plugins has an **Update all** button when two or more updates need no review: one confirmation installs
  them one after another. Updates that need a review are listed with the reason (new capabilities, changed backend
  settings, another author, a changed repository key), and you open them one by one.
- Settings → Update mndw now says how many of your plugins have no version for the new mndw in the plugin catalog yet,
  and that they will still load. It checks the catalog when you open that tab.
- The dialog that approves a plugin now says in plain words which device events the plugin's background process
  receives, and marks logins and "all events" as a warning. For an update it shows which kinds of events are new and
  which are gone.
- mndw now tells the browser to block scripts that do not come from mndw itself: inline scripts other than its own, code
  built from strings (`eval`, `new Function`) and scripts from other sites. A plugin that runs such code while it loads
  does not open and says that mndw blocked it; a plugin that runs it later opens, but that part does not work. If a
  plugin you need breaks, add the line `MNDW_CSP=report` to `/opt/etc/mndw.conf` and restart mndw
  (`/opt/etc/init.d/S70mndwd restart`): scripts are then only reported, in the diagnostics file. `MNDW_CSP=off` turns
  the protection off completely, including the one that stops other sites from showing mndw in a frame.
- Settings → Plugins has a button **Add plugin** at the top. It opens the plugin catalog in a dialog, with a search
  when there are many plugins. A failed download is explained under the plugin.
- A plugin is installed from a file in the same dialog, with the button **Install from file**. The upload block on the
  page is gone, and a file dropped on the settings does nothing. The dialog stays open while the device takes the file:
  the progress, or the reason a file is refused, shows beside the button, and you can choose another file at once. The
  dialog closes when the device has the file. If you close it earlier, the upload goes on and the line shows on the
  page under **Add plugin**.
- The Entware page starts as far from the edge of the screen as Settings, and the package list no longer scrolls sideways
  on a narrow phone.
- The status of the plugins' background processes is now on the tab Settings → Diagnostics.
- Safari on an iPhone no longer zooms the page in when you tap a text field.
- When mndw cannot check the plugin repository for updates, Settings → Plugins says so instead of showing nothing.
  **Details** shows the reason.
- Settings → Plugins has a heading, and the button **Repository** beside it opens the address and the key of the plugin
  repository. They were behind a small link in **Add plugin**. That dialog now shows the button only when the
  repository is not set, or when its address or key may be the reason that a check failed.
- The dialog that approves a plugin from the catalog shows its version, size, license and a link to the source. The
  full-access warning stands only there, no longer on the page Settings → Plugins.
- An uploaded plugin archive that matches one in the active plugin repository is now recorded as coming from that
  repository, with its author, so its later repository updates follow the same rules.
- The plugin list in Settings → Plugins is shorter: a row shows the name, the switch and what needs your attention. The
  version, the state and the other details are in the opened row. When you open the page, plugins that failed to load
  come first, then those with an update. The filter by state is gone; the search appears when you have more than 20
  plugins.
- Plugins that wait for your approval, and plugins this mndw cannot run, are now rows at the top of the plugin list
  instead of separate blocks. **Review** opens the same dialog as an installation. The dialog closes and says why when
  the plugin was replaced or decided in the meantime, for example in another tab, so you never approve a file you did
  not see.
- When you approve or refuse a new plugin, mndw checks that the file is the one the dialog showed. If another file
  took its place, nothing is installed and the page says so.
- A plugin that has a newer version in the plugin repository shows that version and an **Update** button in its row. If
  the repository withdrew the installed version, the row says so and why (marked when the reason is security) and offers
  the update, if there is one, or to disable the plugin.
- When you delete a plugin, its backend now has up to 20 seconds to undo the device settings it changed. If that fails or
  takes too long, the plugin is still deleted and mndw asks you to check the settings. If you keep the plugin's data, its
  device settings stay too.
- The dialog that deletes a plugin now says that mndw does not undo device settings the plugin changed, and shows a note
  from the plugin's author if there is one. If the plugin is not running and its data is to be deleted too, the dialog
  suggests turning it on first: a stopped plugin cannot undo its settings. If the data is kept, the dialog says that the
  plugin will not undo its device settings.
- A plugin can bring a script that undoes its device settings when you delete it, also when the plugin is off or has
  no backend program. The dialog that approves the plugin shows the script as a warning, an update that adds the
  script or gives it another file name says so, and the delete dialog says that the plugin will run it first (only
  when you delete its data too). If the script fails or takes more than 20 seconds, the plugin is still deleted and
  mndw asks you to check the settings.
- `mndw-cleanup` runs these scripts before it removes mndw's data, and names one that fails. It removes nothing while
  mndw is still running. `opkg remove mndw` alone runs no plugin script.
- If mndw was started twice at the same moment, for example during boot, it could no longer be restarted. This is
  fixed.
- The sidebar, the dialog that adds a widget and the menu editor show an icon before each plugin and page. A plugin
  without an icon of its own, or whose icon file cannot be drawn, shows nothing, and the place of the icon stays
  empty, so the names stand in one column. A menu group without an icon keeps the same place before its title.
- Every built-in plugin has an icon of its own in the sidebar, the dialog that adds a widget and the menu editor.
- The MWS page, its card and the Clients card now share one read of the Wi-Fi System nodes, so the device gets fewer
  requests while they are open together. A node connected by Wi-Fi whose access point the device does not name is now
  drawn as Wi-Fi, not as a cable.
- MWS page, client drawer: after a save it says when the device did not save the change (with **Save again**), refused a
  part of it, does not show it yet or did not answer. The name and address are checked while you type. Removing a name
  now says that the client's other settings go with it.
- Removing a client's name on the MWS page or in the Clients card now also removes its fixed IP address.
- MWS page, map settings: changing one signal level, the load threshold, the interval or a switch saves only that
  setting. Before, settings that had not loaded, or were out of date on an open page, could overwrite the saved ones.
- Settings that plugins share between all your browsers (for example the MWS signal levels and load thresholds) are now
  stored on the device, so a phone and a laptop show the same values. **After the update, open mndw first in the
  browser that holds your settings.** Only the first browser's settings are moved to the device, even if it has none.
  Settings in other browsers are not used, and you would have to set them again. Settings of a single widget or page
  (such as which table columns are shown) stay in the browser.
- If a plugin cannot save or read its settings on the device (no answer, no space left), mndw says so once per plugin
  and page visit. If the device has no free space, plugins cannot read these settings until there is some. If a
  browser's old values do not fit the device's limits (64 KB per plugin, 1 MB in all), mndw lists the plugins it left
  out. Deleting a plugin together with its data now also removes its settings from the device.
- Live updates come back by themselves after the connection to mndw drops, for example when mndw restarts or the
  device reboots. Before, an open page got no more live updates until it was reloaded.
- Plugins can keep a history on the device: numbers and events recorded over time, which their pages draw as charts.
  It is recorded only while Settings → General → Background telemetry is on, and that is off until you turn it on.
  The same place shows how much space the history of plugins uses, in all and per plugin, and lets you choose its
  size limit: 4, 8, 16 (the default), 32, 64, 128 or 256 MB. A choice is saved at once; a limit below the used space
  asks first, because part of the history is then deleted. If you delete a plugin but keep its history, you can delete
  that history later from the same list.
- Deleting a plugin that records history asks whether to delete that history too (it does by default). The approval
  and update screens say how many series of history a plugin keeps, and an update that makes part of the recorded
  history unreadable says so.
- MWS page: the Reboot button no longer stays on "Rebooting…" until the 5-minute limit; it is free again when the
  extender is back. A finished reboot is no longer shown again as "rebooting" when you pull the extender's power, and
  one failed read of the extender state no longer shows "Remote controls require extra features".
- MWS page: the CPU and RAM charts run from the past on the left to the present on the right.
- A drawer or dialog is never wider or higher than the screen. This fixes the node drawer of the MWS page on windows
  between 721 and 959 pixels wide.
- MWS page: the client drawer sets internet access (also by a schedule or a policy), traffic priority and a speed limit
  with two rates and a schedule, as the Clients card does, with one Save. It is as wide as the node drawer, and Cancel
  and Save show only when something was changed. The list of nodes shows the controller by its name.
- MWS page, Nodes and Clients tables: a click anywhere in the Name cell opens the drawer.
- MWS page: the connection history of the extenders records again, so "Connected via …", "Weaker link than before" and
  "Changes its connection often" can appear. When it cannot be read, the drawer says "Could not load connection
  history." with **Retry** and no longer asks for extra features. An extender that comes back after a power cycle is
  recorded as back online, and "Connected via …" no longer names the start of the MWS service as the time of the
  connection.
- MWS page, extender drawer: the text about a started reboot stays when you close and reopen the drawer, also in another
  browser, until the extender is back. The connection history is read again as soon as mndw notices a change, not once a
  minute; a reboot started from mndw has its own line, and the list of changes is folded.
- After a plugin is updated, a tab that still has its old version names it: “Speed test” was updated. Reload the page
  to use the new version. Before, such a tab said nothing. Several updated plugins are listed in one notice, and the
  tab that made the update shows only its own prompt. The page of such a plugin, opened before the reload, shows the
  same request instead of running the old code with the new backend.
- The dashboard and the built-in plugins say "device" instead of "router", because mndw also runs on devices that do not
  work as a router. The setting "Background router access" is now "Background device access".
- The menu no longer shows the warning "Page failed to load" next to a page that is still loading; only a page that did
  fail to load has it.
- The Event logger says when the device itself restarted, when a plugin was updated and from which version, and when a
  plugin was stopped after repeated failures, with the last error.
- With extra features on, the Event logger shows what happens on your Wi-Fi extenders: an extender leaves the mesh,
  comes back, is added or removed; a cable is plugged into one of its ports or pulled out; a Wi-Fi client joins, leaves
  or moves to another extender. Each row has the time when it happened. A lost extender can take about 2 minutes to
  appear, because mndw first checks that it is really gone; a break of a few seconds gives no row.
- MWS page: when an extender goes away, mndw stops asking it at once, and asks it again the moment it is back, so the
  page shows it again sooner.
- The MWS card: the headings Clients, CPU and Memory of the extender table now stand over their numbers.
- On a phone, the list of a select has the name of its field as heading ("Theme", "Language"), not "Select option".
- An installed plugin whose manifest this mndw does not accept no longer disappears from Settings → Plugins: it is
  listed with the reason and can be deleted. It also no longer blocks removing the packages of other plugins.
- The empty dashboard now says what widgets are and has a large Add widget button. It no longer appears for a moment
  while the plugin list loads again.
- A new plugin without a backend now waits for your confirmation before it runs, like a plugin with a backend. This also
  holds for plugins from the catalog. Plugins that are already installed keep working.

### For plugin authors

- On a screen of 720 px or less, page header actions with an icon show only the icon, also with `showLabel: true`. The
  label stays the accessible name, the tooltip and the text in the menu. An action without an icon keeps its text.
- A drag over the label of `mndw-switch`, `mndw-checkbox` or `mndw-radio` selects its text and changes nothing. A click
  and a double click work as before.
- **Breaking:** a script that approves or denies a new plugin through mndwd must send the digest of its file: `POST
  /api/mgmt/approve` and `/api/mgmt/deny` take `{"name", "install"}`, where `install` is the `installDigest` from the
  answer of the upload or from the plugin list. Without it the answer is 409.
- A modal or a drawer that closes on an outside click now closes when the button or the finger is released, not when it
  is pressed, and only if the press began outside as well. A right or middle click there no longer closes it. Popovers
  work as before.
- In a page header narrower than 34rem, a `.mndw-badge` in the `'after-title'` slot stands on a line of its own under
  the title. Draw an invisible badge there until the state is known, so that the page does not move. See the
  [Page header guide](https://eralde.github.io/mndw/guides/page-header).
- `mndw dev` in a checkout of this repository answers on `http://127.0.0.1:<port>` too on a computer whose `localhost`
  is an IPv6 address first. It answered only on `http://localhost:<port>` there.
- `align: 'end'` and `align: 'center'` on a column of `mndw-table` move the heading of a sortable column too; it stayed at
  the start before. In an `end` column the sort arrow stands before the label.
- `scrollToRow()` of `<mndw-table>` puts a row below a sticky header. Before, the header covered the row, both with
  `sticky-header` and with your own `position: sticky` on `::part(header-cell)`.
- The check box in the header of a `selectable` `<mndw-table>` stands level with the headings. With a mouse the header
  row is up to 5 px lower, as high as in a table without check boxes.
- `mndw zip` ends with a line that says where the archive goes: "To install: in mndw, open Settings → Plugins → Add
  plugin → Install from file." It prints once, also with `--target all`.
- Plugins can record history: declare `history.series` in the manifest (a gauge, a counter or an event series), write
  from a backend and read it in the page with `ctx.history.query`, `ctx.history.events` and `ctx.history.status`.
  `@mndw/sdk/testing` has a fake of `ctx.history`, and `mndw test-backend` serves history to hosted backends. A person
  can turn history off, so a plugin must work with no data. An update that changes the kind, step, `keyed`, fields,
  units or event types of a series hides what was recorded before. It comes back when the old layout does. See the
  [History guide](https://eralde.github.io/mndw/guides/history).
- Lua backends can read the events of mndw with `mndw.events`: the connection went down, an extender came back, storage
  is low. The plugin asks for topics with `subscribe`, can continue after a saved event `id`, and gets `resync` when it
  may have missed something. It needs an `events:` capability and `"events": 1` in `hostServices`; an older mndw does
  not start such a plugin. `mndw test-backend` plays events from the scenario file.
- C and C++ backends can read the events of mndw too: `mndw_core_events_subscribe` in C, `Plugin::events_subscribe` in
  C++. They work like `mndw.events` in Lua: topics, a saved event id to continue from, `resync`, and one event at a
  time, so a slow plugin is not flooded. The [C and C++
  guide](https://eralde.github.io/mndw/guides/cpp-backend#events-in-c) has whole programs.
- Nim backends can read the events of mndw with `backend.events().subscribe(topics, after)` and `next`, with the same
  rules. The [Nim guide](https://eralde.github.io/mndw/guides/nim-backend#events) has a whole program.
- The setting that the guides called "Background router access" is now "Background device access".
- The new page [Events](https://eralde.github.io/mndw/reference/events) lists every event of mndw: when it comes, how
  late it can be, what it needs, its fields and an example. It also says what to rely on: the order, `replay`,
  `resync` and how many events mndw keeps.
- The Go service guide has an [Events](https://eralde.github.io/mndw/guides/service-backend#events) section: how to read
  events, catch up after a reconnect and send a notice, the limits, every error code and a tested program. The codes
  are the same as in Lua, Nim and C backends.
- Lua backends can send a message for people with `mndw.events.publish({key = …, level = …, text = …})`: it goes to
  the event log and to Notifier. It needs only `"events": 1` in `hostServices`. `bad_request` and `limit` mean mndw
  refused it (the message names the field and the rule), `closed` and `busy` that it was not sent, `timeout` that it
  may have been published. `mndw test-backend` keeps the messages for your test. See the
  [guide](https://eralde.github.io/mndw/guides/lua-backend#send-a-notice).
- C, C++ and Nim backends can send such a message too: `mndw_core_events_publish` in C, `Plugin::events_publish` in C++
  and `backend.events().publish` in Nim, with the same rules and error codes. The
  [Notices reference](https://eralde.github.io/mndw/reference/host-api#notices) links an example for each language.
- Lua backends call `mndw.history.write_samples`, `mndw.history.write_event`, `mndw.history.query`,
  `mndw.history.events` and `mndw.history.status`. C and C++ backends call `mndw_core_history_write_samples`,
  `mndw_core_history_write_event`, `mndw_core_history_query`, `mndw_core_history_events` and
  `mndw_core_history_status`, or the matching `Plugin` methods. Nim backends call `history().writeSamples`,
  `writeEvent`, `query`, `events` and `status`, with `JsonNode` samples and decoded JSON read answers. Go and other
  service backends use the socket in `MNDW_HISTORY_SOCKET`. The error codes are the same in all of them.
- A successful blocking Lua host call now returns real `nil` values for its unused `code` and `message` results, so
  checking or encoding them does not crash the backend.
- `svelte-check`, `vue-tsc` and the editor now know the `mndw-*` elements in Svelte and Vue templates and report a value
  of the wrong type. Svelte also reports a wrong property or event name; Vue does so with `checkUnknownProps` and
  `checkUnknownEvents` in `vueCompilerOptions`. It works as soon as the project imports `@mndw/ui-svelte` or
  `@mndw/ui-vue`. A plugin that passed before can show new errors; they do not stop `mndw pack`.
- The CLI and the device refuse a plugin whose `manifest.json` has the same key twice in one object, or a key in the
  wrong case, such as `Method`. The message names the key and its place. The CLI also checks `mndw.lock.json` and
  `mndw-artifact.json`.
- Events are stricter. `daemon.started` has no `uptime_ms` any more; `device_uptime_ms` and the new `device_rebooted`
  are there when mndw knows them. `plugin.installed` comes only for an install or an update, which carries
  `previous_version`, and no longer for every plugin when mndw starts. The `reason` of `plugin.stopped` is a closed list
  with the new `failed`, which also has `error`. The upgrade guide lists every change.
- Events now follow what the device really reports. These fields may be missing: `mask` and `gateway` of
  `wan.connected`, `interface` of `wan.disconnected`, `hostname` of `net.dhcp_lease`, `model` and `vendor` of
  `usb.attached`, `fs_type` of `fs.mounted`, `label` of `fs.mounted` and `fs.unmounted`. The topics `net.dns_changed`
  and `firmware.available` are gone: no device was seen reporting them. `button.pressed` says `click` instead of
  `press` when the device names no gesture, `usb.*` comes only for drives, and `auth.login` no longer comes for a
  session without a login.
- New topics `wan.internet_lost` and `wan.internet_restored` (with `down_ms`, how long it was away, when mndw saw the
  loss): the connection can be up while the internet behind it does not answer. `events:wan` covers them.
  `net.dhcp_lease` now arrives, with the action `add` or `remove`; a renewal gives no event.
- New topic `net.client_new`: a client mndw has not seen in the last 90 days, with `mac`, `random_mac` and, when the
  device tells them, `name`, `ip`, `link`, `band` and `node`. Never for a client that is registered on the device. It
  needs Background device access and `events:net`. See the [lifecycle
  guide](https://eralde.github.io/mndw/guides/frontend-lifecycle) for when mndw only learns clients and sends nothing.
- The background process of any plugin with a service backend can send a short message for people, for example "Backup
  failed: disk not found". It writes the message to its private event socket, and needs no permission for that. The
  message has a level (`info`, `warning`, `error`), a text of up to 240 characters and optional translations; mndw adds
  the plugin's name and accepts 10 messages a minute from one plugin. The format is in
  `contracts/events/BACKEND_SOCKET.md`.
- Events say more, so a plugin does not have to ask the device. Every new field is optional. `wan.*` and `plugin.*`
  have a `label`, the name a person knows. `mws.extender_connected` has `down_ms`, how long the extender was away, and
  `rebooted`; `mws.extender_disconnected` has `reason: "restart"` when the extender was told to restart. `storage.low`
  has `total_bytes`, and the new `storage.ok` comes when there is enough space again. `daemon.started` now comes
  before the plugins' background processes start, so a plugin finds it in the history.
- mndw 0.9 blocks inline scripts, `eval`, `new Function` and scripts from other sites in the browser (Content Security
  Policy). **Pack an Angular plugin again with the 0.9 CLI** if it bundles `@angular/forms` or another Angular library.
  See [Content Security Policy](https://eralde.github.io/mndw/guides/content-security-policy) for what is blocked, how
  to find a violation and what to use instead, and [Upgrading to 0.9](https://eralde.github.io/mndw/guides/upgrading-to-0-9).
- `ctx.storage.shared` is now stored on the device: one set per plugin, the same in every browser and for everyone who
  signs in. `ctx.storage.instance` stays in the browser. The limits are 64 KiB and 256 keys per plugin, 128 bytes per
  key and 1 MiB for all plugins. **A call can now reject, `get` and `keys` too**, with a `PluginStorageError` whose
  `code` is `QUOTA`, `DEVICE_FULL`, `INVALID` or `UNAVAILABLE`. Catch it, and do not save defaults after a failed read.
  mndw shows the person one warning per plugin and page visit, so the plugin should not show a second one. Three more
  rules: for one key the write that reaches the device last wins, so read right before you write and change only what
  the person changed; an open page is not told about a change from another browser, and `get` returns it when the last
  read is more than 2 seconds old; and save when the person changes something, not in `unmount`, because at sign-out
  that is too late (before, such a save worked). Text with a lone surrogate, which `localStorage` accepted, is now
  refused with `INVALID`. Put a choice that belongs to one browser into `ctx.storage.instance`. See
  [Where plugin data lives](https://eralde.github.io/mndw/guides/frontend-lifecycle#where-plugin-data-lives) and
  [Upgrading to 0.9](https://eralde.github.io/mndw/guides/upgrading-to-0-9#storage-shared-is-on-the-device).
- **Breaking:** mndw provides `@rci-tools/interfaces` 0.3.0 (was 0.2.3). Many members have new names, the old ones are
  gone, and a missing live value is `null`. A plugin that uses the package must be changed and packed again; until then
  it gets a version warning and fails at the first old name. See
  [Upgrading to 0.9](https://eralde.github.io/mndw/guides/upgrading-to-0-9#rci-tools-interfaces-0-3).
- **Breaking:** a WireGuard interface is a `WireguardEntity`, no longer a `CommonEntity`, and its status can be
  `NO_HANDSHAKE`.
- An Angular plugin no longer needs `import '@angular/compiler'`, and `mndw create --framework angular` no longer
  writes it into the starter. The plugin is compiled when it is packed, so the browser does not download the compiler
  (about 145 KB compressed, once for all plugins): the MWS page and the TX/RX Traffic card load that much less. Remove
  the import from your entry file and pack again. The import does no harm if you leave it in: the plugin works, but the
  browser downloads the compiler. Your own Angular tests keep their import. See
  [Upgrading to 0.9](https://eralde.github.io/mndw/guides/upgrading-to-0-9#pack-an-angular-plugin-again).
- A modal or drawer opened with `ctx.overlay.open()` is never wider or higher than the window (a modal also keeps its
  16 px margin), whatever `width`, `height`, `maxWidth` and `maxHeight` ask for; wider content scrolls inside the
  dialog body. A percentage counts from the window, and a limit without a unit, such as `'900'`, is ignored. A long
  title wraps instead of pushing the close button out.
- `mndw pack` also refuses a dynamic `import()` of a part of a shared package that mndw does not provide, such as
  `@angular/common/http` (before, it only warned), and `mndw dev` refuses the same imports as `pack`. The message says
  what to use instead.

#### Added

- A widget or page manifest can name an icon: `"icon": "assets/icon.svg"`, a relative path to an SVG file of at most
  8192 bytes outside `backend/`, with no name that starts with a dot. The host draws it before the plugin's name in the
  sidebar, the dialog that adds a widget and the menu editor, in the color of the text (only the shape counts). The file
  may hold paths and shapes only: no scripts, styles, `use`, `image` or text, and only a short list of attributes (no
  `style` or `class`). mndw 0.9 and newer accept the field; **mndw 0.8 and older refuse the manifest**, so raise
  `@mndw/sdk` to 0.9 first. mndwd refuses to install or update an archive whose icon is missing or not a safe SVG. See
  [Plugin manifest](https://eralde.github.io/mndw/guides/manifest#icon).
- `mndw validate`, `mndw pack` and `mndw zip` check the icon file and say in a sentence what is wrong with it; `pack`
  and `zip` put the file at its path in the package. `mndw dev` warns and keeps running. `mndw repo entry` refuses an
  archive with an icon that was built for mndw 0.8 or older.
- `mndw dev` keeps its data between runs, in `.dev-data` inside the plugin folder: backend data, menu, palette, plugin
  switches, granted access and uploaded plugins. `mndw dev --fresh` deletes it first. Git ignores the folder.
- Seven event topics: `mws.session_up` / `mws.session_down`, `mws.extender_added` / `mws.extender_removed`,
  `port.link_up` / `port.link_down` (with `port` as the device's own label, a string such as `"1"` or `"SFP"`) and
  `wifi.client_move`. Wi-Fi join and leave events may now omit `iface` and may carry `node` / `node_name`; a missing
  `node` means this device. `mws.extender_connected` / `mws.extender_disconnected` accept an optional `cid` and the
  `internal` source.
- `<mndw-table activate-on="row">`: a primary click on a body row outside its controls emits `mndwrowactivate` with
  the row `key` (`MNDW_ROW_ACTIVATE_EVENT`, `MndwRowActivateDetail`). Buttons, links, form fields, switches and
  elements marked `data-no-activate` do not activate the row. Rows take no focus, so also put a button for the same
  action in a cell.
- `mndw pack`, `mndw zip` and `mndw validate` warn when the plugin, or a package it bundles, imports a script from an
  `http(s)://` address or calls `eval` or `new Function` (also `(0, eval)(…)` and `window.eval(…)`), because mndw 0.9
  blocks both in the browser. The warning names the plugin file or the package and never fails the command. Worker
  bundles are checked too.
- `ctx.device.domain.clients` gives a plugin the clients the device knows, read once for all plugins: `watch()` reads
  them while it is subscribed (every 10 s by default, `intervalMs` between 3 s and 5 min; the fastest watcher sets the
  pace) and carries the loading, error and refreshing state; `refresh()` reads now; `wake(mac)` sends Wake on LAN.
  Each client says whether it is online, how it is connected (cable or Wi-Fi, to the controller or to an extender, with
  the port or band) and its address and traffic counters; extenders come in their own list. Use
  `domainService(ctx, 'clients')` to find out whether the host provides it. `@mndw/sdk/testing` has a fake. See
  [Read clients and send Wake on LAN](https://eralde.github.io/mndw/guides/clients).
- `ctx.device.domain.clients` can also read and change a client's settings: `settings(mac)` gives the name, the fixed
  address and, on an MWS controller, the Wi-Fi nodes and bands; `validate()` checks changes without sending them;
  `apply()` writes them in one batch with the configuration save, reads them back and says which changes the device
  has not shown yet; `save()` saves the configuration. Errors come as `ClientWriteError` with a code. The fake in
  `@mndw/sdk/testing` covers them too.
- Removing a client's name through `apply()` also releases its fixed address, unless the same call has its own
  `fixed-ip` change. A refused release is reported on the name change.
- `ctx.device.domain.clients` can also read and change how a client uses the internet: the default policy, a policy, as
  the segment, by schedule, or no internet. See `access` in `settings()` and `apply()`, and `accessOptions()` for the
  list of choices.
- `ctx.device.domain.clients` can also read and change a client's traffic priority and speed limit: `priority` and
  `speedLimit` in `settings()` (no limit, or a download rate, an upload rate and the schedule it works by), the
  `priority` and `speed-limit` changes in `apply()` (a part left out of a speed limit change stays as the device has
  it), and the choices in `priorities` and `speedLimitRange`.
- `ctx.device.domain.clients` says how a client that is not online was connected the last time: `lastLink` has the kind
  (cable or Wi-Fi), the node and the time, and `snapshot.memory` says whether mndw remembers it (`on`, `off` or
  `unavailable`). It is read while a plugin uses `watch()`; `refresh()` alone does not read it. A person can delete it
  in Settings. See [Remembered connections](https://eralde.github.io/mndw/guides/clients#remembered-connections).
- `ctx.device.domain.policies`: `bind-host` with a policy, the default policy or no internet now also removes the
  client's schedule. "As the segment" keeps it.
- `ctx.device.domain.mws` gives a plugin the extenders of a Mesh Wi-Fi system and the controller, read once for all
  plugins. See [Read mesh nodes](https://eralde.github.io/mndw/guides/mws).
- `mndw repo publish --previous-public-key <file>` moves a plugin repository to a new signing key, and
  `--revoke <keyId>` (repeatable) adds a key id to the index's `revokedKeys`; ids already revoked are always kept.
  Revoking the signing key, a malformed id, or a new key without the previous one is refused.
- `mndw repo yank <name> <version> --reason <text>` withdraws a published version of a plugin: devices that have it
  installed show the reason and offer an update or to disable the plugin, and the version is no longer offered for
  install. `--security` marks a security reason and puts a notice at the top of the plugin's pages. The version and its
  notice stay in `index.json` and do not count toward `keepPerLevel`; the next `mndw repo publish` deletes its archive
  from the site folder. A yank cannot be undone; publish a newer version instead.
- `createInterfaces(ctx, {plugins: [...]})` from `@mndw/sdk/interfaces` lets a plugin add its own classes for interface
  types that `@rci-tools/interfaces` does not know (`MwsMobile`, for example) and add fields to the classes it has. Other
  plugins do not see these classes. A mistake in an extension throws from the call. See
  [Extending interfaces](https://eralde.github.io/mndw/guides/interfaces#extending-interfaces).
- New optional manifest field `removalNote`: up to 400 characters of plain text for the delete dialog. Use it to say which
  device settings the plugin leaves and where to remove them. Translate it with the catalog key `manifest.removalNote`;
  without a translation mndw shows the text in the default language, then the one from the manifest. mndw 0.8 and older
  refuse a plugin whose manifest has this field.
- New optional manifest field `backend.removeCommand`: a script (or a program built for the device) under `backend/` that
  mndw runs once, for at most 20 seconds, when the plugin is deleted together with its data. It runs as root after the
  plugin's backend has stopped, also when the plugin is off, and from `mndw-cleanup`, where mndwd is stopped, so it must
  not count on mndwd. A plugin with only this script needs no routes and asks for approval. `mndw validate`, `mndw pack`
  and `mndw zip` check the file, and warn when a shell script runs a recursive `rm` or does not turn on `set -u`; the
  exit code and the archive do not change. mndw 0.8 and older refuse a plugin that declares it. See
  [Removal script](https://eralde.github.io/mndw/guides/removal-script).
- mndw refuses an upload whose backend command, route command or removal script cannot run, and says which file it is
  and why: it needs a `#!` line with the full path of a program, or it must be an ELF program. Plugins that are already
  installed keep working as before, and Lua scripts are not affected.

- `PluginStorageError` and `pluginStorageLimits` are exported from `@mndw/sdk`. `createTestPluginStorage({entries,
  limits})` in `@mndw/sdk/testing` makes a test storage with values and, with `limits: 'device'`, the limits of the
  device; give it to `createTestPluginContext` as `storage.shared`, to two contexts if you want to test two browsers.

#### Changed

- `createTestPluginContext` limits `storage.shared` as the device does: a test that stores more than 64 KiB or 256 keys,
  or a key over 128 bytes, now fails with `QUOTA` or `INVALID`. `storage.instance` has no limits.
- `mndw dev` keeps what the plugin stores in `ctx.storage.shared` in `.dev-data`, and `--fresh` deletes it. `--fresh`
  does not clear the old values that the browser still holds from before; the browser copies them again at the next
  start, so clear the site data of the address as well.
- `mndw pack` now records in `mndw.lock.json` only the shared packages that the plugin's bundle imports, so a version
  warning no longer names a package the plugin never imports. Pack a plugin again to get the shorter list.
- `mndw pack`, `mndw zip` and `mndw validate` stop with an error when a plugin imports a part of a shared package that
  mndw does not provide, such as `rxjs/ajax` or `@angular/common/http`. Such a plugin never loaded on the device. The
  error names the file and what to import instead. An import that fails only when its code runs gives a warning.
- `mndw pack` now puts the shared packages a worker imports into the worker's file. Such a worker did not start before:
  pack a plugin with one again.
- `mndw pack` now finishes the partly compiled code of Angular libraries (`@angular/forms`, `@mndw/ui-angular` and
  others) at build time. A plugin packed with an older CLI finishes it in the browser, which mndw 0.9 blocks, so pack
  such a plugin again.
- The shutdown hook of a backend has 20 seconds when the reason is `remove` (5 seconds for other reasons). If the person
  keeps the plugin's data, the reason is `disable`. To report a failed cleanup, raise an error in a Lua hook, or exit with
  a nonzero status in a native or standalone backend.

#### Fixed

- Workers are packed from the plugin's own source: `.ts`, `.js` and `.mjs` worker files, `SharedWorker`, classic
  workers (packed as an ES module bundle), workers inside a bundled package and the worker of an Angular plugin. In
  your own code a missing, unsupported or remote worker, or a worker name used by two of your files, stops `mndw pack`,
  `mndw zip` and `mndw validate` with the file and line. A computed or site-root address warns and is left out; problems
  in a package only warn, and your worker wins when a package uses the same name. A worker started by another worker is
  not packed and warns.
- A shell backend command that leaves a background process running no longer blocks its request forever. mndw waits up
  to 2 seconds after the command ends for the rest of its output, then sends what it has and writes a warning to the
  log. Start background work with `>/dev/null 2>&1 &` to get the answer at once.
- `mndw dev` compiles a file, template or stylesheet that you add to an Angular plugin, whether you save it before or
  after the file that uses it. It said `Cannot find module` until you saved the new file again. A deleted file is no
  longer compiled.
- `mndw pack` and `mndw dev` find the packages of an Angular plugin that are installed in a folder above it, as in an npm
  or yarn workspace. They said `Cannot find module` for every package, `@angular/core` included.
- The C++ and Nim SDKs exit with a nonzero status when a shutdown callback throws during `remove`, so the person learns
  that the cleanup failed.
- `mndw dev`: Background telemetry can now be turned on when `/opt` is not writable. Its samples are now in
  `.dev-data/rrd`, and `--fresh` deletes them. Samples that an earlier version saved in `/opt/var/lib/mndw/rrd` are not
  moved; you can delete that folder if mndw itself does not run on this computer.
- `<mndw-progress>` is 8 px thick (was 4 px) with round ends, so it no longer looks like the scrollbar thumb. A layout
  that counted on 4 px moves by 4 px. In forced-colors mode the bar and its track are now drawn; they were invisible.
- The thumb of `<mndw-scroll-area>`, `attachScrollbar` and the `mndw-scrollbar` class is gray at rest and takes
  the accent color under the pointer and while it is dragged. `--mndw-scrollbar-thumb` is now `--mndw-border` (it was
  `--mndw-accent`); a theme that sets the token itself keeps its own color. Where the browser draws the bar through
  `scrollbar-color` (Firefox, for the `mndw-scrollbar` class) the thumb stays gray: that property has no hover state.
- A required field shows its asterisk in the danger color, and `<mndw-checkbox required>` shows the same asterisk after
  its text (hidden from assistive technology, not part of the name). A checkbox label with elements in it now flows as
  one line, and a plugin that wrote its own `*` into the label now shows two. `<mndw-input>`, `<mndw-textarea>`,
  `<mndw-select>`, `<mndw-segmented>`, `<mndw-radio-group>` and `<mndw-checkbox>` no longer announce an empty required
  control as invalid from the start: only after the person changed it or left it, or the form was checked (a submit or
  `reportValidity()`; `checkValidity()` counts too, so ask quietly with `form.matches(':invalid')`). A form reset starts
  over. The checkbox, radio group and segmented control no longer write `aria-invalid` on their host: your own
  `aria-invalid` (also `false`) now wins and is never overwritten. A test that expected `aria-invalid="true"` right
  after mounting an empty required control must touch it first. See
  [required fields](https://eralde.github.io/mndw/ui/field#required).
- `.mndw-badge` and the badges of `mndw-table` are a colored dot with plain text now, without a box, so they no longer look
  like buttons. Your plugin gets this without a change. For text that is information and not a state, add the new class
  `.mndw-badge--plain`: muted text without a dot. See [CSS classes](https://eralde.github.io/mndw/ui/css-classes).
- The class names of a Svelte plugin's scoped styles now come from the plugin's name and the path of the file in the
  plugin, and no longer from the folder `mndw pack` runs in. Before, two plugins that both had `src/App.svelte` got the
  same class name and could restyle each other on one dashboard, and the same plugin packed from another folder got
  other names. **Pack a Svelte plugin again** to get the fix. A Vue plugin's scoped-style id (`data-v-…`) no longer
  depends on the folder either.
- mndw now sends the events `mws.extender_added`, `mws.extender_removed`, `mws.session_up`, `mws.session_down`,
  `port.link_up`, `port.link_down` and `wifi.client_move`, while extra features are on. `mws.extender_connected` and
  `mws.extender_disconnected` now mean a confirmed change: their `source` is `internal` instead of `log`, a short break
  sends nothing, and they can arrive up to about 2 minutes late. `ts` is the time of the change, so an event can be
  older than the one before it. Port and Wi-Fi client events keep `source: log`.
- The event `daemon.started` has a new optional field `device_uptime_ms`: how long the device itself has been running, in
  milliseconds. It is absent when mndw cannot read it.
- On a touch screen `<mndw-switch>` is 44 × 24 px instead of 36 × 20. To keep the old size in a part of your page, set
  `--mndw-switch-w: 2.25rem` and `--mndw-switch-h: 1.25rem` there. See
  [Switch](https://eralde.github.io/mndw/ui/switch#keep-a-compact-switch-on-touch-screens).
- The actions of a page header (`ctx.page.setActions`) are drawn with borders and a wider gap; a pressed one has a
  colored border. On a narrow screen the last action can move to the "More actions" menu a little earlier. Tile headers
  do not change.
- The gray dot of `.mndw-badge`, `<mndw-status-dot>` and the badge cell of `<mndw-table>` is `--mndw-text-subtle` mixed
  with `--mndw-bg` instead of `--mndw-text-muted`, and the dot of a badge stands in the middle of its text. A plugin
  needs no change.
- `<mndw-icon>` has four more icons: `play`, `square`, `rotate-cw` and `ethernet-port` (a network socket).
- `<mndw-switch layout="responsive">`: on a screen of 480 px or less the text stands first and the switch at the end of
  the row; on a wider screen nothing changes. It is off by default. The class `.mndw-switch-note` marks a text under such
  a row. See [Responsive rows](https://eralde.github.io/mndw/ui/switch#responsive-rows).
- In `<mndw-segmented layout="grid">` the selected choice fills its whole cell, so all choices look equally wide. A word
  longer than a cell breaks inside it. The row layout does not change.
- On a touch screen the chevron of `mndw-accordion` is a chip of 36 px with an icon of 20 px (26 and 18 before). The height
  of the row and the 44 px tap area stay. With `data-mndw-density="compact"` the chevron keeps its old size.
- New CSS class `.mndw-subfields` for fields that belong to the switch, checkbox or choice above them: a line and a step
  in. See [CSS classes](https://eralde.github.io/mndw/ui/css-classes#fields-under-a-control).

## 0.8.3 — 2026-12-29

### For users

#### Fixed

- A plugin without its own styles (the Clock and TX/RX Traffic cards, for example) no longer leaves an error about
  `index.css` in the browser console: mndw does not ask for a stylesheet the plugin does not have, and a missing plugin
  file gets a "not found" answer instead of the dashboard page.

## 0.8.2 — 2026-12-29

### For users

#### Fixed

- A page plugin that you have just installed, approved or enabled now opens from its menu entry at once: it shows
  the plugin's loading state and then the page, not "Page not found", and a "Page not found" page that is already open
  at its address turns into the plugin's page by itself. Before, the page appeared only after you reloaded the tab.
- After you signed in again in the same tab (when the device had restarted, for example), the dashboard could ask the
  device for the plugin list and reopen its live-updates connection over and over, many times a second, until you
  reloaded the tab. It now reads the list once after signing in, and never more than once a second.

### For plugin authors

#### Fixed

- `mndw pack`, `zip`, `validate` and `dev` compile a Svelte plugin with the plugin's own Svelte. Before, the CLI used
  its own, and a plugin on a newer Svelte could stop on the device with `invalid_bundler_config`. Svelte 5.29 or newer
  is needed; Svelte 6 is not supported yet. If `mndw dev` asks for it, add `@sveltejs/vite-plugin-svelte` to the
  plugin. `pack`, `zip` and `validate` now print the Svelte compiler's warnings, as `dev` does. Vue plugins are always
  compiled with the CLI's Vue compiler.
  ([f15ee83](https://github.com/Eralde/mndw/commit/f15ee83a537d47ba2deeea1b7f551899883f9656))

## 0.8.1 — 2026-12-27

### For users

#### Fixed

- The Ports widget shows the port state again on a device that is not in router mode (an extender, for example): mndw
  no longer asks such a device for IPoE and IPVC settings it does not have, which made the whole port read fail on
  some firmware. If the widget cannot read the ports, it says so instead of showing gray ports.

### For plugin authors

#### Fixed

- `mndw pack` and `mndw dev` now work for Angular plugins outside the mndw repository. With 0.7.0 and 0.8.0 even a new
  plugin from `mndw create --framework angular` could stop with `Cannot find module '@mndw/sdk/angular'`, and an
  import of `@mndw/ui-angular/forms` always did. Every subpath that a package lists in `exports` is found now, and a
  `"*"` entry in your own `paths` no longer hides the packages in `node_modules`.
  ([2ce7805](https://github.com/Eralde/mndw/commit/2ce78051791178c8d3347488e38d04e358591553))
- `mndw dev` opens a plugin on `http://localhost:<port>` and `http://127.0.0.1:<port>` alike. On `localhost` it loaded
  the shared libraries twice, once from each address, and the Angular starter failed with `NG0201`. Now the page
  loads them from its own address.
  ([a54c979](https://github.com/Eralde/mndw/commit/a54c9797bb59fc744f72d3267edb55ecd5f38079))

## 0.8.0 — 2026-12-26

### For users

#### Added

- A **Menu** tab in Settings lets you arrange the sidebar. Move rows with the keyboard, the Up and Down buttons or by
  dragging with a mouse, pen or finger; add, rename and delete groups and separators; undo and redo. A group takes an
  icon from a built-in set or from an SVG file you upload. The layout is stored on the device, so every browser shows
  the same sidebar. With the keyboard, pick a row up with Space or Enter, place it with the arrows and drop it with
  Space or Enter; Escape puts it back.
- A plugin catalog in Settings → Plugins. It lists the plugins of a signed repository, with search, and installs or
  updates them in one click. A plugin with a backend still asks for your approval, and an update keeps the old
  version running until you approve it. Each row says what its button does (install, update, replace a plugin you
  uploaded, built into mndw, no build for this device, needs a newer mndw). When a check fails the catalog says
  what to do: no connection, no trusted certificates (install `ca-bundle`), device clock not set, wrong signature,
  damaged catalog, a newer format (update mndw). The last verified catalog stays visible with the date it is valid
  until. A plugin installed from the catalog has a "From repository" tag. mndw ships with the official repository,
  `https://mndw-plugins.eralde.dev/`, and its signing keys, so nothing needs setting up. The **Repository** setting
  under the catalog points the device at another repository (its address and, unless it mirrors the official one, its
  public key); "Back to default" returns to the official one.
- A Temperature card replaces the CPU temperature card. Besides the CPU it draws the 2.4 GHz and 5 GHz Wi-Fi radio
  temperatures as their own lines, with a legend under the chart that shows each line's latest value. A value that
  could not be refreshed keeps its number, is marked outdated and leaves a gap in the line. The card settings choose
  which lines to show (a radio the device does not report is not offered). mndw records the radio temperatures in
  its history from this version on and keeps the history you already have. Your CPU temperature cards, their settings
  and their place on the phone move to the new card by themselves.
- The Clients card has a **WoL** button for an offline client: it sends a wake-up packet through the device and says
  whether the packet left, not whether the client woke up. On a device with Mesh Wi-Fi system, extenders are no
  longer listed as clients.
- An Internet card for the dashboard: every internet connection in the device's priority order, with its state,
  a switch to turn it on or off, a traffic chart and details. In access point and extender modes it shows no
  connections. Its header has a settings button and a "Fit height to content" button. The settings choose the connection
  details in one or two columns (two become one on a narrow card) and whether the card asks before a connection
  is turned off (on by default).
- An MWS card for the dashboard, offered by the MWS page: how many nodes are online, how many clients there are and
  how many firmware updates are waiting. On a large tile it adds a row per node with its CPU and memory load; on a
  tile two rows high it shows one compact row.
- MWS page, alerts: the nodes table has an **Alerts** column, the node drawer an Alerts section, the map marks nodes
  that have an alert, and the Internet badge reflects them. An alert says that an extender cannot do the protection a
  Wi-Fi network uses (WPA3, OWE, WPA Enterprise and others), that the device reports an error, or that the node is
  being removed. A column set saved by an older version gets the new column.
- MWS page, Wi-Fi networks per extender: the extender settings list each Wi-Fi network with its state and one
  checkbox per band. Unchecking a band stops that extender from broadcasting the network on it. After saving, the
  page reads the settings back and shows what the device holds.
- MWS page, connection history: an extender's drawer shows which node it connects through and since when, the last
  ten changes (signal or cable) and all of them on request, and a hint when the extender may have picked a weaker link
  than before or keeps changing its link. The nodes table shows the same hints in the Alerts column. The history is
  kept by the page's extra features, so it needs them turned on, and it is not shown in mock mode.
- MWS page, reboot and remove: an extender's drawer has an Actions section. **Reboot** asks first and lists the
  clients and extenders that lose their link while the node is away, then shows the node as rebooting until it is
  back (or for five minutes) and as reconnecting while mndw gets control of it again; the drawer stays busy through a
  page reload. **Remove** opens a form with the same list and the optional steps (forget the
  extender's name, release its fixed address), and the drawer closes after a removal. When the page cannot tell
  whether a request arrived, it says "unconfirmed" and not "failed".
- MWS page, client Wi-Fi limits: the client drawer chooses which Wi-Fi System nodes a client may connect to (unchecking
  the node the client is on asks for confirmation) and, on a dual-band network, which band, per network segment. A
  node that no longer exists shows as stale and is cleared on save; a 6 GHz setting is shown read only. The limits are
  saved together with the client's name and address.
- MWS page, Clients table: a client limited to chosen nodes shows its node name in the info color with a dotted
  underline and a hint that lists the allowed nodes (it opens on hover and on keyboard focus).

#### Changed

- On a phone, "Arrange widgets" uses the same drag as the menu editor: a card moves when the finger lifts, with a line
  where it will land. A tap does nothing, Escape cancels a move without closing the window, and the list scrolls at
  its edges. The move buttons and Save work as before. Every reorder handle shows the open hand, and the closed hand
  while its row is dragged.
- Widgets fit the smallest tile: the DNS lookup form stays in one row on a short tile, the Temperature card picks its
  range from a list on a narrow tile, the Event logger moves Pause, Clear and Download log into the card header on a
  narrow or short tile (they fold into "⋯" when they do not fit), and the Clock fits the minimum tile.
- The Clients card reads "Address" instead of "IP": the IP, or a dash for an offline client, with the MAC below. The
  table fills a wide card and scrolls on a narrow one, and a long name ends in an ellipsis with the full name in a hint.
- The Ports card lists the devices on a port from `show device-list` when the firmware has that command, and from
  `show ip hotspot` otherwise.
- The empty part of a slider and of a progress bar is drawn in the border color, so it shows in both themes without
  hovering over it.
- The MWS page can rename clients and give them a fixed IP address.
- On the MWS page a client plugged into an extender by cable shows as wired.
- The Event logger shows Wi-Fi extenders in a new MWS category: it says when an extender rejoins or leaves the mesh
  over Wi-Fi, instead of calling it a Wi-Fi client.
- The Event logger puts the time of each event in its own column, set off by a thin line, and a long text wraps next
  to the time instead of under it.
- `opkg remove mndw` deletes mndw's temporary files (rollback copies, logs, runtime folders), keeps your data and
  the feed, and prints what is left with one command that deletes the data and unused packages and one that deletes
  the feed.
- The mndw package installs `ca-bundle` (root certificates for HTTPS) by itself. The removal command printed
  after `opkg remove mndw` never offers it, since other tools may need it.
- After `opkg remove mndw`, the printed command no longer lists `ttyd` or `wget-ssl` if you installed them yourself.
- Deleting a plugin in Settings can also delete the packages it installed: two boxes, both checked, delete its data
  and delete its packages (listed by name; only packages nothing else on the device needs). After the delete a
  notice says which packages were removed or kept.
- Collapsible lists in Settings (installed plugins, upload, diagnostics, controller extenders) look like section lists:
  no outer box, a divider between rows, larger titles, and a round chevron button. They no longer look like text
  fields.
- Loading states in Settings and on the dashboard show a spinner, and the heading of an empty dashboard is smaller.
- Hints in the header, the sidebar, the package and service tables and the plugin list open on keyboard focus and on a
  tap, not only under the mouse. A package name, description or version that is cut off shows in full in its hint,
  and a locked autostart switch says why it is locked.
- The ports, traffic chart, clients and device information cards have their settings button in the card header
  instead of inside the card. The device information card also gets a "Fit height to content" button there.
- The plugin list in Settings names more states of a plugin's backend: under maintenance, disabled, awaiting
  approval, blocked and incompatible. A backend that cannot run still says why, a backend that keeps failing or
  waits for a free slot says so, and a Restart button shows only where a restart can help.
- Every page has the same title row: the page name at the left, its buttons at the right edge. The MWS badge sits
  next to the title, and System Log has a title with Download log and Clear log at its right edge. After you open
  another page, keyboard focus moves to its title.
- mndw can no longer be shown inside a frame on another site: every answer tells the browser to allow frames only
  from mndw itself. If you embedded mndw in another dashboard (for example Home Assistant), that stops working.

#### Fixed

- A call to the device that waited behind other calls no longer times out before it is sent: its time limit now
  starts when the call may write.
- On the MWS page one slow answer from a node no longer marks every node unavailable: only that node shows a
  timeout, and the connection is opened again only after three timeouts in a row.
- After an extender reboots, the MWS page gets control of it back soon: mndw tries again 30 seconds after the reboot
  instead of 90, and the connection to the extender no longer gets stuck on the way.
- An extender whose firmware mndw cannot control is no longer tried again every few seconds.
- The Event logger shows Wi-Fi clients joining and leaving, with the band when it is known. Before, these events
  never appeared: the device writes them to its log in another form than mndw expected.
- After an upgrade the browser could keep old dashboard and plugin files (a card kept its old look until
  a hard reload). mndw now tags each file by its content, so a changed file is always downloaded again.
- When you drag the edge of a card to the top or bottom of the dashboard, the dashboard now keeps scrolling
  while you hold it there, faster nearer the edge, and the edge stays under the pointer.
- A custom palette saved by an older version no longer falls back to the default colors after an upgrade.
- The TX/RX traffic card draws a compact full-width chart when the card is narrow, so the graph stays
  readable with Russian speed labels and gigabit rates; before, the scale labels left it almost no room.
- On a card two columns wide, the close button stays inside the card header: the title gives way first, and
  the header buttons go into the "⋯" menu.
- Uploading or updating a plugin refuses an archive in which two files end up with the same path (for example
  `manifest.json` and `./manifest.json`), so the plugin you approve is the one that gets installed.
- The outer cards of the dashboard line up with the edges of the toolbar above them, on a computer and on a phone.

### For plugin authors

#### Breaking

- **Breaking:** the shared `.mndw-spinner`, `.mndw-status-dot`, `.mndw-empty`, `.mndw-card` and `.mndw-toolbar`
  styles are removed. Use `<mndw-spinner>`, `<mndw-status-dot>` and `<mndw-empty-state>` for those states, and give
  cards and toolbars your own layout CSS. See [Upgrading to 0.8](https://eralde.github.io/mndw/guides/upgrading-to-0-8).
  ([ae2e227](https://github.com/Eralde/mndw/commit/ae2e2272990fbab470308852556082b489d640e8))
- **Breaking:** `'denied'` is removed from the SDK's `BackendApprovalStatus`: the daemon never sent it (a
  denial removes the plugin). Drop any `'denied'` branch or comparison.
  ([95efaaf](https://github.com/Eralde/mndw/commit/95efaaf1b1dbdc1a6084998b18e55506ed33750a))
- **Breaking:** the host now draws a page plugin's title (an `h1` from the manifest `label`) and its padding, so a
  page that draws its own `h1` shows it twice: drop it, or set `"frame": false` in the page part of the manifest for a
  page that fills the whole area (the host then keeps the title only for screen readers). `TileAction.icon` is
  optional now; code that reads it back as a `string` adds `?? ''`. See
  [Upgrading to 0.8](https://eralde.github.io/mndw/guides/upgrading-to-0-8).
  ([01cd448](https://github.com/Eralde/mndw/commit/01cd4486ff78b90db8f76fb471af349b06844ddf), [c9ef5a3](https://github.com/Eralde/mndw/commit/c9ef5a3f180793e8ad7fb8bcb6303c6b46749e70), [cd79799](https://github.com/Eralde/mndw/commit/cd79799c214c703690dc7823037dec41b5415c79))
- **Breaking:** `<mndw-table reorderable>` changes its keyboard use. An arrow key on a row's handle no longer moves the
  row: focus the handle, press Space or Enter to pick the row up, choose a place with the arrows (Home and End go to
  the ends) and press Space or Enter to drop it; Escape cancels. The handle's accessible name is now
  `Reorder {rowName}` (it was the checkbox's `Select {rowName}`), and the Russian announcement reads
  `{label}: позиция {pos} из {total}`. Tests that press arrow keys on the handle must pick the row up first. Keep
  writing the requested order to `table.rows` in the `mndwrowreorder` handler. See
  [Upgrading to 0.8](https://eralde.github.io/mndw/guides/upgrading-to-0-8).
  ([5339a82](https://github.com/Eralde/mndw/commit/5339a82f9e6c742775d1d6575e87eaf3b4924a4b))
- **Breaking:** the `wifi.client_join` and `wifi.client_leave` payload is now `{mac, iface, band?}`. `ssid` is gone,
  `band` (`2.4GHz` or `5GHz`) is there only when the radio is known, and the MAC is lower case. Before this version
  the events never fired (the daemon expected a log line the device does not write), so update any code that reads
  `ssid`.
  ([1f79d16](https://github.com/Eralde/mndw/commit/1f79d161f0c840dfaeab244cb72523988542b215))

#### Added and changed

- `attachReorder(list, options)` in `@mndw/ui` lets a user reorder the rows of a list, and of groups inside it, by
  their handles: a mouse, pen or finger drag with a drop line and a copy of the row under the pointer, edge
  scrolling of the nearest scrolling box, right-to-left layouts, Escape and lost-pointer cancel, and a drag that
  survives a re-render. With the keyboard a handle picks a row up (Space or Enter), arrows, Home and End choose the
  place, and Space or Enter drops it; buttons marked `data-mndw-reorder-move="up"` or `"down"` move a row one place.
  Screen readers hear the pick-up, each position and a cancel (`ReorderAnnouncementKind` for your own `announce`).
  Your code applies the move in `onMove`. Setting the `disabled` option to `true` during a move cancels it.
  `@mndw/ui/testing` adds `layoutReorderList`, `moveReorderRow` and `reorderPointerEvent`. Svelte gets a
  `reorder(options)` attachment, Vue a `v-mndw-reorder` directive and Angular a standalone `[mndwReorder]` directive;
  each attaches once, passes new options without attaching again and detaches with the list. See
  [Reorder a list](https://eralde.github.io/mndw/ui/reorder).
  ([5339a82](https://github.com/Eralde/mndw/commit/5339a82f9e6c742775d1d6575e87eaf3b4924a4b))
- `<mndw-table reorderable>` drags rows with the pointer through `attachReorder`: the copy shows the row as the user
  saw it (pinned columns included), an expanded row moves with its details, and the line stays inside a sticky header
  and the scrolling box. One `mndwrowreorder` event comes per completed move, and none for a drop in the same place.
  The new `reorder-buttons` attribute adds Move up and Move down buttons.
  ([5339a82](https://github.com/Eralde/mndw/commit/5339a82f9e6c742775d1d6575e87eaf3b4924a4b))
- The `--mndw-table-last-row-border` variable sets the bottom border of the last row of a `<mndw-table>`; set it to
  `0` when your own frame around the table viewport draws that line. The default keeps today's look, and a virtual
  table keeps it too.
  ([edcb9fc](https://github.com/Eralde/mndw/commit/edcb9fc33edb5ae54c4989dba230af3dd3a6b598))
- `<mndw-slider>` and `<mndw-progress>` draw their empty track in the border color, about 3:1 against the card
  surfaces in both themes; the slider track no longer shows only on hover.
  ([3a75402](https://github.com/Eralde/mndw/commit/3a7540244efe797362f11cbd72c9d54743b612c3))
- `ctx.tile.size` and `ctx.tile.size$` give a widget the size of its tile in pixels, with the classes
  `widthClass` (`narrow`, `medium`, `wide`, cut at 22.5rem and 37.5rem), `heightClass` (`short`, `medium`, `tall`, cut
  at 12.5rem and 25rem, or `auto` in the mobile layout) and `grid`. `classifyTileSize` and the breakpoint constant are
  exported, `@mndw/sdk/testing` has `setTileSize`, and the host sets the same classes as data attributes on the
  widget's container and makes it a CSS container named `mndw-tile` (`@container mndw-tile`). A widget now mounts
  only after its tile is on the page, so its first size is right. Svelte, Vue and Angular get `createTileSize`,
  `useTileSize` and `createTileSizeSignal`. `PluginInstance.onResize` is deprecated (it works as before in 0.8); read
  `ctx.tile.size$` and its `grid` field instead. See the [tile size guide](https://eralde.github.io/mndw/guides/tile-size)
  and the `tile-size-widget` example.
  ([b2a16a4](https://github.com/Eralde/mndw/commit/b2a16a4fecf09f62a34a7f64320a530dc1bd0df8), [8d7bfbc](https://github.com/Eralde/mndw/commit/8d7bfbcdcbd3753ce63349cfe698a924c5a3e64a))
- `ctx.device.domain.policies` gives a plugin the device's connection policies: `snapshot` and `snapshot$` carry the
  policies, the clients and segments bound to each, the default policy and the connections a policy may hold (in the
  global connection order). `validate(changes, snapshot)` checks changes before writing, so a page can show field
  errors, and `apply(changes)` creates, renames and deletes policies, sets their connections and order, and binds
  clients and segments. It sends the commands the device's own web interface uses, saves, reads the device again to
  confirm, and queues calls from several plugins. A refused or unconfirmed change is reported with its index. A part
  of the device's reply in an unexpected shape is left out with an issue and makes the snapshot read only. Call
  `domainService(ctx, 'policies')` to find out whether the host provides it (older hosts do not). `@mndw/sdk/testing`
  has a fake. See [Connection policies](https://eralde.github.io/mndw/guides/connection-policies).
  ([0e3e910](https://github.com/Eralde/mndw/commit/0e3e910bc7a811370c5f1832fef2159d82704ec6), [2cd44ea](https://github.com/Eralde/mndw/commit/2cd44ea2fad9252cea261f858308ddaac454ed8d), [d6271cc](https://github.com/Eralde/mndw/commit/d6271cc17bbd3d5006b02d01f344f3d1c9b1a0e0))
- The host provides `@rci-tools/interfaces` 0.2.3 (0.2.2 in 0.7.0).
  ([6ce53cf](https://github.com/Eralde/mndw/commit/6ce53cf54a86b91180ba7ef329dff0de701a822c))
- The builtin `cpu-temp-widget` is now `temperature-widget` (version 0.2.0). The management list names the old name in
  `renamedFrom`, mndwd moves the disabled flag and the granted capabilities, and an upload under the old name is
  refused. The dashboard moves a user's tiles, tile settings and mobile order to the new name once.
  ([6d874ab](https://github.com/Eralde/mndw/commit/6d874abe685e7f69da2c8f6dc1ce38138574af23))
- `mndw repo` is a new command group for publishing a signed plugin repository, the kind the plugin catalog reads:
  - `mndw repo keygen` makes a usign key pair. The secret key is stored encrypted (scrypt, AES-256-GCM) in a new
    `0600` file that is never overwritten; the passphrase is typed hidden or comes from `MNDW_REPO_PASSPHRASE`. With
    `--url` it prints the device setting line for that address; otherwise it prints the public key alone.
  - `mndw repo entry` builds the version entry the index lists from a set of plugin archives (one per target, or one
    for any target): one manifest, catalog texts in en and ru, and a size and SHA-256 per archive. It refuses what the
    device would read differently (unclean or duplicate paths, zip64, a wrong size or CRC, a backend built for another
    target).
  - `mndw repo verify` checks a repository folder or address with the device's rules, including the signature over the
    exact bytes, revoked keys, size caps, and the size and SHA-256 of every archive.
  - `mndw repo publish` adds new plugin versions to the published index, shows the changes and asks before it signs.
    Published versions never change, the serial grows by one, and old versions are pruned per mndw level. It builds
    the static pages (English at the root, Russian under `/ru/`) and writes the files so the index is last; it prints
    the git commands and runs none.
  See [Publishing a plugin repository](https://github.com/Eralde/mndw/blob/master/docs/plugin-repository-publishing.md)
  and the `mndw repo` section of the CLI reference.
  ([4cdc009](https://github.com/Eralde/mndw/commit/4cdc0090ce37ddb9990549a1422f0d949938ed03))
- The daemon reads the repository from `--repository-url` / `MNDW_REPOSITORY_URL` (default
  `https://mndw-plugins.eralde.dev/`), `--repository-keys` / `MNDW_REPOSITORY_KEYS` (comma-separated usign public
  keys, default the official two) and `--repository-ca-file` / `MNDW_REPOSITORY_CA_FILE`. The management API gets
  routes for the repository status, settings, refresh, catalog and install, and the plugin list carries each plugin's
  origin. The index format and the signature rules are in `contracts/repository/api.md`.
  ([f1bd27d](https://github.com/Eralde/mndw/commit/f1bd27d3f9933b41c3cd38f7828b5947f68a8293), [52a8281](https://github.com/Eralde/mndw/commit/52a8281583a5d83fcf52ae872ba4e6d7b5bb8922), [4cdc009](https://github.com/Eralde/mndw/commit/4cdc0090ce37ddb9990549a1422f0d949938ed03))
- `<mndw-spinner>`, `<mndw-status-dot>` and `<mndw-empty-state>` are new in `@mndw/ui`: a loading indicator that
  screen readers announce, a status marker that always has a text label, and an empty-content block with an icon,
  heading, text and an action slot. Their default labels are translated.
  ([ae2e227](https://github.com/Eralde/mndw/commit/ae2e2272990fbab470308852556082b489d640e8))
- `context.page` gives a page its header: `setTitle` changes the title and the browser tab title, `setActions` puts
  buttons at the right edge (the last ones go into "⋯" when they do not fit), and `useHeaderSlot` gives a container
  right after the title or at the right edge. The `mndw create` page starters no longer draw an `h1`. See
  [Page header](https://eralde.github.io/mndw/guides/page-header).
  ([6549334](https://github.com/Eralde/mndw/commit/65493349a410563edd0f19335b06d781703920a7), [c9ef5a3](https://github.com/Eralde/mndw/commit/c9ef5a3f180793e8ad7fb8bcb6303c6b46749e70), [eb13298](https://github.com/Eralde/mndw/commit/eb13298118a3418feae510974fc3fc02013455b4))
- Tile and page header buttons can show text: `showLabel: true` puts the label next to the icon, and a button with
  no `icon` shows only its label. `danger: true` draws it in red, for actions such as Clear.
  ([cd79799](https://github.com/Eralde/mndw/commit/cd79799c214c703690dc7823037dec41b5415c79))
- `context.tile` lets a widget use its tile header: `setActions` draws icon buttons in one look (raised for
  toggles, ghost for actions) with names, tooltips and `aria-pressed`, and `useHeaderSlot` gives a container the
  widget fills itself. Buttons that do not fit a narrow tile go into a "⋯" menu. `context.tile.fitHeight()` sets the
  tile's height to its content and saves it. `context.tile.setTitle` replaces `setTileTitle`, which stays as a
  deprecated alias. The `mndw create` starters and the tutorials use it; see
  [Upgrading to 0.8](https://eralde.github.io/mndw/guides/upgrading-to-0-8).
  ([50de6c9](https://github.com/Eralde/mndw/commit/50de6c9e2bd2b45a717935fa28ac2478c9b8a04b), [0e8be5d](https://github.com/Eralde/mndw/commit/0e8be5d9acf590cc1d12a4c5112162b82182dfbd), [f0c8a83](https://github.com/Eralde/mndw/commit/f0c8a83689a5361b84d1f5926949ff3d541f6202), [c7ff903](https://github.com/Eralde/mndw/commit/c7ff9037eca44b13f9fd51f5c6bd0c5167a603dd), [94da9d5](https://github.com/Eralde/mndw/commit/94da9d5b28fb875a2c9ce0514b1dd344d1ed4945))
- `<mndw-tooltip>` no longer adds `aria-describedby` when its text is the same as the trigger's accessible name, so a
  screen reader says "Settings, button" instead of "Settings, button, Settings". The name is read from `aria-label`,
  an `aria-labelledby` target inside the trigger or its visible text; a trigger with a `<label>` or an outside
  `aria-labelledby` target is still described, and one whose label text is hidden by CSS needs an `aria-label`. The
  tooltip page now says never to put `aria-hidden` on the tooltip: it hides the wrapped control too.
  ([24da150](https://github.com/Eralde/mndw/commit/24da1503417585024f27aed162b4add099719bb1))
- `<mndw-tooltip>` and `<mndw-help>`: when the text differs from the trigger's name, a screen reader reads only the
  text as the description ("Help, button, Explains the field"), no longer the trigger's name first. The trigger's
  `aria-describedby` now points at `<tooltip id>-description`, a hidden child the tooltip keeps; leave it alone.
  ([f175625](https://github.com/Eralde/mndw/commit/f175625eb86f43e9f95283a9b98196fa201aff45))
- `<mndw-tooltip>` no longer has `role="tooltip"` itself: the role is on the hidden description child that
  the trigger's `aria-describedby` points at, and the bubble is `aria-hidden`, so a screen reader no longer reads it
  again in browse mode or adds it to the name of a link or label around the tooltip. Code that found the tooltip by
  `[role="tooltip"]` on `<mndw-tooltip>` must select the element itself.
  ([dda8adf](https://github.com/Eralde/mndw/commit/dda8adf21853e4901ea3f9c4b44aaffadf8564fc))
- The author site has a Changelog page, and the READMEs of `@mndw/sdk`, `@mndw/ui` and `@mndw/cli` link to it.
  ([eeb4652](https://github.com/Eralde/mndw/commit/eeb4652fee8b32fd1a99e5696956a5479e442526))
- `<mndw-accordion>` has a new look: no outer box, dividers between items, 40 px rows (`sm`: 32 px), a heading-sized
  semibold title, and the chevron in a chip. A new `bordered` attribute draws the outer border and radius around all
  items, as before. Rows are taller and header text has no inline padding unless `bordered` is set, so check pages that
  relied on the old box. Keyboard focus shows as a ring around the chevron chip, while the title button keeps
  focus. In `bordered` the chip is darker, so it stands out on the filled box. Input, textarea and select are
  unchanged.
  ([5eb2de6](https://github.com/Eralde/mndw/commit/5eb2de6ddb2be44c121cd27397e726e34c2dc953), [e493181](https://github.com/Eralde/mndw/commit/e4931818a9f865d1dbcb809aaa3f49aedd3ee5a3), [eb41f54](https://github.com/Eralde/mndw/commit/eb41f543edcc9f4dfddeb93356e4f968dc9aa00e), [d730485](https://github.com/Eralde/mndw/commit/d730485cd660a41a10a4d56046803e406f47bd7e))
- `<mndw-button>` shows a pressed state when the page sets `aria-pressed="true"`: a ghost button gets a light accent
  tint and an accent icon, the other variants an inner ring; forced-colors mode uses the system highlight colors. The
  button keeps no state of its own: the page flips the attribute on click (see "Toggle button" on the button page).
  ([6ce53cf](https://github.com/Eralde/mndw/commit/6ce53cf54a86b91180ba7ef329dff0de701a822c))
- `<mndw-line-chart>` has a `frame` attribute: the chart takes the full width inside a dashed frame, without grid
  lines or a value axis; the top of the scale is written into the top border at the left, and the first and last time
  labels stay inside the frame. Without the attribute charts look as before.
  ([6ce53cf](https://github.com/Eralde/mndw/commit/6ce53cf54a86b91180ba7ef329dff0de701a822c))
- `<mndw-button variant="raised">`: a button with a border and a shadow that looks pushed in while it is pressed
  (`aria-pressed="true"`) or held down. Use it for on/off toggles that must read as pressed; ghost stays for quiet
  toolbars.
  In the dark theme a pressed raised button gets an accent tint and an accent border. Its colors are the new
  `--mndw-raised-button-*` variables, derived from the palette (`MNDW_DERIVED_TOKENS` in `@mndw/sdk/tokens`); they are
  not part of a saved or exported palette, and an imported palette that has them is loaded without them.
  ([6ce53cf](https://github.com/Eralde/mndw/commit/6ce53cf54a86b91180ba7ef329dff0de701a822c))
- The service backend guide recommends `UPPER_SNAKE` error codes in JSON error bodies and diagnostics; the builtin MWS
  page backend now uses them for its write errors and diagnostics.
  ([dbdef90](https://github.com/Eralde/mndw/commit/dbdef9050c04ee0eea28fbd442105787e724200a))
- The Go and C backend starters of `mndw create --backend` answer an unknown route with 404
  `{"error": "NOT_FOUND", "message": "not found"}`, in the `UPPER_SNAKE` error style.
  ([282c474](https://github.com/Eralde/mndw/commit/282c4749fb759cc228452a28cefb46c13f75854a))
- The device backup example moved to [mndw-examples](https://github.com/Eralde/mndw-examples) as `device-backup`; it
  is built and released there with the other examples.
  ([322f0d3](https://github.com/Eralde/mndw/commit/322f0d3ccdf80a524489ebd2e6a538f2067ae058))
- `<mndw-table>` warns once in the console when its pinned (`sticky`) columns take more than half of the visible
  table, naming the table, the columns and their widths. Pinning itself does not change; see the table page for a
  compact layout on narrow screens.
  ([3ef86a3](https://github.com/Eralde/mndw/commit/3ef86a3a5e8e5fcc4a18de578ad4b6b858abc4fa))
- `mndw zip` gives byte-identical archives for the same plugin folder on any machine and in any time zone: entries
  are sorted and every file gets the same fixed date (1980-01-01).
  ([372dc92](https://github.com/Eralde/mndw/commit/372dc927349164eef3c4ae06727b650d4e19eca0))
- `<mndw-table>`: forward Tab reaches buttons, switches and other controls in the cells; it used to skip them and
  jump past the table. A scrolling table with no controls in its cells is a Tab stop in Chrome, Edge and Firefox,
  so the arrow keys scroll it (Safari does not focus such areas).
  ([57d8806](https://github.com/Eralde/mndw/commit/57d8806c4e0a181a388c3fb5501608941a9fcb3b))
- `go-rcisock`: a call's I/O timeout starts once the call holds the write slot, so time spent behind other calls no
  longer eats its budget. A caller whose own context ends while it waits gets that error, and the connection stays
  open. Backends that use the package get this on rebuild.
  ([2d65085](https://github.com/Eralde/mndw/commit/2d650850c4c92a56dfa87761495bbd5adda0603b))
- `go-rcisock`: `Target` has two optional fields, `Firmware` and `SessionEligible` (`firmware` and `sessionEligible`
  in the target frame): the extender's firmware version and whether mndwd opens a session to it. A backend that
  works with extenders can leave out one that is not eligible instead of asking for it again and again.
  ([2114d65](https://github.com/Eralde/mndw/commit/2114d6557cdfa035379533a239d665f99c02397c))
- New event topics `mws.extender_connected` and `mws.extender_disconnected` with the payload
  `{mac, link?, name?, iface?, band?}`, where `link` is `wifi` or `wired`; `events:mws` grants them. mndwd sends them
  when an extender rejoins or leaves the mesh over Wi-Fi (`link` is `wifi`); before, such a line came as a
  `wifi.client_*` event. The event logger shows them in an MWS category.
  ([dca9c11](https://github.com/Eralde/mndw/commit/dca9c111fd0da5f202d26c9110500d651fe9cf17), [55b0915](https://github.com/Eralde/mndw/commit/55b09155bb81360c58a31c843c69e718549c56ed))
- Event payloads are typed field by field in `@mndw/sdk`: the payloads of 20 topics were typed as plain records, so
  code that reads them got no field types.
  ([dca9c11](https://github.com/Eralde/mndw/commit/dca9c111fd0da5f202d26c9110500d651fe9cf17))
- mndwd sends `X-Content-Type-Options: nosniff` with the host's and plugins' files, so the browser trusts the
  `Content-Type` and no longer guesses it from the bytes. mndwd sets the type of the common web files itself (`.woff2`
  included), and a file stored only as `.gz` takes the type of its plain name. A plugin file whose extension gives a
  wrong type no longer loads as a script or a style.
  ([0fafee4](https://github.com/Eralde/mndw/commit/0fafee49f0e2935bcff33b526277d74d79215c5a))
- mndwd sends `Content-Security-Policy: frame-ancestors 'self'` on every answer, so no other site can show mndw or a
  plugin page in a frame.
  ([d2b464f](https://github.com/Eralde/mndw/commit/d2b464f809bacb4bb379273ecc88eb0a4aa96090))

## 0.7.0 — 2026-12-20

### For users

#### Added

- A page plugin can also offer a dashboard tile. **+ Add widget** lists it, the plugin manager tags it "Page + widget",
  and removing the tile keeps the page's own data. The device-backup page example is the first such plugin.

#### Changed

- The Mesh Wi-Fi system node and client tables fit a phone screen.
- Tapping a client in the Mesh Wi-Fi system client table opens its details.
- The extender settings in the Mesh Wi-Fi system page show a picture of each port: an Ethernet socket in its color, an
  SFP cage or a combo port. The auto-update schedule reads "Start at 03:00 (every day)" instead of "start 3:0 (*)".
- The device-backup page can now add a dashboard tile: the last and the next backup, a **Back up now** button and a link
  to the copies. When you leave it with unsaved settings, it asks whether to save, leave or stay, including with browser
  Back or Forward. Closing or reloading the tab shows the browser's prompt.
- The ports widget reads the ports from interface data the dashboard shares with all widgets, so two port tiles
  no longer ask the router for the same data twice. A DSL port with its line up shows ADSL or VDSL where other ports
  show the duplex, and saving a port name that did not change no longer reports "Port name saved".
- The network traffic monitor reads its interface list from the same shared interface data and reads it again when
  its settings open, so a name changed on the device shows up there. When the selected interface was deleted on the
  device, the tile says so and keeps the choice instead of quietly forgetting it, and an error reply from the device
  now shows the load error instead of an empty chart.
- Tables (the Mesh Wi-Fi system tables, the clients widget, the package manager) and the body of dialogs now show
  the same thin scrollbar as the rest of the dashboard. Touch screens keep the system scrollbar.
- Lua and native (Nim, C, C++) plugin backends use less CPU on slow routers: on a mips router a busy Lua backend
  went from about 47% to 38% of one core, a Nim one from 72% to 61%. The new daemon setting `host-gomaxprocs`
  (`MNDW_HOST_GOMAXPROCS`, default 2) controls it; 0 leaves Go's own choice.

#### Fixed

- The plugin upload dialog refused the correct `-mipsel.zip` archive on some mipsel devices, such as KN-1810, whose
  firmware reports `mips`, and let the wrong `-mips.zip` through. It now checks the archive against the same
  architecture the daemon checks on install.
- When a plugin is updated, other open dashboard tabs show a "Reload" notice instead of quietly running the old
  version.
- Deleting a plugin without keeping its data now also clears its widget settings in this browser, and a tab that
  still has the plugin open can no longer write them back. Other browsers keep their own copy.
- A plugin that loaded while the interface language was changing now switches to the new language too, instead of
  keeping its old name and texts until the next switch.
- Removing mndw with `opkg remove` now also drops the opkg download cache line that mndw before 0.5.0 added to
  `/opt/etc/opkg/mndw-feed.conf`, and the `/opt/var/mndw/opkg-cache` folder. Before, that line stayed and opkg kept
  every downloaded package there.
- Every error mndw reports now has its own Russian text, instead of mndw's internal English message.
- The plugin manager puts plugin names in quotes, no longer scrolls the page after a refused update, and shows the
  backend's state in a reworked block whose Russian words agree with «плагин».
- A combo port whose active side is unknown shows both halves at full strength instead of both dimmed.
- Stopping a console on the terminal page has a time limit, so a console that ignores the stop no longer holds up the
  plugin's shutdown.
- When a plugin stops reading and the browser tab is closed, mndw now closes the plugin's connection instead of keeping
  it open forever.
- Signing in with a password manager works: the login fields it filled in were taken as empty, and the sign-in was not
  sent. The login form is a little wider, so the password manager's icon fits inside the field.
- The controller token field in Settings no longer makes a password manager offer to save or fill in a password.

### For plugin authors

#### Added

- Page contexts expose `ctx.navigation.guard({canLeave?, canUnload?})`: `canLeave` answers in-app leave checks,
  `canUnload` synchronously controls the browser prompt on tab close or reload, and registration returns an
  unregister function. `canLeave` uses `MaybeAsync<boolean>` and may answer with a value, Promise or Observable.
  `ctx.overlay.confirm({signal})` closes when a leave check is cancelled. `@mndw/sdk/testing` adds `requestLeave()`
  and `requestUnload()`; see [the leaving a page guide](docs/plugin-author/guides/leaving-a-page.md).
  ([f74904d](https://github.com/Eralde/mndw/commit/f74904dd39c6d14a39d268c5780180f53e1539f2), [4e7e9f4](https://github.com/Eralde/mndw/commit/4e7e9f4016aca610617eb4637356b32a7d1e4eb5), [e8e7f3b](https://github.com/Eralde/mndw/commit/e8e7f3b6f781ca47fc0d1e4becff7bd445a1547e), [0da079b](https://github.com/Eralde/mndw/commit/0da079bbbe0cd1208fd26e4a834586d70d6f6a33), [294c964](https://github.com/Eralde/mndw/commit/294c964f183b23e0ce5600e7b5813616dd1f7a7a))
- Page manifests may include an optional `widget: {size}` block to add a dashboard tile while keeping the page. The
  tile reuses the plugin label and description and follows the same grid size rules as widget manifests.
  ([c7917c0](https://github.com/Eralde/mndw/commit/c7917c078d74205de7ad9c3092e8fed5d973c9b3), [2651fcc](https://github.com/Eralde/mndw/commit/2651fcc381beb4618c09cc21d0e5529cfac25cce), [1996e18](https://github.com/Eralde/mndw/commit/1996e18f697add31968ecb2ab6a1ae507c68d1e1))
- A page's `storage.instance` now uses the id `<name>:page` instead of `<name>:1`, so a page plugin that adds a
  dashboard tile (the manifest `widget` block) does not share data with its first tile. The host moves the data an
  existing page saved once, on the first load after the upgrade.
  ([2651fcc](https://github.com/Eralde/mndw/commit/2651fcc381beb4618c09cc21d0e5529cfac25cce))
- The host provides `@rci-tools/interfaces` 0.2.2 as a shared dependency (`@mndw/sdk` lists it as an optional peer
  `^0.2.0`). `ctx.device.interfaces` gives every plugin the same read-only interface replies, read once by the host:
  the live state with per-layer details, the saved configuration (reread only when the router reports a change) and
  the device mode. `createInterfaces(ctx)` from the new entry `@mndw/sdk/interfaces` builds a collection of interface
  entities from them and rebuilds it on newer replies; the rest of `@mndw/sdk` does not load the package.
  `ctx.device.interfaces.apply(queries)` sends writes with one configuration save, checks every answer and rereads;
  a refused write rejects with `InterfaceWriteError`, which matches across SDK copies like the other SDK errors.
  `@mndw/sdk/testing` has a fake of `ctx.device.interfaces`. A plugin that imports `@mndw/sdk/interfaces` fails to load
  on a host that does not provide `@rci-tools/interfaces` (older hosts): the host's version check only warns.
  In 0.2.2 every interface the device reports with the `Ip` trait has `isp`, so unmodelled ones such as `MwsMobile`
  and `Wireguard` can read and write `ip.global`; `isp.global` and `isp.standby` need router mode.
  ([2c7486e](https://github.com/Eralde/mndw/commit/2c7486ef244b5a5906ad21f8768e8e3eedcc2433), [e960207](https://github.com/Eralde/mndw/commit/e9602076494a97031af14ec9456898507692b8e5), [e54b324](https://github.com/Eralde/mndw/commit/e54b3243d8e76c285433e8d0d1c30bd5a723a117))
- `MaybeAsync<T>` from `@mndw/sdk`: where the host takes an answer from a plugin, it accepts a value, a Promise or an
  Observable (its first value counts). The [ctx async guide](docs/plugin-author/guides/ctx-async.md) says which shape
  each part of the context gives and takes.
  ([5e4af4b](https://github.com/Eralde/mndw/commit/5e4af4b29ea2bd4d6037188c2b8a9f2952359b4c))
- `<mndw-help>`: a round help (?) button that shows its text in a tooltip.
  ([bfc8c80](https://github.com/Eralde/mndw/commit/bfc8c8011bc51f77ce15703ad6a4686786f90697))

#### Changed

- **Breaking.** The host provides `@rci-tools/core` 0.7.0 and `@mndw/sdk` requires `^0.7.0`. Update your
  `@rci-tools/core` dependency to `^0.7.0` and rebuild. Plugins built against 0.6.1 show "Built for @rci-tools/core
  0.6.1" when installed until rebuilt. In `ctx.device.rci.query(q, {signal})`, aborting before send cancels the request,
  so the router receives no request (writes and saves included). After send, aborting only stops waiting and does not
  roll back a write.
  ([bceb2ff](https://github.com/Eralde/mndw/commit/bceb2ff4c64d980e21040ec5443d2df82bd14cf6))
- `@mndw/ui` loads in plain Node ESM: its locale catalogs ship as JavaScript instead of JSON imports, so a plugin
  outside the mndw repository can test components that use `@mndw/ui` with Vitest without
  `server.deps.inline: ['@mndw/ui']`.
  ([f6bff69](https://github.com/Eralde/mndw/commit/f6bff698fcfebeab330cae7e4da27ab1ecd06a95))
- `mndw create --backend go`, `c`, `cpp`, `lua` and `nim` work with every framework and with widgets as well as
  pages; before, they needed `--framework vanilla --type page`. A vanilla page with one of these backends now uses the
  vanilla starter: its tests are `src/l10n.test.ts` instead of `src/index.test.ts` and `src/test-helpers.ts`, and its
  Russian texts are the framework starters' ("Вызвать сервер", "Сервер недоступен"). Every starter with a backend has
  a test for a failed backend call.
  ([41b9436](https://github.com/Eralde/mndw/commit/41b9436d41b1a98ac3883c836d5af8a777946074))
- Starters list the same dependencies (the Go starter no longer has `tsx`; C, C++, Lua and Nim now list `rxjs` and
  `@rci-tools/core`), and starters without a backend no longer ship the backend texts in their catalogs.
  ([41b9436](https://github.com/Eralde/mndw/commit/41b9436d41b1a98ac3883c836d5af8a777946074))
- The `ping-widget`, `device-traffic-widget`, `iperf-widget` and `smart-page` examples moved to their own repository,
  [mndw-examples](https://github.com/Eralde/mndw-examples). Their router archives are on its
  [release page](https://github.com/Eralde/mndw-examples/releases/tag/mndw-0.6), one release per mndw minor version.
  The Lua, C++ and Nim backend guides now walk through the small test plugins in `plugins/tests` instead of
  traceroute.
  ([ade462d](https://github.com/Eralde/mndw/commit/ade462dc6ceb0ecd04df9b04890f9537e1b57b4c), [43e425d](https://github.com/Eralde/mndw/commit/43e425d4152e617d91d3afcfd262826e55e3fd96))
- `<mndw-table>` draws the shared thin scrollbar in its `viewport` part. The vertical gutter is now
  `padding-inline-end` set from `--mndw-scrollbar-gutter`, not `scrollbar-gutter: stable`; styles that set
  `::-webkit-scrollbar` or `scrollbar-gutter` on `::part(viewport)` no longer apply.
  ([e2cd680](https://github.com/Eralde/mndw/commit/e2cd680cafca44a236fe48d88c7140bf0d459173))
- `@mndw/ui`: the exported types `UiLayer` and `UiLayerOptions` changed. `UiLayer.setTitle` is now required, and
  `UiLayerOptions.restoreFocus` is removed (no overlay provider used it). No public function installs a provider, so
  plugins are not affected unless they build these objects themselves.
  ([e2cd680](https://github.com/Eralde/mndw/commit/e2cd680cafca44a236fe48d88c7140bf0d459173))
- `context.storage.shared` and `context.storage.instance` are cleared in the browser where the plugin is deleted,
  unless the operator keeps the plugin's data; updates keep them. A context still open in another tab stops writing
  once that tab learns of the delete.
  ([e0e36ca](https://github.com/Eralde/mndw/commit/e0e36ca82805419a7ed572c82b6ec51b3401eed4))
- The Go starter's tests (`mndw create --backend go`) answer the backend with `createTestBackend()` from
  `@mndw/sdk/testing` instead of hand-made partial backend fakes, and check that no call went unanswered.
  ([0d7660d](https://github.com/Eralde/mndw/commit/0d7660df51357027a8f312230649a82603853c7d))
- `mndw create` starters name their translation keys by meaning (`plugin.title`, `action.*`, `status.*`,
  `error.*`) and keep only `manifest.label` and `manifest.description` from mndw, without the `l10n.` wrapper.
  Every starter's tests check that no backend call went unanswered, and the CLI's own tests type-check the
  starters as generated.
  ([018b03d](https://github.com/Eralde/mndw/commit/018b03da08dbe44ce2e00e97900def909e9569c7))
- `<mndw-tabs>`: when the tabs do not fit, the row fades out on the side with hidden tabs and shows a ‹ or › button
  there, and a vertical mouse wheel scrolls it sideways.
  ([6e80b44](https://github.com/Eralde/mndw/commit/6e80b449cad337cd1b1c071c96ff282a55d0e3a1))
- `mndw dev` decides which backend file changes trigger a rebuild by the same rules as the mndw repository: it now also
  rebuilds a Go backend when `go.mod` changes and ignores the binary a build hook writes.
  ([1c5a4a8](https://github.com/Eralde/mndw/commit/1c5a4a8373f7a9442b1189fecc34dd85f75534d4))

#### Fixed

- Every error mndw can report now has its own English and Russian text. Before, many errors showed mndw's
  internal English message, also in the Russian interface.
  ([a72ee31](https://github.com/Eralde/mndw/commit/a72ee3134532b3b2d60ad2bed552982d1cbe0a36))
- `<mndw-slider>` keeps a value set to its maximum at the maximum. With a fine step and a minimum far from
  zero (for example -273.15 with step 0.001) it could snap one step below.
  ([192a1fc](https://github.com/Eralde/mndw/commit/192a1fc6fe37b88e234ac204405c9f6f9b733eed))
- `<mndw-select>` passes the author's `aria-labelledby`, `aria-label`, `aria-describedby` and the other ARIA
  attributes of its table to its trigger, so a screen reader announces the hint and the error of a `<mndw-field>`
  around a select. An authored `aria-label` now names the select instead of its `label` property.
  ([10ce372](https://github.com/Eralde/mndw/commit/10ce372c6a08b6eec84354ee26964391bd541d11))
- `<mndw-field>` keeps its layout when a framework (Svelte `class=`, Vue `:class`, Angular `[class]`) replaces its
  `class` attribute.
  ([1d48a7c](https://github.com/Eralde/mndw/commit/1d48a7c0a43c57c9517149398d49d59d2d4a91ab))
- `<mndw-select>`: Tab and Shift+Tab from the open panel of the last or first select move focus to the next control
  outside the panel instead of dropping it on the page body.
  ([40e6576](https://github.com/Eralde/mndw/commit/40e6576e35a40e50a316719ffc7536da5c9e2507))
- `<mndw-switchport>` draws both halves of a combo port at full strength when the active side is unknown.
  ([9c78e7c](https://github.com/Eralde/mndw/commit/9c78e7c685feb8e46c3a99897b5c703734a30a23))
- `<mndw-input>` and `<mndw-textarea>` pass on an `input` event that a password manager or another script fires on
  the inner field without `composed`, so the page sees the filled-in value. Such host `input` events are now
  `InputEvent`s, as are those of `<mndw-slider>`.
  ([ef64b9d](https://github.com/Eralde/mndw/commit/ef64b9dadc59a2044a7c7f2c3eb1f3bc2c5f5987))
- `<mndw-input>`: the inner `<input>` fills the field from border to border and keeps the 12px inset as its own padding,
  so a password manager's icon fits inside it and a click near the edge focuses it. The inner `<input>` of
  `<mndw-input>` and `<mndw-dropzone>` has an `id`, which removes Chrome's "form field should have an id or name"
  warning.
  ([1aede1a](https://github.com/Eralde/mndw/commit/1aede1a3502806e7ae6dbcfc5743f1dca595ea90), [ae17bab](https://github.com/Eralde/mndw/commit/ae17bab1ada8995d6ab205cdaa1a9a4960cade99))

## 0.6.1 — 2026-12-16

### For users

#### New

- Device backup example plugin (`plugins/examples/device-backup-page`): each confirmed backup can also go to a WebDAV
  folder (Nextcloud, Koofr, Yandex Disk, a home server) or an S3 bucket (Backblaze B2 and other S3 storage), and the
  newest copies are kept there. The page has a "Cloud storage" card with "Check connection", shows a send in
  progress, the next try and an "In the cloud" mark on the copies, and the Settings tab has one Save and Cancel bar
  that appears only when something changed. The plugin now installs the `ca-bundle` package. Its README explains where
  the cloud password is kept and how to remove it.
- mndwd: settings can also be given as environment variables named `MNDW_` plus the flag name (for example
  `MNDW_MAX_SUPERVISED_SERVICES`); a flag wins, and the old `MNDWD_MAX_*` and `MNDW_HOST_DEVICE` names keep working. On
  the device the init script still passes the capacity flags from `MNDWD_MAX_*` in `mndw.conf`. The web host takes the
  upload size limit and the install wait from the daemon.

#### Changed

- Settings > Plugins: deleting a plugin now also deletes its saved data and settings. The confirmation offers a
  "Keep the plugin's saved data and settings" checkbox, and the dashboard warns when the data could not be fully
  removed. Reload open dashboard tabs after updating, so they show the checkbox.
- Fields show their placeholder text paler, so an empty field no longer looks filled; plain status badges such as
  "Off" have a border, and the loading spinner is easier to see.

#### Fixed

- MWS page: a mesh node reported without a valid MAC address, identity or IP no longer empties the node list
  or cuts live data for the other nodes; the node is skipped and noted in the daemon log.
- Stopping or restarting mndw finishes within the init script's 60 seconds, so mndwd stops the plugin backends itself
  instead of being killed first.
- Settings > Plugins and the diagnostics list show how a plugin backend really ended (its exit status or signal).
- Device backup example: the page checks with `probe` whether the firmware has the full backup command, so a firmware
  without it says so instead of failing.

### For plugin authors

#### Changed

- Events: a subscription gets only live events unless it asks for history with `select$(topics, {replay: n})`,
  which delivers the newest n retained events of its topics, oldest first, before its live events. Two widgets
  on one dashboard now see the same past no matter when they mounted. A widget that relied on getting the stored
  history without asking must now pass `replay`.
  ([0888ac9](https://github.com/Eralde/mndw/commit/0888ac927d4efb2053ce259e37940e3efb3a2178))
- `mndw dev`, `mndw build` and `mndw pack` build Go plugin backends with `-buildvcs=false`: a backend no longer
  fails to build under a stray or unreadable `.git` directory, and a packed binary no longer changes with the
  commit or a dirty tree. A backend that reads its git revision through `debug.ReadBuildInfo` no longer finds one.
  ([b7f028a](https://github.com/Eralde/mndw/commit/b7f028a71409ba144504b1000266ffb4fcf4aded))
- UI kit: placeholders in `mndw-input`, `mndw-textarea` and `mndw-select` are paler, `.mndw-spinner` has a
  thicker ring, and the plain `.mndw-badge` has a border so it no longer blends into the card.
  ([96f5ba8](https://github.com/Eralde/mndw/commit/96f5ba8d722ae62baa1765f182ab66c237f60bfc))
- A deleted plugin's data folder is removed with it unless the operator keeps it, so do not rely on old data being
  there after a reinstall. ([aa81871](https://github.com/Eralde/mndw/commit/aa81871d8cbde9577d96682d8abf2f906d3c2b5d))

#### Fixed

- The host keeps at most 256 canceled call ids that still wait for a late answer, so a backend that never answers
  canceled calls no longer makes host memory grow; when the host refuses a WebSocket the backend accepted, the
  backend now gets a close with code 1006. ([6f68c97](https://github.com/Eralde/mndw/commit/6f68c978836356849d786556511aa33384ca967e))
- `<mndw-table>`: a row key or column id with a NUL character no longer leaves removed cells mounted.
  ([347cf25](https://github.com/Eralde/mndw/commit/347cf2558e2c0add9617859a4a46d52dbc042a52))
- The plugin author site has a reader-ordered sidebar, a "Choose a backend" page, a corrected backend guide and the
  full examples list. ([350e5d5](https://github.com/Eralde/mndw/commit/350e5d50c8c7b27741c5628fb53d3b4fd6355a73),
  [6f52809](https://github.com/Eralde/mndw/commit/6f528093118f493650ea4e9200848b64a5981d02))

## 0.6.0 — 2026-12-15

### For users

#### New

- MWS map: Wi-Fi channel load. When turned on in the map settings, each node shows its average channel load over
  1–60 minutes (the busier band, or each band on its own line) and is highlighted when the load stays above a chosen
  threshold; the node drawer shows the average and how long the channel was above the threshold.
- Settings > Plugins: uploading a newer version of an installed plugin offers to update it. The plugin keeps its
  data and keeps running until you confirm. If something that needs approval changed, the dialog shows what changed
  and asks for approval again.
- Device backup example plugin (`plugins/examples/device-backup-page`): the router saves its full backup to a folder on
  a USB disk or a built-in NVMe drive, on a schedule or with "Back up now". The page sets the backup security key, the
  disk, the folder, how many copies to keep and the schedule, and lists the saved copies for download.
- The IPK and the mndwd npm packages carry the license texts of the Go code their programs include
  (`/opt/share/doc/mndw/THIRD_PARTY_LICENSES` on the router).

#### Changed

- Phones and tablets: buttons, fields, lists, tabs, segmented choices, checkbox and radio rows and the rows of
  expandable lists are 44 px high, and the header buttons, side menu items, dashboard order controls and close
  buttons are 44 px as well (the header bar grows a little to fit them). Switches, slider thumbs, icon buttons and
  expand arrows get a 44 px tap area around them. Tables with checkboxes, expandable rows or drag handles get 44 px
  rows, a sortable column header can be tapped anywhere in its cell, and column menu items and list options are
  44 px high; other tables stay compact. With a mouse nothing changes.
- Settings on phones: the tabs scroll sideways instead of widening the page, and the plugin state filter (All,
  Enabled, Disabled, Needs attention) becomes a 2×2 grid, so the Plugins tab fits the screen.
- Dialogs and select lists open as bottom sheets at 720 px and below (it was 600 px), the same width where the rest
  of the interface switches to its phone layout.
- On touch screens the upload areas drop the "drag a file here" sentence and take less room; the browse button stays.
- Tables: the column settings button sits in a row above the table instead of the last header cell, so it stays
  visible while the table scrolls sideways.
- MWS map: the map settings moved into one dialog behind a gear button: connection speed on or off, the link color
  thresholds and the Wi-Fi load options.
- Plugin service downloads continue while bytes are moving, up to one hour total; a 30-second idle gap ends the
  download.
- The plugin approval dialog and the expanded details of an installed plugin show the plugin id, so plugins with
  the same name (such as the traceroute variants) can be told apart.
- Settings > Plugins warns about a CPU architecture mismatch for any archive whose name ends in `-aarch64.zip`,
  `-mips.zip` or `-mipsel.zip`, not only for a few bundled examples.
- Settings > Plugins: the Grant button on a plugin that waits for a permission grants it at once instead of opening
  the plugin's details.
- Plugins that send many small live-update messages use less CPU on slow routers.

#### Fixed

- A diagnostics report hides a Bearer or Basic token wherever it appears, also without a secret-looking name before
  it; a yes/no or empty value under a secret-looking name (such as `"has_token": true`) stays visible.
- MWS map: the Wi-Fi charts no longer show 0% load for the time before a node rebooted.
- The S.M.A.R.T. example (`smart-page`) finds built-in NVMe disks, such as the one in a Netcraze NC-4210, which
  smartctl reports as the controller `/dev/nvme0`.
- Settings > Plugins: dragging a plugin archive highlights a single drop target, and the "Plugins run with full
  access" notice is shown only in the confirmation dialog, not twice.
- Settings > Plugins: the Upload plugin block stays as you left it after an install, an update or an approval
  instead of collapsing on its own.
- The Ports widget keeps a DSL port visible but dimmed when firmware has no DSL component, and stops querying it.
- Router events (internet, USB, disks, buttons) reach mndw on routers without curl: the firmware hooks now send
  them with the GNU wget that mndw already installs, and use curl only when that wget is missing.
- On phones the header shows Log out as an icon, so it is no longer cut off at the screen edge; a long device name
  is shortened with an ellipsis instead.
- Device Info and Event Logger no longer grow their dashboard tile to many times its height through a hidden
  screen-reader line; on Windows that growth showed a second, classic scroll bar beside the widget's own. The Event
  Logger also keeps a usable event list when its tile is short: its controls take less height, and its minimum tile
  is now four rows instead of three.
- The Retry and Remove buttons on a dashboard tile whose plugin failed to load, or was removed or disabled, look
  like the rest of the dashboard instead of the browser's default buttons.
- Settings > Plugins: a long unbroken piece of text in a plugin error, such as a hash, no longer pushes the row past
  its edge and hides its Grant and Retry buttons.
- Settings on phones: the plugin row puts the expand arrow at the start and keeps the switch at the end of the first
  line, away from the arrow, with the status under the name; the plugin name and its version wrap under each other,
  notices with buttons wrap evenly, and the tabs lose their side padding.
- Widgets whose tile moves when the window crosses 720 px keep working: tables keep their custom cells, tabs their
  panels, and tooltips, radio groups, checkboxes, list options and pinned chart tooltips keep responding.
- The plugin name in pending approvals, the approval dialog, upload messages and a disabled plugin's dashboard
  tile follows the interface language, like the plugins list.
- A browser tab that cannot get live updates because too many tabs are connected now says so and keeps retrying,
  so updates return on their own once another tab is closed. Live-update connections now close when their login
  ends: at once on logout through mndw, within about a minute otherwise.

### For plugin authors

- **Breaking.** Update `@mndw/sdk` and `@mndw/ui` to `^0.6.0`. A plugin built for 0.5 still loads on a 0.6 host and
  shows the "Built for another SDK version" badge until you rebuild it. See
  [Upgrading to 0.6](https://eralde.github.io/mndw/guides/upgrading-to-0-6#update-package-ranges).
- **Breaking.** `<mndw-table>`: the column settings button moved out of the header into a new `toolbar` part above
  `viewport`. `column-menu-trigger` keeps its part, ARIA attributes, icon and menu behavior, and the table no longer
  reserves a header or body cell for it. See
  [Upgrading to 0.6](https://eralde.github.io/mndw/guides/upgrading-to-0-6#the-table-column-menu-has-a-toolbar).
  ([48c1678](https://github.com/Eralde/mndw/commit/48c167862c25826eedab597c62783df666bb2296))
- **Breaking.** `<mndw-scroll-area>`, and an element while `attachScrollbar` draws its bar, are a containing block for
  absolutely positioned content: such content stays inside the scroller and can no longer grow the dashboard tile.
  A tooltip or menu that must hang outside the area has to be `position: fixed` or use the overlay layer. See
  [Upgrading to 0.6](https://eralde.github.io/mndw/guides/upgrading-to-0-6#scroll-areas-contain-absolute-content).
  ([4da8bf3](https://github.com/Eralde/mndw/commit/4da8bf38ae4c512e3caff006de78204f96aada70))
- **Breaking.** Uploading a new version of an installed plugin updates it in place, and `POST /api/mgmt/update` is
  removed. The backend gets the shutdown reason `upgrade`, not `remove`. A changed backend, a new capability or
  changed backend settings asks the operator to approve again; the old version keeps running until then. See
  [Upgrading to 0.6](https://eralde.github.io/mndw/guides/upgrading-to-0-6#upload-plugin-updates-through-the-normal-flow).
  ([7657532](https://github.com/Eralde/mndw/commit/7657532e81971814ea83805396997504aa0e5353),
  [7d36cdc](https://github.com/Eralde/mndw/commit/7d36cdc5cb3992d599e26eee0a2c02668335452a),
  [073c2fc](https://github.com/Eralde/mndw/commit/073c2fcb6d186a9a58e68dd31452371acecd5951))
- **Breaking.** Lua timers have the same limits as native guests: `mndw.every` needs a period of at least 100 ms,
  and a plugin can keep at most 64 active timers at once (`after` and `every` together). See
  [Upgrading to 0.6](https://eralde.github.io/mndw/guides/upgrading-to-0-6#respect-the-lua-timer-limits).
  ([d34cbdf](https://github.com/Eralde/mndw/commit/d34cbdfeccdc5c1881455b780f61a09831a89bcc))
- **Breaking.** `DefaultProcessTimeoutMs` is removed from the Nim SDK: it was never used, and a process with no
  `timeoutMs` has no time limit. See
  [Upgrading to 0.6](https://eralde.github.io/mndw/guides/upgrading-to-0-6#remove-the-nim-process-timeout-constant).
  ([77b0388](https://github.com/Eralde/mndw/commit/77b0388e0ef628c0f55962695cffc9a4547b15b3))

#### New

- Touch sizes: on a touch screen (`pointer: coarse`) `--mndw-control-h` is 2.75rem (`-sm` 2.5rem, `-lg` 3rem) and the
  slider thumb 1.25rem, and the new `--mndw-target-min` is 2.75rem (`0px` with a mouse) for minimum tap areas. Put
  `data-mndw-density="compact"` on an element to keep the mouse sizes inside it, or `"touch"` to force the touch
  sizes.
  ([dc736eb](https://github.com/Eralde/mndw/commit/dc736ebb8583659a3d957432945e01f52cd8d57f),
  [0f1e5e9](https://github.com/Eralde/mndw/commit/0f1e5e9f70e5aec81ee4c1a5bd3e1ab7f3b9f985))
- Kit controls follow the touch size: `<mndw-segmented>` segments, `<mndw-checkbox>` and `<mndw-radio>` rows grow
  to `--mndw-target-min`; `<mndw-button>`, `<mndw-switch>`, the `<mndw-slider>` thumb and the `<mndw-accordion-item>`
  chevron get an invisible tap area of that size (a pseudo-element); with a mouse their sizes do not change. The
  `.mndw-touch-target` class in `kit.css` gives a plugin's own small control the same tap area; use it only on an
  element that handles the click itself, and not on stacked small targets whose areas would overlap.
  ([19eb84d](https://github.com/Eralde/mndw/commit/19eb84d4bd038469e598061de39ad5d6f592e011))
- `<mndw-table>` follows the touch size: rows reach `--mndw-target-min` only when they have a checkbox, an expand
  arrow or a drag handle, sortable header buttons fill their cell, and the column menu gear and expand arrow get a
  tap area. Column menu items and `<mndw-select>` options in the phone sheet are at least `--mndw-target-min` high.
  `data-mndw-density` on any ancestor applies to the table too.
  ([a2f7ada](https://github.com/Eralde/mndw/commit/a2f7ada6dc6007dd846509782d821a3ad95c9e77))
- Nim backends can run `onReady` after `ready` to start timers or call host services, and `onShutdown` to save state
  within the host's deadline. Shutdown callbacks receive the reason and budget; the `shutdownReason` getter remains
  available after `run` returns.
  ([77b0388](https://github.com/Eralde/mndw/commit/77b0388e0ef628c0f55962695cffc9a4547b15b3))
- Shutdown hooks learn why the plugin stops: `remove`, `disable`, `restart`, `upgrade`, `stop` (mndwd stops or the
  firmware updates) or `reconcile`. Lua gets it as the argument of the `mndw.on_shutdown` callback, C and C++ in the
  shutdown event (core ABI 2; C++ callbacks with one argument still work), and Go services read it from the file
  named by `MNDW_BACKEND_SHUTDOWN_REASON_FILE`. A plugin that has router objects can delete them on `remove` and keep
  them on `upgrade` or a restart.
  ([807edbd](https://github.com/Eralde/mndw/commit/807edbd3c4ad3186271113b700dd75e525bcef10))
- `mndw build-backend` and `mndw zip` put a `THIRD_PARTY_LICENSES` file at the root of every plugin archive with a
  Go backend: the Go license and the license text of every outside module linked into the binary. A linked module
  without a license file fails the build, and a plugin that ships its own file of that name is refused.
  ([7a8c8dc](https://github.com/Eralde/mndw/commit/7a8c8dc2d72297bb8f28e864e4e3e7445490439d))
- The plugin author site has a [Go service backend guide](https://eralde.github.io/mndw/guides/service-backend), draws
  Mermaid diagrams, and has an [Upgrading to 0.6](https://eralde.github.io/mndw/guides/upgrading-to-0-6) guide.
  ([1dc59e1](https://github.com/Eralde/mndw/commit/1dc59e19383dae3d3c6d07478ed192c5cb9ca6d4),
  [d02858b](https://github.com/Eralde/mndw/commit/d02858b4e3c1cb3f4f4464bd7d45e9630c9afeed))

#### Changed

- `mndw create` starters: the backend button, its call and its test exist only with `--backend`; generated packages
  are named `mndw-plugin-<name>` and add `dev`, `validate` and `zip` scripts. `mndw validate` builds the styles from
  source and reports `(styles checked)`, `(no styles)` or `(component styles not checked)` for Angular; a build
  failure is a normal error with the file, line and column. A misspelled `package.json#mndw` key is an error in
  `validate`, `pack`, `zip` and `build-backend`. A service backend's binary name comes from its `backend/<name>`
  command; a wrapper command may name another binary when `mndw.backendAssets` lists it.
  ([64238a1](https://github.com/Eralde/mndw/commit/64238a1874097ba96f999323a6fdac733dd8f4e8))
- A service backend's request on the persistent RCI socket may now take up to 60 seconds (raise the client's IO
  timeout to use it); `mndw.rci.request` in Lua, Nim, C and C++ backends keeps its 30-second limit.
  ([75e516e](https://github.com/Eralde/mndw/commit/75e516e3380c996d17c2bb0cab1705d18defc900))
- `<mndw-tabs>` scrolls its tab row sideways when the tabs do not fit and keeps the selected tab in view; it no
  longer widens its parent. `<mndw-segmented layout="grid">` fills its container with two equal columns (four
  choices make 2×2), lets labels wrap and never sets its parent's minimum width; `layout="row"` stays the default.
  ([6d25648](https://github.com/Eralde/mndw/commit/6d2564826082dc764d39a66a37baa7f4eb5c2630))
- Overlays (dialogs, drawers, select panels) become bottom sheets at 720 px and below instead of 600 px, the width
  where the host switches to its phone layout. `<mndw-dropzone>` hides its `hint` on touch screens
  (`hover: none` and `pointer: coarse`) and leaves it out of its accessible name there.
  ([242ca96](https://github.com/Eralde/mndw/commit/242ca96f19f81c38b186f234661518729e3f10d2))

## 0.5.0 — 2026-12-11

### For users

- Upgrading from 0.2.x: update to 0.4.x first. 0.5.0 no longer converts the plugin approvals that 0.2.x saved, so a
  direct update from 0.2.x asks you to approve those plugins again.

#### New

- Settings → Plugins shows each plugin as one row: its name, a Widget or Page tag, its state (such as Running,
  Waiting, or Error with the reason) and the enable switch. Search and an All / Enabled / Disabled / Needs attention
  filter sit above the list. Open a row for the description, the capabilities, Restart backend, Delete, and why the
  backend stopped. A row you act on stays where it is. Plugins and palettes are uploaded through a drop zone.
- Open tabs follow plugin changes made in another tab or by another administrator: the plugin manager, the menu and
  the dashboard update without a reload. A tile or page whose plugin was removed or disabled stays in place with a
  "Plugin removed or disabled" note and keeps its settings; remove the tile yourself if you no longer want it. After
  mndw updates itself, open tabs ask you to reload.
- mndw follows your device's light or dark setting, also when it changes while the page is open. Settings → General
  has a Theme choice (System, Light, Dark); a Light or Dark choice saved earlier is kept. The theme button in the
  header switches to the other theme first, then back to System.
- The browser tab shows the page and the router's name, such as "Settings — Keenetic Giga". The language menu names
  the language ("English", "Русский"); on a phone the header still shows EN / RU.
- An unknown address shows a "Page not found" page with a link to the dashboard.
- The login page says why Log in does nothing: an empty field is marked, and after a wrong username or password a line
  asks you to change one of them.
- Settings → General says when the router rejected the saved controller token, which pauses background router access,
  and has a "Re-check saved token" button. Plugins that need background router access say so in their row.
- The plugin manager explains when an uploaded plugin's backend is built for another router architecture.

#### Changed

- Text across mndw follows one size scale and is a little larger: body text is 14 px (was 13), small text and hints
  12 px, tile titles 14 px, dialog titles 16 px. The clock's time grows and shrinks with its tile.
- The web interface loads faster on slow links: mndw sends its files compressed (the login page downloads about 150 KB
  instead of 520 KB) and takes about 3 MB less space on the router. The CPU temperature and device info widgets and the
  Terminal and mesh Wi-Fi pages each load about 330 KB less code.
- One thin scrollbar across the dashboard, tiles, the side menu, Settings and the built-in widgets and pages. Touch
  screens and forced colors keep the browser's own bar.
- Durations, sizes and speeds in the built-in widgets and on the mesh Wi-Fi page follow the interface language, as do
  the Network traffic monitor chart and Wi-Fi band names. English speeds read "Mb/s" (was "Mbps" or "Mbit/s"); Russian
  ones use a Cyrillic "с" ("Мбит/с"). The free space in the event log counts 1 MB as 1000 KB.
- Mesh Wi-Fi page: while the page is closed or in a background tab, mndw asks the mesh nodes every 60 s instead of
  every 5 s, spread over the minute; with the page open they update every 5 s as before. Radio power is read once a
  minute and right after you change it. The node and client tables fit their columns to the content and scroll
  sideways on a narrow panel, and the extra-features popover opens under its badge.
- Terminal page: the console you chose (Router CLI or Entware shell) is highlighted, a line explains the two, and
  Retry and Reconnect are secondary buttons.
- DNS Lookup gives up after 5 seconds (was 30), says when a name is not a valid hostname, looks up names with
  non-Latin letters and shows the CNAME only when it differs from the name.
- Device info and CPU temperature keep the selected period highlighted after you narrow and widen the window. Device
  info scrolls when its content is taller than the tile and keeps the period selector in view. Ports at its smallest
  size shows whole port icons, with the settings button on the side. Clients no longer leaves an empty strip under
  the table.
- mndw no longer turns on the opkg download cache for every Entware package, which kept every installed `.ipk` in
  `/opt/var/mndw/opkg-cache` forever. The upgrade removes that folder. Rollback after a self-update still works, also
  after a manual `opkg upgrade mndw`.
- mndw, and the Terminal page when you paste a large block, pass large WebSocket messages on in pieces instead of
  holding each whole message in memory.

#### Fixed

- Security: while a Terminal page was open, any program on the router could get a root shell without a password
  through TCP ports 7681 and 7682. ttyd now runs on a private socket file. A ttyd of your own on port 7681 no longer
  breaks the page, and when ttyd cannot start the page shows why in your language.
- Security: the diagnostics download and a plugin's error output in Settings hide the whole value of an
  `Authorization`, `Cookie` or `X-Ndma-Tkn` line; before, only its first word was hidden.
- On a Keenetic that is not a router (extender, access point, repeater) or whose firmware has no MWS component, mndw
  no longer fills the system log with "command not found" for `show mws member`. The mesh Wi-Fi page is not loaded
  there, and Settings shows it as "Not available" with the reason.
- On routers where `ip` is only in `/opt/sbin`, mndw did not start after an install or update over SSH and stayed down
  until a reboot.
- On firmware 6.0 the traceroute and ping examples ran the firmware's own tools, which take other options, and
  failed. Plugins now get programs only from Entware.
- After the router's LAN address changed, mndw could not log in or reach the router until it was restarted. It now
  restarts itself. After a change of the router web interface's port, restart mndw by hand.
- When the session expires, mndw goes to the login screen at once. It used to show "Your session has expired" toasts
  and tile errors for up to 30 seconds first.
- A plugin could get stuck until mndw restarted ("plugin lifecycle operation already in progress"): after another
  plugin was enabled, disabled or deleted, after an update to a version without a backend, or when it was installed
  again or deleted while mndw was still stopping it. A refused plugin action is now written to the mndw log.
- When a plugin backend exits or is stopped, mndw stops every process it started; before, a leftover child kept the
  backend "running" and it was never restarted. A backend stuck while starting no longer holds up stopping mndw for
  more than 20 seconds.
- The mesh Wi-Fi page backend notices at once when its connection to the mesh nodes drops, and reconnects. When it
  fails, Settings → Diagnostics shows one line instead of a Go stack trace. The Terminal page's report keeps ttyd's
  errors and warnings.
- Plugins in Settings stay in one order, by their name in your language, and a disabled or not yet approved plugin
  shows its translated name.
- Arrow keys, Home and End in a field on a tabbed page (package search, Settings, mesh Wi-Fi) move the cursor instead
  of switching the tab.
- The mesh Wi-Fi page's styles no longer leak into the dashboard, Settings and other plugins after the page has
  loaded. While you rearrange the map, the pointer over a node is a grab hand.
- The mesh Wi-Fi page showed a radio's TX power as 100% when it could not read it. It now shows "Unknown", and you can
  still set the power.
- Dashboard: on a phone, a tile's remove (×) button no longer covers the widget's first control, such as the ports
  widget's settings button. After you remove a tile, a second click no longer removes the tile that moved into its
  place. On a desktop, notifications appear below the header instead of over the language picker, the theme toggle
  and Log out.
- Holding Enter or Space on the control that opens a dialog no longer answers the dialog before you see it.
- Switching the language while mndw starts no longer leaves plugin texts in the previous language.
- The Clients widget showed a signal level of 0 as unknown.
- The Terminal page's console hint and focus ring were hard to read in the light theme.
- On a phone, the Install button of an Entware package row stuck out past the table edge.

### For plugin authors

- **Breaking.** Update `@mndw/sdk` and `@mndw/ui` to `^0.5.0`. A plugin built for 0.4 still loads on a 0.5 host and
  shows the "Built for another SDK version" badge until you rebuild it. See
  [Upgrading to 0.5](https://eralde.github.io/mndw/guides/upgrading-to-0-5#update-package-ranges).
- **Breaking.** `--mndw-text-xs`, `--mndw-text-sm`, `--mndw-text-md`, `--mndw-text-lg` and `--mndw-leading` are
  removed, and `MNDW_SCALE.text` and `MNDW_SCALE.leading` are replaced by `MNDW_SCALE.type`. Use the typography roles
  instead. See [Upgrading to 0.5](https://eralde.github.io/mndw/guides/upgrading-to-0-5#replace-the-removed-tokens).
  ([67c5937](https://github.com/Eralde/mndw/commit/67c593767460949b96e9f7b9d12daae55f11262f))
- **Breaking.** `mndw-checkbox`, `mndw-switch`, `mndw-select`, `mndw-segmented`, `mndw-radio-group`, `mndw-input`,
  `mndw-textarea` and `mndw-slider` fire native `input` and `change` events and no longer fire `mndwinput` or
  `mndwchange`. Read `.value`, or `.checked`, from the element. The `Mndw*ChangeDetail` types of these elements and
  `MndwSliderInputDetail` are removed. In Angular, use `MndwSelectValueAccessor`, `MndwCheckedValueAccessor` and
  `MndwGroupValueAccessor` from the new `@mndw/ui-angular/forms`; input, textarea and slider work with
  `ngDefaultControl`. See
  [Upgrading to 0.5](https://eralde.github.io/mndw/guides/upgrading-to-0-5#native-input-and-change-events).
  ([711abef](https://github.com/Eralde/mndw/commit/711abef411e6a15cfb8dd1eed936741595e222ea),
  [8335ebf](https://github.com/Eralde/mndw/commit/8335ebf936c1606c600fe68f03992666e996f6f3),
  [50a464b](https://github.com/Eralde/mndw/commit/50a464b75e7c32a1053d0dfe91d378250feeb9a9))
- **Breaking.** `mndw-tabs` fires `mndwtabchange` (`MNDW_TAB_CHANGE_EVENT`, detail `{value}`) instead of
  `mndwchange`, on user changes only, and the event does not bubble: listen on the `<mndw-tabs>` element itself.
  `MndwTabsChangeDetail` is renamed `MndwTabChangeDetail`. Keys, clicks, `input` and `change` from panel content no
  longer reach the tabs. See
  [Upgrading to 0.5](https://eralde.github.io/mndw/guides/upgrading-to-0-5#tabs-fire-mndwtabchange).
  ([9bcebfd](https://github.com/Eralde/mndw/commit/9bcebfdbd1a6bc2bc016ddbb0bd3f78a971e1f7e))
- **Breaking.** `@mndw/ui/styles.css` has no class named after an element any more: `.mndw-progress` is gone (use
  `<mndw-progress>`), and `.mndw-table` with its modifiers is renamed `.mndw-simple-table`. See
  [Upgrading to 0.5](https://eralde.github.io/mndw/guides/upgrading-to-0-5#stop-using-classes-that-name-an-element).
  ([c9ad830](https://github.com/Eralde/mndw/commit/c9ad8305f449b519d2402159d5c5ceb56073bd69))
- **Breaking.** `mndw-button` no longer has the `ariaHaspopup` and `ariaControls` properties: set the
  `aria-haspopup` and `aria-controls` attributes. `mndw-button`, `mndw-input`, `mndw-textarea` and `mndw-dropzone` now
  pass one list of ARIA attributes to their inner control, so `aria-describedby` and `aria-current` on a button reach
  screen readers, and id references work across the shadow boundary. See
  [Upgrading to 0.5](https://eralde.github.io/mndw/guides/upgrading-to-0-5#set-aria-haspopup-and-aria-controls-as-attributes).
  ([663f9a2](https://github.com/Eralde/mndw/commit/663f9a26da0d9c67a02ce25b2f7d72f864870dcf))
- **Breaking.** `<mndw-scroll-area>` scrolls itself (`scrollTop`, `scroll` events, wheel and keys work on the element)
  and its `viewport` part is gone; `scrollbar`, `track` and `thumb` remain. A widget now mounts into a
  `.mndw-grid-tile__mount` element inside the tile body. See
  [Upgrading to 0.5](https://eralde.github.io/mndw/guides/upgrading-to-0-5#mndw-scroll-area-scrolls-itself).
  ([6ded9fc](https://github.com/Eralde/mndw/commit/6ded9fcdfb46c1450f595b5e13278826f97b89c5),
  [8d72c25](https://github.com/Eralde/mndw/commit/8d72c25cbed41859f3ab5f4f2fa28a26e8f332f1))
- **Breaking.** A bare program name and a backend's `PATH` mean Entware only (`/opt/sbin`, `/opt/bin`,
  `/opt/usr/sbin`, `/opt/usr/bin`); a firmware program is no longer found by name. Call it by its absolute path or
  install the Entware package. See
  [Upgrading to 0.5](https://eralde.github.io/mndw/guides/upgrading-to-0-5#programs-come-from-entware).
  ([eb4493f](https://github.com/Eralde/mndw/commit/eb4493f3576ad12bf9739d82ff0a28346aebef13))
- **Breaking.** `@mndw/ui` no longer publishes its internal focus, positioning, locale, generated-label and
  test-geometry helpers in its type declarations and subpaths. `computeTooltipCoords`, `mndwIconHref` and
  `subscribeMndwIconSprite` stay public. See
  [Upgrading to 0.5](https://eralde.github.io/mndw/guides/upgrading-to-0-5#check-behavior-changes).
  ([8cc15a4](https://github.com/Eralde/mndw/commit/8cc15a41cd75eaadbd7c68fcd28fdbffb13038d8))
- **Breaking.** The closed socket that `ctx.backend.socket()` returns for a disabled or unapproved backend has
  `DISABLED` or `NOT_APPROVED` as its close reason instead of a sentence. Pass the close event to
  `backendSocketCloseError(event, id)` and show `error.message`.
  ([2b73ede](https://github.com/Eralde/mndw/commit/2b73eded137075b215836afc504705ffa8c9a11a))
- **Breaking.** `mndw pack` ships Angular component stylesheets only encapsulated, inside `index.js`, as `mndw dev`
  already did. `index.css` holds only `.scss` files under `src/` that no `.ts` file references. To style nodes created
  outside Angular templates (d3, `document.createElement`), put their rules in such a sheet, scoped under the plugin
  class. See
  [Styling and UI](https://eralde.github.io/mndw/guides/styling-and-ui).
  ([6c08d09](https://github.com/Eralde/mndw/commit/6c08d0980259d8dad324eeb4dad23310624d96cc))
- **Breaking.** `mndw zip` needs `--target mipsel|mips|aarch64|all` for a plugin with a Go backend, builds the backend
  for the router and names archives `<plugin>-<target>.zip`. Without the flag it stops with a hint. New Go projects
  from `mndw create` get a `zip` script.
  ([6a651db](https://github.com/Eralde/mndw/commit/6a651db529920a8373a47afc1c52f5abbe4424a3))

#### New

- **Backends that mndw runs for you.** A `service` backend's new manifest field `backend.runtime` picks how it runs:
  `native-standalone` (the default: your own program on a Unix socket, as before), `embedded-lua` (a Lua script that
  mndwd runs, with nothing to build) or `native-guest` (a Nim, C or C++ program that mndwd starts and talks to over one
  socket). Such a backend lists the mndw services it uses (storage, RCI, programs, timers) in `backend.hostServices`,
  and the programs it may start as `exec:` capabilities. mndw refuses a plugin that needs a newer mndw or a service it
  does not offer, and Settings says why. See the [Lua](https://eralde.github.io/mndw/guides/lua-backend),
  [Nim](https://eralde.github.io/mndw/guides/nim-backend) and
  [C++](https://eralde.github.io/mndw/guides/cpp-backend) backend guides, the
  [Host API](https://eralde.github.io/mndw/reference/host-api) for Lua and
  [Backend logs](https://eralde.github.io/mndw/guides/backend-logs).
  ([93d427a](https://github.com/Eralde/mndw/commit/93d427a0339a426b084c6261bb81b918f12da0e1))
- Backends in C or C++: set `"language": "c"` or `"cpp"` in `mndw.backend` in `package.json`, and
  `mndw build-backend` compiles `.c` files as C11 and `.cpp` files as C++20 with Zig, for your machine or, with
  `--target`, for aarch64, mips and mipsel. Each binary has the mndw core compiled in, which speaks the host protocol,
  so the backend only handles events. C code includes `mndw_core.h` and may use the ready-made loop `mndw_run`; C++
  code includes `mndw.hpp`, and `mndw_json.hpp` for JSON. Nim backends use the same core. See the
  [`mndw build-backend` reference](https://eralde.github.io/mndw/reference/cli#mndw-build-backend).
  ([1437b79](https://github.com/Eralde/mndw/commit/1437b79061edbfbc2b6c0283ed808b2135de735c),
  [596cf4d](https://github.com/Eralde/mndw/commit/596cf4df0721072e769b0ae3974bbd4f02511f97))
- `mndw create --backend lua`, `nim`, `c` and `cpp` make a page plugin whose backend answers a `hello` route, as
  `--backend go` does (all need `--framework vanilla --type page`). Each project has a `check-backend` script. New
  examples `traceroute-widget-lua`, `traceroute-widget-nim` and `traceroute-widget-cpp` show the traceroute tile with
  its backend in each language.
  ([ebaeea7](https://github.com/Eralde/mndw/commit/ebaeea768dc16fc59762e7a810da234e2d3313ea),
  [2e54ae8](https://github.com/Eralde/mndw/commit/2e54ae820c91c7a2f8f4f6de2b06601532230d9c))
- A backend that mndw runs has limits per plugin: 16 running programs, 4 MiB for messages and request bodies in
  flight, 1 MiB for a stored document, 30 s for an HTTP request (then 504), and for Nim, C and C++ at most 16 waiting
  storage, RCI and capture calls and 64 timers, each repeating at most every 100 ms. See
  [Limits per plugin](https://eralde.github.io/mndw/guides/nim-backend#limits-per-plugin).
  ([93d427a](https://github.com/Eralde/mndw/commit/93d427a0339a426b084c6261bb81b918f12da0e1),
  [04e0a00](https://github.com/Eralde/mndw/commit/04e0a00ea06432a84048262afb040b929af241a7))
- Route size limits in the manifest: `maxBodyBytes` on an HTTP route (up to 1 MiB) and `maxMessageBytes` on a
  WebSocket route (up to 4,194,240 bytes). A larger body gets 413 before the backend sees it, and a larger WebSocket
  message closes the connection with 1009. Without a limit, a body may be as large as the daemon's
  `--max-request-bytes` (1 MiB by default), and a WebSocket message 64 KiB in a backend that mndw runs and 32 MiB in
  a standalone one.
  ([63a88d5](https://github.com/Eralde/mndw/commit/63a88d5bf38abe8570c26566f0b2fc8350d2a407))
- `mndw test-backend` runs a backend that mndw hosts with scripted programs and a fake clock, without a router.
  ([93d427a](https://github.com/Eralde/mndw/commit/93d427a0339a426b084c6261bb81b918f12da0e1))
- `mndw dev --ssh <user@router[:port]>` runs a hosted backend's system programs on the router over one SSH connection
  (key login only), while the plugin's own `backend/` files run on your computer. `--record <program>` saves each run
  as a scenario in `test/scenarios/` for `mndw test-backend`.
  ([314d2df](https://github.com/Eralde/mndw/commit/314d2df93d1611a641a717caa8ff76c9b75f10b3),
  [c5816cf](https://github.com/Eralde/mndw/commit/c5816cf6620e808552a75a70680b9bf63e8e6178))
- `mndw dev` builds a Nim, C or C++ backend when it starts and when a source, header or Nim config file in `backend/`
  changes, without LTO so the build stays fast, and restarts a Lua backend when any `.lua` file changes. On a computer
  that is not Linux it warns once and skips the native build.
  ([79b11bc](https://github.com/Eralde/mndw/commit/79b11bc3bc2472e686a1250fe197c5fc06c2a203),
  [6d9bdfb](https://github.com/Eralde/mndw/commit/6d9bdfb291e18e500d1262d9233f318dc929900c))
- `mndw build-backend` and `mndw zip` link Nim, C and C++ backends with LTO and leave out unused code and, on mips
  and mipsel, the `.pdr` section. The C++ traceroute example is about 461 KB on mips (523 KB without LTO). Zig's global
  cache is kept between builds (`ZIG_GLOBAL_CACHE_DIR`, else usually `~/.cache/zig`).
  ([fdd2909](https://github.com/Eralde/mndw/commit/fdd29098964f44b1cf1fc037c5f8761623f448fa),
  [fd6a0ab](https://github.com/Eralde/mndw/commit/fd6a0abc33f1af8f6ac4b51b2b403b3d53f73de9),
  [a302583](https://github.com/Eralde/mndw/commit/a30258344f69ece1e74c9fc6b96ebddd25a5a84d))
- New typography role tokens `--mndw-type-<role>` for `heading-1`, `heading-2`, `heading-3`, `body`, `caption`,
  `micro` and `metric`, each a `font` shorthand with `-size`, `-line-height` and `-weight` parts.
  `@mndw/ui/styles.css` adds a `.mndw-type-<role>` class per role and the `.mndw-type-mono` and `.mndw-type-numeric`
  modifiers. See [Typography](https://eralde.github.io/mndw/ui/typography).
  ([7e9ac94](https://github.com/Eralde/mndw/commit/7e9ac940b08503c6cca4ed662ab697aff2fa45b5),
  [7b04ad4](https://github.com/Eralde/mndw/commit/7b04ad44dc5c401e56228d90eb952de10e48aa83))
- New `<mndw-accordion>` and `<mndw-accordion-item>`: collapsible blocks with one or several open, an `actions` slot
  beside the title, a `status` slot that stays visible while closed, and a `mndwaccordiontoggle` event. See
  [Accordion](https://eralde.github.io/mndw/ui/accordion).
  ([acb48b4](https://github.com/Eralde/mndw/commit/acb48b446b5cc99f90c537ef2e06bab02343d320))
- New `<mndw-status-notice>`: an info, warning or error notice with a message, `details` and `actions`. Only the
  message is announced, and with an empty message it draws nothing, so it can stay mounted. See
  [Status notice](https://eralde.github.io/mndw/ui/status-notice).
  ([f0febed](https://github.com/Eralde/mndw/commit/f0febed440068ec7d4857daea1da2cd35e145b1f))
- New `<mndw-dropzone>`: a file drop target with a heading, a hint and a browse button. A drop or a pick sets its
  `files` and fires one bubbling `change`, as `<input type="file">` does. See
  [Dropzone](https://eralde.github.io/mndw/ui/dropzone).
  ([f4dde8c](https://github.com/Eralde/mndw/commit/f4dde8cb0919e2f6534577cfca365a3c66ac203f),
  [ae42354](https://github.com/Eralde/mndw/commit/ae42354e9ac3d90fa15a104564817328a781ae59))
- `attachScrollbar(element, {overscroll})` in `@mndw/ui` draws the shared thin scrollbar on a scroller you own and
  returns the function that removes it. The framework packages wrap it: the `scrollbar()` attachment in
  `@mndw/ui-svelte`, `vMndwScrollbar` (`v-mndw-scrollbar`) in `@mndw/ui-vue` and `MndwScrollbarDirective`
  (`mndwScrollbar`) in `@mndw/ui-angular`; a Lit element can use `ScrollbarController`. See
  [The same bar on your own scroller](https://eralde.github.io/mndw/ui/scroll-area#the-same-bar-on-your-own-scroller).
  ([6ded9fc](https://github.com/Eralde/mndw/commit/6ded9fcdfb46c1450f595b5e13278826f97b89c5))
- `mndw-switch` and `mndw-checkbox` fire a cancelable `mndwbeforechange` before a user toggle. Cancel it to ask for
  confirmation first and set the value yourself.
  ([df2cc26](https://github.com/Eralde/mndw/commit/df2cc262b01e431415f163478d08a2dd108b4fa0))
- `mndw-select` fires `mndwselectopen` and `mndwselectclose` when its panel opens and closes. Neither bubbles; the
  close event comes after `change` and after focus has moved back.
  ([fec8655](https://github.com/Eralde/mndw/commit/fec865555bbe308ef04afbc120e679ed53f8d3f7))
- `<mndw-line-chart>` and `<mndw-bar-chart>` take an optional `axisFormatter` for the value-axis labels.
  ([204f95d](https://github.com/Eralde/mndw/commit/204f95d2bb05d4b267ab200166f028666386707d))
- `Translator` and `PluginI18n` have `formatDuration(seconds, {style, maxUnits?})`, `formatBytes(bytes)` and
  `formatSpeed(bitsPerSecond)`, in the host language and in every framework adapter and `@mndw/sdk/testing`. Pass
  `formatSpeed` as a chart's `valueFormatter`. A hand-written `Translator` or `PluginI18n` fake needs the new methods,
  or use `createTestI18n`. The `@mndw/ui` `formatSpeed` export stays English-only.
  ([2fb127c](https://github.com/Eralde/mndw/commit/2fb127c54d7082b0091b6c048a4f4c77c713bb79),
  [4d00e6c](https://github.com/Eralde/mndw/commit/4d00e6cea04f0010dd19f1a389502ee180a5580f))
- `backendSocketCloseError(event, id)` in `@mndw/sdk` turns a WebSocket close from mndw into the error
  `ctx.backend.fetch()` would reject with (see the close codes under Changed).
  ([2b73ede](https://github.com/Eralde/mndw/commit/2b73eded137075b215836afc504705ffa8c9a11a))
- New capability `mws-controller`: a device condition, never granted. A plugin that declares it is started and loaded
  only on a router whose firmware has the MWS component; only a plugin with a `service` backend may declare it. An
  older mndw rejects the manifest with "unknown capability".
  ([7e2691b](https://github.com/Eralde/mndw/commit/7e2691bdfcc720bdfd72d0f1f4804faabfc282ce))
- `@mndw/sdk/testing`: `createTestPluginContext()` mounts `ctx.overlay` content into the test DOM, and
  `createTestBackend()` and `createTestRci()` answer backend routes and RCI commands from a table and fail the test on
  an unknown one.
  ([244bf93](https://github.com/Eralde/mndw/commit/244bf939b66dd3831f3bc238d9fa00dd44df89c9))
- `@mndw/ui` adds the `app-window` and `layout-dashboard` icons.
  ([141bd31](https://github.com/Eralde/mndw/commit/141bd3152db3c492e5f69c586a5a0cf0c6137d42))
- New example `traceroute-widget`: a Go service backend that runs BusyBox `traceroute` and streams hops over
  WebSocket, with a `check/` script that tests the backend without a device. Each example plugin now has a README
  that says what it shows and what to read next.
  ([1d3e06a](https://github.com/Eralde/mndw/commit/1d3e06aa0077c3a1f6584ffd9df083f714b69bd4),
  [726b5c6](https://github.com/Eralde/mndw/commit/726b5c66f7d52f11c7a5706c9d42a4a96ffbe6d3))

#### Changed

- The host page text is 14 px on a 20 px line (was the browser's 16 px), and plugin light DOM inherits it. Set
  `line-height` together with any `font-size`, or use a role. Bare `h1`–`h4` follow the heading roles; a page's title
  is its `h1` and the tile title is an `h2`, so widget headings start at `h3`. Pages from `mndw create` use `h1`.
  `@mndw/ui` components use 14 px text (was 13), so table rows, menu options and textareas are a few pixels taller.
  See [Upgrading to 0.5](https://eralde.github.io/mndw/guides/upgrading-to-0-5#check-behavior-changes).
  ([e4daef0](https://github.com/Eralde/mndw/commit/e4daef00a43df41730fa971652f05523149fca8b),
  [3077bd1](https://github.com/Eralde/mndw/commit/3077bd11b7e2f23309c23c92a32f960eb2c05e42),
  [e2a09e3](https://github.com/Eralde/mndw/commit/e2a09e3d7443907284ada9af93589e09d54c4e66))
- Chart axis text is 11 px at every size, the plot makes room for the widest axis label, and labels that do not fit
  are left out. `<mndw-line-chart>` labels its zero tick again, and time labels no longer cross the chart edge in
  Firefox. Sparkline and heat-strip tooltips are 12 px.
  ([204f95d](https://github.com/Eralde/mndw/commit/204f95d2bb05d4b267ab200166f028666386707d),
  [2c3e81b](https://github.com/Eralde/mndw/commit/2c3e81be700ad92ff78738836c557a301de5284f))
- The example plugins and the `rci-device-name-widget` tutorial use the typography roles; the iperf gauge value
  scales with the gauge and hides its inner tick labels on a small tile. The examples pass the whole plugin context
  to their root component, and a `mndw create --framework vanilla` plugin builds its markup with DOM APIs instead of
  `innerHTML`.
  ([c30bef0](https://github.com/Eralde/mndw/commit/c30bef0a09027a277069715c964fc39c08909d02),
  [9aa040e](https://github.com/Eralde/mndw/commit/9aa040e16e4d6047efdf00d9255662efa94d1f73),
  [6355299](https://github.com/Eralde/mndw/commit/6355299340d5560ea6dcb0bec6d607df4225d6a9),
  [250f814](https://github.com/Eralde/mndw/commit/250f81487c1d11cc4e32fc0bfbb947401d473b55))
- A WebSocket route whose backend cannot take the connection opens and closes at once with an application code and
  the error code as the reason (4001 `NOT_APPROVED` to 4008 `BAD_GATEWAY`; 4009 is reserved). It used to fail with
  1006 and no reason. So `open` no longer means the backend took the connection. Do not close with 4001–4009 from a
  backend.
  ([2b73ede](https://github.com/Eralde/mndw/commit/2b73eded137075b215836afc504705ffa8c9a11a))
- WebSocket messages pass through mndwd as a stream. A message up to 8 KiB arrives as one frame; a larger one may
  arrive in several frames, so a service backend's WebSocket reader must reassemble them, as WebSocket libraries do.
  A message over 32 MiB closes its sender with 1009.
  ([4733b25](https://github.com/Eralde/mndw/commit/4733b25915cb3ec9393e4e1c5760293e7f3d0922),
  [5d5f422](https://github.com/Eralde/mndw/commit/5d5f42289c04b2ed05c137708aa6ff503e8c9a8f))
- On Linux a service backend starts as a session leader, and mndwd kills every process left in its session within
  2 s after it exits or is stopped.
  ([e59e810](https://github.com/Eralde/mndw/commit/e59e81077e8371bb7528434565b8b3332cdfe348))
- Uploading a plugin whose backend binary is built for another architecture (or for macOS or Windows) is refused with
  `BACKEND_ARCH_MISMATCH` instead of failing at service start.
  ([e0dc8e7](https://github.com/Eralde/mndw/commit/e0dc8e750b92db7f57d62f8e5956206155d2831d))
- mndwd refuses a plugin archive with an absolute entry name, and a link in a plugin folder that leads outside it,
  instead of following it.
  ([bdaebf7](https://github.com/Eralde/mndw/commit/bdaebf733ed01bf9cd54352648b33c0c48bf6e2e))
- Importing a value from `@mndw/sdk` no longer pulls Zod into the plugin bundle: rebuild for an `index.js` about
  330 KB smaller. `@mndw/sdk` declares `sideEffects`.
  ([320317d](https://github.com/Eralde/mndw/commit/320317d183609023a321c0f6ca8b1cd29299676f))
- `mndw pack` defines Angular's production globals as `false`, so dev-only metadata no longer ships in `index.js`.
  ([f861004](https://github.com/Eralde/mndw/commit/f8610040556165e2bb82082c4e6111fa4ce2f191))
- `@mndw/ui`: an `md` control inside an `sm` one keeps its own size, and an `sm` control takes its height only from
  `--mndw-control-h-sm`.
  ([b129d66](https://github.com/Eralde/mndw/commit/b129d6638ffa36ff35167830a3795934f7b383fe))
- Overlays: when the element named for first focus cannot take focus, focus goes to the first control in the dialog
  or drawer, then to the dialog itself. On close, focus returns to the opener only when it was left inside the
  closing layer or nowhere.
  ([9b59274](https://github.com/Eralde/mndw/commit/9b59274034529885572fb27e828b7af7d380010c),
  [9b5d39b](https://github.com/Eralde/mndw/commit/9b5d39b12edf3ed7413f2bf6e1a667bf57b883c6))
- The host serves Vue at `/shared/vue@3.5.40.js`, and `mndw pack` stamps `vue` `3.5.40` into `mndw.lock.json`; both
  said 3.5.39, though the bundled Vue was already 3.5.40.
  ([a00a59c](https://github.com/Eralde/mndw/commit/a00a59c66e363e3bd32bfb88d357dbdd3f241939))
- The daemon no longer serves `GET /api/mgmt/opkg/list-installed`, `GET /api/mgmt/opkg/list-available` and
  `/api/mndw/rci-session/extenders`; use `GET /api/mgmt/opkg/list` and `/api/mndw/rci-session/capability`. The
  management plugin list no longer has `depsStatus`.
  ([ace5a25](https://github.com/Eralde/mndw/commit/ace5a25ce2a1612e0265e0228c6e0d98b7941fff),
  [b468768](https://github.com/Eralde/mndw/commit/b468768c05fce0fd6645e897f034116ae4ebfd82))
- Build Go backends with Go 1.26.2 or later: Go 1.26.0 and 1.26.1 make `mips` and `mipsel` binaries that crash at
  startup on every Keenetic kernel ([golang/go#77730](https://github.com/golang/go/issues/77730)).
  ([9879825](https://github.com/Eralde/mndw/commit/987982570cf49b53bcc4569cc7f4d71c00cb0181))

#### Fixed

- With pnpm 11 or later, `mndw create` no longer stops at the first install with `ERR_PNPM_IGNORED_BUILDS`: it writes
  a `pnpm-workspace.yaml` into the new plugin folder that lets pnpm run the install scripts of `esbuild` and
  `@parcel/watcher`. A plugin inside a pnpm workspace that lists it keeps using that workspace's file.
- `instanceof` on the `@mndw/sdk` error classes was always false in a packed plugin. It works when both mndw and the
  plugin's `@mndw/sdk` are 0.5.0 or later.
  ([ef6d2b3](https://github.com/Eralde/mndw/commit/ef6d2b343af09a97b32298822f780dc9927a992a))
- A WebSocket upgrade that a backend refuses reaches the browser with its status, body, `Content-Type` and
  `Retry-After` instead of 502 `BAD_GATEWAY`. Close codes and reasons cross the gateway in both directions.
  ([8d9bbb5](https://github.com/Eralde/mndw/commit/8d9bbb5a3155d57e15a9ece56cb22e203ea63d77))
- A request to the backend of a disabled plugin, or of one being removed, gets 403 `DISABLED` instead of a retryable
  503 `BACKEND_MAINTENANCE`.
  ([c40a681](https://github.com/Eralde/mndw/commit/c40a6814c12641becd05610912d55a089c56fcf0))
- `ctx.backend.status()` turned an abort during the read of the answer into "Backend status response is invalid".
  ([cf9963e](https://github.com/Eralde/mndw/commit/cf9963e99d25e8cb786c38911487ddce3ea28665))
- `mndw-slider` refused values on a decimal step (0.3 with step 0.1), could not reach some maximums and rounded a half
  step down with a large `min`. Its messages and the `mndw-table` row expand labels follow the interface language.
  ([29fd6f0](https://github.com/Eralde/mndw/commit/29fd6f074f094a4940294c84073a3cf068a534b5),
  [2fef52a](https://github.com/Eralde/mndw/commit/2fef52a10912593024228eac5a1ea47a11c57d53),
  [4f772af](https://github.com/Eralde/mndw/commit/4f772af3ddf43dad462e523e3b230a0ce2a7da97))
- The thumb of a checked `md` `mndw-switch` stopped 2 px short of the track end.
  ([b129d66](https://github.com/Eralde/mndw/commit/b129d6638ffa36ff35167830a3795934f7b383fe))
- `formatNumber` wrote the Russian per-second suffix with a Latin "c".
  ([4d00e6c](https://github.com/Eralde/mndw/commit/4d00e6cea04f0010dd19f1a389502ee180a5580f))
- `mndw dev`: `events.select$` failed with "Event topic … is not granted" whatever the manifest declared; the page
  did not reload after a backend change; a `.go` file directly in `backend/` did not trigger a rebuild; and the host
  UI server outlived SIGTERM. Under `mndw dev --addr <router>`, `/api/mgmt/device-hardware` failed with 502.
  ([ad67ff7](https://github.com/Eralde/mndw/commit/ad67ff7ff7dd3562f1f7de8502fdc0e7fdaf6584),
  [e907ce2](https://github.com/Eralde/mndw/commit/e907ce28d8153ba4cf8bdfe138390281beabad9a),
  [6d9bdfb](https://github.com/Eralde/mndw/commit/6d9bdfb291e18e500d1262d9233f318dc929900c),
  [5a698de](https://github.com/Eralde/mndw/commit/5a698de7fdc383d23fcfb321d94ee01f24d271f2),
  [4936bf1](https://github.com/Eralde/mndw/commit/4936bf1bd02069fd792f29fd7cde1792845772b8))
- `mndw pack` runs `mndw.backendBuildScript` with the plugin's package manager instead of always `pnpm`, and says
  which command it tried when the build cannot start.
  ([65a0ab9](https://github.com/Eralde/mndw/commit/65a0ab95f0014c34f3e43b436187ea4876f9600b))
- On a Windows checkout, `mndw pack` and `mndw zip` now convert CRLF to LF in executable backend files that start with
  `#!`, and `pnpm build-ipk` in the control files, scripts and config, so opkg accepts the IPK and the scripts run.
  ([942fb14](https://github.com/Eralde/mndw/commit/942fb1406f1ad0f45999f0ee73f4857dbf50b7ce))
- The integration test of a `mndw create --backend go` plugin creates its socket under `os.TempDir()` instead of
  `/tmp`.
  ([779f4f2](https://github.com/Eralde/mndw/commit/779f4f2eb8b9e899d17504c87612e62cda8922e1))

#### Known limits

- On mips routers (for example KN-2410), a Lua or native (C, C++, Nim) backend costs much more CPU per WebSocket
  message than a plugin with its own Go service: at 100 messages a second the plugin host uses 65-99% of one core,
  against about 20% for the Go service. Go has no fast clock on 32-bit mips, and the host wakes several threads for
  every message. Plugins that exchange a few messages a second are not affected; a plugin that streams many messages a
  second on mips should batch them. On aarch64 routers the host adds about 6-13% of one core at that rate.

## 0.4.3 — 2026-11-26

### For users

- The package takes half the space: the aarch64 IPK is about 5.2 MB instead of 11.5 MB, and its files on the
  router are about 15 MB smaller before storage compression. The terminal, MWS and DNS lookup backends are now part
  of the `mndwd` program instead of separate programs, and `mndwd` itself leaves out HTTP/2, which it does not
  need on the router.

## 0.4.2 — 2026-11-25

### For users

- Clients widget: the RSSI of wireless clients is colored green, orange or red, with the level in a tooltip.
  Set the two thresholds in the widget settings (default −65 and −75 dBm). A client whose router reports no RSSI
  now shows «—» instead of 0.
- MWS map: each node shows its link speed above its card, as in the Nodes tab (hidden when zoomed far out). Set
  the RSSI thresholds that color wireless links with the new dBm button on the map toolbar.
- Event log: IP address changes on the router now appear, each naming the interface. Before, they never arrived,
  because the router hook sent malformed data.
- mndw no longer loads the router's CPU every 10 seconds: it reads new device log entries through one background
  log reader instead of downloading the whole log each time.
- Plugin backends start when they should. One waiting for a free slot starts as soon as a slot frees up, even if
  it was busy at that moment. One enabled again or updated while it was still stopping starts once the stop
  finishes. One restarted with new settings keeps its slot, and one that stopped retrying after repeated crashes
  gives its slot to a waiting plugin. Before, a backend could stay stopped until the next change in the plugin
  list.

### For plugin authors

- `net.ip_changed` events now reach plugins on a router; before, the hook's malformed data was rejected. The
  payload gains `interface` (the router's interface name, such as `WifiMaster0/WifiStation0`) and `systemName`
  (such as `apcli0`), and `link` is now the link state (`up` or `down`), not an interface name.
  ([48c0f49](https://github.com/Eralde/mndw/commit/48c0f49d099a9cd4ce2b51efc26bb93b3eed1d44))
- Reinstalling a plugin without changing its version now loads the new files: the browser no longer keeps the old
  `index.js`, styles or translations, and Settings asks to reload the page if the plugin was already loaded. The
  plugin list reports `installedAt` for each installed plugin.
  ([b45cde0](https://github.com/Eralde/mndw/commit/b45cde00625c2ca38a92a55e5795537416c2e4e0))
- `<mndw-line-chart>` and `<mndw-bar-chart>` work on touch screens: a tap or a horizontal drag shows the tooltip,
  it stays until a tap outside the chart, and a vertical swipe still scrolls the page.
  ([7f0e1b6](https://github.com/Eralde/mndw/commit/7f0e1b67330dfe3cee14b384e1472926911ae986))
- New smart-page example: a page with a Go service backend that finds drives with Entware's `smartctl`
  (`backend.packages: ["smartmontools"]`) and shows their S.M.A.R.T. health, key counters and attributes. It
  searches for drives when opened, asks before a read that may wake a sleeping HDD (not for SSD or NVMe; the answer
  can be remembered per drive) and lets the user override the device type of a USB bridge. Archives for aarch64,
  mips and mipsel come from `pnpm build-example-plugins`.
  ([6584d52](https://github.com/Eralde/mndw/commit/6584d52ba3b2804bc3b8723c1b05dfde12236e29))

## 0.4.1 — 2026-11-23

### For users

- The init script reports service state with `status` and now waits for the router to be ready before starting
  mndw after a reboot, including when Entware is installed on internal storage.
- Full removal: the new `mndw-cleanup` command deletes what `opkg remove mndw` keeps for a reinstall (data,
  settings, keys, the feed setup and caches), and after a second question the packages your plugins installed. Run
  `mndw-cleanup && opkg remove --autoremove mndw`.

## 0.4.0 — 2026-11-23

### For users

- DNS Lookup: the address list now fills the card when you make the card taller, instead of stopping at a fixed
  height.
- Telemetry: removing background router access (deleting the token or turning off tokenless access) now turns
  background telemetry off and records it in the audit log. Before, telemetry stayed on and its switch was locked.
  Settings shows the change without a reload, and telemetry cannot be turned on without router access.
- CPU temperature and device info: the controls in the widget header are more compact and line up with each
  other.
- Confirmation dialogs share one look: Cancel first, then the action button, with the button labels in your
  language. System Log (clear log) and MWS (reset map layout) use the same dialog as the rest of the
  dashboard.
- Event Logger: pick a category (Internet, Wi-Fi, USB & storage, Router, mndw); each card remembers its choice.
  Each event reads as a sentence, such as "WAN connected: eth3, 203.0.113.7", and the raw data is still one click
  away. Identical events in a row collapse into one line with a count; the downloaded log keeps every event.
  New events now appear at the bottom, like a terminal; the list follows them unless you have scrolled up to read.
- New Ports widget: the router's ports in a row as on the case, with link state. Under each port it shows the
  port's name, speed and duplex; in the card settings you choose which rows to show and in what order, adding
  traffic totals and rates, errors, dropped packets and blank rows. A port that runs slower than it can is marked.
  Long names wrap onto two lines. Hover a port with a link to see its traffic and the devices connected to it.
  Click the name under a port to rename it; the name is saved on the router.
- Links now share one style, text colour with an underline: in Settings, in the empty plugin list, on "Update in
  Settings" in Entware packages, on the MWS page and in the CPU temperature and device info widgets.

### For plugin authors

- 0.4 has no breaking changes, but it adds API that 0.3 hosts do not have, so update `@mndw/sdk` and `@mndw/ui` to
  `^0.4.0`. A plugin built for 0.3 still loads on a 0.4 host and shows the "Built for another SDK version" badge in
  Settings → Plugins until you rebuild it. See
  [Upgrading to 0.4](https://eralde.github.io/mndw/guides/upgrading-to-0-4).
- Plugins can show toasts with `ctx.toast` (`show`, `success`, `info`, `warning`, `error`, `dismiss(key)`). The
  host adds the plugin's name to each toast, keeps `key` within the plugin instance, drops toasts past 8 per
  10 seconds with a console warning, and closes toasts that have an action when the plugin unmounts.
  ([7ae650e](https://github.com/Eralde/mndw/commit/7ae650e0a129027bbe92a91d5ec6bcb5728cb60d))
- Plugins can ask a yes/no question with `await ctx.overlay.confirm({title, message, confirmLabel, danger})`. The
  host draws the dialog; every way of closing it other than the confirm button returns `false`.
  `ctx.overlay.open` takes a new `role: 'alertdialog'` option for urgent dialogs of your own. `@mndw/sdk/testing`
  records toast calls and can preset the answer of `overlay.confirm` in plugin tests.
  ([7ae650e](https://github.com/Eralde/mndw/commit/7ae650e0a129027bbe92a91d5ec6bcb5728cb60d))
- `ctx.device.info.switchports.list[]` entries have three new flags from the device's port map:
  - `isReversed`: the port is mounted upside down on the device body, so a drawing of the case should flip it;
  - `isCombo`: a combo port with an Ethernet socket and an SFP cage, Ethernet first;
  - `isComboInverted`: a combo port with the SFP cage first.

  Each flag is `false` when the device does not say.
  ([c01a62c](https://github.com/Eralde/mndw/commit/c01a62ced61be936828507a16199f31d5691bcfd))
- A widget's `onResize` is now called once right after mount with the tile's size in grid units, so a saved small
  tile can pick its compact layout at once. Later resizes still call it; the mobile layout does not.
  ([03faf5e](https://github.com/Eralde/mndw/commit/03faf5ea478df858ab7ac28fd30b2753bea9d30e))
- New `<mndw-switchport>` element: a drawing of a router port as on the case. It draws Ethernet in blue, gray or
  orange, SFP, DSL, and combo ports (Ethernet then SFP, or SFP then Ethernet) with the active medium highlighted.
  It also shows the link LED, a port mounted upside down, and selected or disabled states. It only draws: wrap it
  in your own button and give that button the accessible name.
  ([db245b2](https://github.com/Eralde/mndw/commit/db245b2e1bad392dbb0a924b130f49422a463f31),
  [a23434f](https://github.com/Eralde/mndw/commit/a23434f1d696eb4f20bb919d823b9beba7b77b30))
- New `<mndw-radio-group>` with `<mndw-radio>` children: a form field with `name`, `value`, `required`, `disabled`,
  `size` and `orientation` (vertical by default). Arrow keys move and select, and it fires `mndwchange` on user
  selection. Use it instead of `<mndw-segmented>` for longer labels or more options.
  ([2751117](https://github.com/Eralde/mndw/commit/275111788adb28ae71a5c6b5127adc6d30624479))
- New `<mndw-progress>` element: a bar for a known `value` out of `max`, or an indeterminate bar without a
  value. It sets `role="progressbar"` and the `aria-value*` attributes for screen readers.
  ([8aaf145](https://github.com/Eralde/mndw/commit/8aaf145448c9532d1784f8fefe9e8c8a9d6e2c65))
- `@mndw/ui` controls take a `size` attribute: `size="sm"` makes `<mndw-button>`, `<mndw-input>`,
  `<mndw-select>` and `<mndw-segmented>` 28px tall instead of 32px, so compact controls line up in a widget
  header. `<mndw-icon>` takes `size="sm" | "md" | "lg" | "xl"` (1–2rem); without it the icon still follows the
  text size. The `MndwControlSize` and `MndwIconSize` types are exported from `@mndw/ui`.
  ([6acc3b0](https://github.com/Eralde/mndw/commit/6acc3b00385a534e9c84668e2e2623f54a20aa2c))
- `size="sm"` now also works on `<mndw-tabs>`, `<mndw-textarea>`, `<mndw-slider>`, `<mndw-checkbox>` and
  `<mndw-switch>`. Tabs and slider take the 28px row height; textarea gets smaller padding; checkbox and switch get
  a smaller indicator and keep their `md` look unchanged.
  ([1646e15](https://github.com/Eralde/mndw/commit/1646e15fd0152b99a47daffa7c6bb9c85ce4deb6),
  [2751117](https://github.com/Eralde/mndw/commit/275111788adb28ae71a5c6b5127adc6d30624479))
- `<mndw-segmented>` now has the same outer height as the other controls, with an even inset around the
  segments. Before, it was taller than a button next to it.
  ([6acc3b0](https://github.com/Eralde/mndw/commit/6acc3b00385a534e9c84668e2e2623f54a20aa2c))
- `<mndw-line-chart>` takes `value-ticks` to choose roughly how many dashed value lines to draw (d3 rounds them,
  so 5 on 0–100 gives 20, 40, 60, 80, 100) and `value-axis` to draw the vertical axis line.
  ([c266d2e](https://github.com/Eralde/mndw/commit/c266d2ecf1cb4af3645c63f65aad45a455624313))
- `@mndw/ui/styles.css` has a `.mndw-link` class for text links on a native `<a>`. It uses the text colour and an
  underline, keeps the colour on hover, and shows the focus ring on `:focus-visible`.
  ([aff4a11](https://github.com/Eralde/mndw/commit/aff4a113920c83ddfeecaea9d9719e6e928d7f75))
- `mndw create` for a Svelte plugin now adds a `tsconfig.json`, so ESLint type-checks the plugin's `.ts` and
  `.svelte` files with the plugin's own project. A Svelte plugin made earlier can add the same file.
  ([0ae185e](https://github.com/Eralde/mndw/commit/0ae185edd0126f5218991929449e696064bd77ba))
- New iperf-widget example: a speed test tile with a Go service backend that runs Entware's `iperf3`
  (`backend.packages: ["iperf3"]`) and streams download, upload and ping over a WebSocket route. The tile shows a
  gauge, a per-second chart and the last 10 results, and picks one of three layouts from its own height. Archives
  for aarch64, mips and mipsel come from `pnpm build-example-plugins`.
  ([093c058](https://github.com/Eralde/mndw/commit/093c058e3661f0b686d72074526e8e98b98cc502))
- The ping-widget example keeps its controls aligned at any card width. The poll interval moved next to "Refresh
  now", and in a narrow card the table drops the Avg column and shows the host label above its address.
  ([2394bac](https://github.com/Eralde/mndw/commit/2394bac264768ce0ecd222d67d050c7f6cd9dc61))
- The RCI device-description example and its tutorial show `ctx.overlay.confirm` (asking before "Restore
  original") and `ctx.toast` (reporting a confirmed save), and explain when an error stays next to the field
  instead. ([e302733](https://github.com/Eralde/mndw/commit/e3027330ac0ecc19a53ffdf4e845587d12d5da6d))
- The Hello and RCI tutorials now start by installing `@mndw/cli` in the project. Without it, `npx mndw create`
  fails with `E404`. ([ca5d066](https://github.com/Eralde/mndw/commit/ca5d066c14c4bfa8003e93064005c2505dd3b7cb))

## 0.3.3 — 2026-11-20

### For users

- Signing in from Firefox works again. Firefox hides the router's login challenge from `fetch`, so login and
  every router request now go through XMLHttpRequest.

### For plugin authors

- The host provides `@rci-tools/core` 0.6.1 instead of 0.6.0. Its `XHRTransport` keeps every
  `WWW-Authenticate` challenge that Firefox merges into one header. Plugins built against 0.6.0 keep working:
  the compatibility level stays `0.6`.
  ([8636ff6](https://github.com/Eralde/mndw/commit/8636ff681ae9944286008b16eb66b32c62c850e8))

## 0.3.2 — 2026-11-20

### For users

- Entware, packages:
  - **Actions.** The table stays on screen while opkg works: the busy row shows its progress, and other actions
    wait until it finishes. The "N packages loaded" message is gone.
  - **Search and descriptions.** Search matches descriptions too, and each description shows under the package
    name.
  - **Toolbar rows:**
    - a box saying when the package list was last updated, with "Check for updates" (yellow once the list is over
      an hour old);
    - the tabs with the search;
    - a selection row that always stays in place, offering only the actions that apply, with counts, and "Clear
      selection".
  - **After a failed action.** The list reloads, so it shows what opkg actually did. If the reload fails, a
    warning with "Retry" appears above the table.
  - **Details.** Statuses are translated, and the expanded row has padding.
- Entware, protection: lighttpd (the package and its service) is no longer protected and can be updated, removed,
  stopped or restarted. mndw stays protected: its row shows a "Protected" label and a link to Settings → "Update
  mndw", and bulk Update skips it.
- Entware, services: a running service shows Stop and Restart, and a stopped one shows Start. States are
  translated, and protected services show a "Protected" label instead of disabled buttons.
- Entware, page: one "Entware" heading sits above the tabs. On a narrow screen the tables fit without sideways
  scrolling: version, status, state and autostart move under the name.

## 0.3.1 — 2026-11-20

### For users

- "+ Add Widget": each widget is laid out the same way, with the name on the left and the description on the
  right; the size is no longer shown. The panel is wider, and the keyboard focus ring is no longer cut off at its
  edges.
- Main menu: a thin line replaces the "PLUGINS" heading above plugin pages.
- Settings: the last tab is called "Update mndw". The plugin risk warning is split into three paragraphs, and
  the installed plugin list no longer repeats the plugin ID under its name.
- Russian: the widget page is called «Дашборд» instead of «Панель управления».
- Device info: the history range switcher and the settings button share one row, with the button on the right
  as in the other widgets. The row stays in place while data loads.
- System log: the "Filter" button has a border and lines up with the counter next to it.
- MWS map: an offline node that is hovered or selected is outlined in its own muted red instead of the accent
  colour.

## 0.3.0 — 2026-11-19

### For users

- Settings → Plugins: the list of what a plugin asks for is now called "Capabilities" («Доступы»). Grants
  already given on the router are kept after the upgrade.
- The daemon log no longer grows without limit. It now lives in RAM at `/tmp/mndwd.log`, capped at about
  1 MB (current file plus `.1`), and repeated lines collapse into "last message repeated N times". The old
  `/opt/var/log/mndwd.log` is removed on upgrade. Crash output goes to `/opt/var/log/mndwd.crash.log`; the
  previous run's trace is kept as `.1`.
- The daemon no longer logs "event log poll failed" every 10 s when background router access is not set up:
  the router event poller waits until it is. Ordinary HTTP requests and requests the browser cancelled are no
  longer logged.
- The Add widget dialog shows each widget's description and its size (columns × rows). After you add a widget,
  the dashboard scrolls to it and briefly highlights it.
- Plugin names in the sidebar, settings and the Add widget dialog are shown in the dashboard language when the
  plugin provides a translation.
- A form field with an error now has a red border and a red focus ring, not only the message under it.
- "Clear controller access" in Settings asks for confirmation first.
- If the browser cannot store dashboard changes (storage full or blocked), a warning says so instead of
  losing them silently on reload.
- Fixed: a slow router reply from before you saved a new controller token could mark the new token invalid
  and drop background router sessions.
- A widget that fails to start now shows an error with Retry instead of an empty tile.
- A disabled, deleted or upgraded plugin's styles are removed once nothing uses them; before, they stayed in the
  page until reload and could restyle other parts of the dashboard.
- The daemon's settings files are written so that a power cut cannot leave them half-written or lose the last
  change. If `state.json` is unreadable, it is kept as `state.json.bak-<time>` (earlier copies are kept too) and the
  daemon refuses to start if it cannot make that copy; an unreadable palette falls back to the default palette.

### For plugin authors

See "Upgrading to 0.3" for the migration steps. Change `@mndw/sdk` and `@mndw/ui` to `^0.3.0`.

- **Breaking.** `PluginContext` is grouped: `storage` → `storage.instance`, `sharedStorage` →
  `storage.shared`, `theme`/`theme$`/`palette`/`palette$` → `appearance.*`, `deviceInfo` → `device.info`,
  `rciManager` → `device.rci`, `createTicker()` → `timers.createTicker()`. `ctx.locale` and `ctx.locale$`
  are gone; `i18n.change$` is now `i18n.locale$`: it emits the current locale on subscribe, then each new
  locale after its catalog is applied. https://github.com/Eralde/mndw/commit/eb80a32
- **Breaking.** The manifest field `permissions` is now `capabilities` (values unchanged); the old field is a
  validation error. `BackendBlocker.permission` is now `capability`, and the SDK vocabulary exports use
  capability names. https://github.com/Eralde/mndw/commit/eb80a32
- **Breaking.** The manifest rejects unknown fields: a typo such as `capabilites` now fails with
  `manifest contains unknown field "capabilites"` instead of being ignored. The same holds inside `size`.
  `$schema` (a string) is allowed for editors and is not part of the validated manifest. https://github.com/Eralde/mndw/commit/9bc60b4
- **Breaking.** The manifest field `icon` is removed; an old manifest fails validation with
  `icon was removed in 0.3`. The field `fixedHeight` is removed the same way (`fixedHeight was removed in
  0.3`); it never had any effect. New optional `description` (1–160 characters). Catalogs can translate the
  name and description with the reserved keys `manifest.label` and `manifest.description`.
  https://github.com/Eralde/mndw/commit/2c0d394 https://github.com/Eralde/mndw/commit/d5c2098
- **Breaking.** `@mndw/sdk/refresh` is removed. Use `ctx.timers.createRefreshLoop({load, intervalMs,
  onSuccess, onError})`: `load` gets an `AbortSignal` that aborts on `stop()` and when the plugin is disposed,
  and every loop stops with the plugin. https://github.com/Eralde/mndw/commit/889497e
- **Breaking.** `ctx.backend` and `ctx.events` are always present, and a widget context always has
  `setTileTitle`. Without a manifest backend, `fetch`/`call`/`status` reject with `BACKEND_NOT_DECLARED`.
  These three report every error, including unknown ids and the wrong transport, by rejecting, never by a
  synchronous throw. `socket()` still throws for author errors; for a backend that is not approved or is
  disabled it returns a closed socket with close code `BackendSocketCloseCode.notApproved` (4001) or
  `.disabled` (4002). `ctx.events.select$()` errors for a topic outside the manifest capabilities and names
  the one to add; `*` still narrows silently. The test double records titles in `fixture.tileTitles`.
  https://github.com/Eralde/mndw/commit/c88c35c
- **Breaking.** `@mndw/sdk` no longer exports `createPluginRci`, `PLUGIN_RCI_MANAGER_METHODS`,
  `PluginRciManagerMethod` or the Zod schemas `pluginCapabilitySchema`, `eventCapabilitySchema` and
  `persistentRciCapabilitySchema`; check values with `isPersistentRciCapability` and `EVENT_CAPABILITY_PATTERN`.
  Zod is no longer part of the plugin-facing API. https://github.com/Eralde/mndw/commit/c5fe6f7
- **Breaking.** `createAngularPluginInstance` returns `Promise<PluginInstance>`: it resolves once the component is
  mounted and rejects (after cleaning up) if mounting fails. Return it from `createInstance`; the host then shows
  the error with Retry. https://github.com/Eralde/mndw/commit/c5fe6f7
- New `ctx.device.rci.query(q, {signal})`: the promise form of `queue()`, with the same typed results.
  Aborting stops waiting only: a queued request is still sent, and a write is not rolled back.
  `RciQuery`, `RciBackgroundProcess` and `RciResponseHelper` are now exported from `@mndw/sdk`, so a plugin
  no longer needs its own `@rci-tools/core` dependency. `@rci-tools/core` is part of the plugin contract:
  its breaking changes come with a minor mndw version. https://github.com/Eralde/mndw/commit/ad0b9d8
- `createTestPluginContext` gives the plugin a lifetime-bound view of `options.i18n`; keep your own
  `createTestI18n()` reference to switch locales in tests. https://github.com/Eralde/mndw/commit/eb80a32
- The router's manifest check now agrees with `mndw validate` on fields that do not belong to the plugin type:
  `size` on a page and `route` on a widget are ignored and dropped, whatever their value.
  Before, the router rejected such a manifest when the field had the wrong shape, and kept it otherwise.
  https://github.com/Eralde/mndw/commit/0a4a6b8
- `@mndw/ui` `mndw-input`, `mndw-textarea`, `mndw-select` and `mndw-slider` show a danger border and focus
  ring when `invalid` or `aria-invalid="true"` is set. https://github.com/Eralde/mndw/commit/09eed50

## 0.2.0 — 2026-11-18

### For users

- The daemon reads each request body in full, after the login check, within size and time limits. A slow or
  stalled client can no longer hold a connection open. Idle keep-alive connections close after 120 s. At most
  16 bodies are read at once. When all slots are busy, the daemon answers 503 `SERVER_BUSY` with
  `Retry-After: 1`.
- Requests to the device through the dashboard (`/auth`, `/rci`, `/ci`) have the same protection: the body is
  read in full (16 KiB for `/auth` and `/ci`, 1 MiB for `/rci`, 15 s) before it goes to the device, with its own
  16 slots so these requests cannot block dashboard settings.
- Dashboard: a widget whose plugin failed to load keeps its tile, in the same place and size, with Retry and
  Remove. Tiles of a disabled plugin or one waiting for approval are hidden and come back when it runs again.
  Tiles of a deleted plugin are removed together with their data. If the plugin list itself does not load, the
  dashboard does not change the saved layout.
- CPU temperature and device info widgets: when a refresh fails after data was shown, the data stays and a note
  says "Not updated since 14:32 · Retry" (with the date once it is not today). Retry reloads at once. In device
  info the note covers both the live values and the 7d/30d chart, and without a fresh answer from the router the
  uptime is shown as an estimate ("≈"). The CPU temperature error screen has Retry too.
- Terminal page: shows "Connecting…" until the terminal really answers, instead of "Connected" after a fixed
  second. If it does not connect within 3 s, the page says so and offers Retry. Keys typed while connecting are
  not lost: input opens once the terminal is ready. The console can be switched in every state, also after an
  error, without leaving the page.
- System log page: shows whether the live log is connected. When the stream drops, the page reconnects by itself
  after 1, 2, 5, 10 and then every 30 s, or at once with Reconnect, and fills in the lines it missed. Errors of
  the stream, the first load and Clear are shown separately, and a stream error goes away once lines arrive.
- System log page: the "Clear system log" confirmation is translated, including its screen-reader label. Before,
  it was in English in every language.
- When plugins fail to load, one notification names them and offers Retry; it updates as plugins recover and
  says "Plugins loaded" once all of them do. A page plugin that failed to load keeps its menu item, with a
  warning icon, and its address opens a placeholder with Retry instead of "not found"; after a successful retry
  the page opens in place. The notification goes away on logout.
- Settings → Plugins: a plugin that failed to load is marked "Failed to load", with the reason in plain words
  (it did not load within 15 seconds, or its file did not load or has an error) and a Retry button.
- Packages → Services: shows "Loading…" while the list loads, instead of "No services".
- Packages: the Cancel button of the remove/update confirmation is translated. Settings: a saved controller token
  shows "Token is set" in the field instead of `<TOKEN SET>`.
- Settings → Plugins: counts of endpoints and websockets use correct Russian forms ("2 конечные точки"), the
  plugin type is translated, and "Built-in" is shown once instead of a raw "Source: builtin" next to it.
- Settings: the controller token check says in words whether the token is valid, rejected or the device is
  unreachable, instead of a raw code; a failed check is shown as an alert.
- Packages: the metadata age is shown in minutes, hours or days ("3 days ago") instead of only minutes.
- Disabling or deleting a plugin no longer waits until queued services have started.
- Stopping the daemon respects its time limit: plugins that ignore the stop signal are killed in time, and
  pending restarts of failed services no longer fire after the plugin was stopped or removed.
- When more plugin services are enabled than the daemon runs at once (8), the builtin ones (terminal, DNS lookup)
  now always get a slot first, as documented; before, the order depended on timing. A service waiting for a slot
  stays "starting" until it starts.
- The daemon no longer spins a CPU core when the RCI session socket keeps failing to accept connections: it
  retries after 5 ms, backing off to 1 s.
- Dashboard on a phone, Arrange widgets: the new order is applied only with Save. Escape, × and a tap outside
  close the panel and keep the old order; before, any way of closing applied it.
- A plugin backend keeps its service slot until its old process has really exited, so a slow or stuck
  process no longer lets another service start over the limit. A plugin re-enabled, restarted or
  reconfigured while its old process is still stopping now starts once that process exits instead of
  staying stopped. This also covers a process that is still being launched or whose start was cancelled.
  When the daemon stops, it waits up to 2 s more for such processes to exit, then cleans up after them; a
  plugin that exited during that wait is no longer reported as failed to stop. The stop phase now takes up
  to 19 s at defaults.
- `mndwd` has 16 fewer command-line options: fine-grained timeouts and limits (exec, request body, HTTP drain,
  service stop, persistent RCI session, telemetry sync) are fixed at their previous defaults. The router
  package never set them; `mndwd --help` lists the remaining options.
- Settings → Plugins: enabling, disabling, approving, installing and deleting a plugin take effect at once,
  without reloading the page. The menu and the dashboard tiles update, and an open page of a removed plugin
  returns to the dashboard. A reload is asked for only when a newer version of a loaded plugin is installed.
  Built-in plugins can now be disabled too (not deleted).
- Settings → Plugins: each row shows one message coloured by meaning, service states are plain words
  ("Running", "Restarting after a failure"), and technical details are under Diagnostics. The upload and
  approval dialogs show the same risk text: plugins run with full access, and permissions are not a sandbox.
- Dashboard: a removed widget can be brought back with Undo for 8 seconds; its saved data is deleted only
  after that. Add widget and Arrange widgets open as standard dialogs. The dashboard draws each widget's title
  once; built-in widgets no longer repeat it inside the tile.
- Settings: "Persistent RCI session" is now "Background router access", with a plain description;
  extenders are one collapsed block with problems shown outside it. The telemetry setting is always shown and
  is disabled, with a link, while background access is off. Language moved to the "Interface" section.
- Packages: each package has one action by its status (Install, Update or Remove); bulk actions appear only
  when packages are selected; one "Check for updates" button shows when the list was last checked; a failed
  list load has Retry; search has a label.
- Login page: a small, muted hint under the fields says to use the router's administrator login and password.
- Russian translation: «ретрансляторы» instead of «расширители», and «сессия» instead of «сеанс».
- Texts: English labels use sentence case, one style of quotes and `…` throughout. "System update" is now
  "mndw update", the packages page is "Entware packages", and the upload limit reads "10 MiB". Widgets that
  need telemetry point to "Background router access" in settings.
- Settings: a hint under the controller token says where to create one (the router's Users & Access page or
  its command line).
- The result of an action (saved, failed to save, no update available) is shown as a notification; repeated
  failures do not stack up, and an error notification stays until closed. Problems you still have to fix stay
  next to where they are, in red with Retry; explanations that are not errors are grey.
- An empty plugin list, package list or service list says what to do next: upload a plugin, or
  "Show all packages" after a search with no results.
- CPU temperature and device info widgets: when telemetry collection is off, the chart keeps the stored history
  and a note above it says collection is off and up to which time the data goes, with a link to Settings.
  Without background router access the note says to set it up instead. The note appears and goes away
  as soon as the setting changes, in this tab or another one. In the device info widget this applies to the 7d
  and 30d ranges.
- Settings → Plugins: an installed plugin built for a different `@mndw/sdk` version than the dashboard provides
  is marked "Built for another SDK version", with the full warning below its name. Before, the warning showed
  only on upload.
- Device info widget: on a wide tile the labels of both identity blocks share one column, with a little more
  space before the values.
- MWS page: the "Settings" links in the extra-features setup notice and popover get their address from the
  dashboard, instead of a fixed path.
- Security: the daemon no longer serves plugin backend files or plugin update backups over HTTP, and
  `/user-plugins/` needs a login. Update backups are removed after a successful update and when the plugin is
  deleted. The daemon no longer follows redirects for the browser.
- Installing on a router without curl no longer fails: the package depends on `wget-ssl`, and a broken HTTP
  client is reported by name instead of as "no `/auth` on any port".
- Settings → Plugins: an uploaded plugin with a backend shows "waiting for approval" instead of "disabled".
  Uploading the same ZIP again works.
- The plugin list can no longer hang while loading: after 15 s it shows an error with Retry. A page plugin
  shows "Loading…" after a short pause, an error with Retry if it fails, and "taking too long" with Retry after
  10 s.
- The dashboard says why it is empty: the plugin list failed to load, no enabled plugin has widgets, or no
  widget was added yet (with Add widget). Removing a widget that is still loading closes it cleanly, and
  removing a tile that never loaded deletes its saved data too.
- A login attempt that failed in the background no longer logs you out of a newer session. The login page has
  Retry, and the collapsed sidebar works with a screen reader.
- Palette settings, widget errors and page dependency notices are translated; raw error text no longer appears
  on screen. The backend approval dialog warns what an approved backend can do.
- Terminal page: each console type has its own terminal server, so closing one tab or switching the console no
  longer ends the sessions in other tabs.
- Widgets: Clients shows when its list is stale; the traffic chart keeps polling after errors and no longer
  cancels slow polls; Device info copy works over plain HTTP or says it failed; two DNS lookup widgets no longer
  share element ids. The MWS page puts a setting back when saving it fails.
- Tooltips stay open while the pointer moves onto them, and their text can be selected and copied. Selects mark
  only the chosen option and work again after being disabled; Escape in a table column menu returns focus to its
  button.

### For plugin authors

- **Breaking.** `ctx.backend.call(id)` is the main way to call a plugin backend: it returns the decoded result
  (JSON, text or `Blob` by `Content-Type`, or `as`) or throws. Every platform failure, including
  `SCRIPT_FAILED`, `SCRIPT_TIMEOUT` and `BACKEND_BUSY`, is now a `BackendError` with `message`, `code`,
  `status`, `retryable` and `details`, from both `call` and `fetch`. `fetch` still returns your backend's own
  response, any status and any JSON. The daemon marks its own errors with `X-Mndw-Error: 1` and strips that
  header from plugin responses. See "Upgrading to 0.2". https://github.com/Eralde/mndw/commit/74ce747
  https://github.com/Eralde/mndw/commit/84d5f6b
- **Breaking.** Backend lifecycle errors (`BackendStarting`, `BackendUnavailable`, `BackendIncompatible`,
  `BackendMaintenance`, `BackendBlocked`, `BackendBadGateway`) no longer carry the deprecated `daemonCode`. Read
  `code` instead; it holds the same value. https://github.com/Eralde/mndw/commit/4129db8
- **Breaking.** `backend.command` and every `backend.routes[].command` must live under `backend/`; the
  validators reject other paths. The daemon never serves `backend/` over HTTP.
  https://github.com/Eralde/mndw/commit/3a5134b
- **Breaking.** The host draws a widget's tile title. Set it with `ctx.setTileTitle?.(ctx.i18n.t('title'))`,
  update it when the locale changes, and do not draw a second title inside the widget. Pages keep their own
  `<h2>`. https://github.com/Eralde/mndw/commit/2dee2df
- **Breaking.** The host sets `data-theme` on the plugin container; plugins no longer set it themselves.
  `mndw validate` warns about CSS selectors outside the plugin's `.<name>` root (allowlist:
  `mndw.cssSelectorAllowlist` in `package.json`). Node.js 22 or newer is required (`engines`).
  https://github.com/Eralde/mndw/commit/a8065b3
- **Breaking for hand-written contexts.** `PluginContext` gains `navigation`, `telemetry.gathering$` and
  `signal` (below), and its members are `readonly`. A context built by hand must provide them;
  `createTestPluginContext` already does. https://github.com/Eralde/mndw/commit/74ce747
- **Breaking for code that mutates events.** Events are frozen before delivery and their SDK types are
  `readonly`. A `*` request no longer widens a narrower grant: a plugin granted `events:wan` that asks for `*`
  gets only `wan`. A topic added while the history replays now arrives at once.
  https://github.com/Eralde/mndw/commit/ea351dc
- **New minor.** Move `@mndw/sdk`, `@mndw/ui`, your UI adapter and `@mndw/cli` to `^0.2.0`; `@mndw/ui` now peers
  on `@mndw/sdk` `^0.2.0`, and `mndw create` writes `^0.2.0`. The
  [Upgrading to 0.2](https://eralde.github.io/mndw/guides/upgrading-to-0-2) guide lists every change to make in a
  0.1 plugin. https://github.com/Eralde/mndw/commit/8f0e1a0
- `ctx.signal` is aborted with a standard `AbortError` when the host disposes the plugin context, so a plugin
  can cancel backend calls, async setup and its own retry loops. The context is now disposed even while
  `createInstance` is still pending. https://github.com/Eralde/mndw/commit/e2fb8e0
- `ctx.navigation` links a plugin to host pages without hard-coded paths. `href(target)` returns the URL and
  `navigate(target)` opens it. A target is the dashboard, packages, settings (optionally a tab) or an installed
  page plugin, with an optional child path. For an unknown target `href` returns `undefined` and `navigate`
  returns `false`. `createTestPluginContext` records the calls in `navigationCalls`.
  https://github.com/Eralde/mndw/commit/f2de0a3
- `ctx.telemetry.gathering$` tells a plugin whether the dashboard is collecting telemetry. It emits the current
  state once it is known, then every change: from Settings in this tab, or from another tab through the daemon
  event `telemetry.gathering_changed`. It completes when the plugin unmounts. In `createTestPluginContext` pass
  `{telemetry: {gathering$}}`; the default never emits. https://github.com/Eralde/mndw/commit/2450417
- Plugin backends: a GET or HEAD request with a body gets 400. A request body that does not arrive within 15 s
  gets 408 `REQUEST_TIMEOUT`. Service backends now receive the request body fully buffered (up to
  `-max-request-bytes`) instead of streamed. https://github.com/Eralde/mndw/commit/006da0d
- Service backends: when your service fails after it started sending a response, the daemon aborts the
  connection instead of appending a JSON error to a partial 200. Failures before the response starts still get a
  502 JSON error. https://github.com/Eralde/mndw/commit/672af3c
- `go-httpsocket`: `Serve` now waits up to 10 s for in-flight requests to finish before it returns, so a service
  no longer exits in the middle of a request. https://github.com/Eralde/mndw/commit/85d4848
- `mndw create` templates are minimal: a title, one backend call and a button. The table example lives in the
  UI components guide. Svelte: `mndwSvelteWarningFilter` from `@mndw/sdk/svelte` hides the false a11y warning
  on `<mndw-button>` in tests and the editor; `mndw pack` and `mndw dev` use the same filter. Clearer manifest
  errors for `gridColumns`, `version` and empty `routes`. `mndw build-backend [plugin-dir]` takes an optional
  plugin directory. https://github.com/Eralde/mndw/commit/a8065b3
- `mndw pack` minifies production bundles (JS, CSS, workers) and strips source comments, so packed plugins no
  longer carry build-machine paths; legal `/*! */` comments stay. `--dev` output stays readable. Templates and
  examples no longer render the hidden `l10n-probe` element. https://github.com/Eralde/mndw/commit/6c38039
- `<mndw-line-chart>` and `<mndw-bar-chart>` take a `tooltipFormatter` property. It gets the hovered time and
  the raw value of each series, and returns a title and rows for the tooltip, or `null` to hide it. If it throws,
  the chart logs the error and shows the default tooltip. The tooltip is now placed by its measured size, so a
  wide one stays inside the chart. https://github.com/Eralde/mndw/commit/5073b3f
- `<mndw-tooltip>` is hoverable and its text can be copied; `hideDelay` / `hide-delay` (default 300 ms) sets how
  long it stays after the pointer leaves. https://github.com/Eralde/mndw/commit/ac57243
- `@mndw/ui` fixes: `<mndw-select>` marks only the chosen option as selected and re-enables its trigger, closing
  the popup when disabled; `<mndw-button>` forwards ARIA state attributes to its inner button; the table column
  menu returns focus to its trigger on Escape. https://github.com/Eralde/mndw/commit/ba47655
  https://github.com/Eralde/mndw/commit/2558e09 https://github.com/Eralde/mndw/commit/6825af0
  https://github.com/Eralde/mndw/commit/ff1cb05
- `LoadState`: `unsupported.reason` explains missing data or a missing capability, not a failure. Show it as
  muted `role="status"` text; keep red `role="alert"` with Retry for real failures (styling guide).
  https://github.com/Eralde/mndw/commit/2dee2df
- Built-in plugins can be disabled like uploaded ones; the manifest they ship with stays authoritative. The
  manifest guide says plainly that permissions describe what a plugin asks for and are not a sandbox.
  https://github.com/Eralde/mndw/commit/3cb422d
- Docs: `storage` and `sharedStorage` are described as what they are today (browser `localStorage`, per
  browser, not readable by the backend, not isolated between plugins); every `PluginContext` member is
  documented; the styling guide has a "Texts" section (sentence case, `…`, “…”/«…» quotes, verbs on buttons);
  the author guides match the current scaffold and examples. https://github.com/Eralde/mndw/commit/2420d12
  https://github.com/Eralde/mndw/commit/ecf6edf https://github.com/Eralde/mndw/commit/f3e6337

## 0.1.6 — 2026-11-08

### For users

- Drop-down lists and the table column menu work fully from the keyboard, following the WAI-ARIA Authoring
  Practices: arrows, Home/End, Page Up/Down, typing the first letters, Enter or Space to choose, Escape to close,
  and Tab picks the highlighted option and moves on.
- After switching the language, focus stays on the language menu.
- Segmented controls (for example, a chart's range selector) can be reached with Tab; the arrow keys then pick a
  segment.
- Event logger widget: on a narrow tile the filter field takes its own line and the buttons move below it,
  instead of the field shrinking to nothing.
- The install command works on a clean Entware: it installs `wget-ssl` and `ca-bundle` first, because the feed is
  served over HTTPS and Entware's default `wget` has none. Without an HTTPS-capable `wget`, the bootstrap script
  now says so before it changes anything, instead of failing later inside `opkg update`.
- mndw no longer hangs for minutes on start while looking for the router's web port when `wget-ssl` is
  installed: each port is probed once.
- Terminal page: installing or updating mndw now also installs `ttyd`, which the terminal needs. Before, the page
  failed with "failed to start terminal" on a router without it. If `ttyd` is removed later, the page says so and
  shows `opkg install ttyd`.
- The login page puts focus in the username field when it opens.
- MWS page: long node names no longer run past the card on the first load.
- Clients widget: the refresh interval in the settings shows the value you pick, not the one it opened with.

### For plugin authors

- **Breaking:** `<mndw-slider>` drops `value-text`. Set the `valueFormatter` property, `(value: number) => string`,
  instead: the slider applies it on every change to the visible value and to `aria-valuetext`. Without a formatter
  it shows the number and leaves `aria-valuetext` to `aria-valuenow`. https://github.com/Eralde/mndw/commit/41833f3
- **Breaking:** `<mndw-select>`'s trigger is now a `button[aria-haspopup=listbox]` instead of a `role=combobox`
  host, and the list uses `aria-activedescendant` with type-ahead. The table column menu uses `role=menu` with
  `menuitemcheckbox` items: Space toggles and keeps it open, Enter toggles and closes. Tests or styles that
  select `[role=combobox]` need updating. https://github.com/Eralde/mndw/commit/79e7461
- **Changed defaults:** `<mndw-line-chart>` and `<mndw-bar-chart>` now format values as plain locale-aware
  numbers and round the Y axis up from the data, with no 5000 floor. For traffic, set
  `valueFormatter = formatSpeed` and `valueDomain = {min: 0, max: getSpeedUpperLimit(max)}` (both exported from
  `@mndw/ui`). `<mndw-bar-chart>` now takes `valueDomain`. https://github.com/Eralde/mndw/commit/36d1331
- SDK: every backend error extends the new `BackendError` and has `code` and `id`; switch on `err.code`. The
  lifecycle errors' `daemonCode` is deprecated and goes away in 0.2.0. Telemetry `unit` is the open type
  `TelemetryUnit`: an unknown unit no longer breaks decoding; use `isKnownTelemetryUnit()` and show other units
  as received. https://github.com/Eralde/mndw/commit/aa6be18
- `mndw create --backend go` writes current `tsx`, `vitest` and `happy-dom` ranges instead of fixed old ones.
  https://github.com/Eralde/mndw/commit/b3c1b77
- `<mndw-segmented>`, `<mndw-tabs>`, `<mndw-checkbox>` follow the APG keys. Segmented: all four arrows and Space,
  no Home/End or Enter, `aria-orientation="horizontal"`, and no `tabindex` on the host (it hid the group from
  Tab). Tabs: Up/Down are left to the page. Checkbox: only Space toggles. Modal drawers set `aria-modal="true"`.
  https://github.com/Eralde/mndw/commit/bfc8b34
- `<mndw-select>` and the table column menu move focus into the list even while the overlay is still being
  positioned: the host and fallback overlays hide an unpositioned popover with `opacity` instead of `visibility`.
  The select's focus ring has rounded corners, like the other form controls. https://github.com/Eralde/mndw/commit/e3aebc8, https://github.com/Eralde/mndw/commit/5624299
- A builtin plugin's `backend.packages` are now installed with mndw: the IPK and the feed index declare them as
  opkg `Depends`. Uploaded plugins keep getting theirs on approval. https://github.com/Eralde/mndw/commit/faebd12

## 0.1.5 — 2026-11-07

### For users

- Hover states on tabs, segmented controls and ghost buttons are easier to see.
- Clients widget: the status dot no longer shrinks, the "Last seen" column is hidden by default, and the widget
  fits narrower tiles.
- CPU temperature widget: the chart fills the tile, and the range selector no longer squeezes it.
- Device info widget: two columns on wide tiles, and the load chart no longer jumps while loading.
- DNS lookup and event logger widgets: a larger default size (4×6).
- MWS page, map:
  - node cards are easier to read;
  - an offline node says "Offline";
  - icons on the card show an available update and telemetry or remote-control problems;
  - one rounded focus ring.
- MWS page, node drawer:
  - the name with a Rename button next to it;
  - backhaul shown with the node details;
  - the Status tab is now Telemetry, and it explains when there is no data.
- MWS page, other tabs:
  - Nodes: the controller comes first;
  - Settings: a clearer layout;
  - Transition log: Download CSV is disabled while the log is empty.
- The daemon now logs why a controller test failed, and warns when the front-door port was busy and a fallback
  port was used. A wrong listen address is reported as such instead of "no port available".

### For plugin authors

- New theme token `--mndw-control-hover`. A saved palette without it still loads, and the value is derived from
  `surface`. https://github.com/Eralde/mndw/commit/c000d9d
- `@mndw/ui`:
  - `mndwIconHref(name)` and `subscribeMndwIconSprite(callback)` draw sprite icons inside your own SVG;
  - new icons `activity`, `circle-arrow-up` and `unlink`;
  - `<mndw-table label>` names the table for screen readers;
  - number cells use tabular figures instead of the monospace font;
  - the `<mndw-field>` error is plain red text;
  - fixed the bar-chart hover index and the heat-strip shading;
  - the icon sprite URL is shared by all copies of `@mndw/ui` on the page, so plugins see icons in the dev host
    too.

  https://github.com/Eralde/mndw/commit/e9bf104
