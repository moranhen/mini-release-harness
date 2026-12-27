# Implementation Tasks — v3 Plan B

- [x] Inspect living contracts and archived RFC 2119 delta structure before implementation.
- [x] Define living and archived requirements for independently pluggable prewarm and phase routing.
- [x] Implement cancellable background compaction, prefix validation, atomic swap, and deterministic fallback.
- [x] Implement evidence-gated read-only Arbiter, fail-safe timeout/error handling, and audit/accounting.
- [x] Wire CLI and live eval configuration without new runtime dependencies or exposed secrets.
- [x] Run `npx tsc --noEmit` and `npm run typecheck` with zero errors.
- [x] Run `npm test` with 70/70 passing across 12 suites, including 52 existing tests and 18 new tests.
- [x] Run `npm run eval -- --mock` with 12/12 Code pass^3, 100% Judge pass@1 and zero unauthorized HITL executions.
- [x] Run `npm run eval -- --mock --dual-brain --k 1` with 10 applied, two skipped, zero fallback and 12/12 passing both graders.
- [x] Run `npm run eval -- --live --k 1 --dual-brain` with the existing cross-vendor Judge and record [the comparison and limitations](evaluation.md).
- [x] Confirm `npm run dev -- warroom --mock --dual-brain --preemptive-compaction --deny-hitl` preserves the publish gate.
