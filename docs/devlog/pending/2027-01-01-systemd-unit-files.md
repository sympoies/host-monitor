## 2027-01-01 - Cache systemd service unit files
<!-- devlog-id: 2027-01-01-systemd-unit-files -->

### Result

- Both scopes reuse the service file list for ten minutes and check newly
  loaded names immediately. Failed reads preserve available services and report
  a collection issue.

### Why / context

- Repeated full unit file reads accounted for most of the remaining PID 1 cost
  after caching service details.

### Evidence

- Fake systemd tests exercise the interval, transient units, discovery and
  recovery after failed reads.

### Links

- <https://github.com/sympoies/host-monitor/issues/78>

### Follow-ups

- Repeat the 300-second PID 1 measurement after installation.
