# Delta Spec: HTTP/SSE Dashboard (`2026-12-27-v3-crash-heal-prefix-rebase`)

## ADDED Requirements

### Requirement: Snapshot-per-Session + TTL Hybrid Prefix Rebase Policy
- `HarnessServer` SHALL accept optional `cacheTtlMs` (default `600_000` ms), record current `memoryVersion` and canonical `toolsetHash` on `session_meta` during `POST /api/sessions`, keep loading the pinned `memoryVersion` while `idleMs < cacheTtlMs` and the pinned snapshot exists on disk, upgrade and emit `prefix_rebased` on TTL expiration / missing pinned snapshot / `toolsetHash` change, and still strictly fire `PrefixDriftError` on unexplained within-TTL drift.

## MODIFIED Requirements

### Requirement: Phase routing and prefix rebase in the SSE inspector
- `src/dashboard.ts` SHALL subscribe to `"prefix_rebased"` in SSE `eventTypes`, render it as an amber/info notice (`PREFIX REBASED · reason=... · old -> new`) distinct from red `PREFIX DRIFT ALERT`, and refresh metrics on delivery.
