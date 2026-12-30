---
status: "Accepted"
date: "2026-05-10"
decision-makers: "Maintainers"
tags: "external-root, safety, status-model"
when_to_read: "Before changing active-note open fallback or recovery behavior."
---

# Active-Note Open Recovery Scan

## Context and Problem Statement

`Open external folder` must stay fast when the active note's expected folder is
already correctly bound, but the failure path needs enough context to avoid
creating duplicate folders when the note's existing marker was moved or
renamed outside the expected path.

Marker filename details in the original version of this ADR were superseded by
[ADR-0027](0027-uuid-named-marker-files.md). The recovery flow still applies:
verify expected and known marker locations before offering a broader search.

The previous accepted behavior kept `Open external folder` local to the expected
path only. That avoided expensive scans, but it also made a common recovery case
too blunt: if the expected folder was missing or conflicted, the command could
not show the user whether the current note's UUID already existed elsewhere or
whether exact-name candidate folders were available for adoption.

## Decision Drivers

- Preserve the zero-scan fast path for correctly bound expected folders
- Keep identity creation explicit; opening must never create note `exnf`
- Recover active-note drift without showing unrelated orphan folders
- Detect duplicate current-UUID markers caused by copied marker files

## Considered Options

* Expected-folder-only open behavior
* Full drift report inside `Open external folder`
* Active-note recovery scan after expected-folder failure
* Rename markers to `{uuid}.exnf` (superseded by ADR-0027)

## Decision Outcome

1. Resolve the active Markdown note and its eligible folder notes using
   [ADR-0015](0015-external-folder-path-derivation.md). Check both supported
   layouts. Compare in-memory vault paths for aliases introduced by
   sanitization or shortening. Read only the relevant candidates.
   A direct binding takes priority over an enclosing binding. When
   multiple notes claim the same target, compare their verified locations
   and allow a one-time choice. A layout preference cannot resolve ownership.
2. An enclosing binding wins over a supporting note's matching directory.
   Explain competing destinations even when routine notices are disabled.
   Without a binding follow [ADR-0023](0023-open-external-folder-does-not-assign-identity.md).
   Never search the root for a note that has no applicable UUID.
3. Check the expected folder first, then recheck known locations for that
   UUID. Remember relative paths per vault, device and root across restarts.
   These are hints only. Discard a disproved location. Missing or incomplete
   scan evidence cannot resolve a known conflict.
4. Open a single verified destination without a broad scan. Other valid
   UUID-named markers in that folder warrant a warning. Unsafe paths, malformed
   evidence or conflicting legacy markers prevent automatic opening. Multiple
   known folders for one UUID require explicit inspection, even when one is
   expected. Keep unchecked locations visible and allow explicit inspection
   of the verified copies. Retain positive observations from completed
   inspections, including rejected scoped previews, verified writes and
   uncancelled Status scans whose report was superseded. A cancelled scan
   contributes no observations. Resolve aliases
   to the same device root. Treat a UUID on the root itself as conflict evidence
   until a fresh check disproves it. Never launch the root as a binding or
   record a preferred copy.
5. Ask before searching for an unresolved UUID by default. Automatic search
   skips the question. A malformed marker, conflicting legacy marker or
   unchecked remembered location still permits searching for a verified copy.
   The same applies to an occupied or overlong expected path. Require explicit
   inspection of a verified copy while the expected path remains unchecked.
   Close the owner comparison when starting a search. Keep the editor usable
   and show progress and Cancel.
   At most one broad external scan may run across commands and tabs. Report
   busy work and let the user retry. Cancellation suppresses late results and
   cache updates. Keep the scan reserved until outstanding reads settle.
6. Search the included root for all matching markers and exact-name candidates.
   Never stop at the first match. Disclose skipped locations and report
   errors separately from absence. Show recovery details for unresolved
   results and offer safe actions only for an unambiguous owner.
7. Recheck the source, owner, UUID, root and destination before acting on
   delayed results. Verify the destination again after slow secondary checks.
   A single verified match without conflicting evidence can open without a follow-up
   dialog if the starting note is still active. After a note switch, offer
   **Open** or **Review** without taking focus. Apply this rule to targeted
   lookups and prompts as well as broad searches.

### Candidate Matching

Candidate matching is exact normalized basename equality only:

- derive the expected folder basename from ADR-0015 path derivation
- normalize Unicode to NFC
- use ADR-0013 path identity for case sensitivity: compare according to the
  configured external root's filesystem probe result, defaulting to
  case-insensitive only when the probe is inconclusive
- do not use fuzzy, suffix, tree-tail, or similarity matching

### Marker Format

This ADR no longer owns marker filename selection. [ADR-0027](0027-uuid-named-marker-files.md)
changes the marker filename contract to `<uuid>.exnf` and defines the legacy
`.exnf` migration window. Matching legacy and UUID-named markers in the
same folder count as one location.

### Relationship to Ignore Patterns

External-root ignore pattern semantics are governed by
[ADR-0026](0026-safe-partial-exact-adoption-with-external-root-ignore-patterns.md).
Ignored folders are not traversed and do not contribute marker evidence to the
active-note recovery scan. If the expected folder itself is ignored, recovery can
still explain that state but safe create/adopt actions for that ignored target
are disabled. Discard deferred recovery actions when the external or template
exclusions change.

### Recovery writes

Before creating a folder or adopting a candidate, check for a single eligible
vault owner of the UUID. Recheck the selected destination, its ancestors and
included descendants for marker conflicts. A candidate may have a different
path from the note's expected folder. A conflict specific to one candidate
leaves unrelated safe candidates available.

### Missing marker in the expected folder

The shared [marker-only preview](0031-pragmatic-active-note-setup.md#marker-only-repair-for-an-identified-note)
can start from the owner or a supporting note. Show the owner and exact
marker before confirmation. Recheck inheritance, owner, target and all known
locations for this UUID before writing. The preview's scoped safety checks
govern creation. A successful search or a cache hit cannot authorize it.
Keep folder creation and candidate adoption exclusive to the identified note.

### Out of Scope

- Scan caps and background indexing
- Full drift classification from within `Open external folder`
- Changing marker payload schema

## Consequences

### Positive

- Correctly bound notes still open without external-root traversal
- Failure paths can find moved/renamed active-note folders
- Duplicate copied markers are visible before auto-opening
- Editing can continue while a cancellable search runs
- Full drift/orphan noise remains in explicit report/reconcile commands

### Negative / Trade-offs

- Failure paths may traverse the whole external root
- Direct checks cannot discover unknown copies elsewhere in the root
- Exact-name candidates may miss plausible but renamed folders
- Clearing device-local storage can require another search

## Pros and Cons of the Options

### Expected-folder-only open behavior

- Pros: Fastest and simplest
- Cons: Cannot find active-note markers moved elsewhere; may create duplicate
  expected folders
- Why rejected: Too little recovery information for real migrated roots

### Full drift report inside `Open external folder`

- Pros: Complete root diagnostics
- Cons: Surfaces unrelated orphans and broad integrity state during a navigation
  command
- Why rejected: Open should recover the active note, not become a root-wide
  drift report

### Active-note recovery scan after expected-folder failure

- Pros: Finds relevant moved folders and duplicates while keeping the common
  path fast
- Cons: Still traverses the root on failure paths
- Why accepted: Best fit for active-note recovery without broad report noise

### Rename markers to `{uuid}.exnf`

- Original outcome: Rejected for this ADR's recovery-scan feature.
- Superseded by: ADR-0027 later accepted `<uuid>.exnf` for concurrent assignment
  safety, not as a recovery-scan performance optimization.

## More Information

### References

- [ADR-0005](0005-bound-folder-marker.md)
- [ADR-0009](0009-status-model.md)
- [ADR-0013](0013-filesystem-boundary-and-path-identity.md)
- [ADR-0014](0014-exnf-marker-format-and-validation.md)
- [ADR-0015](0015-external-folder-path-derivation.md)
- [ADR-0023](0023-open-external-folder-does-not-assign-identity.md)
- [ADR-0026](0026-safe-partial-exact-adoption-with-external-root-ignore-patterns.md)
- [ADR-0027](0027-uuid-named-marker-files.md)
- [docs/dev/plans/open-external-folder-recovery.md](../plans/open-external-folder-recovery.md)
- [ADR-0031](0031-pragmatic-active-note-setup.md)
