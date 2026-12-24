# ClearWriter: Testing Strategy

Status: **Proposal. Not approved.**

Principles: test outcomes, not source text; business rules testable without a browser or filesystem; adapters testable alone; browser smoke stays in the deploy gate; test files are typechecked.

## 1. Test layers

| Layer | Scope | Runner | Runs in |
|---|---|---|---|
| Domain unit | pure rules (order, naming, trash, bundle rules, settings schema, compile stages) | node:test | npm test |
| Application | DocumentSession, commands, PreviewCoordinator with in-memory adapters and fake clock | node:test | npm test |
| Adapter contract | one suite run against InMemory, OPFS, LocalDirectory, CwdocFile | node:test with fakes for handles | npm test |
| Storage concurrency | concurrent mutations, forced interleaving with reducers | node:test | npm test |
| .cwdoc compatibility | fixtures from v1 files; manifest, SHA-256, version, schema checks; legacy ZIP import | node:test with fixture files | npm test |
| Compiler security | sanitiser payloads, golden HTML | node:test | npm test |
| Preview revision and cancellation | revision counter, stale-result rejection, cancel latency | node:test with fake frame | npm test |
| Browser integration | adapters and preview in a real browser; lazy-load recovery; print | Playwright, scripts/release-browser-smoke.mjs | deploy gate |
| End-to-end product workflows | create, edit, rename, move, trash, in-place save and reopen | Playwright | deploy gate (new fixtures) |

## 2. Domain unit tests
- Order: append, move, prune ghost entries after folder loss.
- Naming: collision-safe name generation for sections and images.
- Trash: move to trash, restore, restore on name collision.
- Settings schema: migration from schema version 5; reject newer.
- Bundle rules: manifest validation, SHA-256, size limit, minReaderVersion.
- Compile stages: each stage as a function, with golden HTML.

## 3. Application tests
- DocumentSession lifecycle transitions, including failed(save) and retry.
- Generation guard: a stale open result cannot change the current session.
- Close waits for pending commits (defect 2.x covered by 1e).
- Commit ordering per key; multi-key unit ordering.
- Settings reducer: concurrent flag survives rename (defect 2.3).
- PreviewCoordinator: revision increments; stale render rejected; committed index only when current; artifact only when revision and settingsEpoch match.

## 4. Adapter contract tests
Run one suite against every adapter:
- write, read, token change;
- conflict on stale token;
- move keeps token (defect 2.2);
- remove and restore;
- writeImage serialised with text writes where required (see D2);
- settings reducer under concurrency;
- flush and close semantics.

CwdocFileWorkspace additionally: whole-file write on save; auto-save for every mutation (defect 2.1); flush on hide.

## 5. Storage concurrency tests
- Forced-interleave for rename, delete, move, service rename (from Phase 3 experiments4.cjs, rewritten as behavioural tests, not source checks).
- Parallel image uploads and text edits on different keys complete without waiting on each other (measures the targeted-queue benefit; benchmark-dependent).
- Reproduce and assert the fix for the stale version after rename.

## 6. .cwdoc compatibility tests
- Fixtures: create v1 `.cwdoc` files now from current code and store them as golden fixtures before any change. These fixtures are the compatibility contract.
- Round trip: write, read, compare sections, images, settings, order.
- Integrity: modified file fails SHA-256; oversize fails size limit; newer version refused; settings schema newer refused.
- Settings-last order: a truncated write leaves a readable prior state where the adapter supports it (**[U]**, to be verified).
- Exclusions: trash, drafts, previews, PDF, editor preferences absent from the bundle.
- Legacy ZIP backup import.
- Empty folder: documented behaviour (currently lost; the test records and the decision decides).

## 7. Compiler security tests
- All 22 payloads from the Phase 3 experiment converted to committed fixtures, asserting output contains no script, handler, javascript: URL, iframe, form action, object data, meta refresh, base, or external link stylesheet.
- Class policy test (D4a) written after the decision.
- Style policy test (overlay) written after the decision.
- Golden HTML for the corpus used in stage 6.

## 8. Preview revision and cancellation tests
- Revision: edit during pagination cancels the job and does not commit its artifact.
- Settings change invalidates installed artifact.
- Cancel discards frame; next job renders clean (fixture exists; keep).
- Burst: three requests end in terminal states, one frame remains (fixture exists; keep).
- Cancel-latency benchmark re-run after stage 5; not a pass/fail gate until a threshold is agreed.

## 9. Browser integration tests
- Lazy-load recovery: first click after failed load recovers after network restore (new; replaces the Phase 3 experiment).
- Print: artifact print uses the committed artifact only.
- Click-to-source navigation after preview refresh (keep existing first-block fixture).
- The 41 current fixtures are kept.
- Deploy gate runs the full browser smoke suite (deploy.yml:42, authoritative).

## 10. End-to-end product workflows
New fixtures, each a user story:
- Create project, add sections, reorder, rename, reopen.
- Create folder, move section into it, save, reopen (folder behaviour documented).
- Upload image, save, reopen; image present.
- Delete section, restore from trash.
- In-place open, edit, delete with no flush, reopen (after defect 1c fix).
- Import legacy ZIP backup.
- Export `.cwdoc`, reopen, verify content.

## 11. Mapping of existing contracts to future test locations

| Contract (CONTRACT_AND_TEST_MATRIX.md) | Current test | Future location | Layer | Change |
|---|---|---|---|---|
| Writes per path serialised | workspace-write-safety | test/adapters/contract/serialisation.test.ts | contract | keep outcome, move |
| Write after read conflict | workspace-write-safety | test/adapters/contract/conflict.test.ts | contract | keep |
| Rename clears version record | none | test/application/rename.test.ts | application | new (defect 2.2) |
| Delete clears version record | workspace-write-safety | test/adapters/contract/delete.test.ts | contract | keep |
| Image writes serialised | none | test/storage/concurrency/images.test.ts | storage | new |
| Settings atomic | project-settings | test/application/settings.test.ts | application | keep outcome; add race (2.3) |
| Settings snapshot serialised | none | test/storage/concurrency/settings.test.ts | storage | new |
| Trash restore | trash | test/domain/trash.test.ts | domain | keep, move to pure |
| .cwdoc round trip | document-bundle | test/compat/cwdoc-roundtrip.test.ts | compat | keep, add v1 fixtures |
| Bundle integrity | document-bundle | test/compat/cwdoc-integrity.test.ts | compat | keep |
| Newer version refused | document-bundle | test/compat/cwdoc-version.test.ts | compat | keep |
| Empty folder survives | none | test/compat/cwdoc-folders.test.ts | compat | new (decision pending) |
| Editor settings excluded | document-bundle | test/compat/cwdoc-exclusions.test.ts | compat | keep |
| Legacy ZIP import | document-bundle | test/compat/legacy-zip.test.ts | compat | keep |
| In-place text auto-save | cwdoc-file-workspace | test/adapters/cwdoc/autosave.test.ts | contract | keep |
| In-place non-text auto-save | none | test/adapters/cwdoc/autosave.test.ts | contract | new (defect 2.1) |
| Flush before hide and switch | none | test/browser/in-place-hide.spec | browser | new |
| Close flushes pending save | none | test/application/close.test.ts | application | new (1e) |
| Activation generation guard | preview-lifecycle (source) | test/application/generation.test.ts | application | replace source test |
| updateSettings saves before applying | project-settings | test/application/settings.test.ts | application | keep |
| Order on append | project-settings | test/domain/order.test.ts | domain | keep, move |
| Sanitiser removes script and handlers | browser smoke fixtures | test/compiler/security.test.ts | compiler | new (22 payloads) |
| Class and style policy | none | test/compiler/policy.test.ts | compiler | new after D4a |
| Preview and print share CSS | pdf-preview (source) | test/domain/print-css.test.ts | domain | replace source test |
| Pagination jobs serialised | pagination-lifecycle fixture | test/browser/pagination-lifecycle.spec | browser | keep |
| Cancel discards frame | pagination-lifecycle fixture | same | browser | keep |
| Repeated runs stable | pagination-lifecycle fixture | same | browser | keep |
| Page size change not inherited | pagination-lifecycle fixture | same | browser | keep |
| Stall and ceiling watchdogs | pagination-scale (source) | test/pdf/watchdog.test.ts | adapter | replace source test; fake timers |
| Revision: edit cancels pagination | none | test/application/preview-revision.test.ts | application | new |
| Warm frame reused | none | test/browser/pagination-lifecycle.spec | browser | new assertion |
| Frame reply origin and source | none | test/pdf/host-protocol.test.ts | adapter | new |
| Lazy load succeeds | lazy-loading (source) | test/browser/lazy-load.spec | browser | replace source test |
| Lazy load recovers after failure | none | test/browser/lazy-load.spec | browser | new (defect 2.4) |
| TS test files typechecked | none | tsconfig.test.json in validation | config | new |

## 12. Validation pipeline (proposed)
1. typecheck src (existing)
2. typecheck test (new)
3. check:styles (existing)
4. build (existing) then check:bundle (existing; build must precede)
5. npm test (unit, application, contract, compat, compiler security)
6. browser smoke suite, all fixtures (deploy.yml:42)
7. new browser fixtures for defects and end-to-end workflows

## 13. Rules
- No new test may assert source text for application behaviour. Source-text checks are allowed only for build-time invariants (for example that a generated stylesheet exists).
- Every defect fix ships with a test that fails before the fix.
- Golden files are regenerated only with an explicit diff review.
- Benchmarks are reported, not gated, until a threshold is agreed.

## 14. Items needing approval
- Adding tsconfig.test.json (no new dependency; it reuses the existing TypeScript).
- Golden fixture creation from current code (stage 0).
- Whether the cancel-latency benchmark becomes a gate.
