# ClearWriter: Current Architecture Map (as of origin/main c71e537)

This map describes the code as it is, verified by reading source and by the experiments in the Phase 3 report. File references are `path:line`.

## 1. Layers

```
 UI (src/ui, src/preview, src/boot)
   |  PreviewController / PreviewCoordinator / DocumentRenderCoordinator
   |  editor-manager.ts, PaginatedPreviewRenderer.ts, setupPdfPreview.ts
   v
 Services (src/services)
   |  ProjectService (singleton via projectServiceFor(state))
   |  ProjectSessionStore (closed | activating | open, generation counter)
   v
 Platform / storage (src/platform)
   |  AbstractWorkspaceSession (serialised writes, knownVersions, sectionCache)
   |  adapters: InMemoryWorkspace, OPFSWorkspace, LocalDirectoryWorkspace,
   |            CwdocFileWorkspace (in-place .cwdoc write-back)
   |  mutation-coordinator.ts (runCoordinatedMutation)
   v
 Backup / bundle (src/backup)
   |  document-bundle.ts: .cwdoc ZIP with manifest and SHA-256 per file
   |
 Compiler (src/compiler)           PDF pipeline (src/pdf-preview, src/print)
   unified: remark -> rehype       IsolatedPaginationHost -> hidden same-origin
   rehypeRaw -> rehypeSanitize      iframe (index.html?pdf-preview=true)
   -> rehype-stringify              Paged.js 0.4.3, budget constants
```

## 2. Startup

1. `main.ts` loads and calls `bootApp` (src/boot/app.ts:86).
2. `settingsReady` (:132-134) is a memoised dynamic import of the settings module.
3. `writingToolsReady` (:166-170) is a memoised dynamic import of the writing tools; the click interceptor (:173-213) uses it. A rejected import is memoised too (see Finding 2.4).
4. `restoreInitialWorkspace` (:217) restores the last workspace.
5. `__CLEAR_WRITER_READY__` is set for the test harness (:24-28, :101, :219).

## 3. Document lifecycle

```
closed --activate--> activating --ready--> open --close (no flush)--> closed
                         |                   ^
                         +-- failure -> closed
```
- `ProjectSessionStore.activate` (:81-104). Each activation increments a generation counter; stale completions are discarded.
- `updateSettings` saves, then applies (:106-109).
- `close` does not flush pending auto-saves (:192-197).
- `ProjectService` guards reads against stale generations (readProjectSnapshot :378-400). Section operations go through the workspace session. `_appendOrder` (:182) maintains the order list.

## 4. Storage and persistence

- **Reads:** `readSection` (AbstractWorkspaceSession.ts:94-108) records the version for conflict detection.
- **Writes:** `writeSectionChecked` (:115-134) compares versions; `serializedWrite` (:70-77) queues per path.
- **Rename:** `renameSection` (:156-196) moves the file and settings. It does not forget the old version record.
- **Move:** `moveSection` (:198-243).
- **Delete:** `deleteSection` (:245-272) forgets the version record (:270).
- **Trash:** restore path (:324-350).
- **Images:** `writeImage` (:383-393) is not serialised.
- **Settings:** `mutateSettings` is the serialised entry point. `writeSettingsSnapshot` (InMemoryWorkspace.ts:94-96) is not. Rename and delete use `runCoordinatedMutation` (mutation-coordinator.ts:20-58), which reads settings once and writes back a clone of that snapshot.

### 4.1 In-place .cwdoc flow
```
edit -> serializedWrite -> scheduleSave (1500 ms debounce)
                              |
             flush() on visibilitychange hidden (document-in-place.ts:23-33)
             flush() before switching documents (openDocumentInPlace :74)
                              |
                writeToFile: lastModified check -> writeHandle (CwdocFileWorkspace.ts:61-84)
```
Only text section writes reach `scheduleSave` automatically. Image, rename, and delete wait for an explicit flush (experiment result).

## 5. .cwdoc bundle

- **Write:** `createDocumentBundle` (document-bundle.ts:70-104) and `createDocumentFromSource` (:195-217). Writes the Markdown sections, images, and assets, with settings last. Excludes trash, drafts, previews, PDF/Word output, folder handles, editor preferences.
- **Read:** `parseDocumentBundle` (:115-165) checks size, bundleVersion/minReaderVersion, settingsSchemaVersion, and SHA-256 per file. `settingsWithoutEditorSetup` (:174-184) strips editor-only settings.
- **Folders** are not written. Their `order` entries survive (ghost entries).
- Older plain ZIP backups remain importable.

## 6. Compilation

```
Markdown
  -> unified().use(remark-parse).use(remark-gfm)
  -> custom remark plugins
  -> remark-rehype
  -> rehype-raw
  -> rehype-sanitize (documentSchema, src/compiler/index.ts:13-32)
  -> post-sanitize rehype plugins (:52-59)
  -> rehype-stringify
```
- `compileMarkdown` (:89) returns HTML for live preview and export.
- `compilePreviewDocument` (:98-128) returns HTML plus metadata. Used by the budget estimator.
- documentSchema allows class on every element and style on img (:17-19, :27). Script and event handlers are removed.

## 7. Live preview flow

```
edit -> DocumentRenderCoordinator.refreshPreviewForEdit (:450)
     -> compileMarkdown
     -> PreviewController.scheduleRender (:244-267)
     -> render into the preview pane; CommittedPreviewIndex records filePath
```
- `PreviewCoordinator.beginRevision` (:74-79) calls `controller.invalidatePendingRender`.
- Click-to-source navigation uses the committed index. A stale single-document render can commit an index without `filePath` (documented root cause from project memory; Unverified in current code).

## 8. Paginated preview and print flow

```
PreviewController (mode 'paginated') / DocumentRenderCoordinator
  -> forceRenderIsolated (PreviewController.ts:301-364)
     commit happens synchronously after await; abort check at :324
  -> PaginatedPreviewRenderer.requestPrintArtifact
  -> IsolatedPaginationHost.requestPrintArtifact
       serial queue; ensureWarmFrame (:83-96); invalidateFrame on abort (:98)
       watchdogs: stall (PRINT_STALL_MS 60 s, with images 120 s), ceiling 45 min
       postMessage to frame (:341); reply checked for origin and source (:269)
  -> src/boot/pdf-preview-frame.ts
       paginatePreviewFrame; materialises list markers, then TOC numbers, then artifact
  -> PdfArtifact (frozen) -> PdfArtifactRenderer -> print target (printArtifact)
```
- The frame is same-origin and unsandboxed (createFrame :238-249).
- Frame-side request check is origin-only (pdf-preview-frame.ts:21).
- PdfPreviewPaginationBudget.estimatePdfPreviewBudget returns an estimate. No branch enforces it.
- Settings changes (page setup, custom styles) invalidate the installed artifact through `refreshPaginatedPreview` (controller) and `schedulePaginatedRefresh` (coordinator, rAF).

## 9. Settings and page setup

- Settings are a `settings.json` in the workspace.
- Listeners: `state.onCustomStylesChanged`, `state.onCustomBlockStylesChanged` (editor-manager.ts) trigger refresh.
- Print CSS comes from one generator: src/styles/document-style-css.ts (preview and print share it). Artifact physical geometry is owned by PrintCssCompiler (compilePdfArtifactPrintCss).

## 10. Global state and singletons

- `state` (src/state.ts) with memoised `current` (:48-58).
- Module-level `projectSession` and `ProjectService` singleton (ProjectService.ts:376).
- Lazy chunks: settings, writing tools, PDF preview pipeline. Each memoised; failure is memoised as well.

## 11. Dead or unused code

- `isFlagEnabled`: no callers.
- `reservePdfPreviewTocPageNumbers`: no callers.
- About 60 top-level functions have a single call site (candidate for inlining; not a defect).
- 62 TypeScript files under test/ are not covered by tsconfig (include: ["src"]).

## 12. Diagram: component dependency (simplified)

```
main.ts -> boot/app.ts -> state.ts
                       -> services/ProjectService -> services/ProjectSessionStore
                                                  -> platform/* (workspaces)
                                                  -> backup/document-bundle
          -> ui/editor-manager -> preview/PreviewController -> compiler/index
                                                          -> pdf-preview/IsolatedPaginationHost
                                                                -> boot/pdf-preview-frame (iframe)
```
