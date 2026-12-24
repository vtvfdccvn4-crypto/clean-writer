# ClearWriter: Target Architecture (Revision 7)

Status: **Proposal for review. Not approved. No application source, tests, dependencies, configuration, storage formats or migrations were changed.**
Evidence baseline: origin/main c71e537. ARCHITECTURE_VERIFICATION_REPORT.md is primary where sources conflict.

Labels: **[V]** verified in source or Phase 3 experiment; **[R]** proposed target behaviour; **[D]** product decision; **[U]** unverified, needs a browser or adapter experiment. Nothing marked [U] is treated as guaranteed. A statement that something is resolved is not used as evidence; each protocol below is shown by its steps, its state tables and its crash outcomes.

---

## 0. Verified facts

1. **[V] No native move.** Rename, move, trash and restore are copy-then-delete (AbstractWorkspaceSession.ts:156-243, :323-349; trash.ts:51-82; fs-helpers.ts:101-111).
2. **[V] Trash layout.** `trash/<id>/data/<name>` plus `metadata.json`. The copy is written, then metadata, then the original is deleted (trash.ts:51-82). The record stores a settings snapshot. Whether the order entry is removed before or after the original is deleted: **[U]** (A-11).
3. **[V] Trash visibility.** `readRecord` returns an entry only when `metadata.json` parses and names `name` and `originalPath`. Otherwise it falls back to a pre-metadata layout, skipping `metadata.json` and `data`. A new-layout batch whose metadata is missing or unreadable is therefore **not listed** (trash.ts:88-117).
4. **[V] Restore.** Restore picks a free target path (`freeRestorePath`, AbstractWorkspaceSession.ts:331), copies the batch, writes settings, then removes the whole batch with `removeEntry(id, { recursive: true })` (trash.ts:149-158).
5. **[V] In-process compensation.** Rename uses `runCoordinatedMutation` with `rollbackFilesystem` (AbstractWorkspaceSession.ts:156-196; mutation-coordinator.ts:20-58). It works only while the page is alive. This design replaces it with the recovery in section 10.
6. **[V] Digest.** `pdfDigest` is an in-project synchronous SHA-256, tested against the platform (src/pdf-preview/digest.ts).
7. **[V] Change checks.** Sections use size and `lastModified` (AbstractWorkspaceSession.ts:47, :102-130). `.cwdoc` uses `lastModified` only (CwdocFileWorkspace.ts:61-71).
8. **[V] Writes.** Folder writes obtain a handle with `getFileHandle(name, { create: true })` and replace its content with `createWritable` (fs-helpers.ts:13-22, :52, :104). `copyEntry` therefore writes over an existing target of the same name without checking. **The code has no exclusive-create primitive.** The File System standard's `getFileHandle` with `create: true` returns an existing file rather than failing; confirm per browser, including case-insensitive lookups (**[U]**, A-27). The code comment that old contents survive an incomplete write is a browser claim, **[U]** (A-1 to A-3).
9. **[V] Directory removal.** Section and trash removal use `removeEntry(..., { recursive: true })` (fs-helpers.ts:80; trash.ts:82, :154). One path uses `recursive: false` (fs-helpers.ts:69). Whether a non-recursive removal of a non-empty directory fails in every target browser: **[U]** (A-28).
10. **[V] `.cwdoc` session.** `CwdocFileWorkspace` extends `InMemoryWorkspaceSession` (CwdocFileWorkspace.ts:13). The open document lives in an in-memory file system; each write schedules one whole-file write of the bundle after 1.5 s (CwdocFileWorkspace.ts:36-59, :61-71, :75-84).
11. **[V] `.cwdoc` contents.** `createDocumentFromSource` includes only `settings.json`, `sections/`, `images/` and `assets/`. **The trash is excluded** (document-bundle.ts:191-195). Trash inside a `.cwdoc` session exists only in memory.
12. **[V] Settings validation** on open (LocalDirectoryWorkspace.ts:80-95) and parse on write (AbstractWorkspaceSession.ts:294). No recovery path for a corrupt settings file exists.

---

## 1. Executive summary

DocumentSession owns accepted state, lifecycle, intake, persistence cycles and status. WorkspaceStore owns physical files and their write primitives. PreviewCoordinator commits outputs only when their identities match. A composition root and a retryable lazy loader sit alongside them.

Revision 7 makes the persistence protocol consistent:
- **One intent record per operation.** Each user operation is a parent with one marker history whose phases are numbered without gaps. The cycle commit is recorded in the cycle's own history, never as a parent phase.
- **One binding between parent and cycle.** A parent belongs to a cycle only if its phase 0 names the cycle and the cycle's plan names the parent together with the SHA-256 of that phase 0.
- **No interleaving.** Parents run in accepted order, one whole placing stage at a time. Accepted order already places every path release before the claim that needs it (6.4). A plan is validated in full by simulation before any marker or step is written. A parent that cannot be planned is deferred together with every parent that depends on it.
- **Settings recovery does not ask who wrote the file.** It recomputes a three-way merge from inputs stored in markers against the file on disk. The outcome is the same whether this cycle wrote the file, did not write it, or another writer produced the same bytes. The cases that cannot be told apart are listed with their consequences (5.8).
- **Sources are on disk before any release.** Content writes for every item a cycle touches commit before the cycle is planned. Image replacement stages its new bytes in a verified temporary file before the original is touched. Bytes held only in memory are never claimed to survive a crash.
- **Per-file retirement.** Folder and trash sources are removed one file at a time, each immediately after checking both copies.
- **`.cwdoc` differs**, and the difference is a product decision: its Trash lasts only for the session, and a torn whole-file write cannot be repaired (12.4).
- **Strict marker parsing.** A marker is trusted only if its bytes are exactly the canonical form of a schema-valid body, its hash matches, its history is complete and bound, and the disk agrees with it.

Not claimed: atomicity across files; exclusive create; durability across termination or operating-system crash; atomic overwrite (pending A-1); prevention of external changes between a check and the write or removal that follows.

---

## 2. Principles

- No transaction framework, event bus or state library. Recovery is a set of functions over physical state and markers.
- **Plan in full before executing.** A cycle's steps, path claims, settings edits and expected digests are fixed and validated before the first marker of the cycle is written.
- **Parent owns children.** A trash substep inside an image replacement is a step of that parent. It is never completed or undone apart from its parent.
- **Markers record intent and expectations; digests decide state.**
- **Nothing is removed unless its bytes were verified, immediately before the removal, as a duplicate of a surviving copy, or it has first been copied to Trash.** The exception is a reserved file or unlisted batch path named by a trusted history that holds no verified bytes (8.9).
- **Never remove the only verified copy.**
- **Digest checks are observations, not compare-and-swap** (12.5).
- **The same function decides a live step and its recovery.** A step's precondition and postcondition (section 7) are what recovery reads.

---

## 3. Layers and responsibilities

```
Composition root (boot): constructs adapters; the only module naming them
Presentation --> Application (DocumentSession, PreviewCoordinator, Commands) --> Ports
                       |                                                      ^
                       v                                                      |
                 Domain (pure rules)                     Adapters (OPFS, LocalDirectory,
                                                           CwdocFile, InMemory, PaginationHost)
Compilation infrastructure (pure): unified pipeline, sanitiser schema, reached via the Compiler port.
```

| Component | Owns | Must not own |
|---|---|---|
| **DocumentSession** | accepted state; `acceptedSeq`; lifecycle; intake; cycle planning, validation and execution; bookkeeping (6.2); flush barrier; save status; discard, export and close policy | storage handles; DOM; compilation |
| **WorkspaceStore** | physical files; read, overwrite, create-if-absent (12.6), list, remove; declared commit level | ordering across operations; recovery policy |
| **Markers** (files written through WorkspaceStore) | the durable record of parents and cycles (section 8) | content |
| **Recovery** (section 10) | analysis, plan, execution, verification | unplanned actions; deleting unverified data |
| **Settings** (aggregate in DocumentSession) | `settings.json`; edits; three-way merge (5.6) | a separate store |
| **PreviewCoordinator** | output identities and commit guard (section 13) | document state; editor DOM |
| **Presentation** | DOM, editor, notices, dialogs | file writes; conflict decisions |
| **Composition root**, **lazy loader** | wiring; retryable imports | business rules |

---

## 4. Write states, flush, status and close

### 4.1 Terms

| Term | Meaning |
|---|---|
| **Accepted** | applied to accepted state at intake, with a sequence number (4.2) |
| **Write API completion** | the adapter call resolved |
| **Storage commit** | the adapter reports the bytes as committed: the writable's `close()` resolved (folder adapters), the whole-file write closed (`.cwdoc`), or the map assignment (InMemory) |
| **Durability confirmation** | the adapter asserts that a commit survives reload and browser termination. **No adapter asserts this yet [U, A-4].** OS-crash durability is never asserted |
| **Commit ordering across files** | if a later file's storage commit survives termination, every earlier storage commit also survives. **[U, A-26].** Recovery's use of marker order depends on it; 8.5 states what happens when it fails |
| **Saved** | the rule in 4.4 |

### 4.2 Sequence numbers

`acceptedSeq` increments at each accepted change. It is not an output revision counter (section 13 uses identities). Each bookkeeping item records:
- `lastSeq`: the `acceptedSeq` of its latest accepted change;
- `committedSeq`: the `lastSeq` captured when the bytes of its latest committed write were taken from accepted state. A write takes its bytes at the moment it starts, so `committedSeq` names exactly the accepted state those bytes contain.

### 4.3 Status each adapter can report

| Adapter | Commit level | Status label | Claim the UI may make |
|---|---|---|---|
| InMemoryWorkspace | storage commit = map assignment; durability **none** | *Saved (temporary, test only)* | "Not persisted." |
| OPFSWorkspace | storage commit when `close()` resolves; durability confirmation **none** until A-4 | *Saved* | "Saved to browser storage." |
| LocalDirectoryWorkspace | as OPFS | *Saved* | "Saved to the folder." |
| CwdocFileWorkspace | storage commit when the whole-file write closes; durability **none** until A-4 | *Saved to file* | "Saved to the .cwdoc file." |

### 4.4 Session flush barrier

**Definition.** `flush(F)`, where F is `acceptedSeq` when the flush is requested. It covers exactly the accepted changes with sequence ≤ F.

**Per-item requirement.** For an item I, let `need(I, F)` be the largest sequence ≤ F of a change to I. The flush needs `committedSeq(I) ≥ need(I, F)`.

**Supersession by a change after F.** A change to I accepted after F may be coalesced into the write that satisfies the flush. That write's bytes contain every change to I up to its own `committedSeq`, which is above F, so the requirement holds. The flush does not wait for a write that carries only the state at F. Concretely:
- **Edited at s1 ≤ F, edited again at s2 > F before the write starts:** one write with `committedSeq = s2` satisfies `flush(F)`.
- **Edited at s1 ≤ F, write with `committedSeq = s1` in flight, edited at s2 > F:** the in-flight write satisfies `flush(F)`. The s2 change is pending.
- **Edited at s1 ≤ F, deleted or renamed at s2 > F:** the structure lane waits for the content write of every item a cycle touches (5.1, P-1). The content write (`committedSeq ≥ s1`) commits before the s2 cycle is planned, and it satisfies `flush(F)`. Trash then holds the edited content, not an older version.
- **Created at s1 ≤ F, deleted at s2 > F in the same cycle:** the flush waits for that cycle's commit (rule 2 below), because the cycle contains a covered change.

**It completes** when all of the following hold:
1. every item with a change ≤ F meets the per-item requirement;
2. every cycle that contains a parent with sequence ≤ F has its commit phase (5.4) and its `fin` marker;
3. the adapter barrier resolved after the last of those commits. For the folder adapters the barrier adds ordering only. For `.cwdoc` the barrier is the whole-file write itself.

It waits only for what it covers. Lanes keep running. Edits arriving during a flush receive sequence numbers above F.

**A failed item** with a change ≤ F makes the flush fail with that item's error. A later flush also covers it, so the failure is not hidden. **A held, failed or blocked cycle** (5.5, 5.2, 6.5) containing a parent ≤ F makes the flush incomplete; status shows the reason.

**Saved is reported** when the latest completed flush F* satisfies **F* = acceptedSeq**, no item is failed, and no cycle is held, failed, blocked or deferred. Otherwise the status is *Saving* (flush running), *Unsaved* (pending, no flush running), *Waiting for your choice* (held or blocked) or *Save failed*.

### 4.5 Close, switch, cancellation

- **Close:** block new intake; request `flush(F)` with F = the final `acceptedSeq`; when it completes, release handles. If it fails or is held, close is cancelled and the document stays open.
- **Switch:** the same as close. Switching is blocked while the active document is *Save failed* or *Waiting for your choice* (section 15).
- **Cancellation:** issued writes are never cancelled. A writable's `abort()` is used only for writes that failed before `close()`.

### 4.6 Immediate structural saves

A structural operation requests a flush immediately after its cycle; the UI shows *Saving* and reports *Saved* only when 4.4 holds. Text edits keep the 1.5 s debounce with the same rule. The interface never blocks.

---

## 5. Persistence cycles and the settings commit

### 5.1 Lanes

- **Structure lane:** cycles. Totally ordered.
- **Content lane:** overwrites of content whose persisted path equals its accepted path. Keys `file:<path>` and `image:<name>`.

**P-1 (sources on disk).** Before a cycle is planned, the structure lane waits until every content write for every item the cycle touches has committed. When planning starts, the persisted digest of each touched item equals its accepted digest. Every placing step that moves, copies or trashes existing content therefore copies verified on-disk bytes, never memory-only bytes. The only steps whose source is memory are a create's write (7.1) and an image replacement's staging write (7.7).

While a cycle runs, content writes for items it touches are accepted and held until the cycle's `fin`; they then write to the item's new path. Content writes for other items continue. The content lane never waits for the structure lane, and the structure lane waits for the content lane only through P-1, so no wait cycle can form.

### 5.2 Cycles

- **Cycles are strictly sequential.** Cycle n+1 is planned only after cycle n has its `fin` marker. A held, failed or blocked cycle stops later cycles from being planned. Structural operations accepted meanwhile are queued, and status shows *Unsaved*.
- **Membership.** At planning, the candidate set is every structural parent accepted and not yet in a cycle, in accepted order. Validation (6.3) may defer some of them (6.5). The remaining **members** form the cycle.
- **No interleaving.** Members run in **plan order**, which is accepted order restricted to the members. Each member's whole placing stage completes (its last placing phase is written) before the next member's first step. Post-commit steps run in plan order after the cycle commit. Section 6.4 shows why accepted order satisfies every path dependency.
- **All or failed.** If a placing step fails while live (a write error, or a precondition that does not hold), no later step of any member starts. The cycle becomes **failed**. Members that finished placing stay placed and uncommitted. Status is *Save failed*. **Retry** runs recovery analysis on the cycle (section 10) and continues from its markers. Membership is never changed after the cycle's plan marker is written. [D-39]

### 5.3 Settings edits

Each parent declares its settings edits in its phase 0, as data. The vocabulary [R]:

| Edit | Effect on `order` and per-path settings | Precondition when applied in order |
|---|---|---|
| `insertAfter(Q, anchor)` | insert Q after anchor (or first, if anchor is null) | Q absent; anchor present or null |
| `remove(P)` | remove P and its per-path settings | P present |
| `replace(P, Q)` | Q takes P's position and per-path settings | P present; Q absent |
| `renamePrefix(A, B)` | every entry under A moves under B | an entry under A present; none under B |
| `swap(P, Q)` | exchange the positions of P and Q | both present |
| `set(key, value)` | set a top-level key other than `order` | none |

Edits use anchors, not indices, so they can be replayed against a different order (5.6). The cycle's **local settings** is `apply(edits of all included members, in plan order, base)`, where base is the session's `settingsBase` recorded in the cycle plan. Application is sequential, so two edits may touch the same entry (for example `replace(A, B)` then `replace(C, A)`). An edit whose precondition fails during planning makes the plan invalid for that parent (6.3, V4). Revision 6's rule that rejected the later of two edits touching one entry is withdrawn, because sequential application already defines the result.

### 5.4 The cycle sequence

| # | Step | Writes | Notes |
|---|---|---|---|
| 1 | **Plan and validate** (6.3). | nothing | No marker and no physical step before the plan is valid. |
| 2 | **Parent intents.** Each member's phase 0, created and read back. | parent `p000` | 8.5 |
| 3 | **Cycle plan.** Lists members with the SHA-256 of each member's phase 0, and the base settings bytes. Created and read back. | cycle `p000` | Binds membership (8.4). |
| 4 | **Placing.** Each member's placing steps, in plan order. | parent `p001`… | Section 7. |
| 5 | **Abandonment** (recovery only, 10.3). A member whose memory-only source was lost before its first step verified is finalised as abandoned. | parent `fin` (abandoned) | Never happens in a live cycle without a crash. |
| 6 | **Merge.** Read the settings file on disk, D. Compute `R = merge3(base, local, D)` (5.6). A conflict holds the cycle (5.5). | nothing | |
| 7 | **Settings intent.** Records O = D's bytes, E = R's bytes, `write = (E ≠ O)`, and the included members. Created and read back. | cycle `p001` | 5.7 |
| 8 | **Reconcile and write.** Read D again. Compute `R' = merge3(O, E, D)`. A conflict holds the cycle. If `R' ≠ D`, overwrite `settings.json` with R' and read it back. | `settings.json` | In the normal case D = O and R' = E. |
| 9 | **Settings committed.** Records the digest of the settings bytes now on disk and whether this step wrote them. Created and read back. **Commit point of the cycle and of every included member.** | cycle commit phase | |
| 10 | **Post-commit.** Each member's post-commit steps, in plan order. They touch only reserved temporaries and consumed Trash batches (6.6). | parent phases | |
| 11 | **Finalise.** Each member's `fin`, then the cycle `fin` (which lists the members), then cleanup (8.7). | `fin` markers | |

A cycle whose included edits leave settings unchanged still writes `p001` (with `write: false`) and its commit phase, so every cycle has the same phase sequence and the same commit point.

### 5.5 Held cycle

A conflict in step 6 or step 8 holds the cycle. Nothing is undone, and no settings bytes are written. Completed placing steps stay. Members stay accepted: **a held cycle never changes accepted state**, and resolving it never undoes an accepted operation, because the physical steps already reflect those operations.

The UI shows each member as "done on disk, waiting for your choice on settings". Choices are per conflicting key:
- **non-`order` key:** *keep mine* or *keep the file's value*;
- **`order`:** *apply my operations to the file's order* (recommended: replay the included edits against D's order, with the fallback in 5.6) or *keep my order* (write the local order; D's bytes are first saved as a recovered copy, 12.8 S-2). *Keep the file's order* is **not offered**, because it would list paths that the placing steps have already released, and omit paths they created. [D-32]

**Recording the resolution.** The resolved bytes become the new E:
- if the hold happened in step 6 (no `p001` yet), `p001` is written with E = the resolved bytes and `resolution: "user"`;
- if the hold happened in step 8 (`p001` already exists and markers are never overwritten), a cycle phase `p002` of kind `resolution` is written with O = D's current bytes and E = the resolved bytes, and the commit phase becomes `p003`.

Step 8 then runs with that O and E. After the commit, accepted order is set to the committed order as one new accepted change (a new `acceptedSeq`).

### 5.6 Three-way merge

`merge3(base, local, external)` compares each top-level key, with `order` as one value:
- changed only locally → local; changed only externally → external; same value on both sides → that value;
- changed on both sides to different values → **conflict** for that key.

**Replay fallback for `order`** (used only when the user chooses it in 5.5): apply the included edits in plan order to D's order. An `insertAfter` whose anchor is missing appends. A `replace(P, Q)` whose P is missing appends Q. A `remove(P)` whose P is missing does nothing. A `renamePrefix` moves whatever entries are under A. Any path left in the result that does not exist on disk is dropped and reported. The result is shown before it is written.

**Idempotence.** If D = `merge3(base, local, X)` for some X without conflict, then `merge3(base, local, D) = D`: every key changed locally already holds the local value in D, so both sides agree; every other key takes D's value. The same holds for `merge3(O, E, ·)`. Recovery relies on this (5.7).

### 5.7 How recovery decides the settings commit

**Recovery does not try to decide whether this cycle wrote `settings.json`.** Digest equality cannot prove authorship, because identical bytes may already exist or may be written by another program. Recovery instead recomputes the same merge from inputs held in markers against the file on disk, and writes only when the result differs from the file.

| Cycle history (trusted prefix, 8.3) | D (current `settings.json`) | Computation | Action | Class |
|---|---|---|---|---|
| `p000` only | parses and validates | `R = merge3(base, local, D)`, with local from the members not abandoned | conflict → held. Else write `p001` (O = D, E = R), then step 8 | auto, or consent if held |
| last phase is `p001` or a `resolution` phase; no commit | parses and validates | `R' = merge3(O, E, D)` with that phase's O and E | conflict → held. If R' = D, no write. Else write R' and read back. Then the commit phase | auto, or consent if held |
| commit phase present | any | none | the cycle is committed; continue post-commit | auto |
| no commit phase | does not parse, or fails schema | none | corrupt-settings path (12.8). Options include restoring E or O from the latest intent phase | consent (S-2 is auto) |

How the specific cases fall out:

| Case | What recovery sees | Result |
|---|---|---|
| `E = O`, including `expectedSettingsSha256 === baseDigest` when nothing changed externally | `p001.write = false` | `merge3(O, O, D) = D`. No write. The commit phase records D's digest with `wrote: false`. |
| No-op edit with an external change in between | `p001.write = false`, D ≠ O | `merge3(O, O, D) = D`. No write. The external change is kept. |
| Crash before the settings write | D = O | `merge3(O, E, O) = E`. E is written once. |
| Crash after the write, before the commit phase | D = E | `merge3(O, E, E) = E = D`. No second write. The commit phase records `wrote: false, evidence: "found"`. |
| Another writer independently produced E | D = E | Same as the previous row. Indistinguishable, and the bytes are identical, so the outcome is the same. |
| Another writer changed other keys before or after the write | D ∉ {O, E}, parses | Standard merge. Their keys are kept; overlapping keys conflict and hold the cycle. |
| Crash before `p001` | `p000` only | `merge3(base, local, D)`. If the write had somehow happened (only possible if commit ordering fails, A-26), D already equals a conflict-free merge, and idempotence (5.6) gives D. No second write. |
| Torn settings write | D does not parse | corrupt path; E and O are available from `p001` (12.8). |

### 5.8 Cases that cannot be distinguished

1. **"Written by this cycle" and "already equal to E".** Recovery does not need the difference: both lead to the same bytes and the same next step. The commit phase records `evidence: "found"` instead of claiming a write.
2. **"Not written" and "written, then reverted by another program to exactly O".** Both look like D = O. Recovery writes E. The other program's revert is overwritten. Its bytes equal O, which `p001` keeps, so no bytes are lost, but the intention of the revert is. **Accepted limitation**, shown in the recovery notice as "settings re-applied".
3. **A torn write that still parses and validates** and **an external change**. Both are treated as an external change and merged. A partial overwrite that remains valid JSON matching the schema is unlikely but not ruled out **[U]**. Only settings can be affected, never section content.
4. **A change between step 8's read and its write.** The write overwrites it (12.5). The read-back proves the written bytes are present, not what was overwritten. **TOCTOU limit.**

No storage guarantee is claimed to separate these cases. A per-cycle nonce inside `settings.json` would prove authorship but changes the settings format and the `.cwdoc` contents; it is not proposed.

### 5.9 Lanes and the cycle

A cycle occupies the structure lane from step 1 to step 11. Content writes for items outside the cycle continue.

---

## 6. Bookkeeping, planning, dependencies and removal

### 6.1 Intake

Intake validates a change and applies it to accepted state in one synchronous step, assigning `acceptedSeq`. Persistence never changes accepted content or order, except through the user's choice in a held cycle (5.5). A failed write never reverts accepted state.

**Intake invariant I-1.** In every accepted state, each path fold key (6.7) has at most one owner. A change that would give a fold key a second owner is rejected.

### 6.2 Bookkeeping, in memory

| Field | Meaning | Survives restart? |
|---|---|---|
| `persistedPath` | where the item's bytes were last committed | No |
| `persistedDigest` | full SHA-256 of the last committed content | No |
| `lastSeq`, `committedSeq` | 4.2 | No |
| `settingsBase`, `settingsBaseDigest` | settings last committed | No |

After a restart, every fact comes from listings, markers and the digests inside them.

### 6.3 Planning and validation

The planner builds the plan from accepted state, bookkeeping and **a fresh listing with full digests of every path the candidates touch**. It then **simulates** the plan on a model of that listing, in plan order, step by step. Validation checks:

- **V1 Sources.** Every source path exists with the digest the plan expects.
- **V2 Claims.** Every create-if-absent target is absent (by fold key) in the simulated listing at that step.
- **V3 Releases.** Every release removes a path that the simulated listing holds with the expected digest.
- **V4 Edits.** Each member's settings edits apply, in order, to the simulated settings.
- **V5 Reserved names.** Every temporary, staging, batch and marker name is unused.
- **V6 Size.** Each marker fits the size limit (8.2, D-31).

The simulation is deterministic: the same inputs give the same plan. **No marker and no physical step is written until validation passes for every member.**

### 6.4 The dependency model, and why accepted order satisfies it

Nodes are the steps of the candidates. Edges:
1. **Within a parent:** each step precedes the next.
2. **Path edges:** for a fold key K, the step that releases K precedes the step that claims K. Claims and releases of K alternate in the order their parents were accepted.
3. **Source edges:** a step that copies from path S precedes any step that releases S.
4. **Anchor edges:** a parent whose settings edits name a path as an anchor follows the parent that inserts that path.

**Claim.** Plan order (accepted order) is a topological order of this graph.
- Kind 1 holds because a parent's steps run consecutively (5.2).
- Kind 2: if parent j claims K, then by I-1, K had no owner in accepted state when j was accepted. If K is occupied on disk at planning, its occupant's release was accepted earlier, in a parent i < j, either in this cycle or in an earlier cycle that has completed (cycles are sequential, 5.2). Either way, the release runs first. Releases happen in the placing stage (6.6), so they precede later members' claims in the same cycle.
- Kind 3: a parent copies only from paths it owns in accepted state at its own acceptance. A release of that path is accepted later, so it belongs to a later parent.
- Kind 4: an anchor names a path present in accepted state when the parent was accepted, so its insertion was accepted earlier.

**Cycles in the graph** therefore cannot arise from accepted state. They could arise only from disk facts that accepted state does not know: an unlisted file at a claimed path, a case-folding collision, or a source changed by another program. Validation detects each as a failed V1–V3 check before anything runs. A rename whose source and target share a fold key (a case-only rename) is not a cycle: it is planned through a temporary (7.2b).

**Examples.**

| Accepted parents | Plan | Notes |
|---|---|---|
| p1 trash O at B; p2 rename A → B | p1: copy B to batch, metadata, retire B. p2: copy A to B, retire A. Edits: `remove(B)`, `replace(A, B)` | Rename into a path that was occupied. p2 cannot be accepted before p1 (I-1). |
| p1 trash O at P; p2 create N at P | p1 retires P, then p2 creates P | Delete and recreate at the same path. Section 11.2. |
| p1 rename A → B; p2 rename C → A; p3 create C | p1 releases A; p2 claims A, releases C; p3 claims C | Three operations sharing paths. Edits applied in order: `replace(A, B)`, `replace(C, A)`, `insertAfter(C, …)`. |
| p1 rename A → B fails at its copy (write error); p2 rename C → A | cycle failed; p2 never starts | p2 cannot run against an incomplete predecessor. A is still occupied by p1's source. |
| p1 rename A → B, but an unlisted file U is at B; p2 rename C → A; p3 create D | V2 fails for p1. p1 and p2 deferred (p2 shares A). p3 runs | See 6.5. |

### 6.5 Deferral

When validation fails for a candidate p, the planner computes the **deferral closure**: p, plus every later candidate that shares a fold key, an item, a source or an anchor with any member of the closure, repeated until nothing is added. The closure is removed from the cycle; validation runs again on the rest, and repeats if needed. The set shrinks each time, so the process ends.

- Deferred parents have **no markers**. Nothing physical has happened for them.
- A deferred parent is shown as **blocked**, with its reason (for example, "a file named B that is not part of the document is in the folder").
- Choices [D-38]: *move the blocking file to Trash* (runs as its own cycle, before the deferred parents are planned again); *choose a different name* for the blocked operation (an accepted change that edits the pending parent, allowed because it has no markers yet); or *export*.
- Deferred parents are planned again in the next cycle, ahead of anything accepted later, in their original accepted order.

### 6.6 Release rule

**A user-visible path is released in the placing stage of the parent that releases it.** Post-commit steps touch only reserved temporaries (8.1) and consumed Trash batches. This is what makes path edges (6.4) hold inside one cycle: a later member can claim a path that an earlier member released, because the release happens before the settings commit. Revision 6 removed identical sources after the commit, which left a released path occupied while later members in the same cycle needed it.

Between a release and the cycle commit, settings still lists the old path. The cycle is then completed forward by recovery (section 10), never undone, because every release happens only after a verified copy exists.

### 6.7 Path identity, case folding and reserved names

- **Fold key** [R]: `foldKey(p) = p.normalize('NFC').toUpperCase()`, compared per segment. It treats two names as the same when they differ only in case or in Unicode normalisation.
- **Conservative by design.** The fold key may call two names the same when the volume does not (for example, the full mapping `ß` → `SS`). That only rejects more names. If the volume treats two names as the same and the fold key does not, the create-if-absent check (12.6) is the remaining guard; its limits are stated there. **[U, A-23]**
- **Intake** rejects a name whose fold key equals another accepted name's, and a name that differs from its own NFC form.
- **Reserved names.** Every name at the project root whose fold key starts with `.CW-` is reserved for ClearWriter: markers, temporaries, staging files and recovered copies (8.1). Intake rejects such names for user content. Listings exclude them. A file with a reserved name is treated as ClearWriter's own [D-36]. A reserved-name file that is not a valid marker, and not a temporary named by a trusted history, is shown in Recovery and never removed automatically, except under 8.8 and 8.9.

### 6.8 Removal rule

A file is removed permanently only when **both** hold:
- **immediately before the removal**, its full SHA-256 equals the expected digest, and the surviving copy's full SHA-256 also equals it (per-file check); and
- the removal is a step declared in a trusted history.

Every other removal goes to Trash first, except the owned files in 8.8 and 8.9.

---

## 7. Operation protocols

### 7.0 Parent, steps and phases

Each user operation is one parent with one history (section 8). Its **phase 0** declares every step, in order, with each step's precondition and postcondition in terms of paths and full digests, and its settings edits. Phase k (k ≥ 1) records that step k's postcondition held. **Phases are numbered by the parent's own steps, without gaps.** The cycle commit is not a parent phase; it is the cycle's commit phase. A parent's post-commit steps simply continue the parent's numbering after its placing steps.

Every step below is given as **pre → action → post**. Recovery uses exactly these (10.3, R-STEP). "Checked" means a fresh full-digest read immediately before the action.

### 7.1 Create section (P, bytes from memory, digest dN)

Edits: `insertAfter(P, anchor)`.

| Phase | Stage | Pre | Action | Post | Source |
|---|---|---|---|---|---|
| 1 | placing | P absent | create-if-absent P with the bytes; read back | P = dN | memory |
| — | commit | | cycle commit (5.4) | | |
| fin | | | | | |

### 7.2 Rename or move (X → Y, fold keys differ)

P-1 guarantees that X's persisted digest dX equals the accepted content. Edits: `replace(X, Y)`.

| Phase | Stage | Pre | Action | Post | Source |
|---|---|---|---|---|---|
| 1 | placing | X = dX; Y absent | copy X to Y (create-if-absent); read back | Y = dX | X |
| 2 | placing | X = dX; Y = dX (both checked) | remove X | X absent; Y = dX | — |
| — | commit | | | | |
| fin | | | | | |

Because X and Y are identical, X is retired by removal, not by Trash. Revision 6's nested trash of X, and decision D-30, are withdrawn: under P-1, X can no longer hold content that differs from Y.

### 7.2b Case-only rename (fold(X) = fold(Y))

Temporary `T = .cw-op-<opId>.t1`.

| Phase | Stage | Pre | Action | Post |
|---|---|---|---|---|
| 1 | placing | X = dX; T absent | copy X to T; read back | T = dX |
| 2 | placing | X = dX; T = dX (both checked) | remove X | X absent; T = dX |
| 3 | placing | X and Y absent (fold); T = dX | copy T to Y; read back | Y = dX |
| — | commit | | | |
| 4 | post-commit | Y = dX; T = dX (both checked) | remove T | T absent |
| fin | | | | |

### 7.3 Trash (item at P, batch B)

Edits: `remove(P)`.

| Phase | Stage | Pre | Action | Post |
|---|---|---|---|---|
| 1 | placing | P = dP; B absent | create `trash/B/data/<name>` from P; read back | B data = dP |
| 2 | placing | B data = dP; metadata absent | create `metadata.json`; read back | metadata valid. **The item is now listed in Trash (0.3).** |
| 3 | placing | P = dP; B data = dP (both checked) | remove P | P absent |
| — | commit | | | |
| fin | | | | |

A batch without valid metadata is not listed (0.3). Phase 2 is therefore the point at which the user can see the item in Trash. Between phase 2 and phase 3 the item is visible both in Trash and in its folder; recovery completes phase 3 forward.

**Folder trash** follows the same phases with the folder rules of 7.6: phase 0 lists every file and directory with digests; phase 1 copies the tree; phase 2 writes metadata after verifying the whole copy; phase 3 retires per file (as 7.6 phase 4) and then removes directories non-recursively (as 7.6 phase 5). Phase 3 then covers both, and is written once both postconditions hold.

### 7.4 Restore (batch B → X)

X is chosen at planning as a free path by fold key (`freeRestorePath`, 0.4). Edits: `insertAfter(X, anchor)`, with the anchor from the trash record if A-21 confirms it, otherwise append.

| Phase | Stage | Pre | Action | Post |
|---|---|---|---|---|
| 1 | placing | B data = dB; X absent | copy B data to X (create-if-absent); read back | X = dB |
| — | commit | | | |
| 2 | post-commit | X = dB; B data = dB (both checked) | remove B's `metadata.json` | metadata absent. **The batch is no longer listed.** |
| 3 | post-commit | X = dB; B data = dB (checked per file) | remove B's data files, then its directories non-recursively | B absent |
| fin | | | | |

If X ≠ dB at phase 2 or 3 (X was edited or changed after the commit), the batch is kept. Recovery shows both (consent: keep both, or remove the batch after confirming).

### 7.5 Swap (X holds content P, Y holds Q; result X = Q, Y = P)

Temporary `T = .cw-op-<opId>.t1`. Edits: `swap(X, Y)`.

| Phase | Stage | Pre | Action | Post |
|---|---|---|---|---|
| 1 | placing | X = dP; Y = dQ; T absent | copy X to T; read back | T = dP |
| 2 | placing | X = dP; Y = dQ; T = dP (all checked) | overwrite X with Y's bytes; read back | X = dQ |
| 3 | placing | X = dQ; Y = dQ; T = dP (all checked) | overwrite Y with T's bytes; read back | Y = dP |
| — | commit | | | |
| 4 | post-commit | Y = dP; T = dP (both checked) | remove T | T absent |
| fin | | | | |

At every boundary both contents exist on disk in at least one verified copy: P in X or T, Q in Y or X.

### 7.6 Folder rename or move (A → B)

Phase 0 holds the **expectation list** `E_A`: every file under A with its relative path and full digest, and every directory, including empty ones. Edits: `renamePrefix(A, B)`.

| Phase | Stage | Pre | Action | Post |
|---|---|---|---|---|
| 1 | placing | B absent (fold) | create B's directory tree, including empty directories | every directory of `E_A` exists under B |
| 2 | placing | each source file = its `E_A` digest | for each file in `E_A`, sorted by path: copy to B (create-if-absent); read back | every file of `E_A` exists under B with its digest |
| 3 | placing | — | list B in full | B holds exactly the files and directories of `E_A`, no more and no fewer |
| 4 | placing | per file, checked immediately before its removal | for each file f in `E_A`, sorted by path: **check A/f = E_A[f] and B/f = E_A[f]; only then remove A/f** | every file of `E_A` absent under A |
| 5 | placing | — | remove A's directories bottom-up with `removeEntry(name, { recursive: false })` | A absent |
| — | commit | | | |
| fin | | | | |

**What phase 4 verifies, precisely.** Each removal of A/f is preceded by its own pair of checks. Those checks cover that one file at that moment. They say nothing about any other file, and nothing about B/f after the check. Phase 3's listing is not relied on for any removal.

**Changes during phase 4.**
- **A/f ≠ E_A[f]:** A/f has new content. It is not removed. Phase 4 stops. Recovery item: A/f is kept and shown; consent to move it to Trash or add it to the document.
- **B/f ≠ E_A[f]:** the destination changed. A/f is now the only verified copy of the expected bytes, so it is not removed. Phase 4 stops. Recovery item: both kept.
- **A change to B/f after its check and before the removal of A/f:** not detectable before the removal. A/f is removed, and the expected bytes survive only if B/f still holds them. The window lasts one removal call per file. Closing it would need A/f copied to Trash instead of removed, which doubles the copy cost [D-34].
- **A file added to A during phase 4 or 5:** it is not in `E_A`, so it is never removed, and the non-recursive removal of its directory fails (A-28). Recovery item (consent: add, or move to Trash).
- **A file added to B after phase 3:** not removed; after the commit it appears as an unlisted file in B and is a Recovery item.

### 7.7 Image replacement (image N, old digest dO, new bytes with digest dN)

**Chosen protocol: the new bytes are staged and verified on disk before the original is touched.** Staging file `S = .cw-op-<opId>.new`; Trash batch B. No settings edit; the cycle still writes `p001` with `write: false` and its commit phase.

| Phase | Stage | Pre | Action | Post | Source |
|---|---|---|---|---|---|
| 1 | placing | S absent | create S with the new bytes; read back | S = dN | memory |
| 2 | placing | N = dO; B absent | copy N to `trash/B/data/<N>`; read back | B data = dO | N |
| 3 | placing | B data = dO; metadata absent | create B's `metadata.json`; read back | B listed in Trash | — |
| 4 | placing | N = dO; S = dN; B data = dO (all checked) | overwrite N with S's bytes; read back | N = dN | S |
| — | commit | | | | |
| 5 | post-commit | N = dN; S = dN (both checked) | remove S | S absent | — |
| fin | | | | | |

- **Memory bytes.** Before phase 1's postcondition holds, the new bytes exist only in memory. A crash then loses the replacement; the original image is untouched. Nothing claims otherwise.
- **Trash behaviour.** The superseded version appears in Trash as an image named N, with N's original path. Restoring it picks a free name (0.4), so it never overwrites the current image. Each replacement adds one Trash item [D-33].
- **Image creation** follows 7.1 with the image name. Images are not in `order`, so creation has no settings edit.

### 7.8 Settings-only change

A parent of kind `settings` with `set(key, value)` edits and no physical steps. It has phase 0 and `fin`, so the cycle binds it like any other member.

---

## 8. Operation markers

### 8.1 Location and names

Markers are created at the **project root**.
- Parent: `.cw-op-<opId>.p<NNN>.json` (three-digit phase) and `.cw-op-<opId>.fin.json`.
- Cycle: `.cw-cy-<cycleId>.p<NNN>.json` and `.cw-cy-<cycleId>.fin.json`. Phases: `p000` plan; `p001` settings intent; then either `p002` commit, or `p002` resolution and `p003` commit (5.5).
- Temporaries `.cw-op-<opId>.t<k>`; staging `.cw-op-<opId>.new`; recovered settings `.cw-recovered-settings-<timestamp>.json`.

`opId` and `cycleId` are random 128-bit identifiers (`crypto.randomUUID()`, already used in trash.ts), in lowercase canonical form. Trash batch IDs used by a parent are fixed in its phase 0.

### 8.2 Marker parsing and canonical form

A marker is accepted only if every step below passes, in order. Failure at steps 1–5 makes it **torn**; failure at step 6 makes it **unsupported**; failure at step 7 makes it **invalid**. Torn and invalid markers are treated alike for trust.

1. **Size.** At most the marker size limit (8 MiB proposed; D-31, A-25). A larger file is not read in full.
2. **UTF-8.** Decoded with `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`. Invalid UTF-8 fails. A leading byte order mark fails.
3. **JSON syntax.** Parsed as JSON. Malformed JSON fails. The top level must be an object.
4. **Canonical bytes.** The parsed value is serialised in canonical form (below), **with** `selfSha256` in its sorted place. The result must equal the file's bytes exactly. This rejects duplicate object keys (the parser keeps one, so the re-serialisation differs), whitespace, non-canonical numbers, escapes other than the required ones, and any byte the canonical form would not produce.
5. **Self hash.** `selfSha256` equals the SHA-256 of the canonical serialisation of the value with `selfSha256` removed.
6. **Schema version.** `markerSchema` is an integer. A value other than 1 is unsupported (8.6).
7. **Schema.** The body matches the schema for its `type` and phase exactly: every required member present with the right type, and **no unknown member allowed**. Digests are 64 lowercase hexadecimal characters. Identifiers are lowercase UUIDs. Paths are normalised, relative, in NFC, without empty segments, `.` or `..`, and not reserved unless the field is a reserved-name field. The file name's identifier and phase equal the body's.

Hashing a parsed value is never enough on its own: steps 2, 3, 4, 6 and 7 must also pass.

**Canonical form.**
- UTF-8, no byte order mark, no whitespace outside strings.
- Object members sorted by key in ascending UTF-16 code-unit order (JavaScript string comparison). Keys are unique.
- Strings escape only `"` as `\"`, `\` as `\\`, U+0008, U+0009, U+000A, U+000C, U+000D as `\b`, `\t`, `\n`, `\f`, `\r`, and other U+0000–U+001F as `\u` with four lowercase hexadecimal digits. No `\/`. Other characters are written as their UTF-8 bytes. Lone surrogates are not allowed.
- No Unicode normalisation is applied when hashing; paths are required to be NFC by step 7.
- Integers only, decimal, no leading zeros, no sign on zero, no fraction, no exponent, magnitude at most 2^53 − 1. Settings bytes stored in markers are carried as base64 strings, so settings values never appear as marker numbers.
- `true`, `false`, `null`. Array order is preserved.

### 8.3 Validation of one history

A history is all markers with the same `opId` (or `cycleId`). Recovery accepts its **trusted prefix**:

1. **Identity.** Every phase has the same identifier, `type`, `kind` and, for parents, `cycleId`.
2. **Contiguity.** Phases are 0, 1, 2, … without gaps. The trusted prefix ends before the first gap or the first torn, unsupported or invalid phase.
3. **Chain.** Each phase k ≥ 1 holds `prevSha256`, equal to phase k−1's `selfSha256`. A phase whose chain does not match ends the prefix.
4. **Expectations.** Only phase 0 defines steps, preconditions, postconditions, edits, batch IDs and claims. Phase k names step k and records the digests observed for its postcondition, which must equal those declared.
5. **`fin`.** A `fin` names its last phase, that phase's `selfSha256`, and its `outcome` (`completed` or `abandoned`). It is trusted only if that phase is the last phase of the trusted prefix.

A phase after the prefix is **untrusted**. It is not used for any decision.

### 8.4 Binding between parent and cycle

- **Cycle → parent.** The cycle `p000` lists `members`: `{ opId, position, phase0Sha256 }` in plan order.
- **Parent → cycle.** Each parent's phase 0 names `cycleId` and `position`.
- **Membership.** A parent is a member of cycle C if and only if its trusted phase 0 names C, and C's trusted `p000` lists its `opId` at the same position with `phase0Sha256` equal to that phase 0's `selfSha256`.
- **Included members.** The cycle `p001` lists `included`: the members not abandoned. Every member not in `included` must have a trusted `fin` with `outcome: abandoned`, and every member in `included` must have trusted phases for all its placing steps.
- **Progress and commit.** A parent's post-commit phases are valid only if C's commit phase is trusted. A parent `fin` with `outcome: completed` is valid only if C's commit phase is trusted and every declared step has a trusted phase.
- **Cleanup start.** Parent post-commit steps start only after C's commit phase. Removal of marker files (8.7) starts only after C's `fin`. No parent cleanup starts before the cycle commit.

### 8.5 Write order

1. All members' phase 0 are created and read back before the cycle `p000`.
2. The cycle `p000` is created and read back before the first physical step of any member.
3. Phase k of a parent is created after step k's postcondition is verified.
4. The cycle `p001` is created after every included member's placing phases, and before any settings write.
5. The commit phase is created after the settings bytes on disk are read back.
6. Each member's post-commit phases, then each member's `fin`, then the cycle `fin` (listing all members and their `fin` digests).

Markers are never overwritten. A new phase is a new file, created with create-if-absent (12.6).

**If commit ordering across files fails (A-26)**, a later file can survive while an earlier one is lost. Recovery then sees gaps or unbound histories. It treats them as untrusted (8.6), takes no automatic action on them, and shows every affected file in Recovery. This is the fallback; no stronger guarantee is claimed.

### 8.6 Recovery when histories disagree

Recovery parses every marker (8.2), builds trusted prefixes (8.3), then applies this table before any other action. "Orphan" means no physical step can have run under the write order (8.5).

| # | Parent history | Cycle history | Meaning | Action | Class |
|---|---|---|---|---|---|
| 1 | phase 0 only, valid | `p000` missing or torn | orphan: `p000` precedes every step | remove the parent's phase 0, and the torn `p000` if any | auto (8.8) |
| 2 | phases ≥ 1 present | `p000` missing or torn | inconsistent with the write order (A-26 failure, or damage) | parent untrusted; its files and every path it names are shown in Recovery | consent |
| 3 | any | `p000` valid, but it does not list the parent, or `phase0Sha256` differs | not a member | parent untrusted; Recovery | consent |
| 4 | a member's phase 0 missing, torn or invalid | `p000` valid | membership cannot be checked for that member | **the cycle is not committed automatically.** Every member and path is shown in Recovery. Options: complete the cycle as shown, or leave everything as it is | consent |
| 5 | all members valid | `p000` valid; `p001` torn | trusted prefix ends at `p000` | remove the torn `p001` (this cycle's own file, which precedes any settings write under rule 4), then the `p000` row of 5.7 | auto |
| 6 | all members valid | a `resolution` or commit phase torn | trusted prefix ends at the phase before it | remove the torn file, then the matching row of 5.7 | auto |
| 7 | a member has post-commit phases | commit phase missing | inconsistent | first re-establish the commit by 5.7; if that cannot run, the member is untrusted from its first post-commit phase | auto, else consent |
| 8 | a member's `fin` completed | no commit phase | inconsistent | member untrusted; Recovery | consent |
| 9 | all members have `fin` | commit trusted, cycle `fin` missing | finalisation interrupted | write the cycle `fin` | auto |
| 10 | some member files remain | cycle `fin` trusted | cleanup interrupted | remove the remaining files of the members the `fin` lists | auto |
| 11 | any marker unsupported | — | written by a newer version | no action on that history; the document opens **read-only**, with a notice to open it in the newer version [D-35] | — |
| 12 | trusted, bound | trusted, consistent | normal | per-operation recovery (section 11) | per table |

### 8.7 Cleanup

After the cycle `fin`, each member's history is removed in ascending phase order with its `fin` last, then the cycle history in ascending order with its `fin` last. A leftover cycle `fin` identifies its members, so interrupted cleanup can finish. Cleanup is idempotent.

### 8.8 Removing torn markers

A torn marker is removed automatically only when a trusted history establishes ownership: an orphan phase 0 or torn `p000` (8.6, row 1), or a torn phase that directly follows a trusted prefix with the same identifier (8.6, rows 5 and 6). Any other torn or invalid reserved-name file is shown in Recovery and kept.

### 8.9 Removing owned files that hold no verified bytes

A file at a path that a trusted phase 0 declares as this parent's own may be removed automatically when it never reached its step's postcondition and its source is gone or still intact elsewhere, so it holds no verified bytes that exist nowhere else. Such paths are:
- temporaries `T` and staging files `S` (for example, a partial `S` in 7.7 after a crash);
- files inside this parent's own Trash batch while the batch has no valid metadata (not listed, 0.3), when the source is still intact (for example, partial batch data in 7.3 phase 1 while P = dP);
- a torn `metadata.json` inside this parent's own batch, before phase 2 or 3 of 7.3 or 7.7 is recorded.

The batch ID and names in phase 0 prove ClearWriter created them [D-36]. Once a batch has valid metadata it is a user-visible Trash item and is never removed under this rule.

### 8.10 Where markers apply

| Storage | Markers |
|---|---|
| OPFS, LocalDirectory | Yes, as above |
| `.cwdoc` | **No.** Section 12.4 |
| InMemory | No. State is volatile |

---

## 9. Integrity after restart

| Damage | Detectable after restart? | How |
|---|---|---|
| A torn settings write during a cycle | **Yes** if it fails to parse or validate; repairable with consent from E or O in the intent phase | 5.7, 12.8 |
| A torn settings write that still parses | Treated as an external change (5.8, case 3) | merge |
| A torn file during an operation | **Yes** | the step's postcondition (8.3) |
| A torn `.cwdoc` | **Yes**, mostly | bundle SHA-256 and structure checks; refused, not modified (12.4) |
| A torn section or image written outside an operation | **No** | nothing durable holds its expected digest |
| A corrupt settings file with no intent | **Yes**, if it does not parse | S-1 (12.8) |
| An image that does not decode | **Yes**, as unreadable | shown as unreadable |

Options for section and image content outside operations (D-24): (i) accept; (ii) per-write intent markers, which detect but do not recover; (iii) per-write backup in Trash; (iv) a manifest, which is a format change. Recommendation: (i), with (iii) if A-1 fails.

---

## 10. Recovery: analysis, plan, execution, verification

### 10.1 Analysis (read-only)

Inputs: root, sections, images and trash listings; settings bytes; every reserved-name file. Steps: parse markers (8.2); trusted prefixes (8.3); binding and disagreement table (8.6); per-step state (10.3). Output: findings. No writes.

### 10.2 Plan

An ordered list of actions. Each has a kind, preconditions (full digests and existence of every path it touches), its parent and cycle, and a class (`auto` or `consent`). Actions follow the cycle's plan order: members' placing in position order, then the settings decision (5.7), then post-commit in position order.

### 10.3 Execution and the step rule

Recovery for a consistent cycle (8.6, row 12) proceeds member by member in position order. For each member, take its first step k without a trusted phase and apply **R-STEP**:

1. **Post holds.** If step k's postcondition holds on disk, write phase k (after removing a torn phase-k file under 8.8). Continue with k+1. *auto*
2. **Pre holds, source on disk.** If step k's precondition holds and its source is on disk and verified, execute step k again. *auto*
3. **Pre holds, source was memory.** Only 7.1 phase 1 and 7.7 phase 1 have memory sources. The bytes are lost. If the cycle has no `p001`, the member is **abandoned**: its `fin` is written with `outcome: abandoned`, and every later member in its deferral closure (6.5) that has not started is abandoned too. Nothing is removed except under 8.9. A notice names the lost change. If `p001` exists, this state contradicts 8.4 (included members completed placing), so it is treated as inconsistent. *auto, else consent*
4. **Neither holds.** A path the step touches holds bytes matching neither condition, or the step's own target holds partial bytes.
   - If the path is an owned file under 8.9: remove it, then apply rule 2 or 3. *auto*
   - Else, if step k's source is on disk and verified: copy the unexpected bytes to a new Trash batch (original path = that path), verify the copy and its metadata, then execute step k. Nothing is lost, and the user is told. *auto (additive first)*
   - Otherwise: Recovery item; the bytes are kept. *consent*

After all members' placing, apply 5.7. After the commit, apply R-STEP to post-commit steps. A post-commit step whose precondition fails (for example, Y edited after the commit) is not executed; the temporary or batch is kept and shown. *consent*

**Forward only once placing starts, except abandonment.** No rule undoes a completed placing step. A release happens only after a verified copy exists (6.6), so forward completion always has a source.

### 10.4 Verification

Analysis runs again. Recovery is complete when no `auto` action remains.

### 10.5 Action classes

| Action | Class | Condition |
|---|---|---|
| R-STEP 1 and 2 | auto | 8.6 says consistent |
| R-STEP 3 (abandon) | auto | no `p001`; nothing removed except 8.9 |
| R-STEP 4, owned file or verified source | auto | unexpected bytes copied to Trash and verified first, unless owned under 8.9 |
| Settings decision (5.7) without conflict | auto | |
| Remove orphan or torn markers (8.8) | auto | ownership by trusted history |
| Remove owned files that hold no verified bytes (8.9) | auto | |
| Finish finalisation and cleanup (8.6 rows 9–10, 8.7) | auto | |
| Copy corrupt `settings.json` to a recovered copy (S-2) | auto | additive |
| Settings conflict | consent | per key (5.5) |
| Anything from an untrusted or inconsistent history | consent | 8.6 |
| Add an unlisted file or folder | consent | |
| Move an unlisted or unexpected item to Trash | consent | |
| Restore settings from E or O, or rebuild | consent | 12.8 |
| Permanently remove a trash copy | consent | byte-identical to a surviving copy (D-23) |

### 10.6 Properties, and where each is shown

- **Idempotent:** every action re-checks its preconditions (10.2).
- **Never deletes unverified data:** removals are per-file verified duplicates (6.8), or owned files under 8.8 and 8.9.
- **Never removes the only verified copy:** each release checks the surviving copy immediately before (7.2 phase 2, 7.3 phase 3, 7.6 phase 4, 7.7 phase 5).
- **Never resurrects a deleted item:** no rule copies from a Trash batch except a recorded restore parent (7.4). A trash parent is always completed forward; R-STEP never re-creates P from its batch.

---

## 11. Crash outcomes

R-STEP (10.3) decides every boundary. Each table lists, for every step, the outcome at **(a)** a crash during the physical action, and at **(b)** after the action with its phase not written, or **(c)** with its phase written torn. (b) and (c) have the same outcome by R-STEP 1 and 8.8. Cycle marker boundaries are in 11.11.

### 11.1 Rename (7.2)

| Step | (a) during | (b)/(c) |
|---|---|---|
| 1 copy X→Y | Y absent: copy again. Y partial (≠ dX): R-STEP 4, source X verified → Y's bytes to Trash, copy again | Y = dX → write phase 1 |
| 2 remove X | X still = dX → remove again (checks repeated) | X absent, Y = dX → write phase 2 |
| commit | 11.11 | 11.11 |

After commit: complete. Y edited after the commit: nothing to do; X was a verified duplicate.

### 11.2 Delete then recreate at P (6.4, example 2)

Members: p1 trash O at P (7.3), p2 create N at P (7.1).

| Boundary | State | Outcome |
|---|---|---|
| p1 phase 1 (a) | batch data absent or partial; P = dO | partial batch data removed (8.9: own unlisted batch, source intact); copy again |
| p1 phase 1 (b)/(c) | batch data = dO | write phase 1 |
| p1 phase 2 (a) | metadata absent or torn | torn metadata removed (8.9); create again |
| p1 phase 2 (b)/(c) | metadata valid; batch listed | write phase 2 |
| p1 phase 3 (a) | P = dO | remove P again (checks repeated) |
| p1 phase 3 (b)/(c) | P absent | write phase 3 |
| p2 phase 1 (a) | P absent | memory source lost → p2 abandoned (no `p001`); p1 still commits |
| p2 phase 1 (a) | P partial (≠ dN) | memory source lost → p2 abandoned; P kept as a Recovery item (consent) |
| p2 phase 1 (b)/(c) | P = dN | write phase 1 |
| commit | 11.11 | edits `remove(P)` and `insertAfter(P, …)`, or only `remove(P)` if p2 was abandoned |

At no boundary is N created at P while O's Trash copy is unverified, because p2 starts only after p1's phase 3, which requires a verified batch.

### 11.3 Trash (7.3)

| Step | (a) during | (b)/(c) |
|---|---|---|
| 1 copy to batch | partial batch data removed (8.9); copy again | batch data = dP → phase 1 |
| 2 metadata | absent, or torn and removed (8.9); create again | valid → phase 2 |
| 3 remove P | P = dP → remove again | P absent → phase 3 |
| commit | 11.11 | |

**Incomplete metadata and visibility.** Before phase 2's postcondition, the batch is not listed (0.3) and the item is still at P, so the user sees nothing in Trash. After phase 2 it is listed. A batch without metadata that no trusted history names is a Recovery item (consent), never removed automatically.

### 11.4 Restore (7.4)

| Step | (a) during | (b)/(c) |
|---|---|---|
| 1 copy batch→X | X absent: copy again. X partial: R-STEP 4, source batch verified → X's bytes to Trash, copy again | X = dB → phase 1 |
| commit | 11.11 | |
| 2 remove metadata | metadata present → remove again (checks repeated) | metadata absent → phase 2 |
| 3 remove batch data | some files remain → remove remaining, per file checked | B absent → phase 3 |
| X ≠ dB at 2 or 3 | — | batch kept; consent |

### 11.5 Swap (7.5)

| Step | (a) during | (b)/(c) |
|---|---|---|
| 1 copy X→T | T partial: removed (8.9), copy again | T = dP → phase 1 |
| 2 overwrite X | X = dP: overwrite again. X torn (≠ dP, ≠ dQ): R-STEP 4, source Y = dQ verified → X's bytes to Trash, overwrite again | X = dQ → phase 2 |
| 3 overwrite Y | Y = dQ: overwrite again. Y torn: R-STEP 4, source T = dP verified → Y's bytes to Trash, overwrite again | Y = dP → phase 3 |
| commit | 11.11 | |
| 4 remove T | T = dP, Y = dP → remove | T absent → phase 4 |

### 11.6 Folder rename (7.6)

| Step | (a) during | (b)/(c) |
|---|---|---|
| 1 directories | some missing → create the rest | all present → phase 1 |
| 2 copy files | per file: absent → copy; equal to `E_A` → keep; other bytes → R-STEP 4 per file (source A/f verified) | all present and verified → phase 2 |
| 3 listing | an extra file in B is not part of the plan: Recovery item (consent); phase 3 not written; cycle failed until resolved | exact → phase 3 |
| 4 per-file retirement | per file: A/f absent and B/f = E_A[f] → done; A/f = E_A[f] and B/f = E_A[f] → remove; A/f or B/f changed → stop, Recovery item, both kept (7.6) | all A files absent → phase 4 |
| 5 directories | non-recursive removal; a directory that is not empty stays; Recovery item | A absent → phase 5 |
| commit | 11.11 | |

### 11.7 Image replacement (7.7)

| Step | (a) during | (b)/(c) |
|---|---|---|
| 1 stage S | S absent or partial; memory bytes lost → member abandoned; partial S removed (8.9); **N untouched; the replacement is lost** | S = dN → phase 1 |
| 2 copy N to batch | partial batch data removed (8.9); copy again from N | B data = dO → phase 2 |
| 3 metadata | torn: removed (8.9); create again | valid → phase 3; old version listed in Trash |
| 4 overwrite N from S | N = dO → overwrite again from S. N torn (≠ dO, ≠ dN): R-STEP 4, source S verified → N's bytes to Trash, overwrite again. The old version is already safe in B | N = dN → phase 4 |
| commit | 11.11 | |
| 5 remove S | N = dN, S = dN → remove | S absent → phase 5 |
| N ≠ dN after commit | — | S may be the only copy of dN, so S is kept; consent |

**Contradiction with Revision 6 removed.** Revision 6's 7.7 said the new bytes must be durable before the overwrite, while its 11.7 assumed they were not. Revision 7 makes staging a declared step with its own postcondition. Before it holds, the replacement is lost; after it holds, every later boundary completes forward from S.

### 11.8 Image creation

As 11.9, with the image name.

### 11.9 Create section (7.1)

Recovery here depends on a trusted, bound cycle (8.6). The column "Cycle" gives the cycle's trusted prefix.

| # | Parent | Cycle | P | Outcome |
|---|---|---|---|---|
| 1 | phase 0 | no valid `p000` | any | orphan: phase 0 removed (auto). If P exists it was not written by this operation (no step runs before `p000`); it is an unlisted file, Recovery item (consent) |
| 2 | phase 0 | `p000` | absent | memory lost → abandoned (auto); nothing created |
| 3 | phase 0 | `p000` | = dN | R-STEP 1: phase 1 written; continue to commit (auto) |
| 4 | phase 0 | `p000` | ≠ dN | memory lost → abandoned; P kept, Recovery item (consent) |
| 5 | phase 1 | `p000` or `p001` | = dN | commit by 5.7 (auto) |
| 6 | phase 1 | commit | = dN | complete; cleanup (auto) |
| 7 | phase 1 | commit | absent or ≠ dN | changed after the commit; Recovery item (consent). Settings lists P; nothing is recreated automatically |
| 8 | phase 1 | `p000` missing, torn or unbound | any | inconsistent (8.6 rows 2–3); Recovery item (consent) |
| 9 | phase 0 torn | any | any | no trusted parent. If `p000` lists the opId, 8.6 row 4 applies (consent). Otherwise the torn file is an orphan (8.8) |

### 11.10 Create image

Rows as in 11.9. Images have no `order` entry, so a created image that is not committed stays an unlisted image file and is a Recovery item. It is never removed automatically.

### 11.11 Cycle marker boundaries

| Boundary | Outcome |
|---|---|
| during a member's phase 0 write | no `p000`: every phase 0 of the cycle is an orphan; removed (auto) |
| during `p000` write | torn `p000` and every phase 0 are orphans; removed (auto) |
| after `p000`, during placing | R-STEP per member (10.3) |
| after placing, before `p001` | 5.7 row 1 |
| during `p001` write | torn `p001` removed (8.6 row 5), then 5.7 row 1 |
| after `p001`, before or during the settings write | 5.7 row 2 |
| after the settings write, before the commit phase | 5.7 row 2: D = E, no second write |
| during the resolution or commit phase write | torn file removed (8.6 row 6), then 5.7 row 2 |
| after commit, during post-commit | R-STEP on post-commit steps |
| during member or cycle `fin` writes | 8.6 rows 9 and 10 |
| during cleanup | 8.7 |

---

## 12. Adapters and storage-specific behaviour

### 12.1 Terms

API completion; storage commit; durability confirmation; commit ordering across files (4.1); atomic replacement. Each adapter states which is claimed and which is **[U]**.

### 12.2 InMemoryWorkspace (test only)

- Markers: not used; no recovery; state is volatile. Atomic replacement by assignment. Trash exists for the session only.
- Status: *Saved (temporary, test only)*.

### 12.3 OPFSWorkspace and LocalDirectoryWorkspace

- Markers: yes. Recovery: sections 10 and 11.
- Atomic replacement: **[U]** (A-1). Previous content intact on failure: **[U]** (A-2). Termination during a write: **[U]** (A-3). Until confirmed, overwrite safety comes from the verified copies in 7.5 and 7.7, and settings safety from E and O in the intent phase.
- Commit level: storage commit at `close()`; durability: none until A-4; commit ordering: **[U]** (A-26); OS crash: not claimed.
- External change detection: OPFS is origin-private (other tabs of the origin: [U]); LocalDirectory is weaker. `lastModified` granularity [U] (A-8). Rule in 12.7.

### 12.4 CwdocFileWorkspace

**Behaviour today [V].** The open document is an in-memory workspace (0.10). Rename, delete, image replacement and restore run on it with the same trash code as the folder adapters, against the in-memory file system. Every change schedules one whole-file write of the bundle. The bundle never contains the trash (0.11).

**Target behaviour [R].** No markers. No multi-file recovery. A cycle runs entirely in memory; its commit point is the storage commit of the next whole-file write that includes it. Flush (4.4) waits for that write.

**Comparison with folder workspaces** [D-37]:

| Behaviour | Folder workspaces | `.cwdoc` |
|---|---|---|
| Section rename | protocol 7.2, recovered after a crash | in memory; persisted by the next whole-file write |
| Section delete | to Trash; Trash kept on disk | to Trash **in memory only**. Trash is empty after close, reload or crash |
| Image replacement | old version in Trash on disk (7.7) | old version in Trash **for this session only**; the file holds only the new image after the next write |
| Restore | from Trash on disk, in any later session | only within the same session |
| Superseded content | kept in Trash until the user empties it | **not kept** once the session ends |
| Crash between a change and the next write | content writes are per file; a structural cycle completes forward | every change since the last completed write is lost (up to the 1.5 s debounce plus the write time) |
| Interrupted whole-file write | — | see below |

**User-visible consequence.** The Trash panel in a `.cwdoc` document says "Items in Trash are removed when this document closes." Closing a `.cwdoc` with Trash items asks for confirmation. Recommendation: accept this difference (option A) [D-37]. Alternatives: (B) store Trash inside the bundle, a format change that reverses the 2026-10-29 decision to exclude it, not in this migration; (C) keep Trash in a sidecar beside the file, which needs a directory handle that in-place open does not have.

**Interrupted whole-file write.**
- **Atomic replacement is not claimed** until A-1 confirms it for `createWritable` on a picked file in Chromium.
- **If `close()` rejects:** the code aborts and reports through `onSaveError` (CwdocFileWorkspace.ts:75-84 [V]). Whether the previous file is intact is **[U]** (A-2). The in-memory state is kept; status is *Save failed*; retry writes again.
- **If the browser terminates during the write:** the file is the old bundle, the new bundle, or, if replacement is not atomic, torn **[U]** (A-3). A torn file is refused on open by `parseDocumentBundle` (document-bundle.ts:115-165 [V]) and is not modified. **No recovery exists for a torn `.cwdoc`.** A backup before each write (D-16) would need a directory handle beside the file, which in-place open does not have; D-16 is therefore possible only with an extra folder permission.
- External change detection: `lastModified` only today (CwdocFileWorkspace.ts:61-71 [V]). Target: size, `lastModified` and the digest of the bytes last written, checked before each write. TOCTOU applies (12.5).

### 12.5 Time-of-check to time-of-use limit

- `getFile`, `getFileHandle`, `createWritable` and `removeEntry` take no expected digest or token. No compare-and-swap exists.
- Another program or tab can change a file between a check and the write or removal. The design cannot prevent this; the next read detects it after the fact.
- **Consequence for each protocol:** a removal is protected against changes made before its check, not after (7.6 phase 4). An overwrite can destroy bytes written in the window; the read-back proves only what was written. Settings: 5.8, case 4.

### 12.6 Create-if-absent

There is no exclusive create (0.8). "Create-if-absent" in this document means [R]:
1. List the parent directory and check that no entry has the same fold key.
2. Call `getFileHandle(name)` without `create` and require `NotFoundError`.
3. Call `getFileHandle(name, { create: true })`, write, close, read back.

Steps 1–3 are not atomic. A file created by another program between step 2 and step 3 is overwritten, and that file's bytes are lost. On a volume where two names differ by fold key but are equal to the file system, step 1 may miss the existing file, and step 2's behaviour is **[U]** (A-23, A-27). **Limitation, stated rather than guarded.** Markers are created the same way; collisions between sessions are ruled out by random identifiers.

### 12.7 External change rule (folder adapters)

1. The fast check compares size and `lastModified` with values recorded at the last read or write.
2. It is trusted only when `lastModified` is older than the session's last read by more than the volume's coarsest granularity [U, A-8].
3. Otherwise, compare full SHA-256 with the in-memory digest. A mismatch is an external change.
4. An external change is a conflict. It is never silently overwritten or reloaded.

### 12.8 Corrupt `settings.json`

- **S-1 Detection:** parse failure, not an object, or schema failure (LocalDirectoryWorkspace.ts:80-95 [V]; OPFS equivalent [U]).
- **S-2 Preserve:** copy the bytes to `.cw-recovered-settings-<timestamp>.json` (create-if-absent) before anything else. Auto.
- **S-3 Settings-unavailable mode:** sections shown alphabetically, with a banner. No settings writes. No structural cycle is planned.
- **S-4 User choice:** restore E from the latest intent phase (the intended result), restore O from it (the state before the write), restore from the recovered copy if it parses, rebuild from listings, or stay read-only. E and O exist only while the cycle's markers exist.

A torn settings overwrite loses order and flags, never section content.

---

## 13. Preview identities and commits

Unchanged from Revision 5, section 13. Compile identity = (`sourceDigest`, `compileDigest`). Pagination identity = (`htmlDigest`, `pageSetupDigest`, `stylesheetDigest`). Committed compile identity, latest source identity and job identity are kept separate. Validity states: current, stale, none, failed. One commit mechanism with two identity comparisons.

---

## 14. Empty folders

### 14.1 Representation

A folder is a directory under `sections/` and, if it is in the outline, an `order` entry. An empty folder exists on disk only as a directory.

### 14.2 Create folder (directory D)

Edits: `insertAfter(D, anchor)`.

| Phase | Stage | Pre | Action | Post | Source |
|---|---|---|---|---|---|
| 1 | placing | no entry with D's fold key | `getDirectoryHandle(D, { create: true })`, then list D | D is a directory and **empty** | none (a directory carries no bytes) |
| — | commit | | | | |
| fin | | | | | |

`getDirectoryHandle` with `create: true` returns an existing directory instead of failing. The precondition is therefore an observation (12.5), and the postcondition requires the directory to be empty.

### 14.3 Crash table

| Boundary | State of D | Outcome |
|---|---|---|
| orphan (no `p000`) | absent | phase 0 removed |
| orphan (no `p000`) | present | not created by this operation (no step before `p000`); Recovery item if unlisted (consent) |
| phase 1 (a) | absent | R-STEP 2: create again. The step has no memory source, so it can always be repeated |
| phase 1 (a), (b) or (c) | present, empty | R-STEP 1: phase 1 written. Whether this operation or another program created it cannot be told; an empty directory holds no data, so adopting it loses nothing |
| phase 1 (a) or (b) | present, not empty | R-STEP 4 without a source: Recovery item (consent: add the folder with its contents, or move the contents to Trash). Never adopted silently |
| phase 1 | a file, not a directory | Recovery item (consent) |
| after commit | — | complete |

No step removes a directory, so no undo row exists.

### 14.4 `.cwdoc`

Empty folders do not survive a `.cwdoc` round trip (Phase 3, verified). Options D-15: (A) add directory entries to the bundle (a format change), (B) keep them in the session and warn on save, (C) drop them silently. Recommendation: (B) now, (A) as a separate proposal.

---

## 15. Discard, export and failure

### 15.1 Discard

1. Block intake.
2. Drain both lanes (no cancellation).
3. If an overwrite was in flight, or completed without confirmed atomicity (A-1), offer only **reload from storage**, with a warning.
4. Otherwise drop unpersisted accepted changes and reopen from storage through recovery.
5. Report status only after the reopened state is built.

### 15.2 Cases

| Situation | Discard allowed? | Result |
|---|---|---|
| Nothing persisted | Yes | original |
| Some content committed, some pending | Yes, after drain | committed content stays; pending dropped |
| Overwrite in flight or completed, atomicity unconfirmed | **Reload only** | what is on disk, with a warning |
| Structural parents queued or deferred, no markers written | Yes | they are dropped |
| A cycle has its `p000` | **No** | its placing is completed forward by recovery (10.3); discard is offered again afterwards for later changes |
| Cycle held, failed or blocked | **No** | resolve, retry, or Export |
| `.cwdoc` | Yes | reopen from the file; in-memory Trash is lost (12.4) |

### 15.3 Export

A copy of accepted state taken synchronously at one `acceptedSeq`, written to a user-chosen file. Export reads and changes no storage, does not clear pending changes, and never claims the workspace was saved.

### 15.4 Save failure and close

A session that is *Save failed* or *Waiting for your choice* cannot be closed or switched until retry succeeds, the choice is made, export is done, or discard is allowed. Each unsaved item is named in the confirmation.

---

## 16. Images

- Creation: 7.1 with the image name; crash table 11.10.
- Replacement: staged protocol 7.7; crash table 11.7. The replacement is lost only if the crash happens before the staging file is verified.
- The superseded version goes to Trash as an image item; restore picks a free name (D-33).
- Unreferenced images are never deleted automatically (D-19).
- In `.cwdoc`, the superseded version is kept only for the session (12.4).

---

## 16a. Guarantees that cannot be made

1. Atomicity across files.
2. Exclusive create; a file created by another program in the create-if-absent window can be overwritten (12.6).
3. Durability across termination or OS crash; commit ordering across files (A-26).
4. Atomic overwrite unless A-1 confirms it, for folder files, settings and `.cwdoc`.
5. Prevention of external changes between a check and the write or removal that follows (12.5), including the per-file window in folder retirement (7.6).
6. Proof of who wrote `settings.json` (5.8).
7. Detection of torn section or image content outside an operation (section 9), unless D-24 changes.
8. Recovery of a torn `.cwdoc` (12.4).
9. Trash or superseded content in a `.cwdoc` beyond the session (12.4).
10. Keeping unsaved accepted content, or the memory-only bytes of a create or image replacement, through a crash (D-4, 7.1, 7.7).
11. Acting on markers written by a newer version (8.6).

---

## 17. Startup, lazy loading, migration and preserved requirements

Startup and lazy loading: as Revision 5, sections 11 and 12.

Migration principles: as Revision 5, section 19. Markers, parsing (8.2), binding (8.4) and the disagreement table (8.6) form their own stage, contract-tested before any operation depends on them. Stage 0 turns the crash tables of section 11 into recovery tests with an injected fault at every boundary (a), (b) and (c), and the cases of 5.7 into settings tests.

Preserved requirements: as Revision 5, section 13.2.

---

## 18. Changes in Revision 7

1. **Settings commit detection (5.4–5.8, 8.1, 8.6, 10.5, 11.11, 12.8).** Recovery no longer infers authorship from digest equality. It recomputes `merge3` from the base in `p000`, or from O and E in the latest intent phase, against the current file. The no-op case (`E = O`), a crash before or after the write, and an external writer producing the same bytes are each shown to give one result. The cases that cannot be told apart, and their consequences, are listed (5.8). The intent phase keeps E and O, so a torn settings file can be restored with consent.
2. **Path dependency scheduling (5.2, 6.3–6.6).** No interleaving. Members run in accepted order, which is shown to satisfy a four-edge dependency model. Every plan is validated by simulation before any marker. Validation failures defer a closure of dependent parents, which have no markers. Cycles are sequential and all-or-failed. Sources are released in the placing stage (6.6), which removes the conflict between Revision 6's 5.2, 6.4 and 7.2.
3. **Parent and cycle markers (7.0, 8.3–8.9).** Parent phases are numbered by the parent's own steps, without gaps; the cycle commit is a cycle phase. Binding uses `phase0Sha256`; phases are chained with `prevSha256`; abandonment is a `fin` outcome. A table covers every case where one history is valid and the other is not.
4. **Image replacement (7.7, 11.7, 16).** New bytes are staged in `S` and verified before the original is touched. Trash receives the old version before the overwrite. The only lost case is a crash before staging completes.
5. **Folder rename (7.6, 11.6).** Retirement is per file, each immediately after checking both copies. Directories are removed non-recursively. The remaining window per file is stated (D-34).
6. **`.cwdoc` (0.10, 0.11, 12.4, 15.2, 16).** Trash and superseded content last only for the session; this is stated as D-37 with its user-visible consequences. No atomic replacement is claimed. D-16 is shown to need a directory permission.
7. **Marker parsing (8.2).** Size limit, fatal UTF-8 decoding, malformed JSON, byte-exact canonical form (which rejects duplicate keys), a closed schema with no unknown members, and unsupported schema versions.
8. **Other corrections.** Flush supersession with `committedSeq` (4.4). Held cycles never change accepted state, and `order` conflicts never offer a choice that contradicts placed steps (5.5). Create recovery depends on a bound cycle (11.9). Trash visibility follows `readRecord` (0.3, 7.3, 11.3), and owned unlisted batch files have their own removal rule (8.9). Fold keys and reserved `.cw-` names (6.7). Directory creation protocol and crash table (14.2, 14.3). Create-if-absent is stated as emulated, not exclusive (0.8, 12.6). Rename no longer trashes an edited source (P-1), so D-30 is withdrawn.

---

## 19. Remaining contradictions and technical risks

No internal contradiction is known after the review in section 21. Remaining risks:

1. **Commit ordering across files (A-26).** Marker-based recovery assumes that a surviving later file implies surviving earlier files. If that fails, recovery is safe but manual: histories become untrusted and every affected item becomes a consent item (8.5, 8.6). **Risk: medium; blocking for approval.**
2. **Create-if-absent is not exclusive (12.6).** Another program's file created in the window can be overwritten. Relevant only for local folders that other programs write into. **Risk: low.**
3. **Case and normalisation behaviour on the device (A-23, A-27).** The fold key is conservative, but a volume rule it does not model leaves only the emulated create check. **Risk: low to medium.**
4. **Settings re-applied after an exact external revert (5.8, case 2).** Accepted limitation; settings only.
5. **All-or-failed cycles (D-39).** One failing member blocks the commit of the others in its cycle until retry.
6. **Large folders.** `E_A` and stored settings bytes enlarge markers; the limit is unmeasured (D-31, A-25).
7. **`.cwdoc` Trash and torn files (D-37, D-16).** The product behaviour differs from folders and cannot be closed without a format change or a directory permission.
8. **Restore position** depends on A-21.
9. **Per-file retirement window (D-34).**

---

## 19a. Product decisions still requiring approval

| ID | Decision | Recommendation |
|---|---|---|
| D-1 | Restore position after crash (depends on A-21) | Decide after A-21 |
| D-2 | Duplicate after a crash shown, nothing removed | Approve |
| D-3 | Structural operations request an immediate flush | Approve |
| D-4 | Crash window for unsaved content, with unload warning and export | Accept |
| D-5 | Discard only before a cycle's plan marker | Approve |
| D-6 | Content conflicts: reload or keep mine, with confirmation | Approve |
| D-7 | Pagination debounce | Choose after measurement |
| D-8 | Class policy for user Markdown | Measure first |
| D-9 | Image style policy | Measure first |
| D-10 | Frame-side validation change | Approve |
| D-11 | Sandboxed frame spike | Approve or decline |
| D-12 | Convert folder documents to `.cwdoc` | Not in this migration |
| D-13 | Copy-based primitives only | Approve |
| D-14 | Settings three-way merge with user choice on overlap | Approve |
| D-15 | Empty folders in `.cwdoc` | (B) now, (A) separately |
| D-16 | Backup of `.cwdoc` before each write (needs a folder permission) | Decide |
| D-17 | Temporary and marker entries during operations | Approve |
| D-19 | Unreferenced images never deleted automatically | Approve |
| D-20 | Unreferenced and missing images in status | Decide |
| D-21 | Image rename and Markdown rewriting | Decide |
| D-22 | Recovery indicator in status | Separate indicator |
| D-23 | Permanent removal of a trash copy only when identical to a surviving copy | Approve |
| D-24 | Torn section and image content after restart | Recommend (i) |
| D-25 | Image replacement lost after a crash before staging completes | Approve |
| D-26 | Rolling backup of `settings.json` | Not needed if E and O in the intent phase are accepted as the repair source; decide |
| D-27 | Interrupted structural operations complete forward | Approve |
| D-28 | Source removal only as a per-file verified duplicate, otherwise Trash | Approve |
| D-29 | Abandonment of a create or image replacement whose bytes were lost, with a notice | Approve |
| D-30 | Withdrawn (rename no longer trashes an edited source) | — |
| D-31 | Marker size limit (8 MiB proposed) | Decide after A-25 |
| D-32 | `order` conflict choices: apply my operations to the file's order, or keep my order; no "keep the file's order" | Approve |
| D-33 | Each image replacement adds a Trash item | Approve |
| D-34 | Folder source retirement by removal (accept per-file window) or by Trash copy | Removal |
| D-35 | Markers from a newer version open the document read-only | Approve |
| D-36 | Reserved `.cw-` names and declared batch paths belong to ClearWriter; owned files with no verified bytes may be removed | Approve |
| D-37 | `.cwdoc` Trash lasts only for the session, with notice and close confirmation | Approve (A) |
| D-38 | Blocked operations: move the blocking file to Trash, rename the operation, or export | Approve |
| D-39 | A cycle commits all its members or none until retry | Approve |

---

## 20. Browser and adapter experiments still required

Carried forward: A-1 to A-3 overwrite atomicity, abort behaviour and termination during `close()`, per browser, for folder files and a picked `.cwdoc`; A-4 storage commit survives reload and termination; A-6, A-7 dot-prefixed names; A-8 timestamp granularity, including exFAT; A-10 digest and read-back cost; A-11 trash order; A-12 batches without metadata; A-16 browser module cache; A-21 trash record index; A-22 `remove` on an absent file; A-23 case-folded collisions on the device; A-24 canonical JSON identical across environments; A-25 marker size for large folders and large settings.

New in Revision 7:
- **A-26:** commit ordering across files under termination: write file 1, then file 2, terminate, check that file 2 present implies file 1 present. Chromium on Windows and macOS; Safari for OPFS.
- **A-27:** `getFileHandle(name)` and `getFileHandle(name, { create: true })` on an existing name, and on a name differing only in case or normalisation, on NTFS, exFAT and APFS.
- **A-28:** `removeEntry(name, { recursive: false })` on a non-empty directory fails, in Chromium and WebKit.
- **A-29:** strict marker parser corpus: duplicate keys, invalid UTF-8, byte order mark, non-canonical numbers, unknown members, newer `markerSchema`.

No result is assumed. Blocking for design approval: A-1, A-26, A-27, A-28.

---

## 21. Cross-section consistency review

Reviewed sections 4–12, 14–16 and 19–21. For each operation, the nine checks:

| Operation | 1 Intent | 2 Parent/cycle | 3 Steps | 4 Commit point | 5 Every boundary | 6 Recovery class | 7 Only copy kept | 8 No resurrection | 9 No unverified claim |
|---|---|---|---|---|---|---|---|---|---|
| Create section (7.1) | phase 0 | 8.4 | 7.1 | cycle commit | 11.9, 11.11 | R-STEP; 10.5 | nothing removed | n/a | create-if-absent emulated (12.6) |
| Rename (7.2, 7.2b) | phase 0 | 8.4 | 7.2, 7.2b | cycle commit | 11.1 | R-STEP | phase 2 checks both | n/a | — |
| Trash (7.3) | phase 0 | 8.4 | 7.3 | cycle commit; listed in Trash at phase 2 | 11.3 | R-STEP | phase 3 checks both | P never re-created from batch | A-11 open |
| Restore (7.4) | phase 0 | 8.4 | 7.4 | cycle commit | 11.4 | R-STEP; consent if X changed | batch kept unless X = dB | only a recorded restore copies from Trash | A-21 open |
| Swap (7.5) | phase 0 | 8.4 | 7.5 | cycle commit | 11.5 | R-STEP 4 additive | each content in a verified copy at every boundary | n/a | overwrite atomicity [U] |
| Folder rename (7.6) | phase 0 with `E_A` | 8.4 | 7.6 | cycle commit | 11.6 | R-STEP; consent on change | per-file checks; window stated | n/a | A-28 |
| Folder trash (7.3) | phase 0 with list | 8.4 | 7.3 with 7.6 rules | cycle commit | 11.3 and 11.6 | as above | as above | as trash | A-28 |
| Image create (7.7) | phase 0 | 8.4 | 7.1 | cycle commit | 11.10 | R-STEP | nothing removed | n/a | — |
| Image replace (7.7) | phase 0 | 8.4 | 7.7 | cycle commit | 11.7 | R-STEP; abandon before staging | old in Trash before overwrite; S kept if N changes | n/a | memory bytes not claimed |
| Folder create (14.2) | phase 0 | 8.4 | 14.2 | cycle commit | 14.3 | R-STEP | nothing removed | n/a | `create: true` returns existing (stated) |
| Settings-only (7.8) | phase 0 | 8.4 | 5.4 | cycle commit | 11.11 | 5.7 | E and O kept in the intent phase | n/a | authorship not claimed (5.8) |
| Cycle settings commit (5.4) | cycle `p000`, `p001` | 8.4 | 5.4 | commit phase | 11.11 | 5.7 | — | — | 5.8 |
| `.cwdoc` (12.4) | in memory | none | whole-file write | storage commit of that write | 12.4 | open-time check only | not guaranteed (A-1) | session Trash only | atomicity not claimed |

Specific checks made:
- **Phase numbering.** Every parent table numbers phases 1…n consecutively, including post-commit steps (7.2b phase 4, 7.4 phases 2–3, 7.5 phase 4, 7.7 phase 5). No parent records the cycle commit. 8.3 contiguity therefore holds for every protocol. The cycle's phases are `p000`, `p001`, then commit, or resolution then commit, also without gaps.
- **Path order.** Every release of a user-visible path is a placing step (7.2 phase 2, 7.2b phase 2, 7.3 phase 3, 7.6 phases 4–5). Post-commit steps touch only `.cw-` temporaries and Trash batches (7.2b, 7.4, 7.5, 7.7). 6.4's claim depends on this and on sequential cycles (5.2).
- **Abandonment.** Only steps with memory sources can abandon (7.1 phase 1 and 7.7 phase 1; 14.2 has no memory source). Abandonment is not allowed after `p001` (10.3), consistent with `included` in 8.4.
- **Settings.** Live step 8 and recovery row 2 of 5.7 are the same computation. No row infers authorship. 12.8 S-4 uses E and O from the intent phase, consistent with 5.7.
- **Flush.** 4.4 rule 2 requires the cycle's commit phase and `fin`, consistent with 5.4 step 11 and with the held, failed and blocked states in 5.2, 5.5 and 6.5.
- **Trash visibility.** 7.3 phase 2, 7.4 phase 2, 8.9 and 11.3 follow 0.3.
- **Removal.** Every automatic removal is either a per-file verified duplicate (6.8) or an owned file under 8.8 or 8.9. 8.9 never applies to a batch with valid metadata.
- **Unverified items.** Each is labelled [U] and listed in section 20.

---

## 22. Readiness and confirmation

**Changes made in Revision 7:** section 18.
**Remaining contradictions:** none known after section 21; remaining risks in section 19.
**Unresolved product decisions:** section 19a (D-1 to D-39; D-30 withdrawn; D-32 to D-39 new).
**Required experiments:** section 20 (A-26 to A-29 new).

**Readiness for design approval.** The protocol is ready for **design review**: each operation has one intent record, a bound parent and cycle, a complete step sequence, one commit point, outcomes at every boundary, classified recovery actions, and no removal of the only verified copy. It is **not yet ready for design approval**, for two reasons. First, four guarantees it depends on are unverified: atomic overwrite (A-1), commit ordering across files (A-26), the create and lookup behaviour of `getFileHandle` (A-27) and non-recursive directory removal (A-28). A negative result for A-26 would turn most automatic recovery into consent items, which changes the product experience. Second, decisions D-32, D-35, D-36, D-37 and D-39 shape user-visible behaviour and should be made before approval.

**Confirmation (Revision 7 as written).** Only `TARGET_ARCHITECTURE.md` was modified. No application source, tests, dependencies, configuration, storage formats or migrations were changed, and no commits were made. Source files were read only.

**Approval preparation addendum (2026-11-27).** Sections 23 (contracts for D1, D4–D7, D9) and 24 (reconciliation with the Revision 6 blockers) were added, and `ARCHITECTURE_DECISIONS.md` and `MIGRATION_STRATEGY.md` were updated to match. No other part of this document changed. `MODULE_MIGRATION_MAP.md` and `TESTING_STRATEGY.md` were not revised.

---

## 23. Contracts for the register decisions (D1, D4–D7, D9)

These restate, in this document, the behaviour that earlier sections cite as "as Revision 5", so the document is self-contained. Persistence contracts (D2, D8, D3) remain in sections 4–12.

### 23.1 DocumentSession lifecycle (D1) [R]

| State | Entered when | Intake | Leaves to |
|---|---|---|---|
| `closed` | start; after close | none | `activating` |
| `activating` | open requested; new generation assigned | none | `open` (recovery done, state built); `failed(recover)`; `closed` (superseded by a newer open) |
| `open` | state built | accepted | `closing`; `failed(save)` |
| `failed(save)` | a flush or cycle fails, or a cycle is held or blocked | accepted | `open` (retry succeeds or choice made); `closing` only after export or an allowed discard |
| `failed(recover)` | recovery needs consent, or settings are unavailable (S-3) | read-only | `open` after the user's choices; `closed` |
| `closing` | close or switch requested | **rejected with a notice; editor read-only** | `closed` (flush complete, handles released); `open` if the flush fails or is held |

- **Generation guard.** Every asynchronous completion (open, read, write, compile, pagination, lazy load) carries the generation in which it started. A completion with a different generation changes nothing and is discarded.
- **Recovery** (section 10) runs inside `activating`, before the document is shown. Auto actions run; consent items move the session to `failed(recover)`.
- **Close** follows 4.5. **Save failure** follows 15.4.

### 23.2 Compilation stages (D4) [R]

Stages as pure functions with unchanged output: parse (remark), raw HTML (rehype-raw), sanitise (schema unchanged, compiler/index.ts:17-27 [V]), document transforms, stringify. Preview and export share every stage; only the tail differs. Before any extraction, a golden-HTML corpus is generated from current code, and extraction must leave it byte-identical. The 22 sanitiser payloads become committed fixtures. Any output change (D4a; D-8, D-9) is a separate change set with a reviewed golden diff.

### 23.3 Preview ownership (D5) [R]

- PreviewCoordinator is the only owner of the latest source identity, the pending compile job and pending pagination job (at most one of each), the committed compile artifact (HTML and click-to-source index) and the committed pagination artifact.
- Identities stay separate: compile = (`sourceDigest`, `compileDigest`); pagination = (`htmlDigest`, `pageSetupDigest`, `stylesheetDigest`).
- **Commit rule.** A compile result commits only if its identity equals the latest target identity. A pagination result commits only if its identity equals the one derived from the committed compile artifact and the current page setup. Any other result is discarded, and a newer job starts if needed. A stale result therefore never replaces newer committed output.
- A new target cancels the pending job of that kind (cancel cost measured at 13–26 ms [V]). Print uses only the committed pagination artifact.

### 23.4 Pagination frame validation (D6) [R]

- Frame: accept a message only if `event.origin === location.origin`, `event.source === window.parent`, and the message matches the protocol (type, job identity, fields). Ignore anything else.
- Host: accept a reply only if `event.source === frame.contentWindow` and its job identity is the pending one.
- Input: only HTML from the shared sanitise stage (23.2). The frame stays same-origin and unsandboxed, provisionally; sandboxing is a separate spike (D-11).

### 23.5 Composition root (D7) [R]

- `boot/` is the only module that constructs adapters, DocumentSession, PreviewCoordinator, the pagination host and the lazy loader.
- Other modules receive dependencies as parameters. No new module-level mutable singletons.
- `state.ts` remains a read-only compatibility view, fed by the session, until its last importer moves. It is then deleted or reduced to a type.
- **Retryable loader:** a rejected dynamic import clears its memoised promise, the next request retries, and the UI offers a retry action (defect 2.4).
- Working modules move by injection, not by rewrite.

### 23.6 Ports and minimum guarantees (D9) [R]

| Port | Responsibility | Minimum guarantee for every adapter | Declared capability (may differ) |
|---|---|---|---|
| WorkspaceStore | list, read, create-if-absent (12.6), overwrite, remove, create directory, non-recursive remove | read-back returns the committed bytes; a rejected call is reported, never swallowed; listings exclude reserved names; create-if-absent never knowingly overwrites | atomic overwrite; durability; commit ordering; markers |
| SettingsStore | read and write `settings.json` bytes | read returns bytes or a typed corrupt result (12.8); a write is a whole-file overwrite with read-back | as WorkspaceStore |
| ArtifactRenderer | paginate sanitised HTML for an identity | results tagged with their identity; cancellation leaves no frame state behind | — |
| Clock | time and timers | injectable for tests | — |
| Notifier | user-visible notices | every failure path reaches it | — |

One contract suite runs against InMemory, OPFS, LocalDirectory and CwdocFile. An adapter that lacks a capability (for example, `.cwdoc` has no markers) declares it, and DocumentSession takes the safer path (12.4). No adapter may weaken a minimum guarantee.

---

## 24. Reconciliation with the Revision 6 blockers

| Blocker | Where | Behaviour now specified | What remains |
|---|---|---|---|
| Settings commit detection | 5.4, 5.7, 5.8 | recovery reruns `merge3` from stored inputs; authorship is never inferred; the named cases are tabulated | case 2 of 5.8 is an accepted limitation |
| Conflicting path operations | 5.2, 6.3–6.6 | accepted-order execution, no interleaving, simulation before any marker, deferral closure | depends on I-1, and on A-27 for case behaviour |
| Parent and cycle history | 7.0, 8.3–8.6 | contiguous parent phases; hash binding both ways; disagreement table | automatic recovery depends on A-26 |
| Image replacement | 7.7, 11.7 | bytes staged and verified before the overwrite; old version in Trash first | replacement lost before staging (D-25) |
| `.cwdoc` semantics | 12.4 | Trash and superseded content last only for the session; no recovery for a torn file | product decision D-37; A-1 |
| Folder rename | 7.6, 11.6 | per-file checks before each removal; non-recursive directory removal | per-file window (D-34); A-28 |
| Flush and superseding edits | 4.2, 4.4 | `committedSeq` requirement, with four cases | — |
| Marker validation | 8.2 | fatal UTF-8, byte-exact canonical form (rejects duplicate keys), closed schema, versioning | A-29 corpus |
| Empty folders | 14.2–14.4 | directory protocol and crash table; `.cwdoc` through D-15 | D-15 |
| Reserved names | 6.7, 8.8, 8.9 | `.cw-` prefix reserved by fold key; ownership rules for removal | D-36 |

None of these is closed by assertion alone. The four experiments (A-1, A-26, A-27, A-28) and the listed product decisions remain the conditions for approving D2 and D9.
