## 2026-12-27 - CI runs the fixture-backed browser scripts
<!-- devlog-id: 2026-12-27-issue-87-browser-scripts -->

### Result

- `scripts/test-tabs-browser.ts` passes again. It now asserts which named
  checks each filter of the checks panel shows, instead of a bare count.
- CI runs the four fixture-backed browser scripts in headless Chrome, one job
  per script.

### Why / context

- The panel was correct. Since 0.12.0 a journal count is attention only when
  the collector raised a journal card. The fixture has no such card, so its
  journal row is information; the script still expected attention.
- Nothing ran the script automatically, so it stayed broken unnoticed. The
  scripts use synthetic data on loopback and need no installed host, so CI can
  run them.
- Playwright stays outside the project dependencies: the CI job installs a
  pinned version outside the checkout. `npm run validate` stays free of a
  browser. `accept-browser.ts` needs a running server and stays manual.

### Evidence

- The script failed on `main` with `1 !== 2` at the attention filter, and
  passes after the change, including its regression cases.
- `npm ci` and `npm run validate` pass.

### Links

- <https://github.com/sympoies/host-monitor/issues/87>
- [Host detail tabs and list filters](../../DEVELOPMENT.md#host-detail-tabs-and-list-filters)
