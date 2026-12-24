# ClearWriter: Migration Strategy

Status: **Proposal. Not approved. Not ready for implementation. Nothing has been started.** Implementing any stage, including pure infrastructure, does not approve the persistence protocol or any decision. This document does not override `TARGET_ARCHITECTURE.md` or `ARCHITECTURE_DECISIONS.md`; where they differ, they win.

Aligned with `TARGET_ARCHITECTURE.md` Revision 7 (cited as TA §n) and `ARCHITECTURE_DECISIONS.md` (engineering decisions D1–D9 and D4a). Product decisions D-1 to D-39 (with a hyphen) are listed in TA §19a.

**Naming note.** Earlier review text used "D-4", "D-4a" and "D-6" for compiler extraction, output change and pagination host. In the register these are **D4, D4a and D6**. In TA §19a, D-4 and D-6 are different product decisions (the unsaved-content crash window and content conflicts). This document uses D4, D4a and D6 for the register decisions.

**Proposals not yet in the authoritative documents.** This document proposes one item that is not in TA §19a or the register: **D-40, the rollback guard** (section "D-40 proposal"). Before D-40 can be a prerequisite for implementation, it must be added to TA §19a and to the register, and the product owner must approve it. Until then, every gate that depends on it is closed.

Principles: vertical slices; each stage leaves the product working; the standard `npm test` command and the browser smoke suite (41 fixtures, run by deploy.yml:42) stay green at every stage; each change set has a stated rollback; no stage changes the `.cwdoc` v1 format or the settings schema.

## Gates that apply to every stage

- Typecheck of `src`, and of `test` once stage 0 adds it; `check:styles`; build, then `check:bundle`; `npm test`; browser smoke 41/41.
- Every defect fix ships with a test that fails before the fix and passes after it (stage 0 provides it; the fix moves it into the standard suite).
- No change set merges to `main` without its stage gate, because merging deploys to users.
- **Read-back verification** in any acceptance criterion proves only that the written bytes can be read back. It does not prove crash durability, atomicity, or protection against external writers (TA §12.5, §16a).

---

## Stage 0. Safety net

1. **Objective.** Make the defects, lifecycle contracts and crash tables testable before any product change.
2. **Test-suite separation.** Reproductions of known defects live in a separate **pending suite** (`test/pending/`, run by its own command, for example `npm run test:pending`). `npm test` does not run it, so the standard suite stays green. Each pending test names its defect and the change set that fixes it. The pending command is expected to fail until the fix lands; it is reported, not gated. When a fix lands, its test moves into the standard suite in the same change set, which shows "fails before, passes after".
3. **Pending regression tests.** One per defect:
   - 2.1 in-place `.cwdoc` save not scheduled for non-text mutations (fixed in 1c);
   - 2.2 stale version record after rename (1b);
   - 2.3 settings lost update under forced interleaving, against every adapter including InMemory (1a);
   - 2.4 sticky lazy-load failure (1d);
   - 2.8 folder ghost order entry (fix stage assigned only after its behaviour is decided; see "Defect 2.8");
   - close does not flush: close after an edit, then reopen, must show the edit (1e);
   - `.cwdoc` save ordering: a slower earlier save must not overwrite a later save (1c);
   - `.cwdoc` retry after failure uses the latest accepted state (1c).
4. **Other changes.** `tsconfig.test.json` and typechecking of `test/`. Golden `.cwdoc` v1 fixtures and a golden-HTML corpus generated from current code. A fault-injection harness for the in-memory file system that can stop at any boundary (a), (b) or (c) of TA §11. A test recording whether the current code ignores unknown files at the project root other than `settings.json` (input to the D-40 proposal; it does not replace D-40).
5. **Acceptance.** Each defect has a pending test that fails on current code. `npm test` is green. `test/` typechecks, or its errors are listed and triaged.
6. **Rollback.** Revert the test changes. No product code changes.

## Stage 0b. Browser and adapter experiments (no product code)

- **Blocking for approval of the persistence architecture (D2, D9):** A-1 (atomic overwrite), A-26 (commit ordering across files), A-27 (`getFileHandle` create and lookup behaviour), A-28 (non-recursive removal of a non-empty directory). TA §20, §22, §24.
- **Also required:** A-2, A-3, A-4, A-8, A-11, A-21, A-23, A-25, A-29.
- Results are recorded in the audit folder. No result is assumed here. A negative A-26 result makes automatic recovery consent-based (TA §8.5), and the product owner must accept that experience as part of the D2 approval.

---

## Stage 1. Narrow defect fixes (in place)

Each fix is a separate change set inside the existing architecture. No DocumentSession is introduced. Gate: approval of the defect fixes (D8 for 1a; D7 for 1d; the others as narrow fixes under the current design).

### 1a. Settings reducer (D8)

- **Scope.** Rename, delete and service rename, which today write a settings clone read earlier (defect 2.3).
- **Contract, for every adapter including InMemory:**
  1. acquire the adapter's settings update lock;
  2. read the latest persisted settings;
  3. apply the operation's reducer;
  4. write the result;
  5. read back and verify that the written bytes are present;
  6. release the lock.
  The lock covers the whole read-modify-write. Every settings writer in the adapter takes the same lock. The lock is per open workspace; it does not cover other tabs or programs (TA §12.5).
- **Acceptance.** The forced-interleave test for 2.3 passes against InMemory, OPFS and LocalDirectory (and CwdocFile through its in-memory base), and moves to the standard suite.
- **Risk.** Low to medium. **Rollback.** Revert the change set.
- Stage 3 replaces this with the per-cycle merge (TA §5.3–§5.8).

### 1b. Version record on rename

Move the version record from the old path to the new one in renameSection (AbstractWorkspaceSession.ts:156-196). Acceptance: the 2.2 test passes. Risk: low. Rollback: revert.

### 1c. `.cwdoc` save scheduling, ordering and retry

- **Every mutation schedules a save:** text, image, rename, move, delete, restore and settings. Today only `serializedWrite` schedules one (CwdocFileWorkspace.ts:36-59).
- **Mutation sequence.** Each accepted mutation increments a counter. A whole-file write records the counter value at the moment it takes its bytes; that value is the sequence the write contains.
- **Saves are serialised.** One whole-file write at a time. A later write starts only after the earlier one settles, so a slower earlier write can never land after a later one.
- **Failure and retry.** A failed write leaves the document dirty, reports through `onSaveError`, and shows *Save failed*. It is never reported as saved. A retry takes fresh bytes from the latest accepted state; it never re-sends the bytes of the failed attempt.
- **Acceptance.** The 2.1, save-ordering and retry tests pass. Risk: low. Rollback: revert.

### 1d. Lazy-load retry

Clear the memoised promise on rejection and show a retry action (app.ts:166-170). Acceptance: the 2.4 test passes. Risk: low. Rollback: revert.

### 1e. Close and switch await the flush

**Sequence for close and document switch (all adapters, aligned with TA §23.1):**
1. Atomically enter the closing state.
2. Reject new mutations with a notice and make the editor read-only.
3. Drain every previously accepted mutation and every queued or in-flight persistence operation, waiting until each has settled.
4. Await the adapter flush:
   - **folder adapters (OPFS, LocalDirectory; InMemory in tests):** no accepted operation remains unresolved;
   - **`.cwdoc`:** the flush records the mutation sequence S accepted before step 1 and resolves only after a whole-file write containing at least S (1c) has completed successfully. Because intake is closed in step 2, no mutation after S exists while closing.
5. Close or switch only after steps 3 and 4 succeed.
6. If any operation or the flush fails, cancel the transition, return to the open state with intake re-enabled, keep the document (dirty and retryable for `.cwdoc`), and show *Save failed* with the failing item.

Outside closing, a `.cwdoc` flush covers the sequence accepted when it is requested; later mutations are covered by a later flush (1c).

**Both:**
- While unsaved changes exist, the page registers a `beforeunload` warning. Export remains available when a save fails.
- **Limits preserved from Revision 7.** Awaiting the flush does not protect against browser or operating-system termination. A `.cwdoc` write is not known to be atomic (A-1); termination during a write may leave a torn file, which is refused on open and cannot be recovered (TA §12.4). Trash in a `.cwdoc` lasts only for the session (TA §12.4, D-37). Changes since the last completed write are lost on termination (TA §19a, D-4).
- **Acceptance.** The close-flush test passes for every adapter. Risk: low to medium. Rollback: revert.

Stage 1 depends on 1c before 1e for `.cwdoc`. Completion: every stage-1 pending test has moved to the standard suite and passes; smoke 41/41.

---

## Stage 2. Pure domain extraction (no behaviour change)

- Extract order, naming, trash rules, bundle-manifest validation, fold keys (TA §6.7), and the settings edit vocabulary and `merge3` (TA §5.3, §5.6), as pure functions.
- Acceptance: existing tests pass unchanged; new unit tests; no source-text tests. Rollback: per module. Completion: domain modules import nothing from platform, services, ui or state.

## Defect 2.8 (folder ghost order entry): behaviour to be decided

- **Coverage now.** The stage 0 pending test reproduces the defect. It stays in the pending suite until a fix is assigned.
- **Not resolved by a general rule.** TA §5.6 drops missing paths only in the `order`-conflict replay fallback. It does not support removing every missing `order` entry on each settings write, and such cleanup depends on a filesystem listing, so it is not a pure domain function. This strategy does not introduce it.
- **Folder workspaces.** Whether an `order` entry for a folder that no longer exists on disk is dropped, kept and shown, or offered for removal is undecided. TA has no protocol for it; it needs a TA update and a product decision before implementation.
- **`.cwdoc`.** Empty folders do not survive a round trip today (TA §14.4). The behaviour there is the subject of **D-15** (recommended option B: keep empty folders in the session and warn on save). The ghost entry after a `.cwdoc` round trip must follow whatever D-15 decides, and must not contradict it.
- **Assignment.** Once D-15 is decided and the folder-workspace behaviour is recorded in TA and approved, the fix is assigned: to stage 1 as a narrow fix if it fits the current design, otherwise to stage 3 within the cycle protocol. Until then it has no implementation stage.

---

## Stage 3a.1. Pure marker infrastructure

1. **Objective.** Pure functions only: strict parsing and canonical form (TA §8.2), history validation (§8.3), binding validation (§8.4), the disagreement table as a function from parsed histories to findings (§8.6), cleanup ordering (§8.7) and ownership rules (§8.8, §8.9), with unit tests and the A-29 corpus.
2. **Not included.** No adapter integration. No file is read or written. No operation writes markers.
3. **Prerequisites.** Stage 2. Permission to write this code only. It does not need, and does not imply, approval of D2 or D9; it can be discarded if the protocol is not approved.
4. **Acceptance.** Every row of TA §8.6 and every parsing rule of §8.2 has a test.
5. **Rollback.** Revert; nothing depends on it.

## Stage 3a.2. Marker integration with adapters (isolated fixtures only)

1. **Objective.** Create-if-absent (TA §12.6), marker creation, reading and writing through WorkspaceStore for OPFS and LocalDirectory, and recovery analysis (TA §10.1) in report-only mode.
2. **Prerequisites (consistent with TA §24 and the register's D2 and D9 conditions).**
   - Stage 3a.1.
   - Results for A-1, A-26, A-27 and A-28.
   - Approval of D2 and D9.
   - Product decisions D-32, D-35, D-36, D-37 and D-39 made: exactly the five listed in TA §24 for D2 and D9 approval.
3. **Restrictions.**
   - Markers are created, read and written only in isolated test fixtures and test folders.
   - **No production document receives an intent marker during this stage.** Marker writing is not reachable from any user operation.
   - No production operation depends on marker recovery. Recovery analysis on real documents, if enabled, only reports and never acts.
4. **Acceptance.** Contract tests for the marker capability (see "Adapter contract tests"); recovery analysis reports correctly on fault-injected fixture folders.
5. **Rollback.** Revert. Because no production document has a marker, reverting leaves no document past the rollback boundary.

---

## D-40 proposal: rollback guard (requires formal incorporation and approval)

**Status.** Proposed here only. **Not in TA §19a, not in the register, not approved.** Required documentation updates before it can gate anything: add D-40 to TA §19a and §16a/§19 as a deployment constraint, and add it to the register under D2. Until then, stage 3 cannot start.

**Scope.** A change to the old persistence implementation, shipped and deployed before any production document can receive a marker:
1. Detect every reserved marker and temporary filename pattern in TA §8.1 at the project root: `.cw-op-<opId>.p<NNN>.json`, `.cw-op-<opId>.fin.json`, `.cw-cy-<cycleId>.p<NNN>.json`, `.cw-cy-<cycleId>.fin.json`, `.cw-op-<opId>.t<k>`, `.cw-op-<opId>.new`, and, conservatively, any root name whose fold key starts with `.CW-` (TA §6.7).
2. **Fail closed:** if the root listing cannot be completed (error, permission, timeout), treat the document as containing markers.
3. Open affected documents **read-only**.
4. Show a clear notice that the document needs a version of ClearWriter that supports recovery.
5. The old persistence implementation never writes to such a document: no content writes, settings writes, trash, restore or `.cwdoc` save paths that would touch it.

**Acceptance criteria.**
- Tests with valid markers of each pattern, malformed and torn markers, unrelated `.cw-` files, and a listing failure: each opens read-only with the notice.
- Tests that every write path is refused for such a document.
- A document with no reserved names opens normally.

---

## Stage 3. DocumentSession, cycles and adapters (D1, D2, D8, D9)

1. **Objective.** DocumentSession lifecycle (TA §23.1), content lane, structure cycles (TA §5), step protocols (TA §7), recovery (TA §10).
2. **Prerequisites.** Stages 1, 2, 3a.1 and 3a.2 (with all of 3a.2's prerequisites). Approval of D1. Product decision D-38 (blocked-operation choices, TA §19a, §6.5) made, because stage 3 implements blocked operations. D-40 incorporated into the authoritative documents, approved, and its guard **deployed to production** before the first production marker is written. Contract suite for all four adapters.
3. **Changes.** Strangler approach: DocumentSession sits behind the ProjectService API as a facade. Operation groups move one per change set: settings-only; create; rename and move; trash and restore; images; folder operations; swap. Each group ships with its TA §11 crash table as fault-injection tests at every boundary.
4. **Acceptance.** Contract suite green for every adapter; crash-table tests green for the moved group; smoke 41/41.
5. **Risks.** High: routing drift between old and new paths; recovery defects.

### 3.1 Routing: one owner per document

- **Ownership is per document, not per operation group.** When a document is opened, the facade chooses **one** owner for all its persistence until it is closed: the old implementation or DocumentSession. The two never both write to the same open document.
- **Compatibility mode.** While only some groups have moved, a document owned by DocumentSession runs every group through DocumentSession. Groups not yet moved run their old operation code called **only from DocumentSession's structure lane**, one at a time, with no markers. Compatibility operations must not dispatch independently through ProjectService, must not take their own queue or lock, and must not acquire a second persistence owner. DocumentSession remains the sole owner for that document.
- **Choosing the owner.** A feature switch selects the owner for documents that have not crossed the boundary below. A document that has crossed it is always owned by DocumentSession, whatever the switch says.

### 3.2 Hard rollback boundary and deployment constraint

- **Boundary.** A document crosses the boundary when it accepts its first new-protocol operation that writes a production intent marker (a parent phase 0, TA §8.5).
- **Before the first production marker is written anywhere,** rolling back to the old implementation (by switch or by redeploying an older build) is permitted.
- **After a document crosses,** it may only be opened by the new implementation or by a build containing the approved D-40 guard. A build that cannot recover it opens it read-only.
- **Deployment constraint.** Once production marker writes have started, **a build without the D-40 guard must never be redeployed** as a rollback target. Rollback targets are limited to builds that contain the guard.
- **Change-set rollback** must preserve the guard: reverting a stage 3 change set reverts the new behaviour, never the guard.
- **What rollback cannot do.** An application rollback does not undo persistence operations already committed to a document. Documents past the boundary stay as they are, read-only in a guarded build, until a build with the new implementation opens and recovers them.
- **`.cwdoc`** writes no markers (TA §12.4), so it never crosses this boundary. Its save rules from stage 1c hold under either owner.

6. **Completion.** ProjectService and ProjectSessionStore removed; no module singleton for sessions; the feature switch and compatibility mode removed. The D-40 guard stays in place.

---

## Adapter contract tests (stages 3a.2 and 3)

- **Common minimum guarantees** (TA §23.6), run against InMemory, OPFS, LocalDirectory and CwdocFile: read-back returns the bytes written; a rejected call is reported; listings exclude reserved names; create-if-absent never knowingly overwrites; settings read returns bytes or a typed corrupt result. Read-back proves readability only, not durability, atomicity or protection against external writers.
- **Declared capabilities**, tested only where declared: atomic overwrite, durability, commit ordering, markers and folder recovery. OPFS and LocalDirectory declare markers. **`.cwdoc` and InMemory do not, and are not required to support folder-based marker recovery.**
- **Unsupported capabilities are tested explicitly:** for an adapter without markers, the suite checks that DocumentSession takes the safer path: whole-file write as the commit (`.cwdoc`, TA §12.4), session-only Trash with its notice (D-37), no recovery plan, and no durability claim in status (TA §4.3).
- Capabilities that depend on experiments (atomic overwrite, commit ordering) are declared "unknown" until A-1 and A-26 have results; tests assert that "unknown" is treated as "not supported".

---

## Stage 4. Composition root (D7)

Composition root in `boot/` (TA §23.5), one feature area per change set (settings, editor, preview, print). Prerequisites: approval of D7; stage 3 for the session object; stage 1d. Acceptance: no import of `state.ts` outside the compatibility view; startup and lazy-loading tests pass. Risk: high breadth. Rollback: per feature area.

## Stage 5. Preview consolidation (D5)

One PreviewCoordinator (TA §23.3). Order: identity state, then render path, then pagination, then print, each with golden-output tests. The old controller is kept as a fallback until all fixtures pass. Prerequisites: approval of D5; stage 4. Acceptance: preview, print and pagination-lifecycle fixtures pass; cancel and burst measurements not regressed. Rollback: switch back to the old controller.

## Stage 6. Compiler boundaries (D4)

- **Prerequisites.** Approval of **D4**; the golden-HTML corpus from stage 0.
- **D4 (this stage):** behaviour-preserving extraction of named stages (TA §23.2). Golden HTML must stay byte-identical; sanitiser payload tests unchanged.
- **D4a (not this stage):** any change to output or sanitisation (class names, inline style; TA D-8, D-9) needs a separate product decision, its own change set and a reviewed golden diff.
- Independent of stages 3–5. Rollback: revert.

## Stage 7. Pagination host validation (D6)

- **Prerequisites.** Approval of **D6**; stage 5.
- Frame and host source checks (TA §23.4); pagination host behind ArtifactRenderer. Acceptance: lifecycle fixture passes; validation tested. Rollback: revert.
- **Optional sandbox spike:** only if **D-11** is approved, on a branch, outside this migration.

## Stage 8. Cleanup

Remove dead code (isFlagEnabled, reservePdfPreviewTocPageNumbers); replace source-text tests with behavioural tests; resolve INVESTIGATE modules in MODULE_MIGRATION_MAP.md §13. The D-40 guard is not removed.

---

## Dependency graph between stages

```
0 -> 0b
0 -> 1 (1a..1e independent, except 1c -> 1e for .cwdoc)
1 -> 2 (2 may start alongside 1)
2 -> 3a.1
3a.1
  + 0b results (A-1, A-26, A-27, A-28)
  + approval of D2 and D9
  + D-32, D-35, D-36, D-37, D-39 decided (TA §24)
  -> 3a.2
D-40 incorporated into TA and register + approved -> D-40 guard built and deployed
1 + 2 + 3a.1 + 3a.2 + approval of D1 + D-38 decided + D-40 guard deployed -> 3
3 + approval of D7 -> 4
4 + approval of D5 -> 5
5 + approval of D6 -> 7
0 (golden corpus) + approval of D4 -> 6 (independent of 3-5)
```

## Compatibility layers

- Stage 3: the ProjectService facade with per-document ownership (3.1) and compatibility mode for groups not yet moved, always under DocumentSession.
- Stage 4: `state.ts` remains a read-only view until its last importer moves.
- Stage 5: the old PreviewController remains as a fallback until fixtures pass.
- `.cwdoc` v1 readers and writers, and the settings schema, are unchanged in every stage.

## Go and no-go gates

| Before | Required |
|---|---|
| Defect 2.8 fix | D-15 decided; folder-workspace behaviour recorded in TA and approved |
| Stage 1 | approval of the defect fixes (D8 for 1a, D7 for 1d) |
| Stage 2 | stage 1 started (may run alongside) |
| Stage 3a.1 | stage 2; permission to write pure code (not an approval of D2 or D9) |
| Stage 3a.2 | stage 3a.1; A-1, A-26, A-27, A-28 results; approval of D2 and D9; D-32, D-35, D-36, D-37, D-39 decided (TA §24) |
| D-40 guard work | D-40 added to TA §19a and the register, and approved |
| Stage 3 | stages 1, 2, 3a.1, 3a.2; approval of D1; D-38 decided; D-40 guard deployed to production |
| First production marker write | stage 3 started; D-40 guard deployed; no pre-guard build eligible as a rollback target |
| Stage 4 | stage 3; approval of D7 |
| Stage 5 | stage 4; approval of D5 |
| Stage 6 | golden corpus; approval of D4 |
| Any D4a output change | the D4a product decision |
| Stage 7 | stage 5; approval of D6 |
| Sandbox spike | approval of D-11 |

## Consistency review (performed on this revision)

- **Prerequisites against the gate table:** stage 3a.2 and stage 3 list the same requirements in both places. Stage 3a.2 requires exactly the TA §24 product decisions (D-32, D-35, D-36, D-37, D-39). D-38 is an additional stage 3 requirement, not a TA §24 condition.
- **Rollback against deployment:** 3a.2 writes no production markers; the boundary is the first production intent marker in stage 3; the D-40 guard is deployed before it; pre-guard builds are excluded as rollback targets.
- **Decisions referenced:** D1–D9, D4a and D-4, D-11, D-32, D-35 to D-39 exist in the authoritative documents. D-40 does not, and is marked as a proposal requiring incorporation and approval.
- **D2/D9 requirements:** the same four experiments and five product decisions (TA §24) everywhere in this document.
- **Defect 2.8 and D-15:** no fix behaviour is assumed; `.cwdoc` behaviour follows D-15, folder behaviour awaits a TA update and decision.
- **Closing:** stage 1e closes intake before draining, matching TA §23.1.
- **`.cwdoc` guarantees:** no atomicity, no torn-file recovery, session-only Trash, and termination loss are stated in 1e and the contract tests; no acceptance criterion claims more.
- **Ownership:** one owner per document; compatibility mode runs only under DocumentSession.
- **Impossible guarantees:** read-back is stated as readability only; no criterion claims durability, atomicity or protection from external writers.

## Remaining ambiguities

1. **Defect 2.8 folder behaviour** is undecided (see "Defect 2.8").
2. **Lock across tabs.** The stage 1a lock covers one open workspace. Two tabs editing the same folder remain unprotected until stage 3's merge (TA §5.6), and then only within TA §12.5's limits.
3. **Old code and unknown root files.** The stage 0 test records current behaviour. D-40 is proposed regardless.
