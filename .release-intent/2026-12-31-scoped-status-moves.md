---
impact: patch
type: fix
area: status
---

# Allow selected moves past unrelated external scan gaps

External folder status warns when unrelated directories or repositories could
not be checked. Both move directions still require verified ownership and safe
paths, including remembered locations of the same UUID.
