# Decisions

This file is append-only: add new entries at the end, and replace a decision with a new entry instead of editing an old one.

## 2026-12-02, [Product] Changes refused by the antivirus are skipped with an alert

- Decision: when the Twake Workplace answers `451 antivirus_blocked` to a download or a deletion, Desktop skips the change instead of retrying it, keeps synchronizing the other changes, and shows a user alert naming the refused action and the scan status, with the virus name for an infected file.
- Decided by: [cozy-labs/cozy-desktop#2506](https://github.com/cozy-labs/cozy-desktop/issues/2506), plan approved by Erwan Guyader in an agent session on 2026-12-02.
- Why: the refusal comes from the antivirus configuration of the instance and does not change by retrying; the next remote revision of the file, with a new scan status or content, clears the skip.
- Scope: `core/remote/errors.js` (`AntivirusBlocked`), `core/sync` (`handleSyncError`), user alerts of the tray window.

## 2026-12-02, [Architecture] Desktop does not check the antivirus status of the files it already has

- Decision: Desktop does not query the stack (e.g. with `HEAD /files/download/:id`) when the antivirus status of a file changes without new content; it relies on the changes feeds, where the stack replaces an infected file by a deletion when Desktop may have downloaded it during the scan.
- Decided by: plan approved by Erwan Guyader in an agent session on 2026-12-02, after reading [linagora/cozy-stack#5353](https://github.com/linagora/cozy-stack/pull/5353).
- Why: the stack already decides which files Desktop may keep; a copy downloaded before an `error` verdict stays on the computer, a limit accepted on the stack side.
- Scope: remote watcher and sync of files with an `antivirus_scan` status.

## 2026-12-02, [Tech] Skipped changes are not reported to Sentry

- Decision: `Sync.skipChange` logs a warning without reporting to Sentry; a skip caused by a bug is reported by the code that detects the bug.
- Decided by: Erwan Guyader, in an agent session on 2026-12-02.
- Why: most skips are expected (user choice, skipped prerequisite, content changed on disk, antivirus refusal), and the skips caused by a bug (`MissingParent`, `MissingDocument`) were already reported where they are detected.
- Scope: `core/sync` (`skipChange`).
