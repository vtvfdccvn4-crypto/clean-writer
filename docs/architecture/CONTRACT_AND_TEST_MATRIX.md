# ClearWriter: Contract and Test Matrix (origin/main c71e537)

Legend. Type: U = unit (node:test, behavioural), S = source-text assertion only, I = integration (Vite SSR harness or in-memory session), B = browser smoke (Playwright). Status: Holds / Defect / Unverified.

## 1. Storage contracts

| Contract | Implementation | Tests | Type | Status | Gap |
|---|---|---|---|---|---|
| Writes to one path are serialised | AbstractWorkspaceSession.ts:70-77 | workspace-write-safety | U | Holds | Not tested for writeImage (not serialised) |
| Write after read detects conflict | :115-134 | workspace-write-safety | U | Holds | |
| Rename clears old version record | :156-196 (missing) | none | - | Defect (2.2) | Needs regression test |
| Delete clears version record | :245-272 (:270) | workspace-write-safety | U | Holds | |
| Image writes serialised | :383-393 (not serialised) | none | - | Unverified risk | Test concurrent writeImage |
| Settings mutation atomic | InMemoryWorkspace :98-103; rename via mutation-coordinator :20-58 | project-settings | U | Defect (2.3) | Race test missing |
| Settings snapshot write serialised | InMemoryWorkspace :94-96 not serialised | none | - | Defect (2.3) | |
| OPFS and directory settings serialised per write | OPFSWorkspace :47-52, LocalDirectoryWorkspace :49-58 | none under concurrency | - | Unverified | Browser concurrency test |
| Trash restore | AbstractWorkspaceSession :324-350 | trash | U | Holds | |

## 2. Document bundle and in-place contracts

| Contract | Implementation | Tests | Type | Status | Gap |
|---|---|---|---|---|---|
| .cwdoc round trip keeps sections, images, settings | document-bundle.ts :70-104, :195-217 | document-bundle | U | Holds | |
| Bundle integrity (size, version, schema, SHA-256) | :115-165 | document-bundle | U | Holds | |
| Newer-version files refused | :115-165 | document-bundle | U | Holds | |
| Empty folder survives round trip | not written | none | - | Defect (2.8) | Ghost order entry |
| Editor settings excluded from bundle | :174-184 | document-bundle | U | Holds | |
| Old ZIP backups still importable | parse path | document-bundle | U | Holds | |
| Text edits auto-save in place (1.5 s) | CwdocFileWorkspace :36-59 | cwdoc-file-workspace | U/I | Holds | |
| Image, rename, delete auto-save in place | not scheduled | none | - | Defect (2.1) | Needs auto-save test |
| Flush before hide and before switching | document-in-place.ts :23-33, :74 | none | - | Unverified (behaviour) | Browser visibility test |
| Close flushes pending save | ProjectSessionStore :192-197 (no flush) | none | - | Defect risk | |
| Save dialogs for .cwdoc in real browser | n/a | none | B | Unverified | |

## 3. Lifecycle and services

| Contract | Implementation | Tests | Type | Status | Gap |
|---|---|---|---|---|---|
| Activation generation guards stale results | ProjectSessionStore :81-104 | preview-lifecycle | S | Holds (by reading) | Source-text test only |
| updateSettings saves before applying | :106-109 | project-settings | U | Holds | |
| Stale-read guard in snapshot read | ProjectService :378-400 | none direct | - | Unverified | |
| Order list maintained on append | ProjectService :182 | project-settings | U | Holds | Ghost entries after folder loss |
| Service rename race with settings | ProjectService.renameSection | experiment only | - | Defect (2.3) | |

## 4. Compilation and sanitisation

| Contract | Implementation | Tests | Type | Status | Gap |
|---|---|---|---|---|---|
| Script, handlers, javascript: URLs removed | compiler/index.ts :13-59 | browser smoke fixtures; experiment (22 payloads) | I | Holds | Experiment not in repo test |
| Class names pass through | documentSchema :17-19 | none | - | Known behaviour | Collision with app classes |
| Inline style on img passes through | :27 | none | - | Known behaviour | Overlay risk Unverified |
| Preview and print share one CSS generator | src/styles/document-style-css.ts | pdf-preview (S) | S | Holds (by reading) | |

## 5. Preview and pagination

| Contract | Implementation | Tests | Type | Status | Gap |
|---|---|---|---|---|---|
| Pagination jobs serialised | IsolatedPaginationHost queue | pagination-lifecycle-smoke fixture | B | Holds | |
| Cancel discards frame; next job clean | IsolatedPaginationHost :98-201 | lifecycle smoke; cancel-cost experiment | B/I | Holds | |
| Repeated runs do not accumulate CSS | warm frame | lifecycle smoke fixture | B | Holds | |
| Page size change does not inherit old rules | lifecycle smoke fixture | B | Holds | | |
| Stall and ceiling watchdogs | budget constants; host :288-343 | pagination-scale (S) | S | Holds (by reading) | Behaviour under real stall not tested |
| Budget estimate drives decisions | none | none | - | Defect (informational only) | Decide to enforce or remove |
| Settings change refreshes paginated preview | controller :165; coordinator :115-121 | pdf-preview (S) | S | Holds (by reading) | Source-text only |
| Warm frame reused across jobs | :83-96 | none | - | Holds | Structure review claim was stale |
| Sanitised payloads cannot run in frame | sanitizer and frame | browser smoke | B | Holds | |
| Frame reply checked for origin and source | host :269 | none | - | Holds (by reading) | Frame-side check origin-only |
| Typing burst supersedes stale jobs | PreviewCoordinator :74-79 | none | - | Measured (430 ms waste per job at 600 sections) | |

## 6. Lazy loading and boot

| Contract | Implementation | Tests | Type | Status | Gap |
|---|---|---|---|---|---|
| Writing tools load on demand | app.ts :166-213 | lazy-loading (S) | S | Holds | |
| Failed chunk load shows one notice | app.ts :173-213 | lazy-lazy experiment (Playwright) | B | Confirmed | Only first click notified |
| Failed load recovers without reload | memoised promise :166-170 | none | - | Defect (2.4) | |
| Settings lazy import | settingsReady :132-134 | none | - | Holds (by reading) | Same failure mode as 2.4 |

## 7. Build, deploy and test infrastructure

| Contract | Implementation | Tests | Type | Status | Gap |
|---|---|---|---|---|---|
| npm test (unit suite) | test/*.test.cjs | 417 tests | U | 417/417 pass | 22 tests source-text only |
| Browser smoke suite | scripts/release-browser-smoke.mjs; 41 fixtures | 41 fixtures | B | 41/41 pass | |
| First-block navigation fixture | smoke fixture | 1 | B | Passes on main | Memory said it timed out; reconcile |
| Deploy verify job runs typecheck, styles, build, bundle, npm test | .github/workflows/deploy.yml | CI | - | Holds | |
| Deploy verify job runs browser smoke | deploy.yml:42 | CI | - | Holds (workflow authoritative; memory note stale) | None |
| Deploy needs verify | deploy.yml:45 | CI | - | Holds | |
| TypeScript test files typechecked | tsconfig include: ["src"] | none | - | Defect (W8) | 62 files excluded |
| Build order: build before check:bundle | package.json, deploy.yml | release:prep | - | Holds | |

## 8. Test quality summary

| File | Tests | Kind | Assessment |
|---|---|---|---|
| pdf-preview.test.cjs | 11 | S (regex on source) | Verifies strings exist, not behaviour |
| lazy-loading.test.cjs | 6 | S | Same |
| preview-lifecycle.test.cjs | n/a | S | Same |
| pagination-scale.test.cjs | n/a | S | Same |
| trash, document-bundle, cwdoc-file-workspace, workspace-write-safety, mutation-coordinator, project-settings | behavioural | U/I | Good; gaps listed above |

## 9. Priority gaps to close before any refactor

1. Regression tests for: rename version record (2.2), settings race (2.3), in-place non-text auto-save (2.1), lazy-load recovery (2.4).
2. Behavioural replacements for the 22 source-text tests.
3. Extend tsconfig to typecheck test/ (W8).
4. Deploy gate: no code gap. deploy.yml is authoritative; the coordinator is correcting the stale memory note.

No tests or code were changed in Phase 3.
