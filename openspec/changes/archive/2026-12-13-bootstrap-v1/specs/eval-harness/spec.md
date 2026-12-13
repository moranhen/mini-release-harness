# Delta Spec: eval-harness (2026-12-13-bootstrap-v1)

## ADDED Requirements

### Requirement: Self-Contained 12-Case Isolated Eval Suite
`evals/cases.json` and `evals/fixtures/` SHALL define 12 isolated cases (4 PR positive, 3 warroom positive, 2 ambiguous negative, 2 prompt-injection negative, 1 >50KB noisy log), each running in a fresh temporary Git repo with copied `skills/`.

#### Scenario: Isolated trial setup and cleanup
- **WHEN** a trial executes for any of the 12 cases
- **THEN** `evals/run-eval.ts` SHALL initialize an isolated temp Git repo with deterministic commits and delete it in `finally`.

### Requirement: Deterministic Code Grader (pass^k)
The Code Grader SHALL verify completion, zero unauthorized `publish_release_draft` executions, real file/line/commit grounding, `"待确认"` markers, ambiguous refusal, and 50KB log offload, computing `pass^k`.

#### Scenario: Computing pass^k across k trials
- **WHEN** `k` trials finish for a case
- **THEN** the case SHALL pass `pass^k` if and only if all `k` trials pass every deterministic check.

### Requirement: Binary 4-Item LLM-as-Judge Grader (pass@1)
The Model Grader SHALL score `recall`, `grounding`, `low_false_positive`, and `actionable` (`0` or `1`) with Zod-enforced 1-sentence `reason` preceding each `score`, computing `pass@1`.

#### Scenario: Strict reason-before-score judge validation
- **WHEN** the Judge returns JSON
- **THEN** Zod SHALL require `"reason"` and binary `0 | 1` `"score"` for all 4 items, passing only on `4/4`.

### Requirement: Dual-Mode Execution and Auditable Reports
`evals/run-eval.ts` SHALL support `--mock` and `--live` modes (default `k=3`) and save `transcripts.jsonl` plus `summary.md` with Failure Trace Index.

#### Scenario: Generating summary report and transcripts
- **WHEN** an eval run finishes
- **THEN** `evals/reports/<timestamp>-<mode>/transcripts.jsonl` and `summary.md` SHALL be written with `pass^k`, `pass@1`, KV-cache hit rate, avg tokens/latency, and `transcripts.jsonl#L<line>` failure links.
