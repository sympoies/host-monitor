## 2026-12-27 - Devlog entries are pending fragments
<!-- devlog-id: 2026-12-27-issue-94-pending-fragments -->

### Result

- Each pull request adds its devlog entry as its own file under
  `docs/devlog/pending/`. A scheduled job folds entries from earlier days into
  the month files, and CI refuses a pull request that edits a month file.
- The check and the fold run only while the repository variable
  `AGENT_RUNTIME_DEVLOG_FRAGMENTS` is `1`.

### Why / context

- Parallel pull requests inserted entries at the same place in one month file,
  so each merge forced the others to a new head, a new validation, and a new
  review.
- The fold uses the reusable workflow of agent-runtime-kit with the workflow
  token, so it needs no app key. A commit made with that token starts no CI
  run.
- The release script finds a version entry that is still pending, so a release
  does not wait for the fold.
- The September and October 2026 months got structural repairs only, because
  `devlog check` and the fold stop on structural problems.

### Evidence

- In a scratch clone, two branches with an entry each merged in both orders
  without a conflict. The pinned check accepted both and refused a month edit
  with `month-file-changed`.
- The pinned fold tool moved both entries into the month file, and no line was
  lost.
- `npm ci` and `npm run validate` pass.

### Links

- <https://github.com/sympoies/host-monitor/issues/94>
