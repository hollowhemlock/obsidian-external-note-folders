# External Folder State Matrix

Status: Living testing reference

Last updated: 2026-09-11

Scope: Exhaustive state taxonomy for external-folder and vault identity behavior across the plugin's
user-facing commands. This note is not an ADR and does not define product behavior by itself.
Product behavior remains defined by code, specs, ADRs, and user-facing docs. Use this matrix to
flesh out semantic fixtures, integration smoke tests, mutation tests, and regression cases.
Maintenance guidance lives in [Testing Strategy](README.md).

## Commands In Scope

| Command | Mutates vault | Mutates external root | Primary risk |
| --- | --- | --- | --- |
| `Assign external folder identifier` | Yes | No | Minting identity when unsafe |
| `Set up external folder` | Yes | Sometimes | Creating, adopting, or explicitly restoring the wrong identity |
| `Open external folder` | No | Sometimes marker create/adopt | Opening or adopting the wrong folder |
| `Adopt exact-path external folders` | Yes | Yes | Bulk identity writes |
| `Suggest moved external folder matches` | No | No | Misleading name-based association |
| `Report external folder drift` | No | No | Silent misclassification |
| `Reconcile external folders` | No | Yes | Moving the wrong folder |
| `Migrate legacy marker files` | No | Yes | Marker migration or data loss |

`VerifyReport` is not a command. It models integrity state but does not gate vault-only assignment.

## Canonical State Axes

### Global And Scan State

| ID | State | Commands affected |
| --- | --- | --- |
| G0 | External root unset | All scan-dependent commands |
| G1 | External root relative | All scan-dependent commands |
| G2 | External root missing | All scan-dependent commands |
| G3 | External root path is a file | All scan-dependent commands |
| G4 | External root unreadable | All scan-dependent commands |
| G5 | External root valid and empty | All commands |
| G6 | External root valid with readable descendants | All commands |
| G7 | External root has unreadable descendant | Reports warning; affected target may block row |
| G8 | External root has symlink, junction, or reparse descendant | Skipped; must not escape root |
| G9 | Ignore config valid and matches unrelated subtree | All scans should skip subtree |
| G10 | Ignore config matches expected or bound folder | Ignored/unchecked or blocked row |
| G11 | Ignore config invalid: `!` negation | Global blocker |
| G12 | Ignore config invalid: Windows drive or UNC absolute path | Global blocker |
| G13 | Case or Unicode variant paths under root | Path identity and collision tests |
| G14 | Root contains this plugin repo or test fixtures | Broad-root noise tests |

### Vault Note State

| ID | State | Meaning |
| --- | --- | --- |
| V0 | No active file | Active-note commands stop |
| V1 | Active file is not Markdown | Active-note commands stop |
| V2 | Markdown note has no `exnf` | Check enclosing identities, then exact path |
| V3 | Markdown note has valid canonical `exnf` | Bound identity candidate |
| V4 | Markdown note has malformed `exnf` | Integrity error |
| V5 | Markdown note has non-string `exnf` | Integrity error |
| V6 | Markdown note has uppercase or noncanonical UUID | Integrity error |
| V7 | Two notes share the same valid `exnf` | Duplicate vault identity |
| V8 | More than two notes share the same `exnf` | Duplicate vault identity scale case |
| V9 | Plain note path derives target, such as `A/B.md -> A/B` | Derivation baseline |
| V10 | Folder note derives parent, such as `A/A.md -> A` | Folder-note baseline |
| V11 | Two unassigned notes derive the same target | Require distinct paths before any new binding |
| V12 | Two assigned notes derive the same target | Verify/drift derived collision |
| V13 | Note path case/Unicode variant collides on platform identity | Path policy |
| V14 | Note has valid `exnf` but expected folder is ignored | Ignored/unchecked |
| V15 | Note has valid `exnf` but actual marker is off-path | Drift/reconcile |
| V16 | Note has valid `exnf` but no marker anywhere | Unavailable/missing |
| V17 | Note has valid `exnf`; expected path occupied by unmarked folder | Occupied target |
| V18 | Note has valid `exnf`; expected path occupied by another UUID | Occupied/mismatch |
| V19 | Note has valid `exnf`; expected path contains malformed marker | Integrity/error |
| V20 | Unassigned note has an exact-path imported marker UUID | Explicit restoration candidate |
| V21 | Imported marker UUID already belongs to another vault note | Restoration blocker |

### Expected External Folder State For A Note

| ID | State | Meaning |
| --- | --- | --- |
| T0 | Expected folder missing | Create/recovery/missing |
| T1 | Expected path exists as file | Occupied/block |
| T2 | Expected path exists as directory, empty, unmarked | Adoption/open-confirm/reconcile occupied |
| T3 | Expected path exists as directory, nonempty, unmarked | Same as T2, plus payload preservation |
| T4 | Expected folder has matching empty `<uuid>.exnf` | Healthy fast path; filename is authoritative |
| T5 | Expected folder has matching legacy `.exnf` only | Legacy read/migration |
| T6 | Expected folder has matching uuid marker and legacy marker with same UUID | Legacy stale/migration evidence |
| T7 | Expected folder has matching uuid marker and legacy marker with different UUID | Marker conflict |
| T8 | Expected folder has valid marker for different UUID | Mismatched/occupied |
| T9 | Expected folder has malformed `*.exnf` filename | Malformed |
| T10 | Expected folder has malformed legacy marker | Malformed |
| T11 | Expected folder has multiple uuid markers, one matching active note | Open matching folder and warn about preserved additional identities |
| T12 | Expected folder has multiple uuid markers, none matching active note | Occupied/conflict candidates |
| T13 | Expected folder has duplicate markers for the same UUID via legacy plus uuid-named | One compatible identity plus legacy migration evidence |
| T14 | Expected folder has a UUID-named marker with arbitrary, multiline, mismatching, binary, or unreadable contents | Healthy filename-authoritative evidence; contents are opaque |
| T15 | Expected folder has marker for UUID whose owner note is known | Owner-note display |
| T16 | Expected folder has marker for UUID with no owner note | Orphan evidence |
| T17 | Expected folder is ignored by settings | Ignored target |
| T18 | Expected folder is inside skipped/unreadable subtree | Skipped target |
| T19 | Expected folder is symlink, junction, or reparse point | Fail closed or skipped |
| T20 | Expected folder parent missing | Create path |
| T21 | Expected folder parent unreadable | Access error |
| T22 | Expected folder crosses root boundary after resolution | Fail closed |
| T23 | Expected folder has child bound marker | Overlap conflict |
| T24 | Expected folder is child of existing bound marker | Overlap/descendant conflict |
| T25 | Expected folder contains skipped/unreadable descendant | Adoption row blocker |
| T26 | Expected folder has UUID-named marker with strict matching earlier-beta payload | Healthy compatibility evidence; contents remain untouched |
| T27 | Missing target gains a file, folder, or marker before setup mutation | Stale/race blocker; do not overwrite |
| T28 | Existing unmarked target has a deeper exact note/folder candidate | Leaf-first setup blocker |

### Root-Wide External Evidence

| ID | State | Meaning |
| --- | --- | --- |
| R0 | No markers anywhere | No bindings |
| R1 | One marker matching a vault UUID at expected path | Healthy |
| R2 | One marker matching a vault UUID off expected path | Unexpected drift |
| R3 | Multiple markers for same vault UUID in different folders | Duplicate external identity |
| R4 | Marker UUID has no matching vault note | Orphan |
| R5 | Multiple orphan markers with same UUID | Duplicate orphan evidence |
| R6 | Malformed marker unrelated to candidate target | Warning/error depending command |
| R7 | Malformed marker on candidate target | Row blocker |
| R8 | Legacy markers only | Migration candidates |
| R9 | Mixed legacy and uuid-named markers | Migration/conflict cases |
| R10 | Existing unrelated vault identities | Adoption warnings only |
| R11 | Existing unrelated external markers | Adoption warnings only |
| R12 | Ignored subtree contains markers | Invisible to scan evidence |
| R13 | Ignored subtree contains malformed markers | Invisible; no malformed warning |
| R14 | Skipped subtree contains unknown markers | Skipped warning only |
| R15 | Exact-name candidate folder unmarked | Open recovery/adoption candidate |
| R16 | Exact-name candidate folder marked active UUID | Recovery match |
| R17 | Exact-name candidate folder marked other UUID | Display-only candidate |
| R18 | Multiple exact-name candidates | Modal list; no ambiguous auto-adopt |
| R19 | Ancestor container directories of matched folders | Omitted from residual-directory counts |
| R20 | Descendant directories under marked folders | Omitted from residual-directory counts |
| R21 | Case or Unicode duplicate external targets | Collision |
| R22 | External folder contains important payload files | Mutation must preserve |
| R23 | One eligible unassigned note and one eligible unmarked folder share a literal name at divergent paths | Read-only moved-folder suggestion |
| R24 | Multiple eligible notes or folders share a literal name | Ambiguity summary; no pair suggestions |
| R25 | Equivalently named folder overlaps exact-candidate, marker, identity, malformed, ignored, or skipped topology | Excluded from moved-folder suggestions |
| R26 | Imported marker UUID occurs exactly once at the active note's expected path | Confirmation-gated restoration candidate |
| R27 | Imported marker UUID also occurs elsewhere in the checked root | Restoration blocker |
| R28 | Restoration scan has skipped or inaccessible evidence | Uniqueness cannot be proven; block |
| R29 | Restoration scan excludes configured ignored directories | Intentional blind spot disclosed in confirmation |
| R30 | Status scan excludes directories using Git rules and shared patterns | Hidden branches retain coverage, binding warnings, and adoption restrictions |
| R31 | Git filtering fails or is unavailable | Nested repository/index validation exits skip that branch with explicit unchecked coverage; root validation, launch, timeout, output-limit, and runtime failures retain the previous snapshot; explicit unfiltered scan remains available |

Status presentation checks for R30/R31 keep Scan totals and outcomes separate from
Filter matches and action feedback. Cover unknown versus zero metrics, ignored
branches versus unavailable repositories, collapsed matches, context ancestors,
and temporary navigation reveals. Sandbox checks cover section and export
placement, rescan controls, root inspection, and selectable passive text.

Status binding health for R30/R31 and G7 is independent of exhaustive coverage:
checked matching note/marker identity at the expected path is green despite
unrelated vault gaps, exclusions, skipped links/repositories, or unreadable
descendants. Local directory/note/marker uncertainty prevents green, including a
matching marker beside an unreadable second marker. Drift remains orange;
observed valid nested markers make all overlapping marked participants red,
without recoloring unmarked containers. Ancestor descriptions, binding counts,
review navigation, and offline HTML use the same rule. Expected omissions are
informational; actual failures have a compact warning and grouped diagnostics.
Adoption/repair safeguards, forensic classifications, and CSV schemas are unchanged.

### Journal And Execution State

| ID | State | Applies to |
| --- | --- | --- |
| J0 | No journal | Normal dry-run |
| J1 | One incomplete adoption journal | Resume modal |
| J2 | Multiple incomplete adoption journals | Block |
| J3 | Completed stale journal | Never blocks |
| J4 | Corrupt journal JSON | Report/block cleanly |
| J5 | Journal wrong kind/version | Block |
| J6 | Journal points to missing external root | Resume fails cleanly |
| J7 | Marker-write failed before mutation | Resume retries row |
| J8 | Marker committed, frontmatter missing | Resume writes frontmatter only |
| J9 | Frontmatter committed, marker missing | Should be impossible; report/block if found |
| J10 | Manual mutation between failure and resume | Resume preflight blocks |
| J11 | Reconcile move journal incomplete | Resume/failure reporting if supported |
| J12 | Marker migration journal incomplete | Resume/failure reporting if supported |
| J13 | Preflight plan changed before apply | Open new plan; no mutation sequence increment |
| J14 | Concurrent command during mutation | Serialized or stale-plan blocked |
| J15 | External write succeeds, notice/modal fails | Data state remains recoverable |
| J16 | Setup journal is at `folder-create` | Reinspect, create exclusively, then advance |
| J17 | Setup journal is at `marker-write` | Require an empty/unmarked new folder or compatible adoption/restoration evidence |
| J18 | Setup journal is at `frontmatter-write` | Require the journaled matching marker, then write the journaled UUID |
| J19 | Setup journal is complete but folder open fails | Binding remains complete; report opener failure separately |
| J20 | Incomplete setup journal belongs to another note | Does not block active-note setup |

## Command-Specific Test Matrix

### Assign External Folder Identifier

| Combination | Expected behavior |
| --- | --- |
| V0 or V1 | No-op notice |
| V2 with no competing or overlapping binding | Generate an unused vault UUID and write note frontmatter only. No external scan. |
| V2 + enclosing or descendant V3 | Refuse assignment even when metadata is uncached or the root is unset. Ordinary unbound children remain eligible. |
| A parent appears while Assign reads a child | Recheck the related paths before assignment and refuse the stale selection without scanning the external root. |
| V3 | Reports existing identity; does not rewrite |
| V4/V5/V6 | Blocks invalid frontmatter |
| V7/V8 anywhere in vault | Existing duplicate identities do not cause a newly generated UUID collision; retry generation if necessary |
| Any T state | Irrelevant; assign must not create or write external folders |

### Set Up External Folder

| Combination | Expected behavior |
| --- | --- |
| V3 | Delegate to Open or preview a missing marker. Preserve identity. |
| V11 | Block setup and assignment. Offer shortcuts to both notes. |
| V2 + T0 | Journal first, create target exclusively, write empty marker, write frontmatter, complete journal, then open |
| V2 + T2/T3 | Apply targeted ancestor/subtree checks, require confirmation, then journal/adopt/open |
| A replacement occupies the approved unmarked path | Require a new preview before writing a marker. |
| The imported marker changes during the last vault read on resume | Keep the frontmatter step pending and leave the note unchanged. |
| V2 + T28 | Block until the deeper exact candidate is handled |
| V2 + T5/T4/T6 with one identity | Complete root scan, disclose ignored count, require confirmation, restore that UUID, then open |
| V2 + R27/R28 | Block restoration because external uniqueness is not proven |
| V2 + R29 only | Allow confirmation with an explicit ignored/unchecked count |
| V2 + T7/T9/T10/T12/T17/T18/T19/T22/T23/T24/T25 | Block without mutation |
| V2 + T27 | Stale preflight; do not write or overwrite |
| J16/J17/J18 | Offer note-scoped resume using the journaled UUID and fresh preflight |
| J19 | Do not reopen the binding transaction; report only the opener error |
| J20 | Continue active-note setup normally |

### Open External Folder

| Combination | Expected behavior |
| --- | --- |
| V0 or V1 | Stop |
| V2 + enclosing V3 | Verify and open the owner folder in either layout. Always explain a competing child directory. |
| Inherited Open with routine notices disabled | Compare physical directories. Explain a distinct child even when its spelling normalizes to the opened path. |
| V2 + no owner | Open a matching unmarked directory. An identified directory requires a choice of folder or verified owner. No search or binding. |
| V2 + no owner, matching directory has a known duplicate UUID | Offer the owning note and inspection of each verified copy without searching or saving a preference. |
| V2 + V12 | Compare notes and their UUID locations. A choice applies once. Block repairs. |
| V3 + V15 | Recheck device-local hints. Ask before searching unless automatic search is enabled. |
| Competing notes in Status | Offer only verified folders below the root. Recheck the original root, current owner and UUID on inspection. |
| Competing owners point to one directory remembered for only one UUID | Pair all verified claims after checking the candidates. Open and Status recheck every displayed UUID on Inspect. |
| Completed search with a changed owner, or valid markers beside a conflicting legacy marker | Keep positive UUID observations for later repairs. Reject stale actions. |
| Resolved root changes to a Unicode-equivalent directory | Keep caches separate. Reject delayed actions and require a fresh plan before writing. |
| Any broad scan active | Keep local navigation available. Report busy and require manual retry. A rejected command leaves the running scan valid. |
| Cancel or unload | Drain pending reads. Discard the cancelled result. |
| Starting note changed during lookup | Offer Open or Review, including direct path checks and prompts. Revalidate the original context and marker on click. |
| Exclusions changed during or after search | Discard deferred review and refuse stale creation or adoption. |
| V4/V5/V6 | Block invalid identity |
| V3 + T4 | Fast-open expected; no fallback scan |
| V3 + T11 | Open the matching expected folder and show a nonblocking additional-marker warning |
| V3 + T5 matching legacy | Open the expected folder and retain migration evidence |
| V3 + T0 + R0 | Recovery modal offers create expected |
| V3 + T0 + R2 single off-path active UUID | Open verified folder when still on the starting note |
| V3 + T0 + R3 duplicate active UUID | Require explicit inspection of each copy, including after restart |
| Distinct note names derive the same destination | Compare all owners and their verified locations. |
| Expected path occupied by a file or too long | Allow search and manual inspection of verified copies. Keep writes blocked. |
| R3 + G7 | Show unchecked copies and allow explicit inspection of verified copies only. |
| V7/V8 or T23/T24 during recovery | Block writes to the affected destination. Check the actual candidate path and fresh vault ownership. |
| An exact-name candidate is replaced at the same path | Refuse adoption and leave the replacement unopened and unmarked. |
| V3 + T2/T3 + R0 | Modal offers write marker/adopt expected |
| V3 + T2/T3 + R2 | Open the verified off-path UUID location |
| V3 + T8/T9/T10/T13 + R0 | Block expected path and explain the issue |
| V3 + T14 | Treat the canonical marker as healthy without reading its contents |
| V3 + T17 | Modal says expected ignored; no create/adopt |
| V3 + T18/T19/T22 | Fail closed |
| V3 + R12/R13 active UUID inside ignored subtree | Search skips ignored areas. Keep separately verified known locations. |
| V3 + R15/R16/R17/R18 | Modal lists exact-name candidates with marker status |
| V3 + candidate malformed | Display malformed candidate; no adoption |
| Confirm adoption + marker appears before confirm | Revalidation blocks |
| Confirm create + folder appears before confirm | Revalidation blocks or converts to occupied flow |
| File-manager open fails | Data unchanged; clear error/notice |

### Report External Folder Drift

| Combination | Expected classification |
| --- | --- |
| V3 + T4 | Healthy/no drift |
| V3 + T0 + R0 | Missing expected folder |
| V3 + T0 + R2 | Unexpected path + suggestion |
| V3 + T2/T3 + no marker | Missing expected + occupied target + medium suggestion |
| V3 + T8 | Occupied/mismatch plus orphan/owner context |
| V3 + T17 | Ignored/unchecked, not healthy/missing/drifted |
| V3 + R4 | Orphan folder |
| V7/V8 | Error duplicate vault UUID |
| R3 | Error duplicate external UUID |
| R6 | Malformed marker filename or malformed legacy content error |
| G7/G8 | Warnings |
| G11/G12 | Invalid ignore error; classification omitted if evidence is ambiguous |
| R12/R13 | Ignored markers invisible; only ignored count/path warning if reported |
| T23/T24 | Overlap/occupied/malformed-derived conflict as appropriate |
| Case/Unicode collisions | Collision error or deterministic classification |

### Suggest Moved External Folder Matches

| Combination | Expected report |
| --- | --- |
| V2 + R23 | One read-only suggestion with current expected path and divergent candidate path |
| V2 + R24 | One ambiguity group with exact counts and capped samples; no Cartesian pair rows |
| V2 + R25 | No moved-folder suggestion for excluded topology |
| V2 + T0 + no equal eligible name | No suggestion |
| G7/G9 | Report unchecked warning/notice; unrelated checked paths remain eligible |
| G4/G11/G12 | Suggestion classification unavailable |
| Large unique group | Keep all report rows; render 100 rows per explicit expansion action; copy at most five samples |
| Any report | No UUID, marker, note, journal, or folder mutation |

### Adopt Exact-Path External Folders

| Combination | Expected row |
| --- | --- |
| V2 + exact T2/T3 + unique target | `adopt` |
| V2 + T0 | No row; adoption reports are external-root driven and do not enumerate unbound vault notes whose derived folders are absent |
| V2 exact ancestor + V2 exact descendant | Deepest candidate is `adopt`; ancestor is suppressed even if the descendant is blocked |
| Multiple deepest exact siblings | Each safe sibling is `adopt` |
| V2 + target ignored T17 | `blocked-note`: `ignored-target` |
| V2 + target skipped T18 | `blocked-note`: `target-skipped` |
| V2 + target contains skipped T25 | `blocked-note`: `target-contains-skipped-directory` |
| V2 + T4/T5/T8 | `blocked-note`: `target-already-bound` |
| V2 + T9/T10 | `blocked-note`: `target-has-malformed-marker` |
| V2 + T14 | Canonical marker is valid filename-authoritative evidence; its content is ignored |
| V2 + T23/T24 | Blocked overlap/conflict |
| V2 target overlaps V3 note-derived target | Blocked identified-note topology conflict, even when the V3 marker is missing or drifted |
| V2 + duplicate derived target V11 | Blocked duplicate-note-target |
| Unfiltered Status sees a marker later hidden by exclusions | Recheck it in preview and confirmation. Block only conflicting adoption rows before journaling. |
| A marker path is a directory, a link is included, or the physical folder differs from the derived target | Reject the unsafe row in preview and preflight. Keep safe siblings eligible and repeat the checks before writes. |
| A different directory now occupies a previewed path | Refresh the bulk plan before starting a journal. Verify the selected directory again on execution and resume. |
| The marker changes while reading ownership or saving the note | Stop before the note write when detectable. Verify both identities before marking the row complete. |
| V2 + duplicate matching external directories via case/Unicode | Blocked duplicate-target-directory |
| V3 | Existing valid identity summarized; not adoptable |
| V4/V5/V6 or unreadable YAML | Reserve the branch and warn. Keep unrelated exact matches adoptable. |
| Identified child exceeds the local path length limit | Still block a binding on the parent. Verify and drift retain other results. |
| R10/R11 unrelated | Existing valid marker summarized; safe rows still adopt |
| R6 unrelated malformed | Warning only; safe rows still adopt |
| G7 unrelated skipped | Grouped warning only; safe rows still adopt |
| G11/G12/root access failure | Global blocker |
| J1 | Resume modal instead of new plan |
| J2 | Block and ask manual inspection |
| J3 | Ignored |
| Apply: marker write succeeds then frontmatter fails | Journal incomplete; resume supported |
| Apply: frontmatter write attempted with marker changed | Stops on first failure |
| Rerun after success | 0 adoptable for adopted rows; payload preserved |
| Ignored directories | Notice with count and relative samples; excluded from warning count |
| Repeated blocked candidates | Group by reason/message for display; retain all plan rows and lazily expand modal details |
| Residual external directories | Group by first root-relative segment with exact counts and at most five stable samples; informational only, with no per-directory plan rows |

### Reconcile External Folders

| Combination | Expected row |
| --- | --- |
| V3 + T4 | `already-correct` |
| V3 + T0 + R2 | `move` actual folder to expected |
| V3 + V2 or another V3 with the same destination | Classify affected moves as `competing-note-path`, including at confirmation. Keep other approved moves usable. |
| A binding appears inside a source after preview | Check included descendants at confirmation and before rename. Keep unrelated moves eligible. |
| Another binding shares or overlaps a source | Protect both branches even if one row is already blocked. |
| A move carries an additional UUID with no vault owner yet | Remember every verified marker at the destination. After restart and note sync, a repair cannot create another copy. |
| A remembered copy is excluded, unchecked or discovered after preview | Recheck it before moving. Skip only affected moves on conflict or uncertainty. |
| A scan publishes a copy, the owner changes or a second owner appears after confirmation | Verify current ownership and known locations per move. Leave the affected source in place and continue with independent moves. |
| A destination ancestor contains a directory named like a marker | Reject that row with the same strict marker checks as Setup. |
| V3 renamed or assigned a different UUID after preview | Skip the stale move. Never promote a previously blocked row without a fresh preview. |
| V3 + T2/T3 + R2 | `conflict`: `target-unmarked-occupied` |
| V3 + T8/T9/T10 + R2 | `conflict`: target already bound or malformed |
| V3 + T17 | `conflict`: `target-ignored` |
| V3 + R0 | `unavailable` |
| R4 | `orphan` |
| R3 | Duplicate external UUID error or conflict |
| V7/V8 | Duplicate vault UUID error |
| G7 unrelated | Warning; plan still builds |
| Target parent missing | Move creates parent if policy supports, otherwise conflict |
| A vault read fails during the per-move ownership check | Journal the failed move and stop before the next row. |
| Target parent unreadable | Execution failure with journal |
| Move destination appears after dry-run | Preflight/execute conflict |
| Move source disappears after dry-run | Execution failure; journal |
| Move crosses root/symlink boundary | Block |
| Payload files inside moved folder | Preserved |
| Folder already moved by user before execute | Preflight changed or execution no-op/conflict |

### Migrate Legacy Marker Files

| Combination | Expected row |
| --- | --- |
| Legacy `.exnf` valid, no uuid-named marker | Rename candidate |
| Legacy `.exnf` valid, matching `<uuid>.exnf` exists | Already migrated/stale cleanup evidence |
| Legacy `.exnf` valid, different uuid-named marker exists | Conflict blocker |
| Legacy `.exnf` malformed | Global blocker |
| Uuid-named marker filename malformed | Global blocker |
| Uuid-named marker content arbitrary or unreadable | Ignore content; migrate legacy evidence based on filenames and valid legacy contents |
| Legacy marker filename plus payload mismatch | Malformed/block |
| Ignored subtree with legacy markers | Invisible/no migration |
| Skipped subtree with possible legacy markers | Skipped warning |
| Target `<uuid>.exnf` appears before execute | Preflight changed/block |
| Legacy marker changes UUID before execute | Execution fail closed |
| Rename succeeds but journal write fails | Recoverable state documented |
| Legacy marker absent before execute | Execution fail closed |
| Duplicate legacy markers same UUID in different folders | Duplicate external identity or migration blocker |

### Verify Report And Integrity Preflight

| Combination | Expected behavior |
| --- | --- |
| V3 + T4 | OK |
| V3 + R0 | Unavailable |
| V3 + T17 | Ignored/unchecked |
| V7/V8 | Error |
| R3 | Error |
| R6/R7 | Malformed filename or legacy-content error |
| T14/T26 | Healthy canonical evidence; do not read content |
| R8 | Warning: legacy marker should migrate |
| G7/G8 | Warning |
| G11/G12 | Error |
| V12 derived target collision | Error |
| R4 orphan marker | Warning row |
| R12 ignored orphan marker | Invisible |
| G4 unreadable root | Access error; classification omitted |

## Highest-Value Fixture Scenarios

Do not build one giant fixture for everything. Use a small number of omnibus fixtures for reports,
plus focused fixtures for mutation commands.

| Scenario | Purpose |
| --- | --- |
| `drift-report/basic-drift-matrix` | Expected/missing/orphan/unexpected/occupied/suggestion |
| `verify/duplicate-vault-uuid` | Duplicate frontmatter identity |
| `verify/duplicate-external-uuid` | Copied marker in two folders |
| `verify/ignored-bound-folder` | Ignored/unchecked, not missing |
| `verify/invalid-ignore-settings` | Global blocker |
| `open/fast-path-valid-expected` | Expected marker opens without scan |
| `open/missing-expected-single-offpath` | Recovery opens actual and reports drift |
| `open/missing-expected-duplicate-offpath` | Duplicate active UUID blocks auto-open |
| `open/unmarked-expected-confirm` | Explicit marker adoption with revalidation |
| `open/malformed-expected-with-candidates` | Modal lists candidates and blocks unsafe target |
| `setup/missing-target-fast-path` | Targeted checks, journal-first create, marker-before-frontmatter, open-last |
| `setup/unmarked-target-confirm` | Leaf-first focused adoption and fresh preflight |
| `setup/imported-marker-restore` | Whole-root UUID uniqueness scan and confirmation-gated restoration |
| `setup/resume-each-stage` | Idempotent resume using the journaled UUID |
| `adoption/mixed-root-safe-partial` | Unrelated markers/skips do not suppress safe rows |
| `adoption/target-marker-blockers` | Valid/malformed/mismatched marker on candidate blocks only row |
| `adoption/ignored-and-skipped-targets` | Ignored/skipped target rows block specifically |
| `adoption/duplicate-derived-targets` | No row adopted when notes collide |
| `adoption/resume-frontmatter-failure` | Marker committed, frontmatter pending |
| `reconcile/move-with-occupied-target` | Move row plus target conflict row |
| `reconcile/ignored-target` | Ignored target is conflict, not unavailable |
| `reconcile/source-missing-or-duplicate` | Unavailable/duplicate behavior |
| `migration/basic-legacy-to-uuid` | `.exnf` renamed to `<uuid>.exnf` |
| `migration/conflicting-new-marker` | Legacy migration conflict |
| `migration/ignored-legacy-subtree` | Ignored legacy marker invisible |

## Coverage Model

| Layer | Coverage target |
| --- | --- |
| Core semantic tests | Every classification row/state above |
| Integration smoke | Command registration, modal appears, copyable report, settings load |
| Integration mutation | Adoption apply, reconcile move, marker migration rename, journal/resume |
| Scanner fidelity | Production Obsidian scan equals fixture scanner for every new semantic fixture domain |
| Regression fixtures | Broad-root repo noise, ignored subtrees, EPERM/skipped dirs, payload preservation |

Coverage tracking lives in
[External Folder State Coverage](external-folder-state-coverage.json). The ledger must account for
every canonical state ID in this matrix as either covered by a committed scenario or planned for a
specific future fixture group. `npm run test` validates that the ledger stays synchronized with this
matrix and with committed expected JSON.

The 2.2 readiness pass adds command-boundary coverage for absent/non-Markdown active
files, stale plans, the mutation lock, unavailable roots during resume, and completed
scoped setup followed by a file-manager failure. The latter preserves the completed
journal and binding and reports opening as a separate failure. Parent-read failures
use injected storage errors rather than OS-dependent permission changes. Existing
controller tests cover completed writes followed by presentation failure; these are
now reflected in the coverage ledger.

## Missing-marker repair (ADR-0031)

| State | Expected behavior | Coverage |
| --- | --- | --- |
| Exact identified note; checked unmarked target; .git/references/node_modules/dist omitted | Enabled preview, existing UUID, collapsed omissions; marker-only confirmation | Controller and availability regression tests; sandbox UI |
| Missing metadata-cache entry | Fresh note bytes select the repair workflow; no replacement UUID | Setup and controller regressions |
| Duplicate UUID owner, overlapping identified reservation, nested/local conflict | Block creation | Core and controller regressions |
| Unrelated invalid parsed UUID or ordinary descendant note | Does not independently block | Core/controller regressions |
| Required read/parse/enumeration failure or unsafe known location | Block without writes | Controller regressions |
| Git policy or omission scope changes after preview | Re-preview required; tracked markers remain conflicts | Controller regressions |
| Setup, adoption or repair followed by a note rename | Retain the verified folder and block a second marker in the new location | Setup command regressions |
| Rejected scoped preview reveals another copy | Recheck the observed marker on subsequent repairs | Setup and group controller regressions |
| Checking a known copy reveals a second UUID | Remember both UUIDs so repair of the second note cannot create a duplicate. | Marker repair controller |
| Status reports a new location or rediscovers a missing copy at a cached path during final validation | Require a new review before writing the marker. | Status and marker repair controller |
| Normalized spelling matches a known folder | Verify physical identity before treating it as the target | Marker repair controller |
| Status selects a different Unicode spelling or the directory is replaced after preview | Require the selected and derived paths to identify the same directory through the final write | Status and marker repair controller |
| Root marker, unrelated nested marker or copy removed before inspection | Only a freshly verified copy of this UUID below the root can launch | Marker repair controller |
| Matching marker appears concurrently | Verify and complete without rewriting | Controller regression |
| Interruption immediately after marker creation | Pending operation survives restart; original identity required; resume verifies output | Controller and journal regressions |
| Completed repair, refresh succeeds | Green observed binding; filters/selection retained | Sandbox UI |
| Failed/cancelled refresh after mutation | Preserve stale snapshot | Audit session regressions |
| Old setup journals | Existing stages remain readable/resumable | Existing setup/journal regressions |

## Scoped new-UUID adoption and repository orientation (ADR-0032/0034)

| State | Expected behavior | Coverage |
| --- | --- | --- |
| Included outer project, repo root, or eligible inner folder with ignored descendants | Preview allowed; exclusions disclosed without acknowledgment | Controller and rendered sandbox |
| Excluded target or ancestor | Unavailable; never suggested through leaf navigation | Availability/controller |
| Included marker, identified reservation, unsafe path, required read/repository failure | Block the affected adoption; retain forensic coverage | Controller, scanner, core |
| Unrelated broken repository | Does not independently veto a targeted adoption | Controller |
| Known overlapping marker becomes excluded | Recheck before dismissing; unreadable known location blocks | Controller recovery |
| Omission scope changes after marker creation | Updated preview and confirmation resume same journal/UUID without rewriting completed effects | Controller, setup journal, sandbox |
| Old journal or malformed optional context | Absent context uses old rules; malformed context rejected | Journal/storage |
| Nested repo, worktree, submodule, external containing root | Nearest repository badge/context; metadata label does not imply health | Git scanner and sandbox |
| Unfiltered scan without Git | Detect metadata without following gitfile pointers | Git scanner |
| Labels with leaf navigation and offline HTML | Same ordering, branch expansion, physical counts, read-only offline controls | Core and sandbox |

## Continuous selected-folder adoption (ADR-0032)

| State | Expected behavior | Coverage |
| --- | --- | --- |
| Verified adoption or resumed adoption | New immutable working evidence; YAML/marker/status/counts update without full refresh | Controller/session; rendered consecutive adoptions |
| Expected path versus different path | Healthy versus Path differs remains primary; unrelated optional rows keep their colors | Core/session/rendered |
| Changed child under bound or unbound ancestor | Ancestor retains its primary description; secondary linked descendant history | Shared details; rendered |
| Adopted selection leaves current filter | Temporarily reveal row without candidate count or export membership | Rendered navigation |
| Narrow verification over unfiltered report | Preserve omitted discoveries and original scope/time | Core/session; two open report modes |
| Unreadable, skipped, or absent evidence | Retain known evidence unless a successful check establishes replacement or absence | Evidence merge regressions |
| Export dialog open during completion | Export uses one pinned revision; forensic exports use original scan | Session |
| Duplicate, obsolete, disposed, or incompatible update | Do not republish or overwrite current report | Session |
| Full scan overlapping adoption | Retain newer verified evidence and positive marker observations from completed scans. Discard cancelled work. | Session |
| Cancel Status during report preparation | Keep previous evidence. Newly found locations remain unavailable to Open after restart. | Session, Status tab and Open |
| Bind without moving to an ancestor or descendant of the expected path | Recognize only the operation's verified marker. A second copy discovered by Status blocks resume until cleared. | Group adoption and Status |
| Verified adoption, then Open | Recheck the adopted path and compare any other verified copies without a rescan | Plugin |
| Deferred refresh with changed roots or exclusions | Keep the report stale and require manual refresh | Session |
| Known marker becomes malformed before adoption or either repair direction | Reject the affected preview, confirmation or resume until the marker can be checked again. | Controller and storage |
| Either selected Status move with unrelated external read or Git failures | Offer both previews, warn about incomplete discovery and retain unchecked evidence. Allow confirmation through unrelated gaps. | Status UI, controller and core |
| An unrelated note moves while another binding contains a skipped repository | Preserve the Git warning and block both moves for the affected binding until Git validation succeeds or the directory is confirmed absent. | Controller and session |
| Either selected move at a drive or share root | Warn about an unrelated gap. Block an unchecked root or a path outside it. | Core |
| Either move with an unchecked root, eligible vault, affected branch or remembered UUID location | Block before writes. Recheck both original paths on note move resume. | Controller and core |
| Move blocked before rename | Allow resume after the conflict clears. Require inspection if rename was attempted. | Controller |
| The selected directory is replaced after preview or before resume | Leave the replacement untouched for both new and existing note UUIDs. | Group adoption controller |
| A marker disappears before resuming a note-only move | Leave the note in place. Never recreate the marker as part of the move. | Group adoption controller |
| A child gains an identity while aliases are saved | Recheck both branches before renaming in either note layout. | Group adoption controller |
| Completed journal with failed presentation | No repeated mutation; read-only targeted retry | Controller/session |
| Zero, one, multiple, blocked or unreadable suggestions | Local reads only; sole suitable candidate can preselect; ambiguity requires choice | Dialog/controller/rendered |
| Preview cancellation and shared work | No writes; settle cancelled work; do not reuse completed authority | Preview/state tests |
| Large vault and consecutive adoption | Eight reads maximum; deterministic evidence; bounded exact-content cache; five/six inspection budget | Scanner/cache/controller benchmark |
| Legacy and partially completed journals | Retain existing validation and recovery safeguards | Existing controller/storage regressions |
