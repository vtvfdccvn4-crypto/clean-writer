# DEEP_ARCHITECTURE_AUDIT: clean-writer

**Baseline:** `origin/main` at `c71e537` (PR #20, 30 Oct 2026). A local clone was read at that commit.
**Mode:** read-only. No source, test, or config file was modified. No commits, branches, or implementation.
**Method:** each file named below was read in full with line numbers. Callers and dependents were found by grep and import counts. Claims marked **Verified (code)** rest on reading the code. Claims marked **Unverified (runtime)** need a browser run, a measurement, or a test that does not exist yet.

---

## 0. Summary

**Top findings, ranked by risk to user data or the product:**

1. **In-place `.cwdoc` saves miss some changes (High, Verified (code)).** `CwdocFileWorkspace` schedules a save only from `serializedWrite`. Image uploads (`AbstractWorkspaceSession.writeImage`) and any settings write that goes through `writeSettingsSnapshot` (rename, move, delete, trash restore) never schedule one. Those changes reach the file only when `flush()` runs on hide or on a document switch. `projectSession.close()` does not flush.
2. **Renames and moves leave stale version records (Medium, Verified (code) / Unverified (runtime)).** `renameSection` and `moveSection` do not clear `knownVersions`. Creating a new file at an old path can then fail the conflict check and leave an empty file.
3. **Cancelling a pagination job tears down the warm frame (Medium, Verified (code) / Unverified (runtime)).** `IsolatedPaginationHost.run` calls `invalidateFrame()` on abort. `PreviewCoordinator.beginRevision()` aborts paginated work, so an edit made during a print-preview job forces a full frame reboot.
4. **Rejected lazy-load promises are cached (Medium, Verified (code)).** `src/boot/app.ts:132-134` and `:166-168` never reset after a failed import. The writing-tools interceptor then does nothing on later clicks (`:204`).
5. **The pagination iframe is same-origin and unsandboxed (Accepted, Verified (code)).** It is a fault-isolation boundary, not a security boundary. The decision should be recorded in code, not inherited.
6. **Sanitizer allows `class` on every element (Low, Verified (code)).** `src/compiler/index.ts:17-19` permits any internal class name in user content.

**Corrections to earlier posts in this thread:**
- The paginated refresh is coalesced per animation frame in `PreviewCoordinator.schedulePaginatedRefresh` (`src/ui/PreviewCoordinator.ts:115`). My earlier table said the coalescing was still missing. It is partly resolved. `PreviewController.refreshPaginatedPreview` itself is still uncoalesced.
- `PaginatedPreviewRenderer` lives in `src/ui/`, not `src/preview/`. `PreviewController` does not use it. The inline paginated path inside `PreviewController` still exists alongside it.
- `beginRevision()` aborts in-flight pagination (`src/ui/PreviewCoordinator.ts:74-79`). That mitigates the stale-commit concern I raised before, but does not remove it. A caller that has already passed its `isCurrent` check and then awaits `forceRenderIsolated` is not covered.

---

## 1. Compiler (`src/compiler/index.ts`, 170 lines)

**A. Responsibility.** Converts Markdown into sanitized preview HTML and a source manifest. The same entry point runs on the main thread and in the compile worker (`src/workers/compile-core.ts:113`). It does no I/O and never reads app state.

**B. Structure.**
- `documentSchema` (`:13-32`): sanitizer allowlist, extending `defaultSchema` with project-specific attributes.
- `createMarkdownCompiler` (`:40-60`): builds a new unified processor on every call (`:104`). Order: `remarkParse` → `listMarkerPlugin` → `imageAttributesPlugin` → `remarkGfm` → `tableStylePlugin` → `metadataSubstitutionPlugin` → `remarkRehype` → `rehypeRaw` (`:50`) → `rehypeSanitize` (`:51`) → `tocPlaceholderPlugin`, `listLayoutPlugin`, `externalLinkPlugin`, `imageSourcePlugin`, `customStylesPlugin`, `customBlockStylesPlugin`, `specialHeadingsPlugin`, `previewManifestPlugin` (`:52-59`) → `rehypeStringify` (`:60`).
- `compilePreviewDocument` (`:98-128`): parse, run, stringify, rebase the manifest, with phase timing callbacks.
- `rebaseManifest` (`:130-170`): maps generated line ranges back to source segments.

**C. Public interface.** `compileMarkdown(markdown, assetResolver, settings)` (`:89`, returns HTML only), `compilePreviewDocument(...)` (`:98`), `rebaseManifest`. Types: `CompiledPreview`, `PreviewCompilationOptions`, `PreviewSourceSegment`. Settings are re-exported from `./settings` (`:37-38`).

**D. Dependencies and callers.** Imports `platform/types` (type-only `AssetResolver`, `:34`). Callers: `workers/compile-core.ts`, `ui/PreviewCoordinator`, `scripts/profile-preview.mjs` (its call matches the current three-argument signature).

**E. Data flow.** Markdown string → mdast → hast. Raw HTML is parsed, then sanitized, then the project plugins add attributes and classes. Metadata substitution runs before raw-HTML parsing (`:46`), so substituted text is sanitized as Markdown.

**F. Tests.** `compile-golden`, `document-rendering`, `compile-settings`, `preview-manifest`, `compile-worker`, `images`, `list-layout`, `table-styles`, `external-links`, `compiler-performance.perf`. Names only; not read. **Unverified:** whether any of them assert sanitizer behaviour against a hostile input corpus.

**G. Good, worth keeping.**
- Pure pipeline with settings passed as a value (`documentCompileSettings`), so the output cannot depend on stale state.
- Sanitization runs before any project plugin adds attributes (`:48-51`).
- One plugin per file under `remark-plugins/` and `rehype-plugins/`.
- Main thread and worker share one entry point.

**H. Debt and weaknesses.**
- `documentSchema` allows `className` on every element (`:17-19`). User content can apply any internal class, including ones that style app chrome or Paged.js output. This is a style-injection surface, not script execution.
- `style` is allowed on `img` (`:27`). Inline CSS from user content. Low risk.
- Plugins that run after sanitization (`imageSourcePlugin`, `customStylesPlugin`, `customBlockStylesPlugin`, `:55-57`) are safe only if they never copy an unvalidated user attribute. **Unverified:** those plugin sources were not read.
- A new processor is built per compile (`:104`). Cost unmeasured.
- The `as never` casts at `:112` and `:115` are a documented type-system gap, not a defect.
- Two public entry points with overlapping meaning (`compileMarkdown` vs `compilePreviewDocument`).

**I. Clean reconstruction.** Keep the pure function, the plugin-per-file layout, and the sanitize-before-decorate order. Replace the schema with an allowlist written from what the renderer actually emits, and drop `className: *`. Build a hostile-input golden suite (script, event handler, `javascript:` and `data:` URLs, SVG, MathML, class collisions, nested raw HTML). Cache the processor.

**J. Confidence.** High for structure (file read in full). Medium for the security posture (plugins and tests not read).

---

## 2. Application bootstrap (`src/boot/app.ts`, 223 lines)

**A. Responsibility.** Composition root. Renders the shell, creates `EditorManager` through a dynamic import (`:89`), wires panels and resizers, diagnostics, lazy settings and writing tools, a capture-phase click interceptor, workspace restore (`:217`), and the service worker (`:222`).

**B. Structure.**
- `bootApp(platform)` (`:86-223`).
- Lazy chains: `loadSettingsFeatures` (`:133-155`, memoised `settingsReady` at `:132`), `ensureSettings` (`:157-164`), `ensureWritingTools` (`:167-171`, memoised `writingToolsReady` at `:166`).
- Click interceptor (`:173-213`): a document-level capture listener that calls `stopImmediatePropagation` for a list of DOM ids (`:175`), then replays the click after loading.
- Test hooks on `window` (`:24-28`, `:101`), which are present in production builds.

**C. Public interface.** `bootApp(platform)` only. Window globals `__CLEAR_WRITER_READY__` and `__CLEAR_WRITER_EDITOR_MANAGER__` are used by browser smoke tests.

**D. Dependencies.** Imports most of `ui/`, `services/ProjectSessionStore`, `platform/types`, `boot/setup*` modules, `sw-registration`, `perf`.

**E. Lifecycle.** Import `EditorManager` → render shell → init panels → construct `EditorManager` → wire settings and PDF controls (`:121-126`) → lifecycle and writing workflow → `restoreInitialWorkspace` (`:217`) → ready flag (`:219`) → status, support notice, service worker (`:220-222`).

**F. Tests.** `test/lazy-loading.test.cjs` is a static source check. It asserts that dynamic-import strings exist (`:13-22`). It does not exercise a failed import. Browser smoke fixtures use the ready flag. **No test covers retry after a failed lazy import.**

**G. Good.**
- The lazy-chunk intent is written down (`:87-88`).
- The click-replay pattern is simple (`:196`, `:208`).
- Restore runs after the shell renders.

**H. Debt.**
- **Confirmed:** rejected promises are memoised. `settingsReady` (`:134`) and `writingToolsReady` (`:168`) never reset. After one failure, the settings path shows "temporarily unavailable" on every click (`:154`, `:184`), and the writing-tools interceptor returns early (`:204`), so the click does nothing with no message.
- The interceptor couples to DOM ids (`:175`).
- Test hooks ship in production (`:24-28`, `:101`).
- `restoreInitialWorkspace` (`:217`) has no try/catch. If it throws, the ready flag and the service worker registration (`:219-222`) are skipped.
- `saveSettingsWithNotice` (`:109-117`) notifies and then rethrows. Callers may report the same failure again.
- `setupPdfPreview` failure (`:121-126`) notifies once and never retries.
- Error handling mixes notices, `console.error`, and silent failure.

**I. Clean reconstruction.** A small composition root with an explicit phase list, each phase behind an error boundary. A lazy-module registry with one memoised loader per module that clears on failure and exposes `retry()`. Test hooks behind a build-time flag. Replace DOM-id interception with explicit commands.

**J. Confidence.** High (read in full). The retry defect is confirmed by reading the code. Not reproduced in a browser.

---

## 3. Preview engine (`src/preview/PreviewController.ts`, 571 lines, plus `src/ui/PreviewCoordinator.ts`, `DocumentRenderCoordinator.ts`, `PaginatedPreviewRenderer.ts`)

**A. Responsibility.** Owns the visible preview in two modes. *Live*: block reconciliation through `LivePreviewRenderer`. *Paginated*: Paged.js output committed from an isolated pagination artifact. Also holds the cache of the last compiled HTML and manifest, the navigation index for click-to-source, and the page indicator.

**B. Structure.**
- Constructor (`:71-98`): prewarms the pagination host (`:76`) even in live mode.
- `setMode` (`:106-118`).
- `applyPageSetup` (`:125-146`): re-renders only when TOC depth or special headings change.
- `applyImageSetup(_setup)` (`:160-162`): ignores its argument.
- `refreshPaginatedPreview` (`:165-173`): direct, uncoalesced.
- `scheduleRender` (`:244-267`): rAF-scheduled live render.
- `forceRender` (`:269-294`).
- `forceRenderIsolated` (`:301-364`): invalidates, requests an artifact, installs the style, renders the artifact into the DOM, builds the index, commits navigation.
- `render` (`:452-470`): throws for paginated mode (`:456-458`).
- `commitPreparedPages` (`:543-570`): preserves scroll position across the swap and detects whether the reader has scrolled.
- Page indicator and geometry (`:472-517`) live in the same class.

**C. Public interface.** `setMode`, `getPdfArtifact`, `applyPageSetup`, `apply*Setup`, `refreshPaginatedPreview`, `setCanonicalPageBreakGuides`, `getPaginatedPageBreakGuides`, `clear`, `dispose`, `invalidatePendingRender`, `clearVisiblePreview`, `scheduleRender`, `forceRender`, `forceRenderIsolated`, `pageCount`, `scrollToPage`, `scrollToAdjacentHeading`, `readerHasScrolledSinceCommit`, `navigateToSourceLine`.

**D. Dependencies and callers.**
- `PreviewCoordinator` wraps the controller. `publish` → `scheduleRender` (`:236-238`). `schedulePaginatedRefresh` coalesces per frame (`:115-121`).
- `DocumentRenderCoordinator` calls `forceRenderIsolated` at `:206`, `:423`, `:483`, `:518`, and publishes live output at `:490` and `:506`.
- `PaginatedPreviewRenderer` (in `src/ui/`) calls `forceRenderIsolated` at `:105` and `:143`, and calls `setMode` at `:128`.
- `PreviewController` imports 6 modules from `pdf-preview/` (`:8-13`).
- **There are three call sites for the same paginated pipeline** (`PreviewController`, `PreviewCoordinator`, `PaginatedPreviewRenderer`), plus `DocumentRenderCoordinator`, which bypasses the coordinator and calls through the controller directly.

**E. Data flow and lifecycle.**
- Edit → `DocumentRenderCoordinator.refreshPreviewForEdit` (`:450`) → `preview.beginRevision()` (`PreviewCoordinator.ts:74-79`, which calls `controller.invalidatePendingRender()`) → `compileLatestDocument` → then either `forceRenderIsolated` (print preview) or `publish` (live).
- Three staleness mechanisms coexist: revision numbers (`beginRevision`, `isCurrent`), an `AbortController` inside the controller (`:315`, `:324`, `:361`), and `liveRenderGeneration` for live output (`:460`, `:465`).
- A paginated commit writes the artifact (`:332`), installs the style (`:341`), replaces the DOM (`:347`), builds the index from the committed DOM (`:351`), then commits navigation (`:355`).

**F. Tests.** `test/preview-lifecycle.test.cjs` and `test/pdf-preview.test.cjs` (names only; not read). Browser fixtures include `browser-preview-first-block-navigation-smoke`, which the project memory describes as failing on the device and in CI. `deploy.yml` runs `test:browser-smoke` in its verify job, so this fixture is in the deploy gate.

**G. Good, worth keeping.**
- Supersession by abort returns an explicit `stale` outcome (`:324-327`, `:358`).
- The committed DOM is the navigation source (`:351`), not a serialized anchor.
- Scroll preservation with reader-scroll detection (`:565-569`).
- `beginRevision` cancels pagination before a new compile starts (`PreviewCoordinator.ts:74-79`).

**H. Debt.**
- Two engines in one class, plus duplicate paginated call sites (section D).
- **Unverified (runtime) stale-commit risk.** `forceRenderIsolated` commits to the DOM inside itself (`:347`). A caller's `isCurrent` check cannot stop that commit. The only protection is `beginRevision` aborting the job first. Any `await` gap between a caller's check and the call is unprotected. `PaginatedPreviewRenderer.ts` checks `isCurrent` before calling (`:98-106`), which helps.
- `scheduleRender` in paginated mode does not abort isolated work. It calls `render()`, which throws (`:456-458`), and the error is logged (`:259-262`). **Unverified:** whether any live publish can run while the mode is paginated. `DocumentRenderCoordinator.ts:490` is guarded by `getIsFinalPrintPreview`, and `:506` follows `setMode('live')`.
- `applyImageSetup` has an unused parameter (`:160`).
- Page indicator and geometry (`:472-517`) are unrelated to rendering and inflate the class.

**I. Clean reconstruction.** One preview session as a state machine: `idle → compiling(rev) → paginating(rev, job) → committed(rev)`, with a single revision token that is the only staleness mechanism. Two adapters behind one interface, live and paginated, with a single shared call site. Separate job cancellation from frame reset (see section 4). Move the page indicator and scroll logic into a view component.

**J. Confidence.** High on structure and call graph (read in full, with callers traced). Medium on the stale-commit risk (needs a browser test that edits during pagination).

---

## 4. PDF pagination host (`src/pdf-preview/IsolatedPaginationHost.ts`, 365 lines)

**A. Responsibility.** Runs Paged.js pagination for a `PdfPreviewJob` in a hidden, same-origin iframe (`index.html?pdf-preview=true`). Returns an artifact (pages and CSS) to the parent. Serialises jobs and applies a stall watchdog and a ceiling.

**B. Structure.**
- `prewarm` (`:57`) → `ensureWarmFrame` (`:83-96`) → `createFrame` (`:238-249`: off-screen, `aria-hidden`, `src` with `pdf-preview=true`, optional `timings=true`).
- `bootFrame` (`:252-276`): waits for `PDF_PREVIEW_FRAME_READY`, origin and source checked (`:269`), 15 s startup ceiling (`:19`).
- `run` (`:104-201`): serial queue via `activeRequest` (`:108-111`); abortable wait for the previous job (`:204-217`); frame readiness (`:220-236`); request (`:288-343`); result freezing (`:359-362`).
- `request` (`:288-343`): stall timer restarts on each newly completed page (`:317-321`), ceiling (`:309-311`), origin and source checked on responses (`:315`), `postMessage` with an explicit target origin (`:341`).

**C. Public interface.** `prewarm()`, `dispose()`, `requestPrintArtifact(input, onProgress?, signal?, onPhase?)` (`:68-81`). Constructor takes watchdog-limit overrides (`:52-54`).

**D. Dependencies and callers.** `PreviewController` (constructor, `invalidatePendingRender`), `PreviewCoordinator`, `PaginatedPreviewRenderer`, `DocumentRenderCoordinator`. Frame side: `src/boot/pdf-preview-frame.ts` (request handler at `:21`), `PdfPreviewFramePaginator.ts` (queue wrapper at `:63-70`). Budget: `PdfPreviewPaginationBudget.ts`. Diagnostics: `PdfPreviewDiagnosticsLog`.

**E. Lifecycle.** Request → enqueue → `ensureWarmFrame` (boots if needed) → await ready → post request → progress and result → freeze artifact → controller commits. On abort (`:186`), timeout (`:191`), or unexpected error (`:195`), the frame is invalidated and the next job boots a new one. Boot failure invalidates via `ready.catch` (`:90-92`).

**F. Tests.** `test/pdf-preview.test.cjs` and `test/pagination-scale.test.cjs` (names only). Browser fixtures `pagination-watchdog-smoke`, `pagination-lifecycle-smoke`, `frame-isolation-bench`. Fixtures need a browser, so `npm test` does not run them. The browser smoke runs only in CI.

**G. Good, worth keeping.**
- The queue keeps its slot until the predecessor really finishes (`:125-131`). Releasing early would let two paginators overlap.
- "Invalidate on unknown state" is applied consistently (`:182-186`, `:189-196`).
- Progress-aware stall timer. Paged.js yields between pages, so progress is a real signal (`:284-287`, documented).
- Artifact re-frozen at the ownership boundary (`:358-361`).
- Explicit origin checks on both sides.

**H. Debt and risks.**
- **Iframe is unsandboxed and same-origin** (`:238-249`, no `sandbox` attribute anywhere in `src/`). The frame runs the full app. Phase 0 recorded the decision to keep it: sandboxed frames would break the host's origin-based protocol (`reports/phase0-baseline.md`, frame isolation). The decision stands, but it is not in the code. The frame is a fault and timeout boundary, not a security boundary.
- **Frame-side check is origin-only** (`src/boot/pdf-preview-frame.ts:21`). The host checks origin and source (`:269`, `:315`). Any same-origin window can post a request. Low risk, but asymmetric.
- **Every abort tears down the warm frame** (`:186`, comment `:182-185`). A cancelled job means the next job pays for a full boot, including Paged.js and the app shell. Phase 0 measured reuse only across sequential jobs. The cost under cancel-heavy editing is **unmeasured** (Unverified (runtime)).
- `run` has nested `try`/`finally` blocks and a `releaseAfterPrevious` flag (`:124-200`). Hard to reason about.
- The watchdog cannot see a frame that blocks the shared main thread (`:284-286`). Phase 0 shows a 267 ms stall on a 1,000-section document.
- The protocol has no version field, and type checks use string comparisons (`:317`, `:330`, `:334`).
- Budget estimate (`:74`). Phase 0 says it underestimates by about a third at 1,000 pages. Not re-measured.

**I. Clean reconstruction.** Keep the queue, the watchdog, and the invalidate-on-unknown rule. Split *job cancellation* (an `AbortSignal` that ends the job and leaves the frame alone) from *frame reset* (only when the frame is in an unknown state). Version the message protocol and make the frame check source as well as origin. Decide and document the isolation model: same-origin with a stated threat model, or a real sandbox with a different transport. Paged.js needs the DOM, so a Worker is not an option.

**J. Confidence.** High on the code paths (read in full). High that cancellation tears down the frame (`:186`, `beginRevision` aborts). Unverified (runtime) on the cost.

---

## 5. Storage architecture (`src/platform/AbstractWorkspaceSession.ts`, 401 lines; adapters `InMemoryWorkspace.ts`, `OPFSWorkspace.ts`, `LocalDirectoryWorkspace.ts`, `CwdocFileWorkspace.ts`)

**A. Responsibility.** The project file system contract for `sections/`, `images/`, `assets/`, `settings.json`, and the trash. Shared tree operations run over a `FileSystemDirectoryHandle`. Adapters supply the root handle and the settings read and write.

**B. Structure.**
- State: `writeQueue` (`:42`), `sectionCache` keyed by path with size and mtime (`:50`), `knownVersions` (`:56`).
- Abstract members: `initialize` (`:63`), `getSettings` and `writeSettingsSnapshot` (`:64-65`), `mutateSettings` (`:66`), `inspectProject` and `recoverProjectSettings` (`:67-68`), `projectDir` (`:40`).
- Operations: `serializedWrite` (`:70-77`), `readSection` (`:94-108`), `writeSectionChecked` with conflict check (`:115-134`), `createSection` (`:136`), `createFolder` (`:143`), `renameSection` (`:156-196`), `moveSection` (`:198-243`), `deleteSection` (`:245-272`), file access (`:274-306`), trash (`:316-358`), `freeRestorePath` (`:361-374`), `writeImage` (`:383-393`), `readBlob` (`:395`).
- Settings writes go through `runCoordinatedMutation` (`src/platform/mutation-coordinator.ts`): read settings → apply filesystem → update settings → write settings. On failure, the settings are restored first, then the filesystem is rolled back.

**C. Public contract.** `WorkspaceSession` in `platform/types.ts` (not read). Return styles are mixed:
- Throws: `readSection` (`:97-99`), `readBlob` (`:398`).
- Boolean success: `renameSection` returns `false` for six different causes (`:162-176`).
- Structured: `writeSectionChecked` returns `'saved' | 'conflict' | 'failed'` (`:115`). `TrashRestoreResult` carries a reason.
- Swallowed: `writeImage` returns `false` on any error (`:385-392`).

**D. Dependencies and callers.** Called by `services/ProjectService.ts` and `services/ProjectSessionStore.ts`. Imports `project-settings/` (paths, normalise, mutations), `platform/fs-helpers`, `trash`, `mutation-coordinator`, `section-order`. The `platform → services` cycle has been reduced to one edge: `platform/runtime.ts:7` imports `ProjectSessionStore`.

**E. Lifecycle.**
- Read: `readSection` records `knownVersions` (`:102`) and serves from `sectionCache` when size and mtime match (`:103-106`).
- Write: `writeSectionChecked` compares `knownVersions` with the file on disk (`:122-126`). A mismatch is a `conflict`, which refuses the write. Success records the new version (`:130`).
- Settings writes are serialised under the key `'settings.json'` in each adapter.
- Deletes move entries to trash with a settings snapshot (`:256`, `:262`). Restore copies back, restores the settings paths, then purges the trash entry (`:348`).

**F. Tests.** No test imports `AbstractWorkspaceSession` directly. Indirect coverage: `test/platform.test.cjs`, `test/refactoring-foundations.test.cjs`, `test/cwdoc-file-workspace.test.cjs`, and browser fixtures for OPFS persistence, local-directory reopen, trash, and external change. **Gaps:** no unit test for rename, move, or delete rollback; no test for `knownVersions` after a rename; no test of `writeImage` failure.

**G. Good, worth keeping.**
- One implementation of tree operations over the handle API. The memory adapter runs the same code (`InMemoryWorkspace.ts:16-18` comment and `MemoryFileSystem`).
- Compensating transactions with explicit rollback (`mutation-coordinator.ts`). Correct for a file system with no cross-file transaction.
- Conflict detection that refuses to overwrite an external edit (`:122-126`).
- Trash with a settings snapshot, so restore puts back the order and flags (`:253-256`).
- Path safety predicate that rejects `.`, `..`, empty segments, and NUL (`:309-314`).
- Collision-safe restore names (`:361-374`).

**H. Debt and defects.**
1. **In-place save gap (High).** `CwdocFileWorkspace` overrides only `serializedWrite` (`src/platform/CwdocFileWorkspace.ts:36-38`). `writeSettingsSnapshot` in `InMemoryWorkspace.ts:94-96` bypasses it. `mutateSettings` (`:98`) does go through it. So:
   - rename, move, delete, and trash restore, which write settings through `writeSettingsSnapshot`, schedule no save;
   - `writeImage` (`:383-393`) schedules no save;
   - `writeProjectFile` for `settings.json` (`:293-296`) bypasses the queue.
   Changes reach the file only via `flush()` on hide (`ui/document-in-place.ts:23-33`), on a document switch (`:73-74`), or on the next queued write. `ProjectSessionStore.close()` (`:192-197`) does not flush. Tests (`cwdoc-file-workspace.test.cjs`, five tests) cover write-back, refusal on external change, debounce, and save-as, but not rename, delete, or image upload.
   **Unverified (runtime):** whether an image uploaded and then followed by a page close loses the image.
2. **Stale version records after rename and move (Medium).** `renameSection` (`:156-196`) and `moveSection` (`:198-243`) do not call `forgetVersions`. Only `deleteSection` does (`:270`). If `a.md` is renamed away and a new `a.md` is then created, `writeSectionChecked` (`:119-124`) compares the new file with the old version record. That should report `conflict`. `createSection` (`:136-141`) then returns `success: false`, and the empty file created by `getFile(..., true)` (`:119`) is left behind. **Unverified (runtime).**
3. **Boolean contracts hide causes (Medium).** The UI cannot tell a name clash from a failed copy.
4. **Reads have side effects (Low).** `listSections` and `listImages` create `sections/`, `images/`, and `assets/` (`:84`, `:89-90`, `:277`).
5. **`writeSectionChecked` fails silently** when `getFile` returns `null` (`:120`).
6. **Restore can duplicate.** `restoreFromTrash` returns success before the trash purge (`:348-349`). If the purge fails, the item exists in both places. **Unverified.**
7. **Three JSON clone helpers.** `AbstractWorkspaceSession.clone` (`:29-31`), `mutation-coordinator.ts:3-5`, and `state.ts` `cloneValue`.
8. **`runCoordinatedMutation` flag is redundant.** `filesystemStarted` is set to `true` before `applyFilesystem` runs (`:24`, `:27`), so the rollback guard is always true. Harmless, since each rollback checks its own state.

**I. Clean reconstruction.** Keep the contracts: serialised writes per path, version-checked writes, compensating transactions, trash with snapshot, the path predicate, and collision-safe names. Change these:
- Typed result errors (a discriminated union with a reason) instead of booleans.
- Reads free of side effects.
- A single dirty and persist queue that every mutation goes through, so no write can skip the save.
- Forget version records on rename and move.
- One adapter with pluggable root acquisition (OPFS, picked directory, in-place file), instead of three subclasses with duplicated settings code.

**J. Confidence.** High on structure and on the save gap (file read in full, `InMemoryWorkspace` lines confirmed). Medium on the stale-version defect (code path clear, not run). Low on the restore-duplication case.

---

## 6. Project business logic (`src/services/ProjectService.ts`, 400 lines, plus lifecycle and `.cwdoc` flows)

**Scope note.** `ProjectService.ts` does **not** own project creation, opening, deletion, or `.cwdoc` import and export. Those are split across:
- `services/ProjectSessionStore.ts`: lifecycle (`activate` at `:81`, `updateSettings` at `:106-109`, `close` at `:192-197`).
- `ui/project-opening.ts`, `ui/project-flow-modal.ts`, `ui/project-backup-actions.ts`: not read in full.
- `ui/document-in-place.ts`: open in place (`:40-87`), flush on hide (`:23-33`).
- `platform/CwdocFileWorkspace.ts`: write-back (`:52-71`).
- `backup/document-bundle.ts`: create (`:70-104`), parse and verify (`:115-165`), export from a session (`:195-217`), write back in order (`writeDocumentFiles`).
- The workspace repository in `platform/` (not read).

**A. Responsibility of `ProjectService.ts`.** Section, folder, image, and path-flag operations applied to the app state. Snapshot composition from a session (`readProjectSnapshot`, `:378-400`). Stale-read guards.

**B. Structure.**
- `createProjectService(appState)` (`:14`) returns an object literal (`:20-355`).
- Stale-read guards are module-level counters (`:17-18`), so the guards are per service instance.
- `loadProjectSnapshot` (`:22-29`) publishes only if the read is still the newest and the project is unchanged.
- `refreshProjectTree` (`:67-89`), `createSection` (`:91-107`), `renameSection` (`:120-147`), `deleteSection` (`:149-164`), `moveSection` (`:195-223`), `reorderSection` (`:225-239`), `_setPathFlag` (`:288-318`, updates the tree optimistically after the session write), `uploadImageWithPath` (`:325-354`).
- `projectServiceFor(appState)` (`:367-374`) caches one service per state. `export const ProjectService = projectServiceFor(state)` (`:376`) is a module-level singleton.

**C. Public interface.** Every operation takes a `WorkspaceSession` as its first argument, so the service is stateless apart from the stale-read counters.

**D. Dependencies and callers.** `platform/types`, `platform/section-order`, `utils/path-utils`, `utils/tree-utils`, `images/resetImagePresentation`, `perf/preview-metrics`, and `state`. Callers are `ProjectSessionStore` and the explorer UI.

**E. Data flow.** UI command → `ProjectSessionStore` → `ProjectService` → `WorkspaceSession` → adapter. Results come back through `appState.setProjectTree` and `commitProjectSnapshot`. Settings change through `session.mutateSettings`.

**F. Tests.** `test/project-snapshot.test.cjs`, `test/isolated-app-state.test.cjs`, `test/platform.test.cjs`, `test/refactoring-foundations.test.cjs` (names; not read). `test/document-bundle.test.cjs` covers bundle round-trip, checksums, newer-version refusal, settings-schema refusal, missing files, unsafe names, and trash exclusion. `test/cwdoc-file-workspace.test.cjs` covers five in-place behaviours.

**G. Good, worth keeping.**
- **`.cwdoc` format design.** Manifest with per-file SHA-256 and size (`document-bundle.ts:152`), `minReaderVersion` and `bundleVersion` gates (`:138-140`), settings-schema gate that refuses without normalising down (`:141-143`), settings-last write order (`:219-230`), and an exclusion list for trash, drafts, and editor preferences (`:173-184`, `:195-198`). Every refusal happens before anything is written.
- **Open in place validates first.** `parseDocumentBundle` runs before any session is created (`document-in-place.ts:60-62`).
- **Settings update saves before applying** (`ProjectSessionStore.ts:106-109`). This fixes the earlier review finding.
- **Stale-read guards** (`ProjectService.ts:27`, `:80`, `:83`).

**H. Debt and weaknesses.**
- **Business logic in `ui/`.** `document-in-place.ts` builds `CwdocFileWorkspace`, calls `projectSession` directly, and registers global listeners (`:20-33`). Open and save belong in the application layer.
- **Module-level singletons.** `projectSession` and `ProjectService` (`:376`) make replacement in tests harder.
- **Global state as model.** `state` is the model for most operations (`:122`, `:151`, `:197`).
- **Duplicated optimistic update.** `_setPathFlag` (`:305-312`) rewrites the tree after the session write. If the tree and the settings ever diverge, nothing reconciles them.
- **Save cost grows with document size.** `createDocumentFromSource` reads every project file on each save (`document-bundle.ts:195-217`), throttled only by the 1.5 s debounce. The cost is not measured.
- **Changed-on-disk check uses `lastModified` only** (`CwdocFileWorkspace.ts:65`). Size and hash are not compared, and there is a window between the check and `createWritable` (`:69`). **Unverified:** whether a same-timestamp external change is possible in practice.
- **Vocabulary.** The code uses "backup", "document", and "project" for the same thing. `backup/` holds the `.cwdoc` code.
- **Close does not flush.** `ProjectSessionStore.close` (`:192-197`) drops the session. The 1.5 s timer keeps running on the dropped session object, so pending text edits still get written, but only if the page stays alive (see section 5, H1).

**I. Clean reconstruction.** A `Document` application service with an explicit lifecycle state machine (closed, activating, open, saving, failed). Commands for create, open, save, rename, move, delete, trash, restore, import, and export. Persistence behind a single dirty and persist queue. `.cwdoc` read and write in the domain core, with byte-compatible output. Open-in-place becomes an adapter that the application service uses, not a UI function.

**J. Confidence.** High for `ProjectService.ts` and `document-bundle.ts` (read in full). Medium for the lifecycle and open flows, since `project-opening.ts`, `project-backup-actions.ts`, and the repository were not read.

---

## 7. Architectural boundaries

### 7.1 Measured dependencies

Counts are file-level, from relative-import regexes over `src/`. They are not transitive, and `test/` is excluded.

| From → To | Files | Status |
|---|---|---|
| ui → platform | 20 | Expected (UI drives the storage contract) |
| ui → pdf-preview | 6 | Should go through a pdf-preview index. No index exists. |
| preview → pdf-preview | 1 | Acceptable |
| editor → ui | 3 | **Violation.** Widgets import `ui/components/icon`. |
| services → editor | 1 | **Violation.** `services/project-review.ts` |
| services → preview | 1 | **Violation.** `services/ExportSnapshotService.ts` |
| platform → services | 1 | **Violation.** `platform/runtime.ts:7`. This is the remaining cycle edge. |
| compiler → platform | 3 | Type-only (`AssetResolver`). Acceptable, but it should move to a port. |
| services → ui | 0 | Clean |
| preview → services or ui | 0 | Clean |
| pdf-preview → preview or ui | 0 | Clean |
| project-settings → any other layer | 0 | Clean. This is the best-isolated module. |
| backup → services or ui | 0 | Clean |
| images → ui | 0 | Clean |

Against the structure review: the `services ↔ platform` cycle has gone from eight edges to one. The `editor → ui` icon import and the `pdf-preview` index are still open. `ui/settings/` and `ui/explorer/` now exist.

### 7.2 Diagram (current)

```mermaid
flowchart LR
  boot --> ui
  boot --> services
  ui --> services
  ui --> platform
  ui --> pdfpreview[pdf-preview]
  ui --> editor
  preview --> pdfpreview
  preview --> compiler
  editor -. violation .-> ui
  services -. violation .-> editor
  services -. violation .-> preview
  platform -. violation .-> services
  platform --> projsettings[project-settings]
  services --> projsettings
  services --> platform
  backup --> projsettings
  compiler -. type only .-> platform
```

Solid arrows are expected. Dotted arrows are the violations in section 7.1.

### 7.3 Boundary-related debt, in priority order

1. `platform → services` (`runtime.ts`). The runtime wiring belongs in `boot`.
2. `services → editor` and `services → preview` (`project-review.ts`, `ExportSnapshotService.ts`). Markdown analysis and export snapshots belong in a domain or application layer below both.
3. `editor → ui` (icon). Move `icon.ts` to a neutral module.
4. `ui → pdf-preview` (6 files). Add an index.
5. Global `state` as model, imported across layers.

---

## 8. Classification: preserve, adapt, rebuild

### 8.1 Must be preserved (functionality, formats, contracts)

- **`.cwdoc` v1 format**, byte-compatible. Manifest fields, SHA-256 per file, `bundleVersion` and `minReaderVersion` gates, the settings-schema gate, settings-last write order, and the exclusion list. Existing user documents depend on it.
- **ZIP backup import** (old format, read-only copy).
- **Section, folder, and image path rules**: collision-safe image names, restore names with "(restored)", and per-section flags (page break, header and footer hiding, heading numbering, TOC).
- **Settings schema** (version 5) with normalisation and migrations.
- **External-edit conflict refusal** on section writes.
- **Trash with restore** (not hard delete).
- **Preview output semantics**: the preview is the PDF, Paged.js pagination, page guides, click-to-source navigation, TOC and special headings, and PDF through the browser print dialog.
- **Scope**: local disk only, macOS and Windows, Chromium-based browsers plus Safari on macOS for reading and saving, Firefox out of scope, Safari write-back deferred (project memory, 30 Oct 2026).

### 8.2 Adapt or reuse selectively (concept good, implementation needs work)

- Compiler plugin chain (`src/compiler/remark-plugins/`, `rehype-plugins/`): reuse after reviewing each plugin; rebuild the schema.
- Pagination host queue and watchdog: keep the design, rewrite `run` and the cancellation path.
- Preview commit logic (`CommittedPreviewIndex`, scroll preservation): reuse the logic.
- `AbstractWorkspaceSession` tree operations: reuse the logic, add typed errors and fix version forgetting.
- `runCoordinatedMutation`: reuse the concept as is.
- Settings normalisation and migrations: reuse with the existing tests, after reading them.
- `CwdocFileWorkspace`: reuse the approach, fix save coverage.
- `ProjectSessionStore` lifecycle: reuse the state machine.

### 8.3 Do not carry into the new project

- The global mutable `state` singleton and its spread-copy `state.current` API as the application model. Even memoised, it makes every layer depend on one object.
- Module-level singletons (`projectSession`, `ProjectService`, `state`).
- Lazy-load memoisation without a reset path, and the DOM-id click interceptor.
- `window.prompt` (`src/ui/explorer/explorer.ts:149`).
- Two paginated call paths (`PreviewController` inline and `ui/PaginatedPreviewRenderer`).
- Same-origin pagination as an inherited default. Decide it and document it.
- Boolean return contracts in the storage API.
- Source-text tests (`lazy-loading.test.cjs`, and the 19 test files that use `readFileSync`) as coverage.
- `className: *` in the sanitizer schema.
- Window test hooks in production.
- Duplicated clone helpers and the duplicated preview and print CSS generators.
- The `task-*` naming (already renamed to `explorer/`, keep the new names).

### 8.4 Priority order

**Tier 1: data integrity and the core product (rebuild the design, keep the behaviour)**
1. `.cwdoc` format and ZIP import. Preserve byte-compatibility. Move the codec into the domain core.
2. Storage contract with a single persist queue, typed errors, and version forgetting. Fixes the in-place save gap.
3. Preview session state machine, with a single revision token and two adapters.
4. Pagination host: separate job cancellation from frame reset, typed protocol, documented isolation model.
5. Compiler: keep the pure pipeline, rebuild the schema, add a hostile-input suite.

**Tier 2: structure and lifecycle**
6. Settings schema and migrations. Preserve, with tests written first.
7. Project lifecycle and application service, replacing the UI-layer open and save code.
8. Bootstrap composition root with a lazy-module registry that can retry.

**Tier 3: presentation and cleanup**
9. Explorer and tree UI on the new commands. Remove `window.prompt`.
10. Single CSS generator shared by preview and print.
11. Drawers, diagnostics, and the service worker. Adapt, not rebuild.

---

## 9. Target architecture for the new application

### 9.1 Layers and dependency rules

```mermaid
flowchart TB
  subgraph Presentation
    shell[Shell and panels]
    editorUI[Editor adapter: CodeMirror]
    previewUI[Preview views: live, paginated]
    drawers[Drawers and dialogs]
  end
  subgraph Application
    lifecycle[Project lifecycle state machine]
    docSvc[Document service: edits, saves, commands]
    previewSvc[Preview session: compile, paginate, commit]
    settingsSvc[Settings service]
    exportSvc[Export service]
  end
  subgraph Domain
    model[Document and section tree]
    paths[Path and naming rules]
    settingsDom[Settings schema, normalise, migrate]
    bundle[.cwdoc codec]
    compileCore[Markdown compile contract]
  end
  subgraph Ports
    store[DocumentStore port]
    source[DocumentFile port]
    paginate[Pagination port]
    compilePort[Compile port]
  end
  subgraph Adapters
    opfs[OPFS store]
    dirStore[Picked-directory store]
    cwdocFile[In-place .cwdoc file]
    memStore[Memory store for tests]
    frameAdapter[Pagination iframe adapter]
    workerAdapter[Compile worker adapter]
  end
  Presentation --> Application
  Application --> Domain
  Application --> Ports
  Adapters --> Ports
  Adapters --> Domain
```

**Rules:**
- `Domain` imports nothing outside itself. No DOM, no I/O, no `state`.
- `Application` imports `Domain` and `Ports`. It never imports an adapter or UI.
- `Adapters` implement `Ports`. Only the composition root in `boot` wires them.
- `Presentation` calls `Application` commands and subscribes to state. It never calls a store directly.
- Compile and pagination are ports, so the worker and iframe are replaceable and testable.

### 9.2 Module responsibilities

- **Domain.** Document model, section tree and order, path rules, settings schema with migrations, `.cwdoc` codec (byte-compatible with v1), and the pure Markdown compile contract with its sanitizer allowlist.
- **Ports.** `DocumentStore`: read and write sections, images, settings, and trash, returning typed results. `DocumentFile`: in-place file handle with the changed-on-disk check. `PaginationPort`: job in, artifact out, with cancellation that leaves the worker intact. `CompilePort`.
- **Application.** `ProjectLifecycle` (closed → activating → open → saving → failed). `DocumentService` (edit, save, the one dirty and persist queue, commands). `PreviewSession` (idle → compiling → paginating → committed, one revision token). `SettingsService`. `ExportService`.
- **Adapters.** `OpfsStore`, `DirectoryStore`, `MemoryStore`, `InPlaceFileStore` (all sharing one tree-operations implementation). `PaginationFrame` (iframe, typed and versioned protocol). `CompileWorker`.
- **Presentation.** Shell, CodeMirror adapter, preview views (live and paginated), drawers, dialogs. Keyboard and command handling.
- **Boot.** Composition root: builds adapters, wires ports, registers lazy modules with retry, service worker, diagnostics.

### 9.3 Data flow

Edit → `DocumentService` marks dirty → one persist queue, which every mutation uses → adapter. Preview request → `PreviewSession` takes a revision → compile port → if paginated, pagination port with a cancel token → commit only if the revision still matches. The persist queue and the preview revision are the only two sources of asynchronous ordering, and each has one owner.

### 9.4 Decisions to record before building

- Isolation model for pagination: same-origin with a threat model, or sandboxed with a new transport.
- Whether `.cwdoc` becomes the storage format for every project, or stays an export and in-place format. Open decision in project memory.
- Whether live and paginated previews are one engine with two views, or two engines.
- Whether Safari gets write-back in the first release (current decision: no).

---

## 10. Not inspected in this pass

- `services/ProjectSessionStore.ts`: `activate` body and the status transitions beyond the summary above.
- `ui/project-opening.ts`, `ui/project-flow-modal.ts`, `ui/project-backup-actions.ts`.
- `platform/` repository implementation, `platform/types.ts`, `fs-helpers.ts`, `trash.ts`, `MemoryFileSystem.ts`, and the OPFS and directory adapters (structure only).
- `preview/live/LivePreviewRenderer.ts`, `preview/navigation/CommittedPreviewIndex.ts`.
- `pdf-preview/PdfPreviewFramePaginator.ts`, `boot/pdf-preview-frame.ts` (only the request check was read).
- `workers/compile-core.ts`, `compile-protocol.ts`, and the client.
- `editor/DraftStore.ts`, `DraftWriter.ts` (draft recovery, not reviewed).
- Plugin sources under `compiler/remark-plugins/` and `rehype-plugins/`.
- Settings normalisation and migrations in full.
- `service worker` (only the fix from the 2026-10-13 review was checked).
- Test file contents (only names, and the `document-bundle` and `cwdoc-file-workspace` tests in part).

---

## 11. Open verification questions

1. **In-place save gap.** In a real browser, open a `.cwdoc`, upload an image, close the tab without typing, reopen. Is the image in the file? Repeat for rename and delete.
2. **Stale version records.** Rename `a.md` to `b.md`, then create `a.md`. Is the new file empty, and does the UI report success?
3. **Cancellation cost.** Measure frame boot time on a 1,000-page document while typing in print preview, with and without cancellation.
4. **Stale commit.** Can an edit that begins after pagination starts commit a stale artifact through a caller's `await` gap?
5. **Lazy-load retry.** Force one dynamic import to fail. Confirm the writing-tools click does nothing and the settings click shows the error every time.
6. **Sanitizer coverage.** Do any of the compiler tests assert hostile input is stripped? Which plugins copy user attributes after sanitization?
7. **`className` in the sanitizer.** Can user content restyle app chrome in the live preview, which renders in the main document?
8. **Frame-side source check.** Can another same-origin window post a pagination request to `pdf-preview-frame.ts`?
9. **Budget estimator.** Does the estimator still underestimate at 1,000 pages on current code?
10. **Smoke failures.** Are `browser-preview-first-block-navigation-smoke` and the other red smoke tests still red on `main`? Is that test in the deploy gate?
11. **Settings write race.** Can `readSettings` and `writeSettingsSnapshot` interleave in the OPFS and directory adapters, given reads are not serialised?
12. **Repository and lifecycle.** How does `WorkspaceRepository` create, open, and delete projects, and does any path skip the lifecycle state machine?
