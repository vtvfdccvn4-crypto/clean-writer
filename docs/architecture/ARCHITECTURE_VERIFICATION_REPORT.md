# ClearWriter: Architecture Verification Report (Phase 3)

Baseline: origin/main at c71e537, read-only clone at /home/user/clean-writer. No application code, configuration, or dependency was changed. Git status is clean (node_modules is gitignored). No commits were made.

Evidence: scripts and result files are in /mnt/project-files/audit/experiments/ (experiments.cjs, experiments2.cjs, experiments3.cjs, experiments4.cjs, lazy-load.cjs, cancel-cost.cjs, results-round1.json, results-round2.json). Every claim below is either tied to a file and line, or to an experiment, or is marked Unverified.

## 1. Executive summary

- The core data path is sound in the common case. Section reads and writes are serialised per path, and the document bundle (.cwdoc) round trip keeps Markdown, images, and settings.
- Four verified defects affect data or user-visible behaviour:
  1. **Settings lost update.** A settings flag written during a rename, delete, or service-level rename is overwritten when the operation's settings snapshot is written back. Reproduced deterministically.
  2. **Stale version record after rename.** After a rename, the old path keeps its version record, so a later create on the old name fails and leaves a 0-byte file. A write without an intervening read then reports a conflict.
  3. **In-place save is incomplete.** Only text section writes trigger the 1.5 s auto-save. Image upload, rename, and delete persist only on an explicit flush.
  4. **Lazy-load failure is sticky.** If the writing-tools chunk fails to load, the first click shows a notice and every later click is silent until the page reloads.
- Two sanitizer findings are safe but need attention: class names and inline style attributes pass through, so a fixed-position image can cover the page in the live preview (runtime effect Unverified).
- The paginated preview is not as slow as the earlier audit suggested. The warm-frame reuse already exists, so one of the 2026-10-15 structure-review claims is stale.
- The budget estimator computes a number that nothing enforces.
- Test quality is uneven. About 22 tests in three files assert on source text rather than behaviour. The browser smoke suite passes (41/41) on main.
- **Deploy gate (resolved):** the workflow is the source of truth. It runs `npm run test:browser-smoke` in the verify job (.github/workflows/deploy.yml:42), and deploy needs verify (:45). The project-memory note saying smoke is excluded is stale; the coordinator is correcting it.

## 2. Verification results for the outstanding questions

### 2.1 In-place save coverage (.cwdoc)
- Source: src/platform/CwdocFileWorkspace.ts. `serializedWrite` override schedules a save (:36-38). `scheduleSave` uses 1500 ms (:52-59). `flush` (:41-50).
- Experiment (fake file handle, 2.2 s observation window):
  - Control text write: 1 automatic write.
  - Image upload, rename, delete: 0 automatic writes. Each persisted only after `flush()`.
- Consequence: a hard tab close before a flush can lose those three operation types. Flush-on-hide (src/ui/document-in-place.ts:23-33, visibilitychange) covers normal hiding; it does not cover a crash.
- Status: **Confirmed defect (behavioural gap).** Real-browser behaviour Unverified.

### 2.2 Stale version record after rename
- Source: src/platform/AbstractWorkspaceSession.ts. `renameSection` (:156-196) does not call `forgetVersions`. `deleteSection` does (:270).
- Experiment (in-memory session):
  - Create a.md, read it (records version), rename a.md to b.md, create a.md again: `success: false`, file left at 0 bytes.
  - An immediate `writeSectionChecked` on a.md without a read returns a conflict.
  - Reading after a create heals the record, which is why the first attempt of this experiment looked clean. The no-read variant is the valid one.
- Consequence: a user who renames a file and then creates a file with the old name can get an empty file and an unexplained conflict.
- Status: **Confirmed defect.**

### 2.3 Settings lost update
- Source: src/platform/mutation-coordinator.ts `runCoordinatedMutation` (:20-58) reads settings once and writes back a clone of that original snapshot. src/platform/InMemoryWorkspace.ts `writeSettingsSnapshot` (:94-96) is not serialised; `mutateSettings` (:98-103) is serialised. OPFSWorkspace (:47-52) and LocalDirectoryWorkspace (:49-58) serialise each settings write, but the read-modify-write sequence spans several awaits.
- Experiment: a forced interleave (wrapping `getSettings` so a concurrent `set-path-flag` lands inside the filesystem window). The flag was lost for `renameSection`, `deleteSection`, and `ProjectService.renameSection`.
- The timed sweep (setTimeout delays 0 to 13 ms) never overlapped, because the in-memory operations finish within one macrotask. The sweep result is therefore not evidence; the forced interleave is.
- Consequence: a page-break flag or similar setting toggled during a rename or delete can disappear. Not a document-content loss.
- Status: **Confirmed defect, reproduced deterministically in memory. Frequency in the browser Unverified.**

### 2.4 Lazy-loaded writing tools
- Source: src/boot/app.ts. `writingToolsReady` (:166-170) memoises the import promise. The click interceptor (:173-213) returns early when `writingToolsReady` is set (:204).
- Experiment (Playwright, route-abort on the chunk installed after `__CLEAR_WRITER_READY__`):
  - First click shows "Project tools are temporarily unavailable."
  - Later clicks show nothing.
  - Restoring the network does not recover; a reload is needed.
- Note: an earlier attempt installed the route before boot and broke boot itself. That was an experiment error and is not a product finding.
- Status: **Confirmed defect (silent failure after the first notice).**

### 2.5 Sanitizer and compiled output
- Source: src/compiler/index.ts. documentSchema (:13-32) allows className on all elements (:17-19) and style on img (:27). Pipeline: rehypeRaw (:50), rehypeSanitize (:51), post-sanitize plugins (:52-59).
- Experiment: 22 hostile payloads.
  - Stripped or neutralised: script, img onerror, javascript: links and image sources, iframe, form action, object data, svg onload, meta refresh, base, link stylesheet, data: URL links, mXSS math payload.
  - Passed through: class names (including `pagedjs_page`, `drawer`, `app-shell`) and inline style on img, including `position:fixed` covering the viewport.
- Status: **No script execution path found. Overlay risk in the live preview: Unverified at runtime.** Class names from user Markdown can collide with app class names.

### 2.6 Budget estimator
- Source: src/pdf-preview/PdfPreviewPaginationBudget.ts. Constants PRINT_STALL_MS = 60_000, PRINT_STALL_WITH_IMAGES_MS = 120_000, PRINT_CEILING_MS = 45 min.
- Experiment: estimates of 1275 for a 1.56 M-character corpus and 1810 for a 2.2 M-character corpus. The earlier phase-0 typing corpus printed 467.
- The estimate is returned but no branch uses it to decide anything (grep: no limit check). The constants are the operative limits.
- Status: **Confirmed: estimate is informational only.** Whether the estimate tracks real page counts Unverified.

### 2.7 Pagination cancellation and warm frame cost
- Source: src/pdf-preview/IsolatedPaginationHost.ts. `prewarm` (:57), `ensureWarmFrame` (:83-96), `invalidateFrame` (:98). Frame is unsandboxed and same-origin (createFrame :238-249). The request watchdog runs at :288-343.
- Experiment (Playwright):
  - Cancel latency: 13 to 26 ms.
  - Next job after cancel: 437 ms at 160 sections, 2092 ms at 600 sections.
  - Warm-frame job: 392 ms at 160 sections, 2239 to 2829 ms at 600 sections.
  - Typing burst at 600 sections: about 430 ms of work wasted per superseded job; final artifact at 4218 ms.
- Status: **Measured. No boot penalty visible at 160 or 600 sections.** App-level frequency of paginated refresh during typing: Unverified.

### 2.8 Folder round trip through .cwdoc
- Experiment: an empty folder is not in the bundle (folders have no file). After reopen the folder is gone but its `order` entry remains.
- Status: **Confirmed data-shape defect (ghost order entry).**

### 2.9 Deploy gate content
- See section 1. The workflow is authoritative and the memory note is stale (coordinator correcting it). Status: **Resolved.**

### 2.10 Structure review claims (2026-10-15) re-checked
- "Pagination host creates a fresh iframe per job": **stale.** Warm frame reuse exists (IsolatedPaginationHost.ts:83-96).
- "141 identical lines between LocalDirectoryWorkspace and OPFSWorkspace": **not reproduced.**
- `isFlagEnabled` and `reservePdfPreviewTocPageNumbers` have no callers: **confirmed dead code.**

## 3. Previously omitted or weakly covered components

- src/state.ts: `current` is memoised (cachedCurrent, :48-58). Global singletons include the state object, the module-level projectSession, and the ProjectService singleton (`projectServiceFor(state)`, ProjectService.ts:376).
- src/services/ProjectSessionStore.ts: `activate` (:81-104), `updateSettings` saves before applying (:106-109), `close` does not flush (:192-197). The close path is the reason for finding 2.1's loss window.
- src/ui/PreviewCoordinator.ts: `beginRevision` (:74-79) aborts pending pagination; `schedulePaginatedRefresh` coalesces through requestAnimationFrame (:115-121).
- src/ui/PaginatedPreviewRenderer.ts: `forceRenderIsolated` at :105 and :143, used by editor-manager.ts (:112-164).
- src/backup/document-bundle.ts: write order is settings last; parse checks size, version, schema, and SHA-256 per file (:115-165).

## 4. Weaknesses and their consequences

| # | Weakness | Consequence | Severity (my view) |
|---|---|---|---|
| W1 | Settings read-modify-write not atomic across awaits | Lost setting flags on rename/delete | Medium |
| W2 | renameSection does not forget version record | Empty file and false conflict | Medium |
| W3 | Only text writes schedule auto-save | Unsaved changes on crash for non-text ops | Medium |
| W4 | Lazy-load promise memoises failure | Silent dead buttons until reload | Medium |
| W5 | Folders not in bundle; order keeps ghost entries | Empty folder lost on save/open | Low |
| W6 | Budget estimate not enforced | Misleading number if anyone reads it as a limit | Low |
| W7 | Class and style from user Markdown pass sanitizer | Possible UI overlay in preview | Low to medium (runtime Unverified) |
| W8 | tsconfig includes only src; 62 TS test files untypechecked | Test type errors invisible | Low |
| W9 | Dead functions (isFlagEnabled, reservePdfPreviewTocPageNumbers) | Clutter | Low |

## 5. Confirmed working contracts

- Section writes are serialised per path (AbstractWorkspaceSession.ts:70-77).
- Known-version conflict detection works for ordinary write-after-read sequences (:115-134).
- Trash restore and the .cwdoc content round trip work and are covered by behavioural tests.
- Hostile Markdown cannot run script in the preview (22 payloads).
- Pagination cancel discards the frame and the next job renders clean content (cancel-cost and lifecycle smoke fixtures).
- Full unit suite: npm test 417/417. Browser smoke suite: 41/41 on main, including the first-block navigation fixture.

## 6. Test gaps

- Settings race and version-after-rename have no regression test.
- In-place non-text operations have no auto-save test.
- Lazy-load failure recovery has no test (lazy-loading.test.cjs is source-only).
- pdf-preview.test.cjs (11 tests) and lazy-loading.test.cjs (6 tests) assert on source text. preview-lifecycle.test.cjs and pagination-scale.test.cjs are also source-based. Those tests confirm that strings exist, not that behaviour is correct.
- Behavioural tests exist for trash, document-bundle, cwdoc-file-workspace, workspace-write-safety, mutation-coordinator, and project-settings.
- OPFS and directory adapters are not exercised under concurrency in a real browser.

## 7. Unverified findings

- Real-browser save and open dialogs for .cwdoc (never exercised before go-live, per project memory).
- Frequency of settings races in the browser.
- Visual overlay from fixed-position images in the live preview.
- Whether a stale commit can come from a settings-triggered refresh (hypothesis only).
- App-level frequency of per-edit paginated refresh.
- Not fully read: DraftStore and DraftWriter, the compile worker protocol, repository, project-opening, project-flow-modal, project-backup-actions.

## 8. Recommended priorities (for decision, not implementation)

1. Project memory: the note that browser smoke is excluded from the deploy gate is stale (coordinator is correcting it).
2. Fix the settings lost update (W1). It is deterministic and can silently drop settings.
3. Clear the version record on rename (W2). Small, well-bounded.
4. Make the lazy-load promise retry after failure (W4).
5. Schedule auto-save for every mutation, or flush before close (W3).
6. Add behavioural regression tests for items 2 to 5 before changing code.
7. Replace the source-text tests with behavioural ones, and extend tsconfig to test/.
8. Decide whether the budget estimator should drive anything, or be removed (W6).

Nothing in this report has been implemented. Each item needs your go-ahead.
