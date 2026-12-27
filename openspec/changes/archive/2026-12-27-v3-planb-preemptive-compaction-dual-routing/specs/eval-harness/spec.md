# Delta Spec: eval-harness (2026-12-27-v3-planb-preemptive-compaction-dual-routing)

## ADDED Requirements

### Requirement: Auditable optional dual-brain evaluation
The runner SHALL accept `--dual-brain` and optional `--arbiter-model`, support `ARBITER_MODEL`, `ARBITER_BASE_URL`, `ARBITER_API_KEY` and `ARBITER_API_FORMAT`, and MUST NOT forward implicit credentials to an unrelated endpoint.

#### Scenario: Compare single and dual routing with the same graders
- **WHEN** dual routing runs against the isolated cases
- **THEN** the runner SHALL record per-trial phase status, model labels, latency and available usage, and summarize applied, skipped and fallback counts with the trigger rate
- **AND** SHALL include Arbiter usage and latency in agent totals, exclude Judge costs, and preserve the same Code and Judge checks
- **AND** mock mode MUST make zero network calls.
