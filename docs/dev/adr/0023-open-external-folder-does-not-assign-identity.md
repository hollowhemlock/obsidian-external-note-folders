---
status: "Accepted"
date: "2026-05-07"
decision-makers: "Maintainers"
---

# Open External Folder Does Not Assign Identity

## Context and Problem Statement

`Open external folder` previously had two responsibilities: open the active
note's external folder and, when the note had no `exnf`, create note identity as
a side effect. That made a navigation command mutate vault frontmatter and could
create bindings before the user had explicitly chosen to assign or adopt an
external folder.

The command can still create or adopt external-root folders for notes that
already have identity, but note identity creation itself is durable vault state.
That boundary must be explicit because later open-recovery behavior may inspect
the external root without changing vault frontmatter.

## Decision Drivers

- Keep note identity creation explicit and reviewable
- Avoid surprising frontmatter mutation from a command named "open"
- Preserve fast open behavior when the expected folder is already correctly
  bound
- Leave active-note recovery scan policy to a separate decision

## Considered Options

* Keep implicit assignment inside `Open external folder`
* Split identity assignment from opening
* Make `Open external folder` read-only forever
* Allow active-note recovery after identity already exists

## Decision Outcome

`Open external folder` never generates a UUID, writes note frontmatter or
restores note identity. [ADR-0031](0031-pragmatic-active-note-setup.md) covers
explicit setup and restoration.

An unassigned note may navigate through a bound folder note above it. If
neither note supplies an identity, Open may inspect its exact mirrored
directory. An existing unmarked directory opens directly. A directory bound to
another verified note requires an explicit choice between the note and folder.
Unknown or disputed ownership must remain visible. Invalid or unreadable
identity cannot be treated as missing.

Navigation leaves both stores unchanged. An explicit recovery action can
create a folder or adopt a candidate only for an already identified note.
A supporting note can request a marker-only repair preview for its verified
owner. Confirmation writes only that owner's marker. Unclear ownership blocks
repair. [ADR-0025](0025-active-note-open-recovery-scan.md) governs destination
selection, search and inspection.

### Consequences

### Positive

- Opening no longer mutates note frontmatter unexpectedly
- Explicit assignment and adoption flows own identity creation
- Open recovery can evolve without weakening the note identity contract
- External marker/folder changes remain tied to an existing note UUID

### Negative / Trade-offs

- Path-only navigation does not establish a durable association across moves.
- Callers must distinguish navigation from explicit recovery actions that
  change external folders or markers.

## Pros and Cons of the Options

### Keep implicit assignment inside `Open external folder`

- Pros: Fewer clicks for new notes
- Cons: Surprising mutation; makes adoption behavior harder to reason about
- Why rejected: Identity creation is too durable to hide inside an open command

### Split identity assignment from opening

- Pros: Clear user intent, safer recovery, smaller mutation surface
- Cons: Establishing a binding requires a separate explicit action
- Why accepted: Best fit for a data-safety-oriented plugin

### Make `Open external folder` read-only forever

- Pros: Very simple command semantics
- Cons: Would remove useful lazy folder creation for already-assigned notes
- Why rejected: Creating a missing expected folder is useful after identity
  already exists; whole-root drift checks remain available through explicit
  commands

### Allow active-note recovery after identity already exists

- Pros: Avoids duplicate folder creation when the note's UUID is already bound
  somewhere else; gives users a focused path out of expected-folder drift
- Cons: Can make fallback opening proportional to external-root size; requires
  careful modal and warning design
- Why deferred: This ADR is about identity assignment. Active-note recovery is
  specified separately in ADR-0025.

## More Information

### References

- [ADR-0001](0001-vault-is-source-of-truth.md)
- [ADR-0002](0002-missing-external-is-normal.md)
- [ADR-0005](0005-bound-folder-marker.md)
- [ADR-0015](0015-external-folder-path-derivation.md)
- [ADR-0025](0025-active-note-open-recovery-scan.md)
- [docs/dev/plans/external-folder-adoption.md](../plans/external-folder-adoption.md)
- [docs/dev/plans/open-external-folder-recovery.md](../plans/open-external-folder-recovery.md)
- [ADR-0031](0031-pragmatic-active-note-setup.md)
