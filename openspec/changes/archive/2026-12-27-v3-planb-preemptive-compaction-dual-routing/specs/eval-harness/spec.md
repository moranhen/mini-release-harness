# Delta Spec: eval-harness (2026-12-27-v3-planb-preemptive-compaction-dual-routing)

## ADDED Requirements

### Requirement: Auditable optional dual-brain evaluation
The runner SHALL accept `--dual-brain` and optional `--arbiter-model`, support `ARBITER_MODEL`, `ARBITER_BASE_URL`, `ARBITER_API_KEY` and `ARBITER_API_FORMAT`, and MUST NOT forward implicit credentials to an unrelated endpoint.

#### Scenario: Compare single and dual routing with the same graders
- **WHEN** dual routing runs against the isolated cases
- **THEN** the runner SHALL record per-trial phase status, model labels, latency and available usage, and summarize applied, skipped and fallback counts with the trigger rate
- **AND** SHALL include Arbiter usage and latency in agent totals, exclude Judge costs, and preserve the same Code and Judge checks
- **AND** mock mode MUST make zero network calls.

#### Scenario: Explicit model and endpoint selection
- **WHEN** either CLI receives `--arbiter-model <model>`
- **THEN** it SHALL imply `--dual-brain`, taking precedence over `ARBITER_MODEL`, with `deepseek-reasoner` on the Probe endpoint as the default for dual mode
- **AND** `ARBITER_BASE_URL`, `ARBITER_API_KEY` and `ARBITER_API_FORMAT` SHALL override endpoint defaults. Implicit keys and API formats SHALL come only from a matching Probe or Judge endpoint after trimming trailing slashes. Invalid endpoint URLs SHALL fail without echoing secrets.

#### Scenario: Phase-specific cache and token reporting
- **WHEN** the Arbiter is enabled
- **THEN** the summary SHALL report Probe KV-cache hit rate as total cached Probe tokens divided by total Probe prompt tokens, and separate Probe and Arbiter token totals
- **AND** the overall cache rate SHALL include both phases and exclude Judge usage.

### Requirement: Controlled-Variable Pre-emptive Compaction Benchmark
`evals/bench-compaction.ts` (`npm run bench:compaction`) SHALL benchmark Sync 75% Blocking Compaction vs. 60%/75% Pre-emptive Background Compaction on an isolated multi-file Git fixture across `k` trials in both `--mock` and `--live` modes, reporting turn-boundary stall latency (`compactionStallMs`), end-to-end duration, prefix drift, deterministic & Judge fact-retention scores, and agent + compactor token totals.

#### Scenario: Reproducible offline and live compaction comparison
- **WHEN** `npm run bench:compaction -- [--mock|--live] [--k N]` completes
- **THEN** it SHALL persist `summary.md` and `results.jsonl` under git-ignored `evals/reports/<timestamp>-compaction-<mode>/` and clean up all temporary Git workspaces in `finally`.
