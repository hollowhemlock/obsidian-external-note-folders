---
impact: minor
type: feat
area: navigation
---

# Open external folders from related notes

## User-visible changes

- Open a bound folder from supporting notes, or use a matching unmarked directory as a shortcut.
- Remember verified locations on this device. Review duplicates without selecting a permanent destination.
- Search for a moved folder while editing. Cancel the search or review its result after switching notes.
- Choose where to create or move a folder note and review competing owners before binding.

## Validation

Local checks on 2026-12-29 covered commit `51dde536f84443fd10961e0a6ddb7643ab856719`
on Windows with Obsidian 1.15.1. The checks exercise the [product invariants and
supported variations](../docs/dev/product/intent.md#invariance).

- `npm run lint`, `npm run format:check`, `npm run build` and `npm run test`
  passed on the isolated commit tree. All 786 tests passed across 81 files.
- The primary checkout's `npm run test:integration` and `npm run sandbox:refresh`
  stopped at a TypeScript error in unrelated, uncommitted journal tests. The
  primary sandbox used the isolated build. Hashes matched for the bundle,
  stylesheet and manifest. The plugin-only refresh and CLI preflight passed.
- After restoring the disposable fixture content, the primary checkout ran
  `node_modules/.bin/vitest.cmd run --config vitest.integration.config.ts --reporter=verbose`.
  All 32 tests passed across 11 files on the second full run. The first run
  failed three Status checks at a 644 px panel width. Collapsing the sandbox
  sidebar gave the panel 944 px, enough for the split view. The three checks
  passed separately before the full rerun. Copy and export also worked in
  separate 644 px probes. Their initial failures remain unexplained.

Additional sandbox checks confirmed that an uncovered folder can gain a binding
later, Markdown and working files remain usable with EXNF disabled, and a
returning folder opens with its original UUID. Two local roots simulated
complete and partial availability. A vault reload preserved the cached path
and reopening verified its marker without scanning.

Both layouts supported inherited navigation and confirmed marker repair.
Cancelling or changing the owner's UUID prevented a write. Competing notes
blocked new bindings. Duplicate folders remained inspectable after closing
Status, and additional valid markers produced a warning.

During a delayed search the editor stayed usable, cancellation discarded the
result and switching notes produced an offer. Open, Status and a confirmed
move shared one scan slot. Busy user commands required a manual retry.
The stale report refreshed once in its original mode after the move.

The live Open command from `setup/fast/fast.md` launched a Windows Explorer
window titled `fast`. A separate recording of the same command verified the
exact sandbox destination `external-root/setup/fast` and one launch request.
The checks used one Windows installation and simulated partial availability
locally. They did not exercise sync providers or a second physical device.
