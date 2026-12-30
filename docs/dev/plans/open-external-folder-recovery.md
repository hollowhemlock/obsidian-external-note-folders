# Open External Folder Recovery Spec

This maintained specification supplements [ADR-0023](../adr/0023-open-external-folder-does-not-assign-identity.md)
and [ADR-0025](../adr/0025-active-note-open-recovery-scan.md). It covers the
**Open external folder** command, including requests delegated by Setup.
The status window has its own adoption workflow.

## Command Flow

1. Require an active Markdown note. Keep the starting note distinct from the
   note that owns the binding. Read relevant notes through the vault adapter.
   Reject excluded starting notes and invalid or unreadable identities.
2. Check the active note and its alternate layout, then eligible ancestor
   layouts when needed. For `Alpha/Research.md`, either `Alpha.md` or
   `Alpha/Alpha.md` can supply the enclosing binding. Compare competing owners
   without choosing a default. Include different names that derive the same
   folder. Show each note with its verified physical locations.
   A choice lasts one invocation and permits no repairs. Dismiss the comparison
   when starting a search for a selected owner so editing remains available.
3. Without an owner, check only the note's exact mirrored directory. Open an
   existing unmarked directory. If another note owns it, offer to open that
   note or the folder. Dismissing the warning opens nothing. When ownership
   cannot be verified, report the uncertainty. Never launch a UUID search
   or establish identity from a path match.
4. For a bound note, check the expected path and any known locations for its
   UUID. Keep relative paths in device-local storage per vault and root.
   Forget a location when a fresh check disproves it. Incomplete scans do
   not establish absence or clear conflicts. A completed repair preview can
   reveal another copy even when the repair is rejected. A marker at the
   root counts as a conflict and cannot serve as a launch destination.
   If a file occupies the expected path or the local root leaves too little
   space for the full path, allow search and explicit inspection of verified
   copies. Suppress automatic launch and writes while uncertainty remains.
5. An enclosing binding takes priority over a matching child directory.
   Check the exact child path for the notice without delaying the verified
   launch. **Show enclosing folder notices** defaults on. Turning it off
   silences routine inherited opens only.
6. Ask before a broad search when targeted checks cannot locate the UUID.
   Explain the expected state and show the owning note, expected folder,
   root and marker filename. **Search automatically for moved folders**
   skips this prompt. Declining ends the request.

## Progress and completion

Allow a single broad external-root scan across all commands and status tabs.
A second request needing a scan shows the running operation and ends. The
user can retry later. Direct and remembered path checks remain available.

Show live progress and **Cancel** without blocking editing. Hold the scan
reservation through cancellation until pending reads settle. Cancelled work
cannot open folders, show results or update remembered locations.

A single verified match opens directly while the starting note remains active.
After a note switch, offer **Open** or **Review** without moving focus. Recheck
the source, owner, UUID, root and destination before acting on delayed results
or a later click. An invalidated request requires a fresh Open.

## Recovery Scan Contract

Search the included external tree to completion so a second copy of a
marker remains visible. Present results for the selected UUID and exact-name
candidates, including known candidate owners and scan warnings. Leave full
drift classification to **Report external folder drift**.

Candidate matching uses exact normalized basename equality:

- derive the expected folder basename through the existing path derivation rule
- normalize Unicode to NFC
- follow the platform defaults described in ADR-0022. Compare without regard
  to case on Windows and macOS and preserve case on other platforms. EXNF
  does not probe the configured root for case sensitivity.
- do not use fuzzy, suffix, tree-tail, or similarity matching

[ADR-0026](../adr/0026-safe-partial-exact-adoption-with-external-root-ignore-patterns.md)
governs configured ignores. Recovery does not traverse ignored directories.
Warnings identify skipped or unchecked locations. Missing expected paths on
a partial device are normal.

## Recovery Modal

Keep unresolved results available in a copyable report. Include the owner,
UUID, expected path and state, marker matches, candidate folders, warnings
and applicable actions. A clean success needs no follow-up dialog.

| Evidence | Action |
| --- | --- |
| One verified destination with other valid UUID-named markers | Open and warn. Preserve all markers. |
| Multiple known folders with the same UUID | Offer **Inspect** for each verified copy, even if one is expected. Save no preferred copy. |
| Malformed or conflicting legacy marker, or only unchecked locations | Offer a search. Keep unresolved evidence visible and require explicit inspection of verified copies. Disable writes until the conflict is resolved. |
| Missing expected folder with no match | Only a direct owner may explicitly create and mark the expected folder. |
| Existing unmarked expected folder | Offer the shared [marker-only preview](../adr/0031-pragmatic-active-note-setup.md#marker-only-repair-for-an-identified-note) for an unambiguous owner, including from a supporting note. |
| Different marker at expected path | Check known locations and offer to search for the requested UUID. |
| Unmarked exact-name candidate elsewhere | Only a direct owner may explicitly adopt it when no match or blocking error is known. |
| Competing vault owner or nested binding | Check the UUID owner, the note's expected path and the actual destination before writing. Reject overlapping marker evidence or an unchecked destination. |
| Exclusions changed after lookup | Require a new Open request before reviewing or acting on the result. |
| Candidate belongs to another UUID | Show the existing identity and any known owner. Do not overwrite it. |
| Unconfigured, unavailable or unreadable root | Explain the root problem. Never infer that individual folders are absent. |
| Unsafe path, link, non-file marker, malformed marker or conflicting legacy marker | Do not automatically open or modify the affected destination. |
| Ignored target, skipped subtree or unrelated malformed marker | Disclose incomplete evidence. Do not authorize changes from unchecked evidence. |

Revalidate before any write. Marker repair checks all known matching locations,
the current owner and inherited relationship, and the target. Show the exact
marker to create and require confirmation. Opening never changes note identity.

## Validation Expectations

Cover destination selection and scan classification in unit tests. At the
command boundary, verify exact launch counts, no implicit writes, layout
conflicts, remembered and duplicate locations, marker repair and candidate
adoption. Exercise slow scans, cancellation, retry and note switching in
desktop Obsidian.
