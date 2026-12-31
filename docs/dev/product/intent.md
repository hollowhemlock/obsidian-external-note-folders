# Product Intent

Status: active high-level product intent authority

Last reviewed: 2026-12-29

This document is the authority for high-level product intent for External Note Folders. ADRs refine,
constrain, and implement this intent for specific architectural, safety, command, testing, and
release decisions.

If a lower-level ADR or implementation detail conflicts with this document's high-level product
intent, the conflict should be resolved explicitly by updating this document, amending or
superseding the ADR, or recording a new ADR. Do not let low-level implementation details silently
change product intent.

This document does not automatically trigger code changes. It steers new work and future design
decisions at the product level; concrete behavior changes still need normal implementation planning,
tests, and, when architectural or safety-significant, ADR refinement.

## Product Promise

External Note Folders lets an Obsidian note keep a durable, cross-platform relationship with an
external folder without requiring the folder path to stay fixed.

The relationship is identity-based:

- the vault note stores a canonical UUID in `exnf` frontmatter;
- the external folder stores the same UUID in the canonical filename of an empty marker file;
- current folder paths are derived from the current vault note path, but identity survives note and
  folder moves.

References:

- [ADR-0001: Vault Is the Source of Truth](../adr/0001-vault-is-source-of-truth.md)
- [ADR-0015: External Folder Path Derivation Rule](../adr/0015-external-folder-path-derivation.md)
- [ADR-0027: UUID-Named External Folder Marker Files](../adr/0027-uuid-named-marker-files.md)

### Invariance

These rules hold across devices, note layouts and user preferences.

- A binding belongs to one eligible vault note. Its UUID survives a move in either direction.
  A matching path is a shortcut. It never assigns identity, proves ownership or authorizes a write.
- One binding covers its subtree. Supporting notes inherit navigation only. They acquire no
  identifier. Independent bindings cannot be established inside a bound subtree.
- Each device uses one external root per vault. Treat the eligible vault as the record of note
  identities and the external tree as potentially partial. Missing, excluded and unreadable
  locations carry different evidence. None justifies silently replacing a folder or marker.
- Opening and comparing destinations leave both stores untouched. Resolve known conflicts
  explicitly each time. Require distinct expected paths before establishing a binding.
  Every repair or move needs a fresh check and an explicit choice. Never delete user data.
- Only one broad root scan may run at a time. Cancelling a search discards its result.
  No background result may take focus from a different note or silently start a queued command.

### Variance

| What may vary | Consequence |
| --- | --- |
| Where work begins | Files can predate a note. Notes can predate files. Uncovered branches can be reviewed later. |
| Location and availability | A folder may move, remain offset indefinitely, disappear from this device or return. Check the expected path first, then reverify remembered UUID locations on this device. |
| Note layout | Both `Alpha.md` and `Alpha/Alpha.md` describe `Alpha/`. The default is beside the folder. A one-time override changes only the proposed creation or move. Neither layout wins an ownership dispute. |
| Search and notices | Ask before a broad recovery search by default. Automatic search is optional. Routine inherited notices default on. Competing destinations, errors, progress and cancellation remain visible. |
| Storage and tools | Obsidian Sync can carry research, intent and design while Git or another service handles working files. Each store remains usable with EXNF disabled. |

## Governance

Product intent governs high-level product direction. It should be consulted before writing new ADRs,
changing command semantics, changing filesystem mutation behavior, adding broad test fixtures, or
reworking user-visible safety/status behavior.

Product intent changes are allowed as direct documentation changes when they clarify existing
direction. If a product intent change contradicts an accepted ADR, the same work must also amend,
supersede, or explicitly schedule replacement of the affected ADR.

ADRs should name the product-intent principle they refine. Tests and fixtures should name the product
intent, ADR, or state-matrix item they prove when the behavior is safety-relevant or otherwise
non-obvious.

This governance is intentionally not self-executing:

- updating product intent does not automatically require code changes;
- code changes still require normal planning, review, tests, and validation;
- when product intent reveals implementation drift, create explicit follow-up work rather than
  silently folding unrelated changes into the intent update;
- low-level implementation details should not become product direction unless this document or an
  accepted ADR says so.

## Target User

The product is for users who organize notes in Obsidian while storing related non-note material in a
normal filesystem tree outside the vault.

It is especially justified for users who:

- reorganize notes and folders over time;
- use a broad external root that may contain unrelated work;
- use multiple operating systems or sync tools;
- need confidence that plugin commands will not delete or unexpectedly move important files.

## Primary Workflow

1. Start work in any tool. Keep related files under the external root when they should appear in
   coverage reviews. Add a note when the research, intent or design warrants one.
2. Run `Open external folder` from the owner or a supporting note. A verified enclosing binding
   takes priority over a matching child directory. Explain that choice when both exist.
3. Without a binding, open the matching unmarked directory directly. If a marker identifies
   another note, show the note and folder and wait for a choice. Never guess an uncertain owner.
4. Use `Set up external folder` to establish a durable relationship. Fresh setup uses targeted
   checks. Restoring an imported identity requires confirmation and complete uniqueness evidence.
5. Review uncovered branches and drift in External folder status. Leave divergence in place or
   preview a repair. Moving only an owner note may change which supporting notes inherit it.

References:

- [ADR-0023: Open External Folder Does Not Assign Identity](../adr/0023-open-external-folder-does-not-assign-identity.md)
- [ADR-0025: Active-Note Open Recovery Scan](../adr/0025-active-note-open-recovery-scan.md)
- [ADR-0031: Pragmatic Active-Note Setup](../adr/0031-pragmatic-active-note-setup.md)

## Product Principles

### 1. Vault Identity Is Authoritative

The vault is the source of truth for note identity. External folders reflect vault identity; they do
not define it.

Users may explicitly declare template sources outside the binding scope with
vault-relative exclusion patterns. Excluded files cannot own bindings, including
when they contain `exnf`; eligible vault notes remain authoritative. Reports
disclose this scope, and scans and mutation preflights apply it consistently.
See [ADR-0033](../adr/0033-explicit-template-exclusions.md).

External state may be incomplete, unavailable, stale, or reorganized outside Obsidian. That state is
not used to automatically rewrite vault identity. One exact-path imported marker identity may be
restored only through the explicit confirmation and uniqueness proof defined by ADR-0031.

[ADR-0032](../adr/0032-explicit-folder-group-adoption.md) permits explicit, previewed
single-folder adoption from the report, including creating a note or moving a
selected note to match the external layout. Names and aliases suggest candidates;
they never establish identity. Reconciliation remains note-driven.

References:

- [ADR-0001](../adr/0001-vault-is-source-of-truth.md)
- [ADR-0008](../adr/0008-no-reverse-reconciliation.md)

### 2. Missing External Folders Are Normal

A note with `exnf` may not have a corresponding external folder on a given machine. That is
informational, not corruption.

Creation happens only through explicit user action.

References:

- [ADR-0002: Missing External Folders Are Normal](../adr/0002-missing-external-is-normal.md)
- [ADR-0009: Explicit Status Model](../adr/0009-status-model.md)

### 3. No Deletions

The plugin must not delete vault files, external folders, or marker files.

Cleanup of orphaned folders, stale markers, or historical data remains manual unless a future
accepted decision defines an explicit, opt-in, reversible cleanup workflow.

Reference:

- [ADR-0003: No Deletions](../adr/0003-no-deletions.md)

### 4. Explicit Mutation Over Automation

The plugin should prefer explicit commands, previews, confirmations, and dry-runs over background
automation.

It does not run watchers that automatically reconcile vault and external-root changes. Mutating
commands are serialized and preflighted.

References:

- [ADR-0006: Reconcile Is Explicit and Dry-Run by Default](../adr/0006-reconcile-is-explicit.md)
- [ADR-0012: Command Serialization and Concurrency Boundaries](../adr/0012-command-serialization-and-concurrency.md)
- [ADR-0022: Reconcile Planner and Execution Contract](../adr/0022-reconcile-planner-and-execution-contract.md)

### 5. Fail Closed On Ambiguous Filesystem Evidence

When marker, path, root-boundary, duplicate identity, malformed identity, or stale execution evidence
is ambiguous, mutating commands must block the affected operation or the whole command according to
the relevant ADR.

For either direction of a selected Status move, require readable vault ownership,
the external root, both binding paths and their branches, and any remembered locations
of that UUID. Warn about gaps elsewhere in the external tree. Keep the report provisional
and preserve those gaps after the move.

Warnings should be visible. Silent fallback is worse than asking the user to decide.

References:

- [ADR-0009](../adr/0009-status-model.md)
- [ADR-0013: Filesystem Boundary and Path Identity Policy](../adr/0013-filesystem-boundary-and-path-identity.md)
- [ADR-0022](../adr/0022-reconcile-planner-and-execution-contract.md)

### 6. Broad Roots Are Supported By Pruning, Not Guessing

Users may point the plugin at a broad external root that contains unrelated source trees, fixtures,
temporary folders, or historical marker evidence.

The product should let safe rows proceed without requiring the entire root to be pristine. It should
not compensate with fuzzy identity inference.

Bulk adoption scans the complete tree and selects deepest exact matches. Existing and planned bound
subtrees are pruned from a grouped residual-tree summary rather than expanded into exhaustive
unmatched-path rows. Depth-limited passes are unsafe because they can hide descendant candidates or
marker evidence.

References:

- [ADR-0026: Safe Partial Exact Adoption with External Root Ignore Patterns](../adr/0026-safe-partial-exact-adoption-with-external-root-ignore-patterns.md)
- [ADR-0013](../adr/0013-filesystem-boundary-and-path-identity.md)

### 7. Exact Identity Beats Path Similarity

UUID identity is authoritative. Paths are useful for expected location and human readability, but
path similarity alone must not create bindings.

Adoption and recovery can use exact derived paths or exact normalized name candidates where accepted
by ADRs, but fuzzy, suffix, tree-tail, or basename-only binding is rejected unless a future accepted
decision changes that.

References:

- [ADR-0015](../adr/0015-external-folder-path-derivation.md)
- [ADR-0025](../adr/0025-active-note-open-recovery-scan.md)
- [ADR-0026](../adr/0026-safe-partial-exact-adoption-with-external-root-ignore-patterns.md)

### 8. Reports Should Minimize Silent Failure

If a known note identity points to a problematic, ignored, missing, malformed, duplicate, or occupied
state, the user should see that state in the appropriate command output.

Every user-facing report and plan identifies the absolute active-vault path and external-root path
at the top, and preserves that context in copied output.

Ignored linked folders are not treated as healthy, missing, drifted, or reconciled. They are
reported as ignored/unchecked so the user can decide whether to remove the note identity, move the
note, or amend ignore settings.

References:

- [ADR-0009](../adr/0009-status-model.md)
- [ADR-0026](../adr/0026-safe-partial-exact-adoption-with-external-root-ignore-patterns.md)

### 9. Continuous, Low-Friction Binding Workflow

Users should be able to bind successive folders without manual refresh, repeated
selection, or loss of browsing context. Completed actions must produce coherent,
verified feedback across identity columns, status, counts, navigation, and exports.
Keep evidence classification separate from temporary action availability, and
distinguish changes to a selected folder from changes in its descendants.

Verification should be proportionate to the action's safety requirements. Reuse
verified evidence for presentation, avoid repeated work without removing fresh
checks before effects, and measure performance rather than assuming fewer scans
mean acceptable latency. Useful note suggestions reduce selection work; names
remain suggestions and never establish identity.

Automatic read-only verification and report updates support a confirmed mutation.
They do not authorize automatic adoption, reconciliation, or other writes. Preserve
the original discovery scope and forensic snapshot, and disclose later verification
separately. Unchecked locations cannot establish absence or erase known conflicts.

Reference: [ADR-0032](../adr/0032-explicit-folder-group-adoption.md).

## Command Intent

| Command | Product intent | Mutation posture | Governing references |
| --- | --- | --- | --- |
| Assign external folder identifier | Explicitly create vault note identity. | Writes vault frontmatter after vault-only identity validation; never scans or writes the external root. | [ADR-0001](../adr/0001-vault-is-source-of-truth.md), [ADR-0007](../adr/0007-uuid-regeneration-and-manual-edits.md) |
| Set up external folder | Pragmatically create, bind, restore, open, or resume the active note's expected folder. | Targeted checks for fresh setup; complete scan and confirmation for imported identity restoration; dedicated journal; no overwrite or delete. | [ADR-0031](../adr/0031-pragmatic-active-note-setup.md) |
| Open external folder | Navigate by direct or inherited UUID, or by path when unbound. | Navigation is read-only. Explicit recovery may create or adopt for a direct owner. Supporting notes can request only confirmed restoration of the owner’s missing marker. | [ADR-0023](../adr/0023-open-external-folder-does-not-assign-identity.md), [ADR-0025](../adr/0025-active-note-open-recovery-scan.md) |
| Adopt exact-path external folders | Bind deepest exact safe note/folder matches in mixed roots without creating nested bindings. | Whole-plan confirmation, marker first, frontmatter second, journaled, row-local safe. | [ADR-0026](../adr/0026-safe-partial-exact-adoption-with-external-root-ignore-patterns.md) |
| Suggest moved external folder matches | Surface equivalently named unassigned notes and unmarked folders whose relative paths diverged without treating a name as identity. | Read-only; unique among checked eligible paths; never adopts, writes, or moves. | [ADR-0030](../adr/0030-read-only-moved-folder-name-suggestions.md) |
| Report external folder drift | Explain current vault/external-root mismatch without mutation. | Read-only. | [ADR-0009](../adr/0009-status-model.md), [ADR-0028](../adr/0028-core-fixture-semantics-with-cli-smoke.md) |
| External folder status | Inspect physical folders, note/marker evidence, scan coverage, and optional expected paths in a shared tree. | Scanning and HTML are read-only; Obsidian adoption and selected repairs require fresh checks and explicit confirmation. Command-specific exclusions apply only to this report scan. | [Status window](../../../README.md#external-folder-status), [ADR-0008](../adr/0008-no-reverse-reconciliation.md), [ADR-0032](../adr/0032-explicit-folder-group-adoption.md) |
| Resume folder adoption… | Keep pending single-folder operations reachable independently of report rows. | Revalidates journal evidence; never blindly repeats an uncertain note rename. | [ADR-0032](../adr/0032-explicit-folder-group-adoption.md) |
| Reconcile external folders | Move existing bound folders to current note-derived paths. | Dry-run first, explicit confirmation, journaled, no delete, no overwrite. | [ADR-0006](../adr/0006-reconcile-is-explicit.md), [ADR-0011](../adr/0011-reconcile-execution-safety-model.md), [ADR-0022](../adr/0022-reconcile-planner-and-execution-contract.md) |
| Migrate legacy marker files | Move users from fixed `.exnf` markers to `<uuid>.exnf` markers. | Dry-run first, explicit confirmation, journaled, no overwrite. | [ADR-0027](../adr/0027-uuid-named-marker-files.md) |

## Priority Order When Goals Conflict

Use this product-level order when deciding behavior. ADRs may refine how a principle applies inside
a specific command or subsystem, but they should not silently invert this order without updating this
document.

1. Preserve user data and trust.
2. Stay inside the configured external-root boundary.
3. Preserve vault identity authority.
4. Avoid silent failure or invisible drift.
5. Prefer explicit user confirmation over automation.
6. Keep safe unrelated rows actionable when root-wide state is mixed.
7. Preserve fast active-note open behavior for already-correct bindings.
8. Keep implementation testable through pure core models and focused integration checks.

References:

- [ADR-0003](../adr/0003-no-deletions.md)
- [ADR-0013](../adr/0013-filesystem-boundary-and-path-identity.md)
- [ADR-0025](../adr/0025-active-note-open-recovery-scan.md)
- [ADR-0028](../adr/0028-core-fixture-semantics-with-cli-smoke.md)

## Non-Goals

The current product intent excludes:

- project creation, classification, launch dashboards and arranging windows
- journal privacy, inbox organization, and selecting or sharing context with language models
- bidirectional synchronization between vault and external root;
- automatic deletion or cleanup of external folders or marker files;
- automatic reverse reconciliation from external folders into vault notes;
- background watchers that mutate vault or external-root state;
- fuzzy folder adoption;
- full support for symlink/junction traversal;
- using external folder names as the source of identity;
- treating missing external folders as corruption;
- hiding ignored bound-folder state from users.

Future work may revisit some of these, but only through explicit product/ADR updates.

## Current Gaps In Product Intent

The current repo has strong safety and command-level intent, but these areas are not yet expressed as
complete product requirements:

- target personas beyond the broad "Obsidian notes plus external folders" workflow;
- success metrics for the plugin;
- performance expectations for very large broad roots;
- support policy for sync tools and multi-device setups;
- long-term policy for legacy `.exnf` read support after the migration window;
- whether any future cleanup/quarantine feature should exist;
- how high-level product requirements should trace into tests and fixtures.

These gaps should be handled as product intent updates before implementation details are chosen.
