---
status: "Accepted"
date: "2026-02-19"
decision-makers: "Maintainers"
---

# Command Serialization and Concurrency Boundaries

## Context and Problem Statement

Multiple user commands can be triggered in close succession (`Verify`, `Reconcile`, `Open External Folder`,
`Assign UUID`). Concurrent runs can observe inconsistent state and apply conflicting mutations.

## Decision Drivers

- Prevent race conditions during filesystem mutation
- Keep reconcile plans valid from confirm to execute
- Preserve deterministic, debuggable command behavior
- Minimize surprising command interactions

## Considered Options

* Fully concurrent commands
* Global lock for all commands (including Verify)

## Decision Outcome

The plugin enforces a single-flight command lock for mutation-capable commands.

- Commands are split into classes:
  - Read-only: `Verify`
  - Mutating: `Reconcile (execute)`, `Open External Folder` (when creating), `Assign UUID` (when writing)
- Only one mutating command may run at a time.
- If a mutating command is in progress:
  - new mutating commands are rejected with a clear user notice
  - read-only commands may run; their output includes a visible banner: "Results may not reflect
    in-progress mutations"
- The plugin maintains a monotonically increasing mutation sequence counter, incremented on each
  mutating command completion.
- A reconcile dry-run plan captures the counter value at plan creation time. On execution
  confirmation, the plan re-checks the current counter against the captured value; if they differ,
  the plan is stale and execution is rejected, prompting the user to run a fresh dry-run.
- Lock lifecycle is explicit: acquire before preflight, release only after success/failure finalization.

### Broad external scans

One coordinator per plugin instance limits broad traversal across Open, Setup,
Status tabs, adoption, repair, migration, drift, suggestions and reconciliation.
It covers both scanners regardless of filtering. A confirmed operation needing
multiple scans holds the reservation from preflight through required verification.
Release it before waiting for a user decision. Keep direct folder probes, scoped
inspections, remembered-location checks and vault-only work available.

Show the current operation and progress to a competing caller. End the new
request and allow manual retry. A cancelled traversal retains its reservation
until pending reads drain. A deferred post-write status refresh may run once
after the reservation clears. Keep the previous results visibly stale and
preserve the scan mode only for the original vault, external root and exclusion
settings. A scope change requires a manual refresh. This exception never queues
user commands. Reserve a required scan before announcing mutation activity so
a rejected command cannot invalidate a running Status scan.

### Consequences

### Positive
- Lower risk of conflicting operations and stale-plan execution
- Easier reproduction and debugging of issues

### Neutral
- Users may need to re-run commands that were rejected due to lock contention

### Negative / Trade-offs
- Additional state machine and UX handling for lock conflicts
- Slightly higher complexity in command orchestration

## Pros and Cons of the Options

### Fully concurrent commands
- Pros: Maximum responsiveness
- Cons: High race risk, invalid plans, non-deterministic outcomes
- Why rejected/accepted: Rejected for safety and predictability

### Global lock for all commands (including Verify)
- Pros: Simplest mental model
- Cons: Unnecessary blocking; poor UX for read-only diagnostics
- Why rejected/accepted: Rejected; too restrictive for low-risk reads

## More Information

### Non-Goals

- Multi-operation parallel mutation pipelines
- Background queueing/retry service for deferred command execution

### Future Considerations

If background automation is introduced later, it must integrate with the same lock model and expose
visibility into queued/running operations.

### References

- [ADR-0001](0001-vault-is-source-of-truth.md)
- [ADR-0006](0006-reconcile-is-explicit.md)
- [ADR-0008](0008-no-reverse-reconciliation.md)
