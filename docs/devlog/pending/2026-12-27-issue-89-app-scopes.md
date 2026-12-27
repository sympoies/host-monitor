## 2026-12-27 - App scopes that never started stay out of attention
<!-- devlog-id: 2026-12-27-issue-89-app-scopes -->

### Result

- A failed user scope named `app-<name>-<digits>.scope` with the result
  `resources` no longer puts its host in "needs attention" and sends no alert.
  It is recorded in the event history, and so is its recovery.
- App scopes with another result, such as `oom-kill`, and services with the
  result `resources` alert as before.
- Failed `systemd-run` job scopes are recorded in the event history again.
- Each entry of `failedUnits` in a snapshot has a `result`.

### Why / context

- A desktop starts each app in its own transient scope. When a short-lived
  process, such as a browser in a test, exits before systemd moves it, systemd
  marks the scope as failed, and it stays failed until `reset-failed`.
- 0.11.2 left job scopes out of the collector's attention list. The server
  wrote history only from that list, so job scopes also disappeared from
  history, although the documentation said that they stay there. The server now
  adds both kinds of scope to the history from `failedUnits`.
- Upgrade the collector and the server together. The collector sends the
  result and leaves these scopes out of attention; the server writes the
  history.

### Evidence

- Killing a process while the user manager was starting its scope gave
  `ActiveState=failed` and `Result=resources` in `systemctl show`.
- The model and server tests failed before the change. `npm ci` and
  `npm run validate` pass.

### Links

- <https://github.com/sympoies/host-monitor/issues/89>
- [Scheduling, history, and alerts](https://github.com/sympoies/host-monitor/blob/main/DEVELOPMENT.md#scheduling-history-and-alerts)
