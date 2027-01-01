# Development

Node 24 or newer is required. There are no third-party runtime dependencies.

> **Entry points changed in 0.3.0.** The code is TypeScript and the entry points are now `src/collector.ts` and `src/server.ts` (previously `src/collector.mjs` and `src/server.mjs`). The release admission script is now `verify-artifact.mts` (previously `verify-artifact.mjs`). An infrastructure repository that upgrades to 0.3.0 must update its collector path in server configurations, its service `ExecStart`, and its install steps in the same change. Releases up to 0.2.0 keep the old paths.

### TypeScript

All Node code (`src/`, `scripts/`, `test/`) is TypeScript that Node runs directly through its built-in type stripping, so there is no build step and the installed artifact runs the `.ts` sources as shipped. Use erasable syntax only: type annotations, `import type`, `as`, and `!` are fine; enums, namespaces, parameter properties, and other syntax that needs code generation are not. Relative imports name the `.ts` file. `scripts/verify-artifact.mts` uses `.mts` because it is a standalone release asset that must stay an ES module wherever it is downloaded. Shell scripts stay shell.

The browser code is `public/app.ts`. Browsers cannot strip types, so `tsc` emits `public/app.js` from it: `npm run build` writes a gitignored copy into `public/` for local runs, and `scripts/build-artifact.ts` emits a fresh copy into the artifact, never reading the checkout's copy. The served path (`/app.js`) and the Content Security Policy are unchanged, and the artifact ships only the emitted JavaScript.

`typescript` and `@types/node` are pinned devDependencies with a committed `package-lock.json`. Run `npm ci` once per checkout. Type checking is strict: `tsconfig.json` covers Node code, `tsconfig.accept.json` adds the DOM library for the Playwright acceptance script, and `tsconfig.browser.json` covers and emits the browser app.

Run `npm run validate` for type checking (`npm run typecheck`), shell syntax, the browser build, and deterministic collector/server tests; CI runs `npm ci` and `npm run validate` on every pull request and also builds and verifies an artifact from the clean checkout. CI also runs the fixture-backed browser scripts (`test-tabs-browser.ts`, `accept-detail.ts`, `accept-i18n.ts`, `accept-sessions.ts`) in headless Chrome; `npm run validate` does not, because they need Chrome and an external Playwright. `accept-browser.ts` needs a running server and stays manual. Run `node src/collector.ts --config <host-config.json>` for a host snapshot. Run `npm run build`, then start the central server with `node src/server.ts --config <server-config.json>` and open its loopback URL for isolated UI acceptance. Production installation and tailnet exposure are owned by the host infra repositories.

Test hardware parsing, service classification, incomplete collection, offline/stale state, static path restrictions, and read-only API behavior. Browser acceptance must verify both host views, service filtering, attention events, last-update freshness, and narrow-screen usability using live installed data. Keep resource sampling distinct from lifetime counters. An inactive successful oneshot is normal; a failed unit or a configured continuously-running service that stops needs attention. An unreachable collector must never appear healthy.

Run browser acceptance against a running server with `node scripts/accept-browser.ts --config <server-config.json> <url> <private-evidence-dir>`. It expects exactly the hosts in the server configuration, drives installed Chrome headed, and writes screenshots and `browser-receipt.json` to the evidence directory. Per host it expects the resources that `scripts/accept-expectations.ts` derives from the snapshot: four metrics and disk rows when the host collects its own resources, and Beszel-backed resource slots when it reports `resources: external`. GPU slots appear only when the fresh hub record includes GPUs; unavailable metrics show an explicit reason. Playwright is not a project dependency: it resolves from this checkout unless `HOST_MONITOR_PLAYWRIGHT_ROOT` names a directory whose `node_modules` contains it.

### Host configuration and collectors

A host configuration has `name` (the server host name, without dots), optional `identity`, `required` (`system` and `user` lists), `probes`, `docker`, `requiredContainers`, and `nvidia`. The collector refuses to run unless the machine hostname matches `identity`, or `name` when `identity` is absent; both sides are compared case-insensitively after removing a `.local` suffix, so a Mac that reports `MacBook.local` uses `"identity": "MacBook"`. Installers check this before they switch releases; see [installer preflight, refusals, and rollback](#installer-preflight-refusals-and-rollback).

Linux disk rows include a separately mounted `/tmp`, including tmpfs. Other tmpfs mounts stay excluded. The same `df` call supplies byte and inode usage. The collector omits `inodePercent` when the inode total is zero or the percentage is unavailable. Bytes (`disk`) and inodes (`inode`) independently raise attention at 85% (warning) and 95% (error). Inode titles append ` inodes` to the mount path. The fleet API preserves known inode percentages. Disk rows show them beside byte usage and filters use the higher severity.

A host configuration may set `journal` to keep known-noisy units out of attention:

| Key | Default | Meaning |
| --- | --- | --- |
| `journal.threshold` | `1` | Errors (priority `err` and above on Linux, `error` messages on macOS) a unit must reach within the window before it raises `journal` attention. An integer from 1 to 2000, the Linux sample size (see below). |
| `journal.windowMinutes` | `60` | The counting window in minutes, 1 to 1440. It is passed to `journalctl --since` and `log show --last`. |
| `journal.benign` | `[]` | A list of `{unit, messageGlob?}` rules. `unit` is a unit name (a launchd label on macOS) in which `*` matches any characters, such as `session-*.scope`. `messageGlob`, when present, must match the whole message, such as `Interface "*" not found.`. `*` is its only special character; every other character, including a backslash or regular-expression syntax, is literal text. Each pattern is at most 256 characters and needs a character other than `*`, so a rule that matches everything is rejected. Any other key, such as `message`, is rejected. |

On Linux, each scope reads only its newest 2000 error rows within the window, before benign rules are applied. Benign rows share that sample, so a flood of benign errors can push older errors from other units out of the count. macOS counts every matching error in the window. Patterns are matched by a linear scan, so a rule cannot stall a refresh.

A raised card's detail names the scope, for example `system · 3 errors in the last hour`, and the checks tab uses that scope to put the row under Needs attention. Upgrade remote collectors together with the server: a collector from an earlier release sends cards without the scope, and its journal rows then appear under Information, although the attention card itself still shows. Lines that match a benign rule are counted in their own journal entry with `benign: true`; such an entry never raises attention, and the dashboard shows it, and any other count below the threshold, as information. Message text is read only when a rule has a `messageGlob`, is matched inside the collector, and never enters the snapshot. An invalid `journal` value makes the collector fail with the reason `invalid-journal-config`. Without `journal`, every error raises attention as before, because the defaults are a threshold of one within one hour.

The collector selects a platform adapter. On Linux it reads `/proc`, GNU `df`, `systemctl`, `journalctl`, and optionally `docker` and `nvidia-smi`.

`systemctl show` costs PID 1 several milliseconds per unit, so a refresh asks only about required services, services whose active or sub state in `list-units` differs from the last result, and services whose last result is ten minutes old. The collector still reads loaded and failed units on every refresh. For the other services, the fields that only `show` provides (memory, restart counter, exit status, timestamps, triggers) can be up to ten minutes old. A restart that leaves such a service in the same state between two refreshes therefore reaches the restart-loop rule up to ten minutes late, and several of them count at the same moment; with `alerts.restartLoop.windowSeconds` below 600 that can report a loop that was spread over a longer time.

For both system and user services, the collector reads `list-unit-files` every ten minutes. It reads again immediately if `list-units` shows a new service outside the inventory. A service still absent from that read, such as a transient service, does not trigger another read on every refresh. Changes to `UnitFileState`, newly installed services that have not started, and removed units can appear up to ten minutes late. Required services are queried on every refresh.

If the unit file read fails, the collector reports a collection issue and keeps the last successful list. On the first failure without a saved list it reports loaded and required services only. It retries on the next refresh.

Each refresh is a new collector process, so the last results are kept in `host-monitor-system-units.json` and `host-monitor-user-units.json` in the collecting user's `$XDG_RUNTIME_DIR`. The files are readable only by that user and hold the service inventory, names checked but absent from it, and requested unit properties with their collection times. When the variable is unset or the directory is not writable, every refresh asks about every unit. For a collector reached over ssh, enable lingering for its user; otherwise systemd removes the directory after the user's last session ends.

Linux service inventory is separate from required mount checks. Exact `.mount` names in `required.system` (including systemd-escaped names such as `srv-data\x2darchive.mount`) are queried individually, so generated mounts are checked even when inactive; other mounts are not added to snapshots. A required mount that is missing, inactive, or failed needs attention; an active mount is healthy. No query runs when no required mount is configured. No mount command is browser-controlled, and mount collection does not read mount contents or journal messages.

On macOS (`darwin`) it reads launchd without privileges: `required.user` lists LaunchAgent labels in the `gui/<uid>` domain (`user/<uid>` when there is no login session) and `required.system` lists LaunchDaemon labels in the `system` domain. Every loaded job is inventoried from `launchctl print <domain>`; each required label is also read with `launchctl print <domain>/<label>`, keeping only its type, state, pid, run count, last exit code or signal, run interval, and program name.

A running job is healthy. A required job that is missing, exited non-zero, or was killed by a signal is an error; a required periodic job that last exited 0 is idle, and any other stopped required job is an error. Jobs that are not required never need attention, because launchd routinely stops idle agents.

Error counts come from `/usr/bin/log show --last <journal.windowMinutes>m --style ndjson` (60 minutes by default) filtered to the program names of the required jobs (and to the collecting user for agents), streamed with a timeout and a line cap; only counts and the last timestamp are kept.

macOS snapshots set `resources` to `external` and collect no CPU, memory, disk, or GPU data; the server reads their metrics from the configured Beszel hub; the dashboard shows the source, record age, and explicit no-data states. Snapshots stay `schemaVersion` 1: `platform`, `resources`, service `manager`, journal `process`, and the systemd service `restarts` counter are optional additions.

### Android devices

Android devices (fleet-infra decision 0003) run no collector. The server collects a device attached to its own USB with one `adb -s <serial> shell` call per refresh; the script (`ADB_SCRIPT` in `src/android.ts`) is read-only and runs `dumpsys battery`, `settings get global protect_battery` (Samsung battery protection; `null` on other devices), `dumpsys thermalservice`, `/proc/meminfo`, `df -k /data`, `/proc/uptime`, `/proc/loadavg`, `nproc`, `uname -r`, a `ps` filtered to the Termux `sshd` and the Tailscale app, and two `getprop` values.

The output must end with its completion marker or the attempt fails as a whole; a section that cannot be parsed becomes a collection issue.

The snapshot has `platform: android`, battery level, health, temperature, status and power source, protection, thermal status and HAL sensors, memory, a `/data` disk row, and two services: the required `sshd` (it must run as the Termux app's user) and the optional `tailscale` app.

Android attention replaces the Linux memory and disk thresholds: battery temperature at or above 45 °C (error), battery health other than good (error; warning when unknown), `/data` at or above 90% (warning; error at 95%), battery protection off while on external power (warning), and `sshd` not running (a required service error).

A device that nothing reaches over SSH can waive that requirement in its server host entry: `"required": {"ignore": ["sshd"]}`. A stopped `sshd` then raises no attention or alert. The service stays in the snapshot with `required: false` and `waived: true`, and the dashboard marks it "Not required on this host". An alert already sent for it is retired without a recovery message when the server restarts with the waiver. `sshd` is the only name accepted. An unknown name, another key, or `required` on a host entry without `adb` makes the server refuse to start with `invalid-hosts`. Other hosts need no waiver, because their collector configuration lists the required services itself.

A device that is detached, offline, or unauthorized marks only its host offline and, by default, never raises an offline alert, because an unplugged phone is an expected state.

A device may instead be attached to another collector host: give its entry an `ssh` alias and an absolute `adb.bin` (a non-interactive remote shell has a minimal `PATH`), and the server runs the same script through one `ssh <alias> <bin> -s <serial> shell '<script>'` call, with the script passed as one single-quoted word. The alias and serial are allowlisted. A host entry's own `offlineAfterSeconds` turns offline alerts on for an adb device whose collection stays down that long (see the alerts table), so a broken collection path is told apart from a phone that is merely unplugged for a while.

### Server configuration

The server configuration lists `hosts` (`name`, and either local `node`/`collector`/`config` paths, an `ssh` alias with remote paths, or `adb`: `{"serial": "<adb serial>"}` with an optional absolute `bin` for the adb binary, which defaults to `adb` on `PATH`; with an `ssh` alias, `bin` is required), an optional `port` and `refreshSeconds`, and optional `importantServices`: service-name substrings that the dashboard's default "important services" filter shows in addition to required, failed, and container entries. Set it server-wide or per host; a host entry's list replaces the server-wide one.

### Agent sessions

Each portable collector reads its own `agent-session list --format json`, using a five-second timeout, a 2 MiB output cap, and at most 5,000 records. It never queries the cross-host board. The CLI must run as the user whose sessions are being monitored. An absent CLI, failure, malformed envelope, or invalid running record produces `agentSessions: {status: "unknown", sessions: []}`; only a successful empty list means no running sessions. Session collection trouble is neutral metadata and does not create an attention event or alert. Older snapshots without the field remain unknown.

The host config may set `agentSessions: {"bin": "/opt/tools/agent-session", "labelRules": [...]}`. `bin` must be an absolute executable path; without it the collector uses `agent-session` on its own PATH. Set `agentSessions: false` to disable this query explicitly (`status: "disabled"`). Android and agentless hosts never run this query, and their UI shows unknown when no session inventory exists.

Snapshots include only running records. The collector and server independently allowlist agent, title, repository name, phase, role, label, timestamps (creation, update, terminal activity, phase change), effective and selected account identifiers and account state, unread count, runtime mode, coordination mode, resumability, and lineage depth. Account identifiers are display names, never credentials or full account objects. Missing values stay unknown. Only the v1 turn-state schema is interpreted; future or missing schemas yield an unknown phase. The full cwd, machine identity from the CLI, lineage identifiers, attach commands, SSH commands, tmux names, prompt/log paths, provider prompts, and transcript fields never enter snapshots, the API, events, alerts, or persistent state.

`labelRules` is an ordered list of `{label, match}` objects. The first matching rule wins and every supplied selector must match. Labels and selectors belong in private infrastructure configuration. Supported exact selectors are `role`, `coordinationMode`, `repoName`, and `cwd`; `titlePrefix` and `titleContains` are case-sensitive; `cwdPrefix` matches the path itself or a child path, not a similarly named sibling. `cwd` and `cwdPrefix` may start with `~/`, resolved against the collecting user's home. `root: true` requires explicit lineage depth 0 with a null parent; `root: false` requires a positive depth with a parent. Missing or inconsistent lineage matches neither. Selectors are used locally and never sent to the server. Prefer stable cwd and lineage conditions because session titles can change.

```json
{"agentSessions":{"bin":"/opt/tools/agent-session","labelRules":[
  {"label":"Project coordinator","match":{"cwd":"~/projects/example","root":true}},
  {"label":"Tester","match":{"cwdPrefix":"~/projects/example/roles/tester"}},
  {"label":"Dispatched worker","match":{"root":false}}
]}}
```

Host cards count running, working, waiting/idle, input-needed, and unknown-phase sessions. Details sort working first, then input-needed, waiting, idle, and unknown; within each phase recent terminal activity comes first. Activity age uses the terminal activity timestamp, without guessing from update time. An offline or stale host shows the retained list as **last known**, including a retained empty list. No browser session actions are provided.

Each row shows one account, by the same rule for Claude and Codex: the effective account, otherwise the selected one, otherwise nothing. The account state never appears as a code, because `unsupported` describes the process that read the list, not the session; only `pending` and `failed` add a short note, and then the row shows the selected account. `codex_account` is read only for Codex sessions. Runtime mode, coordination mode, resumability, lineage depth, and update time stay in the snapshot and the API but are not shown; the unread count appears only above 0.

Run fixture-backed acceptance with `node scripts/accept-sessions.ts <private-evidence-dir>` after `npm run build`. It launches its own headless browser against an isolated fixture server and checks desktop and 390 px layouts, escaping, counts, sorting, fields, and unknown/empty/disabled/stale/offline states. Like the live acceptance script it uses `HOST_MONITOR_PLAYWRIGHT_ROOT`; optionally set `HOST_MONITOR_CHROMIUM` to an installed Chromium executable. Playwright remains an external test tool, not a project dependency. Live installed-data acceptance remains a separate deployment gate.

### Interface language

The dashboard ships an English and a Traditional Chinese interface. The page follows the browser's first preferred language (`zh*` selects Traditional Chinese, anything else English) until the viewer picks one with the switch in the header; that choice is saved only in that browser's `localStorage` (key `host-monitor.language`, read and written in `try`/`catch`, so the page works without storage) and overrides the browser default after a reload. `<html lang>` and the document title follow the selected language, and dates and times are formatted for it.

Every user-visible string lives in `public/i18n.ts` (served as `/i18n.js`): one dictionary per language, `{name}` placeholders, no third-party i18n library. Static page text carries `data-i18n` keys in `public/index.html` (`data-i18n-label` and `data-i18n-placeholder` for attributes); dynamic text calls `t(key, params)`. TypeScript rejects a key that exists in one language only, and `test/i18n.test.ts` also fails on a key or placeholder mismatch and on an HTML key without a dictionary entry. A new string needs both languages in the same change. Text that comes from the API (host names, service names, attention titles and details, log lines) is shown as received; the snapshot schema, API, collector, and the alert texts sent to the notification relay are not translated.

Run `node scripts/accept-i18n.ts <evidence-directory>` after `npm run build` for fixture-backed acceptance of both languages: it renders every host and tab at 1440 px and 390 px from synthetic data on a loopback server, rejects Chinese text in the English UI and English dictionary text in the Chinese UI, and checks that the switch overrides the browser language, survives a reload, and works when storage is blocked. The other acceptance scripts open the page with the `zh-TW` browser locale and assert Traditional Chinese text.

### README screenshot

`docs/images/dashboard.png` is the English dashboard rendered from synthetic data only: the four fictional hosts in `docs/images/dashboard-fixture.json` (a failing host with resource pressure, two healthy hosts, and an offline host with stale data) with fictional services, containers, probes, and sessions. Keep real names, addresses, users, and paths out of the fixture. Regenerate the image after a UI change with `npm ci`, `npm run build`, then `node scripts/render-readme-screenshot.ts`; it serves `public/` and the fixture on a loopback port, opens the English UI at 1280 px with the UTC clock in headless Chrome, and writes the PNG (shrunk with `pngquant` when installed). Playwright resolves as for the other acceptance scripts (`HOST_MONITOR_PLAYWRIGHT_ROOT`, optional `HOST_MONITOR_CHROMIUM`). The render reproduces byte for byte on the documented toolchain; other fonts, another Chrome version, or a missing `pngquant` can change the bytes, so inspect the new image before committing it. `test/readme-screenshot.test.ts` pins the fixture to the fictional example names and the file to a real PNG.

### Host card order

The server configuration may set `hostOrder`, a list of configured host names (each at most once). `/api/fleet` returns it as `defaultOrder`: the listed hosts first, then the remaining hosts in configuration order; without `hostOrder` that is simply the `hosts` order. The dashboard shows the cards in `defaultOrder` until the viewer reorders them: drag a card's grip (mouse or touch), or focus it and press an arrow key to move the card one place. The viewer's order is saved only in that browser's `localStorage` (key `host-monitor.hostOrder`) and never reaches the server. Hosts missing from a saved order are appended in default order, removed hosts are ignored, and unavailable or corrupt storage falls back to the default order. "重設順序" appears once a saved order differs from the default and restores it. The merge logic is `public/order.ts`, served as `/order.js`.

### Host detail tabs and list filters

The host detail view keeps its attention summary and resource metrics above the
tabs, so metrics remain visible when switching sections. The default tab order
is 工作階段 (agent sessions), disk capacity, checks and recent errors, recent
events, and services; sessions is selected first when no valid saved selection
exists. The stable `agents` id and `host-monitor.hostTabs.v1` localStorage key
retain existing saved orders and selections across the label change. The removed
`resources` tab is dropped from saved orders, and a saved resource selection
falls back to sessions. New sections are appended, removed sections are ignored,
and reset restores the default order. A section unavailable for a host is hidden
while its place in the saved order is retained. The merge and storage logic is
`public/tabs.ts`, served as `/tabs.js`.

The URL fragment selects the host on direct visits, reloads, and browser Back
and Forward. An empty or unknown fragment selects the default host. Run
`node scripts/test-tabs-browser.ts` after `npm run build` for fixture-backed
host navigation and tab acceptance at desktop and mobile widths. This uses
headless Chrome and the same external Playwright resolution as live acceptance.

Agent session rows have All, Working, and Waiting / idle filters. Services,
checks, recent events, disk capacity, and the fleet overview show category
filters only when the current data has more than one non-empty category. These
filters are client-side and reset to All on reload; no collector or API fields
are added for them.

### Beszel resource metrics

A host whose snapshot has `resources: external` delegates generic resource metrics to Beszel. When the server configuration has a `beszel` object, the server reads that host's resource metrics from the hub, read-only, and adds it to the host in `/api/fleet` as `beszel`. No second collector runs, and Beszel stays the source for resource history and resource alerts.

| Key | Meaning |
| --- | --- |
| `beszel.url` | Required. The hub's base URL, plain `http`/`https` on loopback or the tailnet (the same rule as `alerts.webhookUrl`), with no path, credentials, or query. |
| `beszel.emailEnv`, `beszel.passwordEnv` | Required. Names of environment variables that hold a hub user's email and password. Configuration never holds credentials. A missing value makes the host's Beszel state `unavailable`. |
| host `beszelName` | Optional. The Beszel system name; defaults to the host `name` (matched case-insensitively). |

After each successful collection of an external host the server authenticates with `POST /api/collections/users/auth-with-password`, looks up the system in `systems`, and reads the newest `1m` record of `system_stats`. CPU utilization is `stats.cpu`; `m`/`mu` give total and used memory in GiB, with available memory derived as total minus used under the hub's configured memory calculation. Optional `g[id].n`/`u` give GPU name and utilization. Missing or invalid fields remain unknown. Disk sizes are GiB: `d`/`du` give the root disk, and each `stats.efs` entry (Beszel's `EXTRA_FILESYSTEMS`, keyed by display name) gives one extra filesystem. The session token and the system id stay in memory; a rejected token is replaced once. Each request has a five-second timeout, and the hub is never contacted for hosts that collect their own resources.

`host.beszel` is `{status, lastSuccess, recordedAt, disks, cpuBusy?, memory?,
gpus?}`. Memory fields (`total`, `used`, `available`) and disk sizes are bytes;
GPU entries contain only `name` and `busy` (%).

Status is `ok`, `stale` when the newest record is over ten minutes old when the
fleet is served (it ages between hub reads), or `unavailable` when the hub
cannot be read, the system is unknown, credentials are missing, or no usable
record exists. A failed read retains the previous metrics and times in the API
with an unavailable status. The one exception is an agentless host that the hub
does not know, that has no `beszelName`, and that has not been read since the
server started: it has no `beszel` object, and the page says Beszel is not
configured.

Cards, pinned metrics, and disk rows display values only from an `ok` reading.
Otherwise they show no data and a reason (unconfigured, stale, unreadable, or
missing metric); retained values are never presented as current. Fresh detail
metrics show the Beszel record time and age. Agentless external hosts use the
same hub metrics without a second collector.

Hub trouble never changes the host's own `status` or creates attention items:
Beszel owns resource threshold alerts. Disk rows use the same layout as
self-collected hosts, with `/` for the root and each extra filesystem's display
name.

The adapter fields follow [Beszel's stats types](https://github.com/henrygd/beszel/blob/main/internal/entities/system/system.go)
and [memory calculation](https://github.com/henrygd/beszel/blob/main/agent/system.go).
Run `node scripts/accept-detail.ts <evidence-directory>` after `npm run build`
for fixture-backed desktop (1440 px) and phone (390 px) acceptance of metrics,
no-data/stale state, pinned layout, saved-order migration, tab reordering,
session rows, and scroll retention across two background refreshes. It uses an
isolated headless Chrome and the same external Playwright resolution as the other
acceptance scripts.

### Heartbeat health

The optional `heartbeat` object lets an external monitor notice that a job on the server host has stopped, by watching a file that the job rewrites on every run:

```json
{"heartbeat":{"file":"/var/lib/example-job/state.json","maxAgeSeconds":600,"during":{"start":"10:00","end":"20:00","timeZone":"Asia/Tokyo"}}}
```

`GET /healthz/heartbeat` returns HTTP 200 with `{"ok":true,"service":"heartbeat"}` when healthy, and HTTP 503 with `"ok":false` when the file is missing or its mtime is older than `maxAgeSeconds` (60 to 86400). The daily `during` window is required: start is inclusive, end is exclusive, and `timeZone` defaults to UTC. Outside it the endpoint is always healthy, so a failure still open when the window ends reads as recovered. Start the window at least `maxAgeSeconds` after the job's first run of the day.

The server reads only the file's metadata on each request. The response never contains the path, age, or content. Without `heartbeat` the route returns 404. It is independent of `/healthz`, host collection, and alerts.

### On-demand service logs

A locally collected Linux host may set `logUnits` to exact `{ "scope": "user" | "system", "name": "example.service" }` entries. Names must be unique even across scopes. SSH, macOS, and Android hosts cannot enable the log route. The browser shows **查看日誌** only beside a configured unit in a fresh, online snapshot. `GET /api/logs?host=<configured host>&unit=<configured name>` calls `journalctl` with fixed arguments for the most recent 120 lines, a five-second timeout, and a 256 KiB output cap. At most two tails run concurrently; excess requests receive 429. Unknown units are rejected before any command; an offline or stale host cannot serve a retained tail. The route accepts no browser command, path, line count, or scope selection.

The raw message text is held only for that response and the visible panel. It never enters `/api/fleet`, `/api/events`, the collector, history files, alerts, or error logs; the browser renders it as text. The server has no application login: the infrastructure owner must limit Tailnet access to the monitor port to everyone permitted to read these journal tails. Tailnet membership alone is not an authorization policy. Do not enable `logUnits` for a unit whose journal may reveal credentials or provider transcripts.

### Scheduling, history, and alerts

Each host runs its own collection loop. A host entry may set `refreshSeconds` (default: the server-wide `refreshSeconds`, which defaults to 20) and `timeoutSeconds` (default 30). The next collection for a host starts `refreshSeconds` after its previous attempt settles. An attempt that exceeds `timeoutSeconds` marks only that host offline, so a hung host never delays the others. A snapshot is stale once it is older than three refresh intervals of its host.

The server records attention transitions: a new attention item, a recovered item, a host whose collector has been unreachable for `alerts.offlineAfterSeconds`, and that host becoming reachable again. An item is identified by its kind and title. The first alert measures uninterrupted failure even when causes alternate. Once alerted, a changed service result (or substate when no result exists), container health/state, or probe failure family starts a fresh grace period. HTTP responses group by status class, separate from an unavailable endpoint. A sustained change sends attention without a recovery. A repeated family stays silent until recovery or another family, including across server restarts. Journal count and resource reading changes never start new incidents.

A new item is recorded and alerted only once it has stayed in attention for its grace window: `alerts.graceSeconds`, default 90, overridable per item with `alerts.graceOverrides`. An item that clears within the window leaves no event, and only an item that was recorded produces a recovery. 90 s covers the self-healing restarts seen in the fleet: a binary replacement that exits 75 and is restarted 5 s later, and a speech model that takes about 10 s to load before its probe answers again. A real outage still alerts on the first collection at least 90 s after it was first seen, so a host refreshed every 60 s alerts on its third failed collection, and one refreshed every 300 s on its second. The window is measured in time, not in collections, so it means the same on every host. `graceSeconds: 0` restores alerting on first sight. Without an `alerts` object, history uses the defaults.

A host entry that is reached over `ssh` may set `bestEffort: true` (a laptop that is often away). When a full collection of such a host fails, the server runs one cheap reachability probe: `ssh` with the same options and a five-second connect timeout, running only `true`. A reachable host is retried on its normal interval.

An unreachable host is only probed, never collected, on a backoff schedule: `backoffSeconds` (server-wide or per host; 1 to 8 values of 1 to 86400 seconds; default `[60,120,300,900]`, so 1, 2, 5, then every 15 minutes). The first successful probe clears the backoff and runs a full collection at once.

`/api/fleet` shows such a host as offline with `reachability: {lastSeen, nextCheck, checks}`, and the dashboard prints the last-seen and next-check times. A best-effort host never raises offline attention or an offline alert; required hosts keep the per-interval collection and `alerts.offlineAfterSeconds`. The backoff lives in memory, so a server restart begins with a full collection.

A host entry may set `agentless: true` (an `ssh` alias only; no `node`, `collector`, `config`, `adb`, or `logUnits`) for a macOS host where nothing may be installed. The server runs one fixed read-only command over ssh (`AGENTLESS_SCRIPT` in `src/agentless.ts`: `sysctl` for boot time, CPU count and model, and `uname -r`) and builds a `darwin` snapshot with `resources: external`, `agentless: true`, uptime, and no services. Output without its end marker or with implausible values fails the collection as a whole. The dashboard marks the host as ssh-only instead of showing an empty inventory as a failure. It combines with `bestEffort`.

Restart loops alert even when every single restart is quick. The collector reports each systemd service's `NRestarts` counter as `restarts`, and the server counts its increases, so restarts between two collections are not missed. A counter that goes down was reset by a manual restart. The first value seen for a service is a baseline, and so is the first value after a gap between successful collections longer than the window, because the time of those restarts is unknown.

Items without a counter (probes, containers, launchd jobs, and services from older collectors) count each time they newly enter attention.

When an item reaches `alerts.restartLoop.restarts` (default 3) within `windowSeconds` (default 600), it alerts at once as `restart loop · N restarts in 10 min` (services with a counter) or `flapping · N failures in 10 min` (other items). It recovers once it is healthy and a full window has passed without a restart, so a steady loop stays one incident instead of alerting and recovering on every restart. A sustained alert of an item that is looping waits the same way.

The first observation of a host without saved state is a silent baseline: its current items alert only after a family change or after they clear and come back, and they recover silently. The grace window and restart counters live in memory, so a server restart starts them over. State saved by 0.4.x lists baseline items as notified, so each of them sends one recovery after the upgrade.

The optional `stateDir` is an absolute path to a private directory that holds two files:

- `events.jsonl`: the append-only transition log. It is rotated to `events.1.jsonl` when it would exceed `historyMaxBytes` (default 1 MiB), so at most two files are kept. Each write re-reads the current file size, so a file removed or truncated outside the server is recreated; the server logs one fixed-string warning per failure streak.
- `alert-state.json`: the active items per host. A restart therefore neither re-announces items that were already notified nor misses items that changed meanwhile.

Without `stateDir`, the most recent 500 events are kept in memory only. A host seen for the first time without saved state becomes a silent baseline.

`GET /api/events?limit=<1-500>&host=<configured host>` returns the recent events, newest first. The dashboard shows the last 20 events for the selected host.

The optional `alerts` object sends transitions to a notification relay. The keys are:

| Key | Meaning |
| --- | --- |
| `webhookUrl` | Required. A plain `http`/`https` URL on loopback (`127.0.0.1`, `localhost`, `[::1]`) or the tailnet (`*.ts.net` or `100.64.0.0/10`). URLs with credentials or a query string are rejected. |
| `authEnv` | Optional. The name of an environment variable whose value is sent as `Authorization: Bearer <value>`. Configuration never holds a token. |
| `kinds` | Attention kinds that are notified. Default: `service`, `unit`, `container`, `probe`, `device`, `job`, `inode`. An explicit list replaces the defaults. In kind lists, quiet hours exceptions and grace overrides, `disk` covers both bytes and inodes. Use `inode` for inodes alone. Other kinds are recorded in history only. |
| `offlineAfterSeconds` | Default 300; `0` disables offline alerts. |
| host `offlineAfterSeconds` | Per host entry, not under `alerts`. Overrides the value above for that host, and is the only way an `adb` device raises an offline alert: it alerts once after this many seconds without a successful collection and sends a recovery when collection returns. Unset, an adb device never alerts offline. The count starts at the first failure after the server starts, so a restart delays the alert. |
| `quietHours` | `{"start":"23:00","end":"07:00","timeZone":"Asia/Taipei"}`. During quiet hours alerts are held and sent afterwards as one summary; an item that recovers meanwhile is dropped. Optional `exceptions` entries match a configured `kind` and, when supplied, exact `item` title; matching alerts and recoveries are sent immediately. Without `quietHours`, alerts are not held. |
| `graceSeconds` | Default 90, from 0 to 3600. How long a new attention item must last before it is recorded and alerted. It also applies to history-only kinds. |
| `graceOverrides` | A list of `{"host":"server","kind":"probe","title":"Agent Console speech","graceSeconds":180}`. Each entry sets the window of one item, matched by configured kind and exact title; `host` is optional and must name a configured host. Optional `during` limits the override to a daily window such as `{"start":"23:30","end":"00:15","timeZone":"UTC"}`. Start is inclusive, end exclusive, and the times must differ. The zone defaults to UTC. Scheduled rules that can match the same item must share a time zone and cannot overlap. Adjacent windows are allowed. The first match at collection time wins. Put unscheduled fallback rules last. Elapsed failure time carries across boundaries, so an ongoing outage can alert immediately at the end. Restart loops still alert immediately. |
| `restartLoop` | `{"restarts":3,"windowSeconds":600}` by default. `restarts` is 0 (disabled) or 2 to 100; `windowSeconds` is 60 to 86400. |

Delivery runs on its own bounded queue: 100 messages, 3 attempts with backoff, and a 5 s request timeout. Collection never waits for it.

Each alert is one JSON `POST` in the Apprise API shape used by a local notification relay. That relay is `http://127.0.0.1:8000/notify` on the server, the same endpoint dsh-notify uses, and it holds the chat service token server-side. For example:

```json
{"title":"[host-monitor] collector-a: service needs attention","body":"web.service — user · inactive · success","type":"failure","format":"text"}
```

The `type` values are:

- `failure`: an error-severity attention item, or an unreachable collector;
- `warning`: any other attention item;
- `success`: a recovery;
- `info`: the quiet-hours summary.

Every title starts with `[host-monitor]`.

Alert ownership follows fleet-infra decision 0002:

- Beszel alerts on resource thresholds (CPU, memory, disk bytes, temperature, GPU) and on agent host-down. Its failed-systemd alert stays disabled.
- host-monitor alerts on Linux inode pressure and service health: required units and launchd jobs, containers, and probes.
- Failed transient `systemd-run` user job scopes (`run-u<digits>.scope` and `run-p<digits>-i<digits>.scope`) are recorded in the event history, but they raise no attention and send no alert. Their recovery is likewise history-only; resource monitoring independently alerts on host memory pressure.
- The same applies to a user app scope (`app-<name>-<digits>.scope`) whose result is `resources`. A desktop starts each app in such a scope, and this result means that the app's process was gone before systemd could move it there, so the scope never started. An app scope with any other result, such as `oom-kill`, still alerts, and so does a service with the result `resources`.
- host-monitor also alerts on Android device attention (`device`: battery temperature, battery health, `/data`, battery protection), because Beszel cannot collect Android (fleet-infra decision 0003).

The host-monitor offline alert means that SSH or the collector is unreachable, which Beszel cannot see. Set `offlineAfterSeconds` to `0` to leave host-down entirely to Beszel.

Example server configuration:

```json
{"port":9105,"refreshSeconds":20,"stateDir":"/var/lib/host-monitor","historyMaxBytes":1048576,
 "alerts":{"webhookUrl":"http://127.0.0.1:8000/notify","offlineAfterSeconds":300,"quietHours":{"start":"23:00","end":"07:00","timeZone":"Asia/Taipei"}},
 "hosts":[{"name":"collector-a","ssh":"collector-a","node":"/usr/bin/node","collector":"/opt/host-monitor/current/src/collector.ts","config":"/etc/host-monitor/collector-a.json","refreshSeconds":30,"timeoutSeconds":20}]}
```

## Releases

A release is the immutable artifact from `scripts/build-artifact.ts`, identified by its artifact id: the SHA-256 content hash recorded as `artifact` in its `manifest.json`. To cut one, merge a change that sets `package.json` `version` and adds its release entry to the development log (`docs/devlog/`; this repository keeps no `CHANGELOG.md`), then push the matching tag from the merged commit on `main`:

```sh
git tag -s v<version> -m v<version> <merged-main-commit>
git push origin v<version>
```

The repository-owned dispatcher `.agents/scripts/release.sh` (invoked through `agent-run`) automates this flow and keeps tag creation explicit:

```sh
.agents/scripts/release.sh --dry-run [<merged-main-commit>]
.agents/scripts/release.sh --execute [<merged-main-commit>]
```

It requires exactly one mode. Both modes check that the commit is merged into `origin/main`, that `package.json` `version` is `MAJOR.MINOR.PATCH`, that the devlog has a release entry for it, that the tag exists neither locally nor on the remote, and that `scripts/package-release.sh` builds the assets from the commit (staged in a temporary directory that links the checkout's installed `node_modules`, so run `npm ci` first) with a consistent artifact id. `--dry-run` does not fetch, so its merged-commit and tag checks use the refs from the last fetch; `--execute` fetches first. `--dry-run` builds only in a temporary directory, prints the planned version, tag, commit, artifact id, and steps, and creates no tag, pushes nothing, and publishes nothing. `--execute` also requires a clean checkout of the release commit, runs `npm ci` and `npm run validate` before packaging, creates and verifies the signed tag, pushes it, waits for the `release` workflow, checks that the published `artifact-id` asset equals the locally built artifact id, and prints the release URL. It never runs without an explicit mode.

The `release` workflow runs `npm ci` and `npm run validate`, refuses a tag that differs from `v<package.json version>`, and publishes a GitHub release with these assets, produced by `scripts/package-release.sh OUTPUT TAG`:

- `host-monitor-<version>-<artifact-id>.tar.gz`: the artifact under one top-level directory of the same name.
- `verify-artifact.mts` and `install-release.sh`: the admission and install scripts matching that artifact.
- `artifact-id`: the artifact id on one line.
- `SHA256SUMS`: checksums of the four files above.

Archive timestamps come from the tagged commit, so rebuilding the same tag reproduces the same tarball bytes.

The workflow writes the release notes itself: the artifact id, the install steps, the `SHA256SUMS` contents, and a link to `docs/devlog/` at the tag, where the release entry describes the changes.

An infrastructure repository pins the release by both version and artifact id, and installs it with Node 24 or newer:

```sh
version=<version> artifact=<artifact-id>
gh release download "v$version" --repo sympoies/host-monitor --dir release
cd release
sha256sum --check --strict SHA256SUMS
test "$(cat artifact-id)" = "$artifact"
tar -xzf "host-monitor-$version-$artifact.tar.gz"
node verify-artifact.mts "host-monitor-$version-$artifact" "$artifact"
bash install-release.sh "$(command -v node)" "host-monitor-$version-$artifact" "$artifact" "$HOME"
```

`install-release.sh` verifies the artifact again, installs it to `<prefix>/.local/share/host-monitor/releases/<artifact-id>`, and prints that path; it is idempotent and refuses a drifted installed copy. The infrastructure repository then points its `current` link and service at that path and keeps the previous release for rollback.

### Installer preflight, refusals, and rollback

The collector is its own preflight: `install-release.sh` does not touch `current`, so an installer can run the new release from the printed path, on the target host, with the host configuration it is about to install:

```sh
node <printed-path>/src/collector.ts --config <new-host-config.json>
```

The run succeeded only if it exits 0 and prints one JSON snapshot with `schemaVersion` 1 and `host` equal to the configured `name`. Entries in `collectionIssues` mean that a part was unavailable; they are not a refusal. Switch `current` and the host configuration only after this run succeeds. Do not compare hostnames in the installer: the matching rule belongs to the collector.

A refusal exits 1, prints nothing on stdout, and writes one JSON refusal line to stderr:

```json
{"code":"collection-failed","reason":"host-identity-mismatch"}
```

Node 24.0 to 24.2 can also print a type-stripping `ExperimentalWarning` on stderr when running a `.ts` entry point, so stderr is not guaranteed to contain only that JSON line.

| `reason` | Meaning |
| --- | --- |
| `host-identity-mismatch` | The hostname does not match `identity`, or `name` without one. The infrastructure owner corrects the declaration; do not weaken the check or rename the host to pass it. |
| `invalid-journal-config` | The `journal` value is invalid. |
| `configuration-or-runtime-unavailable` | Any other failure, such as an invalid `jobs` value. |

Capture stderr and look for the one stderr line that parses as a JSON object with `code` equal to `"collection-failed"` and a `reason` from the table, then report that `reason`. An installer that finds no such line reports only the exit code and an unstructured refusal, and still does not switch `current`. Never print or store raw stderr: a missing or malformed configuration file fails before the structured handler, and Node then prints local paths and can quote the configuration text.

Before an upgrade, also run the installed release through `current` and record whether it succeeded. Without that baseline, a later failure cannot be attributed to the upgrade.

Restoring the `current` link is not recovery. After a rollback, run the restored release through `current` with the restored host configuration and apply the same success test. If it fails, report that the link was restored but collection was not, with the `reason`. An identity mismatch usually survives a rollback, because every release that has the check refuses the same declaration.

### Read-only Merlin router probe

A router entry is `{name, ssh, router: true, sshConfig: "/absolute/dedicated.conf"}`
with no collector paths, adb, agentless macOS flag, best-effort backoff, or log
units. The dedicated SSH configuration must bind only the monitoring identity
and the verified host key. Collection executes only `host-monitor-router-v1`;
infra owns its Dropbear forced-command wrapper and persistent key installation.
Nothing is installed by this application.

The bounded v1 response is a start marker, one `key=value` line for each field
in `src/router.ts`, and an end marker. Duplicate/extra fields and incomplete
responses fail collection. `snapshot.router` reports WAN, boot time and schedule
classification, installed and router-advertised firmware, current connmon loss
and latency, radio state, client counts, recent watchdog count and AdGuard health.
AdGuard fields cover process, owned port-53 listener, normal DNS resolution,
known-ad-domain blocking, aggregate query-log bytes and installed version. Raw logs,
client identities, targets, keys and nvram dumps never enter snapshots. The
combined reboot mask/time is Sunday-first; boot comparison uses the remote UTC
offset and 5 min tolerance, and requires synchronized time. Noncurrent or
unavailable readings produce unknown attention rather than healthy values.

`probe` attention follows the existing transition/quiet-hours/relay path.
Firmware compares numeric version components and requires the router update
flag; newer releases produce severity `notice`. Firmware and AdGuard update
notices are information by default: they appear in the snapshot's `notices`
list and the dashboard's checks, never in `attention`, so they raise no card and
no alert. A router entry that sets `updateNotices: "attention"` (default
`"info"`; only router entries accept the key) puts them in `attention` instead,
delivered as `info`. Such notices are excluded from the silent initial baseline, still respect grace/quiet hours, and
include the available version in their identity so a later release creates a new
notice. AdGuard process/listener/DNS errors also notify after grace on first
activation; other initial attention retains baseline semantics.

The router checker is the advertised-version source, not proof an upgrade is
safe. Operators cross-check the official model-specific Merlin release directory
and changelog, then schedule updates with the maintainer. Flashing is never
automated. A router without Beszel needs its own `offlineAfterSeconds` in server
configuration.

Run `node --test test/router.test.ts` for protocol, configuration and notice
regressions; installed-data UI acceptance remains with the deployment owner.

AdGuard stable releases come from the fixed official GitHub latest-release API,
with no credentials, no redirects, a 5 s deadline, 64 KiB response limit and a
6 h success/failure cache. An unavailable release check produces unknown warning
attention without failing router collection. A newer version is a notice (see `updateNotices` above);
updating binaries/configuration is never automated. Query-log sizes use metadata,
not contents; a readable data directory without matching files reports zero.
At 1 GiB the aggregate size warns so operators can inspect retention/capacity.
The deployment wrapper bounds each fixed DNS lookup and exports only booleans.

### Scheduled-job metadata

A collector may configure `jobs: {statusDir, entries}`. `statusDir` is an absolute
internal-disk directory containing `host-jobs.status.v1` snapshots; each of at
most 128 entries has `id`, `label`, `registryRevision`, `sourceRevision`,
`runtimeRevision`, `entrypointRevision`, `deadlineSeconds`,
`lastSuccessSlaSeconds` and `staleAfterSeconds`. Generate these expectations from
the same authoritative deployment receipt that the scheduler uses; do not keep
a second editable schedule registry. Labels are base systemd service/timer names
on Linux, or exact LaunchAgent labels on macOS. No endpoints, credentials,
commands or business payloads belong in this declaration.

Collection reads only configured regular non-symlink files (16 KiB each), with
a two-second whole-inventory collection deadline and at most 128 jobs. One
fixed Node helper owns filesystem reads; expiry kills it, closes its pipes and
cancels native metadata commands. An unreaped helper prevents another launch. It never scans a
volume, bootstraps uv, runs an entrypoint or calls a job's external dependencies.
Removable and protected paths are rejected, including canonical symlink targets;
the directory must share the internal home or system filesystem. The existing
native inventory checks for the label; Linux also reads only the matching
timer's load/enabled/active fields. Missing or disabled native triggers,
revision drift, stale/unreadable snapshots and missing last-success data cannot
be healthy. Inactive successful oneshots remain normal. A status directory or
record that does not exist yet is `unknown` with `snapshot_missing`; permission,
I/O, path, filesystem, size and JSON failures are `unknown` with
`snapshot_unreadable`.

Snapshots expose an allowlisted `jobs` inventory: current outcome/reason,
revisions, last success/failure, next due (unknown when absent), retry count and
budget, pending-delivery count and snapshot age. Running past deadline,
last-success SLA violations and `timeout_uncertain` raise attention; unknown
is warning attention. The checks panel shows these job fields alongside probes.
An offline collector retains last-known data and remains offline; it does not
turn each job into a new business failure.

`job` is an alertable kind by default. Job attention uses a stable opaque job ID, with reason and revisions retained
as transition metadata. A changed reason/revision raises a new attention
transition after the grace window while repeated unchanged samples stay silent;
an unhealthy reason change never reports a false recovery. Jobs already unhealthy
on first activation alert after the existing grace window, including uncertain
cleanup; they do not become a silent baseline. Existing bounded asynchronous
relay delivery, quiet hours, state persistence and recovery semantics apply.
Infrastructure owners must release and pin this application contract before
activating job configuration. Browser and native scheduler acceptance remain
separate from deterministic source fixtures.
