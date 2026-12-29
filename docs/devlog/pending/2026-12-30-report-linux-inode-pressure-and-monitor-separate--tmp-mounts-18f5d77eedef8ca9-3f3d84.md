## 2026-12-30 - Report Linux inode pressure and monitor separate /tmp mounts
<!-- devlog-id: 2026-12-30-report-linux-inode-pressure-and-monitor-separate--tmp-mounts-18f5d77eedef8ca9-3f3d84 -->

### Result

- Linux disk attention now checks inode use alongside bytes, including on tmpfs
  mounted at /tmp.

### Why / context

- A filesystem can run out of inodes while most of its byte capacity remains
  free.

### Evidence

- The model fixture produced no attention before the fix and one error
  afterward at 100% inode use and 4% byte use. All 24 model tests passed.

### Links

- [Issue #104](https://github.com/sympoies/host-monitor/issues/104)
