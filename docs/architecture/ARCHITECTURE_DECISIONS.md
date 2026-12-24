# ClearWriter: Architecture Decision Register

Status of every decision: **Awaiting product-owner approval.** Nothing here is approved, and nothing has been implemented.

Evidence baseline: origin/main c71e537. Detailed protocols are in `TARGET_ARCHITECTURE.md` (Revision 7, cited as TA §n). Sequencing is in `MIGRATION_STRATEGY.md` (cited as MS stage n).

**Naming.** D1–D9 are the engineering decisions in this register. D-1 to D-39 (with a hyphen) are the product decisions listed in TA §19a. Approving an engineering decision here does not approve any D-n product decision.

Format per decision: Context, Alternatives, Recommendation, Contracts, Consistency check, Migration, Dependencies, Outstanding questions, Readiness, Approval status.

Readiness values: **Ready** (can be approved as written); **Ready, conditional** (can be approved as a direction; the named experiments or product decisions must close before the gated stage starts); **Needs clarification**.

---

## D1. Document lifecycle

**Context.** Lifecycle is spread across ProjectSessionStore (closed, activating, open; generation counter; close does not flush, :192-197), ProjectService and the in-place opener (document-in-place.ts:40-87).

**Alternatives.** (1) Keep ProjectSessionStore and add a flush to close. (2) One DocumentSession state machine that owns lifecycle, generation and flush. (3) An external state-machine library.

**Recommendation.** Option 2.

**Contracts.** TA §23.1 (states and transitions), §4.4 (flush barrier), §4.5 (close and switch), §15 (discard, export, save failure), §10 (recovery on open).
- **Close:** intake is blocked; `flush(F)` runs on the final sequence; handles are released only when it completes. If it fails or is held, close is cancelled and the document stays open.
- **Failed save:** the document stays open (*Save failed*). Close and switch are blocked until retry, export or an allowed discard (TA §15.4).
- **Recovery:** runs inside `activating`, before the document is shown (TA §23.1).
- **Stale asynchronous results:** every async completion carries the session generation; a result with a different generation is discarded (TA §23.1).
- **Edits arriving during closing:** intake rejects them with a notice, and the editor is read-only while `closing` (TA §23.1).

**Consistency check.** Consistent with TA §4, §5 and §15. Revision 1 of this register asked whether a failed save keeps the document open; TA now answers yes.

**Migration.** MS stage 3, behind the compatibility facade. Gate: D1 approval.

**Dependencies.** D2 (flush depends on the commit path), D9 (WorkspaceStore port).

**Outstanding questions.** None blocking. Product: D-4 (crash window for unsaved content), D-5 (limits on discard).

**Readiness.** Ready.

**Approval status:** Awaiting approval.

---

## D2. Persistence architecture

**Context.** Each adapter schedules mutations differently. Verified defects: 2.1 (in-place auto-save covers only text edits), 2.2 (stale version record after rename), 2.3 (settings lost update). writeImage is not serialised (AbstractWorkspaceSession.ts:383-393).

**Alternatives.** (1) One global queue. (2) Per-key queues, with multi-key mutations taken as ordered units. (3) Fix each defect in place.

**Recommendation.** Option 2, made precise as **two lanes plus sequential cycles** (TA §5):
- **Content lane:** per-key queues (`file:<path>`, `image:<name>`) for overwrites in place. Each key has one writer, writes coalesce, and order per key is acceptance order.
- **Structure lane:** every multi-key operation (create, rename, move, trash, restore, swap, folder operations, image replacement, settings) runs in **cycles**. A cycle is planned and validated in full before any step. Its members run in acceptance order without interleaving, it writes settings once, and it commits all its members or fails (TA §5.2, §6.3–§6.6).
- **Deadlock prevention:** the content lane never waits for the structure lane, and the structure lane waits only for the content keys a cycle touches (TA §5.1, P-1). No wait cycle can form.

Per-key queues alone do not make multi-key operations safe. That safety comes from the cycle plan, the dependency model and the marker protocol, not from the queues.

**Contracts.** TA §5 (cycles and settings commit), §6.4 (dependency model; rename, delete and recreate ordering), §6.5 (deferral), §7 (step protocols), §8 (markers), §10–§11 (recovery and crash tables), §12 (per-adapter contracts).
- **Partial failure:** a failed step stops the cycle and completed steps stay. Retry continues from the markers. Nothing is undone, except that after a crash an operation whose bytes existed only in memory is abandoned (TA §5.2, §10.3).

**Consistency check.** Revision 1 of this register said "per-key queues, one commit path, moving version tokens". TA Revision 7 keeps per-key queues for content and replaces the single commit path for structural operations with cycles. Version records move with renamed items because the plan carries each item's persisted path and digest (TA §6.2), which covers defect 2.2. No contradiction remains.

**Migration.** MS stage 1 (fixes in place), stage 3a (markers), stage 3 (commit path). Gate: D2 approval plus the experiments below.

**Dependencies.** D8 (settings inside the cycle), D9 (contract suite), D1 (flush).

**Outstanding questions.** Engineering blockers: A-1, A-26, A-27, A-28 (TA §20). Product: D-32, D-36, D-38, D-39 and the others in TA §19a.

**Readiness.** Ready, conditional. The direction can be approved now. MS stage 3a must not start before A-26 and A-27 have results, and stage 3 not before A-1 and A-28.

**Approval status:** Awaiting approval.

---

## D3. `.cwdoc` storage model

**Context.** `.cwdoc` is an export, import and in-place format. Project decision (2026-10-29): the travelling artefact is a document. Each in-place save rewrites the whole file (CwdocFileWorkspace.ts:61-84). Safari write-back is deferred.

**Alternatives.** (1) Keep the current format and roles. (2) Make `.cwdoc` the format for every project, converting folders. (3) A new container.

**Recommendation.** Option 1. No format change.

**Verified [V]:** the in-place workspace is an in-memory workspace (CwdocFileWorkspace.ts:13); the bundle excludes the trash (document-bundle.ts:191-195); a torn file is refused on open by `parseDocumentBundle` (document-bundle.ts:115-165); writes go through `createWritable` (:75-84).
**Unverified [U]:** atomic replacement on `close()` (A-1), previous content intact on failure (A-2), outcome of termination during the write (A-3), durability (A-4).

**Contracts.** TA §12.4: no markers; a cycle commits with the next whole-file write; Trash, restore and superseded image versions last only for the session; no recovery for a torn file.

**Consistency check.** Consistent. The consequences are now stated: session-only Trash is product decision D-37, and a backup before each write (D-16) needs an extra folder permission.

**Migration.** MS stage 1c (auto-save for all mutations), stage 3 (adapter contract). No stage changes the format.

**Dependencies.** D2, D9.

**Outstanding questions.** Converting folders to `.cwdoc` (D-12) stays **open** and is not part of this migration. Also D-15 (empty folders), D-16 and D-37.

**Readiness.** Ready for option 1. D-37 should be decided before MS stage 3 reaches the `.cwdoc` adapter.

**Approval status:** Awaiting approval for option 1. Conversion question open.

---

## D4. Markdown compilation

**Context.** The unified pipeline uses remark, rehype-raw, rehype-sanitize and rehype-stringify (compiler/index.ts:40-60). Sanitisation works (22 payloads). The schema allows class on every element and style on img (:17-19, :27).

**Alternatives.** (1) One pipeline with named stages. (2) Separate preview and export pipelines. (3) A new framework.

**Recommendation.** Option 1. Shared stages, unchanged output. Rendered output changes only through D4a.

**Contracts.** TA §23.2: stages are named pure functions; a golden-HTML corpus is generated from the current code before any change; the sanitiser payload suite is unchanged.

**Consistency check.** Consistent. No rendering change is proposed without D4a.

**Migration.** MS stage 6. Gate: the golden corpus exists. D4a is a separate change set.

**Dependencies.** None. Independent of D1 and D2.

**Outstanding questions.** **D4a (product):** strip, prefix or keep user class names, and whether to restrict inline style on img. Both change the output of existing documents (TA D-8, D-9).

**Readiness.** Ready (option 1). D4a needs a product decision.

**Approval status:** Option 1 awaiting approval. D4a awaiting product decision.

---

## D5. Live and paginated preview

**Context.** Revision and pending-job state appear in four components. A stale render could overwrite the committed index (project memory; not re-verified at line level).

**Alternatives.** (1) Add guards to the four components. (2) One PreviewCoordinator. (3) Two coordinators sharing a counter.

**Recommendation.** Option 2.

**Contracts.** TA §13 and §23.3: only PreviewCoordinator owns the latest source identity, the pending jobs, and the committed compile and pagination artifacts. Live and paginated outputs keep separate identities. A result commits only if its identity equals the current target identity; otherwise it is discarded.

**Consistency check.** Consistent. TA uses identities (digest tuples) rather than a revision counter, so "revision" in Revision 1 of this register means identity.

**Migration.** MS stage 5, with the old controller as a fallback. Gate: D5 approval.

**Dependencies.** D7 (state access), D4 (compile identity).

**Outstanding questions.** D-7: pagination debounce. Measured: about 430 ms of wasted work per superseded job at 600 sections.

**Readiness.** Ready.

**Approval status:** Awaiting approval.

---

## D6. Pagination isolation

**Context.** Pagination runs in a hidden, same-origin, unsandboxed iframe (IsolatedPaginationHost.ts:238-249). The frame checks only the message origin (pdf-preview-frame.ts:21).

**Alternatives.** (1) Keep the same-origin frame. (2) A sandboxed frame. (3) A worker (not viable, because Paged.js needs the DOM).

**Recommendation.** Option 1, **provisional**, with frame-side source validation added. The sandbox spike is a separate investigation that needs its own approval (D-11).

**Contracts.** TA §23.4: the frame accepts a message only if `event.origin` equals its own origin, `event.source === window.parent`, and the message matches the protocol schema. The host accepts replies only from the frame's `contentWindow`. Input is sanitised HTML only.

**Consistency check.** Consistent.

**Migration.** MS stage 7. The spike is outside the committed migration.

**Dependencies.** D4 (sanitised input), D5 (job ownership).

**Outstanding questions.** D-10 (validation change), D-11 (spike).

**Readiness.** Ready (provisional option 1).

**Approval status:** Awaiting approval. Spike requires separate approval.

---

## D7. Global state and composition

**Context.** A global `state` (state.ts), module singletons (ProjectService.ts:376) and memoised lazy imports (app.ts:132-134, :166-170). Defect 2.4: a failed lazy import stays failed.

**Alternatives.** (1) Keep the singletons and fix lazy loading only. (2) A composition root, explicit dependencies and retryable loaders. (3) A dependency-injection container.

**Recommendation.** Option 2, migrated one feature area at a time. Working modules are kept and handed their dependencies, not rewritten.

**Contracts.** TA §23.5: the composition root (boot) is the only module that constructs adapters and services; modules receive dependencies as parameters; no new module-level mutable singletons; the lazy loader clears a rejected promise and offers retry; `state.ts` stays as a compatibility view until its last importer moves.

**Consistency check.** Consistent.

**Migration.** MS stage 1d (retry fix in place), stage 4 (one feature area at a time). Gate: D7 approval.

**Dependencies.** D1 (the session object to inject).

**Outstanding questions.** None blocking.

**Readiness.** Ready.

**Approval status:** Awaiting approval.

---

## D8. Settings concurrency (sub-decision of D2)

**Context.** Verified lost update (2.3).

**Recommendation.** In two parts:
- **Stage 1a (in place):** the settings that rename, delete and service rename write are computed by a reducer applied to the latest persisted settings, under the adapter's existing settings lock. No stale snapshot is written back.
- **Target:** each operation declares its settings edits as data. Each cycle writes settings once, computed by a three-way merge against the file on disk, and recovery reruns the same merge (TA §5.3–§5.8). The lock scope is the structure lane, which is the only settings writer.

**Consistency check.** Consistent. The stage 1a reducer is a subset of the target behaviour, and stage 3 replaces it.

**Migration.** MS stage 1a, then stage 3.

**Dependencies.** D2.

**Outstanding questions.** D-14, D-26, D-32.

**Readiness.** Ready for stage 1a. The target behaviour carries the same conditions as D2.

**Approval status:** Awaiting approval. Lowest-risk defect fix and a candidate for the first stage.

---

## D9. Ports and adapter contract

**Recommendation.** Five ports with minimum guarantees (TA §23.6): WorkspaceStore, SettingsStore, ArtifactRenderer, Clock and Notifier, with one contract suite run against every adapter. An adapter may claim less (for example, no durability), but it may never weaken a common guarantee. Differences are declared as capabilities (TA §12, §4.3).

**Consistency check.** Consistent. Revision 1 listed the ports without guarantees; TA §23.6 now defines them.

**Migration.** MS stage 3. The contract suite exists before any adapter moves.

**Dependencies.** D2, D3.

**Outstanding questions.** None blocking.

**Readiness.** Ready, conditional on D2.

**Approval status:** Awaiting approval.

---

## Dependencies between decisions

```
D9 <- D2 <- D8
D1 <- D2
D7 <- D1
D5 <- D7, D4
D6 <- D4, D5
D3 <- D2, D9
D4 independent
```

## Summary table

| ID | Decision | Recommendation | Risk | Readiness | Status |
|---|---|---|---|---|---|
| D1 | Document lifecycle | DocumentSession state machine | H | Ready | Awaiting approval |
| D2 | Persistence | Content lane per key; structure cycles; markers | H | Ready, conditional (A-1, A-26, A-27, A-28) | Awaiting approval |
| D3 | .cwdoc | No format change | M | Ready; D-37 before its stage | Awaiting approval; conversion open |
| D4 | Compilation | Shared stages, unchanged output | M | Ready | Awaiting approval |
| D4a | Class and style policy | Product decision | M | Needs product decision | Product decision |
| D5 | Preview | One PreviewCoordinator, separate identities | H | Ready | Awaiting approval |
| D6 | Isolation | Same-origin, provisional; source checks | M | Ready | Awaiting approval; spike separate |
| D7 | Composition | Root plus retryable loaders | H | Ready | Awaiting approval |
| D8 | Settings concurrency | Reducer now; merge per cycle in target | L | Ready | Awaiting approval |
| D9 | Ports | Five ports, one contract suite | M | Ready, conditional on D2 | Awaiting approval |

## What is ready and what is not

- **Ready for approval now:** D1, D3 (option 1), D4 (option 1), D5, D6 (provisional), D7 and D8.
- **Ready as a direction, gated by experiments:** D2 and D9. A-1, A-26, A-27 and A-28 must have results before MS stages 3a and 3.
- **Needs a product decision:** D4a; converting folders to `.cwdoc` (D-12); and the user-visible product decisions D-32, D-35, D-36, D-37 and D-39 (TA §19a).

## Approval requests

1. Approve D1, D5, D7 and D8.
2. Approve D2 and D9 as a direction, with stage gates on the four experiments.
3. Approve D3 option 1, decide D-37, and keep folder conversion open.
4. Approve D4 option 1 and decide D4a separately.
5. Approve D6 provisional option 1, and approve or decline the sandbox spike.
