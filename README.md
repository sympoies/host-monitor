# Host Monitor

A central, read-only web dashboard for installed system/user services on Linux (systemd) and macOS (launchd), container state, functional probes, recent error counts, local running agent sessions, Linux host resources, and the battery, thermal, and storage state of Android devices attached to the server over USB adb. An explicitly configured local Linux service can show a bounded journal tail on demand. Generic resource metrics and their history for the fleet come from Beszel (fleet-infra decision 0002); for hosts with delegated resources the dashboard reads the current CPU, available memory, disk, and optional GPU metrics from the configured hub, with explicit no-data states when unavailable or stale.

![Host Monitor dashboard (English) showing four fictional hosts: one with a failed service, a stopped required container, a failing probe, and memory and disk pressure; two healthy hosts; and one offline host with stale data.](docs/images/dashboard.png)

Each host owns its collector configuration through its infrastructure repository. The portable collector emits a versioned JSON snapshot over an existing SSH connection; the server schedules collection and serves the UI on loopback. Tailnet exposure belongs to infrastructure. There are no third-party runtime dependencies, browser shell actions, journal messages in snapshots, environment dumps, or provider transcripts. Anyone allowed to open the monitor through the Tailnet can also open configured journal tails; infrastructure must scope that access accordingly.

The dashboard is available in English and Traditional Chinese: it follows the browser language, and a switch in the header overrides it. It retains accurate offline/stale state, shows installed inactive services, treats successful dormant oneshots as idle, and flags failed units, stopped required services, missing required containers, failed probes, and disk, inode, and memory pressure. Linux disk rows show inode usage when available, including on a separately mounted `/tmp`. The default webhook kinds include inode pressure and exclude disk byte usage. Running containers without a health check are labeled unverified instead of healthy.

Each host is collected on its own schedule and timeout. Attention transitions are kept in a bounded on-disk log and can be sent, once per transition, to the fleet notification relay. An item must last a short grace window (90 s by default) before it alerts, so a self-healing restart stays quiet, while a sustained failure or a restart loop still alerts. Journal counts are grouped by unit and priority, and macOS log counts by required launchd job; their private message contents never leave the collector.

## Known-noisy journal units

A unit that logs errors by design should not hold a host in "needs attention". In the host configuration, raise the count a unit must reach within the window, and list units that never need attention (optionally only for a matching message):

```json
{"journal":{"threshold":5,"windowMinutes":60,"benign":[{"unit":"networkd-dispatcher.service","messageGlob":"Interface \"veth*\" not found."},{"unit":"ssh.service","messageGlob":"*no more sessions*"}]}}
```

Matching errors are not reported as attention or alerts; matched and below-threshold counts stay visible as information. Router update-available notices are also information unless the router's server entry sets `"updateNotices": "attention"`. See [DEVELOPMENT.md](DEVELOPMENT.md#host-configuration-and-collectors) for the defaults.

## Processes a device does not need

An Android device must run the Termux `sshd` by default. If nothing reaches the device over SSH, waive it in the device's server entry:

```json
{"name":"phone-a","adb":{"serial":"EXAMPLE123"},"required":{"ignore":["sshd"]}}
```

The dashboard then shows the process as not required on this host instead of an error. See [DEVELOPMENT.md](DEVELOPMENT.md#android-devices).

## Scheduled maintenance

Each host alerts once per sustained failure family. For example, HTTP 502 and 503 share an incident, while loss of connectivity starts a new grace period. Recovery clears the incident.

To allow a longer warm-up during a daily backup, add an entry to `alerts.graceOverrides` on the server. Other probes keep their usual grace period.

```json
{"host":"server","kind":"probe","title":"web API","graceSeconds":600,"during":{"start":"03:30","end":"04:00","timeZone":"UTC"}}
```

## Quiet hours

Alerts are immediate by default. To hold alerts during a window, set `alerts.quietHours` in the server configuration:

```json
{"start":"23:00","end":"07:00","timeZone":"UTC","exceptions":[{"kind":"service","item":"web.service"},{"kind":"probe"}]}
```

Each exception matches the alert kind exactly; `item`, when present, must exactly match the alert item title. Omitting `item` matches all items of that kind. Matching alerts and their recoveries are sent immediately; other alerts are held for the existing summary after the window. The exceptions list is optional.

## Documentation

| Read | For |
| --- | --- |
| [DEVELOPMENT.md](DEVELOPMENT.md) | Host and server configuration, collector and API contracts, alerts, acceptance, and the [release contract](DEVELOPMENT.md#releases) |
| [AGENTS.md](AGENTS.md) | Ownership boundaries and rules for agents editing this repository |
| [docs/devlog/README.md](docs/devlog/README.md) | Development history and release entries (there is no `CHANGELOG.md`) |

## Run and validate

Use Node 24 or newer. The code is TypeScript that Node runs directly; run `npm ci` once for the pinned type-checking dev dependencies, then `npm run validate`. Configure each host and the central server as described in [DEVELOPMENT.md](DEVELOPMENT.md). Infrastructure owns host identities, required services, loopback probes, installation, restart, rollback, and tailnet routing. A new host is a configuration entry, not another copy of the web application.

The app currently runs as a native user service with an immutable installed artifact. It does not build inside a host Compose stack. Preserve the last installed release for rollback, and verify both host snapshots and rendered browser behavior before declaring deployment complete.

Read-only ASUSWRT-Merlin router probes use a dedicated restricted SSH identity;
see [the protocol and deployment contract](DEVELOPMENT.md#read-only-merlin-router-probe).

Scheduled jobs can report bounded local outcome snapshots independently of service running state, including deadline, last-success SLA, freshness, revision drift and cleanup uncertainty. See [scheduled-job metadata](DEVELOPMENT.md#scheduled-job-metadata) for the collector contract.
