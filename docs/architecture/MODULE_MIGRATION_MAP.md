# ClearWriter: Module Migration Map

Status: **Proposal. Not approved.** Dispositions are based on the Phase 3 verification (origin/main c71e537) and on source inspected for those findings. Modules marked INVESTIGATE have not been read in full in Phase 3 and need reading before a decision.

Disposition key:
- **PRESERVE**: keep the implementation and responsibility.
- **ADAPT**: keep the useful behaviour; change its boundary or internals.
- **REPLACE**: rebuild; the current design is unsuitable.
- **REMOVE**: redundant, obsolete or unused.
- **INVESTIGATE**: not enough evidence yet.

Migration risk: L (low), M (medium), H (high).

## 1. Global state and boot

| Current | Current responsibility | Proposed destination | Proposed responsibility | Disposition | Reason | Dependencies affected | Risk |
|---|---|---|---|---|---|---|---|
| src/state.ts (memoised `current`, :48-58; `onCustomStylesChanged` etc.) | global mutable app state with listeners | composition root plus presentation view-model | explicit state passed to presentation; no global | REPLACE | global singleton is the root of several coupling paths | nearly every UI module | H |
| src/boot/app.ts `bootApp` (:86) | startup, lazy imports, click interceptor, test hooks | boot/composition.ts (createApp) and boot/lazy.ts | builds deps; retrying lazy loaders | ADAPT | lazy loading memoises failure (defect 2.4) | writing tools, settings | M |
| src/boot/app.ts click interceptor (:173-213) | routes clicks to writing tools | presentation command routing | forward command to session | ADAPT | UI decision should not live in boot | writing tools | L |
| src/boot/app.ts test hooks (:24-28, :101, :219) | `__CLEAR_WRITER_READY__` for tests | composition root test seam | explicit test seam | ADAPT | keep harness contract | browser smoke fixtures | L |
| src/boot/pdf-preview-frame.ts | frame-side paginator entry | boot/pdf-preview-frame.ts | same role; add source check (see section 10 of TARGET) | PRESERVE (with small ADAPT) | verified behaviour, lifecycle fixtures pass | pagination host | M |
| src/boot/setupPdfPreview.ts (AbortController, cancelOnEscape, printArtifact use) | wires PDF button and print | presentation for print | calls coordinator for artifact | ADAPT | print consumes artifact via coordinator | print target | L |

## 2. Services and document session

| Current | Current responsibility | Proposed destination | Proposed responsibility | Disposition | Reason | Dependencies affected | Risk |
|---|---|---|---|---|---|---|---|
| src/services/ProjectService.ts (400 lines; createProjectService :14; section ops; `_appendOrder` :182; readProjectSnapshot :378-400; singleton :376) | application commands on the document | application/commands/* (one module per command group) and DocumentSession | commands take session and ports | REPLACE | module singleton and stale-read guards spread across commands | UI, adapters, backup | H |
| src/services/ProjectSessionStore.ts (activate :81-104; updateSettings :106-109; close without flush :192-197) | lifecycle state (closed/activating/open) with generation | application/DocumentSession (lifecycle) | single state machine with flush-before-close | REPLACE | close does not flush; generation guard duplicated elsewhere | open/close, UI | H |
| `_appendOrder` logic in ProjectService.ts:182 | order list maintenance | domain/order.ts | pure order rules | ADAPT (extract) | pure logic, testable without storage | ProjectService, adapters | L |
| Ghost order entries after folder loss (empty folder, bundle) | rule gap | domain/order.ts and bundle rules | prune on load | ADAPT | defect 2.8 | bundle | L |

## 3. Platform and storage

| Current | Current responsibility | Proposed destination | Proposed responsibility | Disposition | Reason | Dependencies affected | Risk |
|---|---|---|---|---|---|---|---|
| src/platform/AbstractWorkspaceSession.ts (401 lines; serializedWrite :70-77; readSection :94-108; writeSectionChecked :115-134; renameSection :156-196; moveSection :198-243; deleteSection :245-272; trash restore :324-350; writeImage :383-393) | shared session logic for adapters: ordering, version checks, rename/move/delete | split: adapters/common (version ledger) + application commands; ordering moves to session commit path | adapter primitives only; policy moves out | ADAPT (split) | the policy duplicates session logic and is where the stale version defect lives | all adapters, tests | H |
| src/platform/mutation-coordinator.ts `runCoordinatedMutation` (:20-58) | read settings once, write clone back | application commit path (keys and reducers) | one settings reducer under lock | REPLACE | causes defect 2.3 | rename, delete, move, settings | H |
| src/platform/InMemoryWorkspace.ts (writeSettingsSnapshot :94-96 unserialised; mutateSettings :98-103) | test adapter | adapters/memory | implements WorkspaceStore contract | ADAPT | keep as the contract test reference | all tests | M |
| src/platform/OPFSWorkspace.ts (settings serialised per write :47-52) | OPFS adapter | adapters/opfs | implements WorkspaceStore; no policy | ADAPT | read-modify-write spans awaits | browser storage | M |
| src/platform/LocalDirectoryWorkspace.ts (:49-58) | local folder adapter | adapters/local-directory | implements WorkspaceStore | ADAPT | same as OPFS; "141 identical lines" claim not reproduced, so do not dedupe on that basis | local folder users | M |
| src/platform/CwdocFileWorkspace.ts (class :13; attachFile :31; serializedWrite override :36-38; flush :41-50; scheduleSave 1500 ms :52-59; writeToFile :61-71; writeHandle :75-84) | in-place .cwdoc write-back | adapters/cwdoc-file | implements WorkspaceStore; schedules save for all mutations | ADAPT | defect 2.1: only text writes scheduled | in-place open, save | H |
| src/platform/* other adapter helpers | INVESTIGATE (not all read) | adapters/* | | INVESTIGATE | | | |
| src/ui/document-in-place.ts (canOpenInPlace :16; flush-on-hide :23-33; openDocumentInPlace :40-87) | in-place open and hide flush | presentation (command) and adapters/cwdoc-file | open via command; flush via session | ADAPT | policy belongs to session | open flow | M |

## 4. Backup and bundle

| Current | Current responsibility | Proposed destination | Proposed responsibility | Disposition | Reason | Dependencies affected | Risk |
|---|---|---|---|---|---|---|---|
| src/backup/document-bundle.ts (createDocumentBundle :70-104; parseDocumentBundle :115-165; settingsWithoutEditorSetup :174-184; createDocumentFromSource :195-217) | .cwdoc read/write, integrity checks | domain/bundle (rules, pure) and adapters/bundle-io (zip) | pure manifest validation; zip IO separate | ADAPT (split) | pure rules are testable without zip; compatibility must be preserved exactly | compatibility tests, import, save | M |
| src/backup/* (other backup modules, e.g. project-backup-actions) | INVESTIGATE | | | INVESTIGATE | not read | | |

## 5. Compiler

| Current | Current responsibility | Proposed destination | Proposed responsibility | Disposition | Reason | Dependencies affected | Risk |
|---|---|---|---|---|---|---|---|
| src/compiler/index.ts (documentSchema :13-32; pipeline :40-60; compileMarkdown :89; compilePreviewDocument :98-128) | parse, transform, sanitise, stringify | domain/compile (stages) | shared stages; preview and export specialisations | ADAPT | pipeline is sound; boundaries need explicit names | preview, export, budget | M |
| documentSchema class allow-list (:17-19), style on img (:27) | unrestricted class and style | domain/compile/schema.ts | explicit policy | ADAPT (decision required) | CSS collision and overlay risk; product decision | output of existing documents | M |
| src/compiler/settings.ts (documentCompileSettings) | compile options from state | domain/compile/options | options from document settings only | ADAPT | removes dependence on global state | compiler callers | L |
| src/compiler/worker or compile worker protocol | INVESTIGATE (not read) | | | INVESTIGATE | | | |

## 6. Preview and print

| Current | Current responsibility | Proposed destination | Proposed responsibility | Disposition | Reason | Dependencies affected | Risk |
|---|---|---|---|---|---|---|---|
| src/preview/PreviewController.ts (571 lines; constructor prewarm :76; setMode :106; refreshPaginatedPreview :165; scheduleRender :244-267; forceRenderIsolated :301-364; render throws for paginated :456-458; commitPreparedPages :543-570; applyImageSetup ignores arg :160) | preview state, revisions, pagination calls | application/PreviewCoordinator | single owner of revision, pending jobs, committed state | REPLACE | duplicated revision state (see 8.2 in TARGET); ignored argument at :160 should be removed | editor, print, UI | H |
| src/ui/PreviewCoordinator.ts (beginRevision :74-79; schedulePaginatedRefresh :115-121) | coordinates preview from UI | merged into PreviewCoordinator | | REPLACE (merge) | two coordinators for one concern | UI | M |
| src/ui/DocumentRenderCoordinator.ts (refreshPreviewForEdit :450; forceRenderIsolated calls :206, :423, :483, :518) | render orchestration | application/PreviewCoordinator (render path) and presentation (trigger) | | REPLACE (merge) | third place with preview revision logic | editor, print | H |
| src/ui/PaginatedPreviewRenderer.ts (forceRenderIsolated :105, :143) | paginated render adapter | merged into PreviewCoordinator | | REPLACE (merge) | | print | M |
| src/ui/PreviewPipeline.ts | INVESTIGATE (not read) | | | INVESTIGATE | | | |
| src/ui/components/PreviewPanel.ts (btn-pdf-preview) | preview panel UI | presentation | renders committed state | ADAPT | | | L |
| src/ui/components/Notice.ts (showNotice) | notices | presentation Notifier adapter | | PRESERVE | simple, verified in lazy-load experiment | | L |

## 7. Isolated PDF pipeline

| Current | Current responsibility | Proposed destination | Proposed responsibility | Disposition | Reason | Dependencies affected | Risk |
|---|---|---|---|---|---|---|---|
| src/pdf-preview/IsolatedPaginationHost.ts (365 lines; prewarm :57; ensureWarmFrame :83-96; invalidateFrame :98; run :104-201; createFrame :238-249; bootFrame check :269; watchdog :288-343) | iframe lifecycle, request queue, watchdogs | adapters/pagination-host | implements ArtifactRenderer port | PRESERVE (behind port) | warm frame, cancel and watchdogs verified (cancel 13-26 ms; lifecycle fixtures) | coordinator | M |
| src/pdf-preview/IsolatedPdfPreviewPipeline.ts | pipeline entry | adapters/pagination-host or removed if redundant | | INVESTIGATE | not read in full | | M |
| src/pdf-preview/PdfPreviewPaginationBudget.ts (estimatePdfPreviewBudget :12-; PRINT_STALL_MS 60 s; PRINT_STALL_WITH_IMAGES_MS 120 s; PRINT_CEILING_MS 45 min) | watchdog constants and an unused estimate | adapters/pagination-host (constants); estimate removed or moved to diagnostics | | ADAPT (estimate REMOVE candidate) | estimate has no consumer (verified) | diagnostics | L |
| src/pdf-preview/PdfPreviewFramePaginator.ts (new Previewer, queue.tick/enqueue) | paged.js driver in frame | adapters/pagination-host (frame side) | | PRESERVE | fixtures pass | | M |
| src/pdf-preview/PdfPreviewTocPageNumbers.ts | TOC page numbers | domain/compile or frame stage | materialises TOC numbers before artifact is frozen | PRESERVE | order verified (frame.ts:34, :46) | | L |
| src/pdf-preview/PdfPreviewMarginRenderer.ts | headers, footers | frame stage | | PRESERVE | verified in tests (source-only) — add behavioural test | | M |
| src/pdf-preview/PdfPreviewPrintTarget.ts (printArtifact; PRINT_RESOURCE_WAIT_MS 2 s; fonts.ready) | print into hidden target | presentation print adapter | | ADAPT | consumes artifact only | print | M |
| src/pdf-preview/PdfArtifactRenderer.ts (renderPdfArtifactContent) | artifact to DOM | shared between frame and print | | PRESERVE | single render path for artifact | | L |
| src/pdf-preview/PdfPreviewDiagnosticsLog.ts (MAX_ENTRIES 50) | diagnostics | adapters/diagnostics | no html or css logged | PRESERVE | | | L |
| src/pdf-preview/contracts.ts (clear-writer-pdf-preview-request) | message protocol types | ports/artifact-contract.ts | | PRESERVE | shared protocol | | M |
| src/pdf-preview/digest.ts (pdfDigest) | stylesheet digest for artifact key | domain/digest | | PRESERVE | | | L |
| src/pdf-preview/PdfPreviewPaginationBudget.ts estimate | see above | | | | | | |
| src/pdf-preview/IsolatedPaginationHost.ts message protocol | | ports | | ADAPT | keep protocol, add source check | | M |

## 8. Print and styles

| Current | Current responsibility | Proposed destination | Proposed responsibility | Disposition | Reason | Dependencies affected | Risk |
|---|---|---|---|---|---|---|---|
| src/print/PrintCssCompiler.ts (compilePdfArtifactPrintCss; flex 0 0 4ch) | print geometry | domain/print-css | pure CSS generation | PRESERVE | verified in tests (source-only; add behavioural) | artifact | M |
| src/styles/document-style-css.ts | shared preview and print CSS | domain/style | single generator | PRESERVE | one source of style | preview and print | L |
| src/ui/styles/global-defaults.css | UI tokens | presentation styles | | PRESERVE | | | L |
| check:styles script | style check | build gate | | PRESERVE | in deploy gate | | L |

## 9. Editor and settings

| Current | Current responsibility | Proposed destination | Proposed responsibility | Disposition | Reason | Dependencies affected | Risk |
|---|---|---|---|---|---|---|---|
| src/ui/editor-manager.ts (toggle, guides :112-164; subscriptions to custom styles :124-126; refreshPagination :126-127) | editor orchestration | presentation editor, with commands to session | | REPLACE (partially) | owns pagination refresh and settings subscriptions; move to coordinator | editor, preview | H |
| CodeMirror setup (src/editor/*) | INVESTIGATE (not read) | presentation | | INVESTIGATE | | | |
| src/config/defaults.ts (DEFAULT_APP_STATE) | default app state | domain/defaults (settings) and presentation defaults (editor prefs) | split document settings from editor preferences | ADAPT | editor preferences are excluded from .cwdoc (verified rule) | bundle, settings | M |
| Settings schema modules | INVESTIGATE (not read in full) | domain/settings | schema and migration | INVESTIGATE | | bundle compatibility | H |
| Image handling modules | INVESTIGATE (writeImage not serialised; AbstractWorkspaceSession.ts:383-393) | application image commands and adapters | | INVESTIGATE then ADAPT | | | M |

## 10. Drafts, repository, projects

| Current | Current responsibility | Proposed destination | Proposed responsibility | Disposition | Reason | Dependencies affected | Risk |
|---|---|---|---|---|---|---|---|
| DraftStore / DraftWriter | INVESTIGATE (not read in Phase 3) | | | INVESTIGATE | | | |
| repository module | INVESTIGATE | | | INVESTIGATE | | | |
| project-opening, project-flow-modal, project-backup-actions | INVESTIGATE (not read in Phase 3) | presentation flows and commands | | INVESTIGATE | | | |

## 11. Tests

| Current | Kind | Disposition | Reason | Migration |
|---|---|---|---|---|
| test/pdf-preview.test.cjs (11 tests) | source-text | REPLACE | asserts strings, not behaviour | behavioural tests against frame and artifact (TESTING_STRATEGY.md) |
| test/lazy-loading.test.cjs (6 tests) | source-text | REPLACE | same | behavioural test for retry |
| test/preview-lifecycle.test.cjs | source-text | REPLACE | same | coordinator tests |
| test/pagination-scale.test.cjs | source-text | REPLACE | same | benchmark plus behavioural test |
| test/trash, document-bundle, cwdoc-file-workspace, workspace-write-safety, mutation-coordinator, project-settings | behavioural | PRESERVE and ADAPT | outcomes are right; imports change | keep assertions, update imports |
| scripts/browser-smoke-fixtures.mjs (41 fixtures), scripts/release-browser-smoke.mjs | browser | PRESERVE | deploy gate; passes 41/41 | keep as is |
| test/fixtures/pagination-lifecycle-smoke.ts | browser | PRESERVE | frame lifecycle | keep |
| tsconfig.json (include: ["src"]) | config | ADAPT | 62 test TS files not typechecked | add tsconfig.test.json |

## 12. Dead code

| Item | Disposition | Reason |
|---|---|---|
| isFlagEnabled | REMOVE | no callers (verified) |
| reservePdfPreviewTocPageNumbers | REMOVE | no callers (verified) |
| PdfPreviewPaginationBudget estimate function | REMOVE candidate | no consumer (verified); keep constants |
| applyImageSetup ignored argument (PreviewController.ts:160) | ADAPT | signature misleads |
| About 60 single-call top-level functions | INVESTIGATE per function during migration | not a defect; inline only when the migration touches them |

## 13. Counts
- Modules classified in this map: about 55 significant files.
- Modules marked INVESTIGATE: DraftStore/DraftWriter, repository, project-opening, project-flow-modal, project-backup-actions, compile worker, IsolatedPdfPreviewPipeline, PreviewPipeline, CodeMirror setup, settings schema, image modules, other backup and platform helpers. These must be read before their migration stage is approved.
