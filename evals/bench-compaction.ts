/**
 * 控制变量预热压缩基准测试（evals/bench-compaction.ts）
 * - 架构位置：独立于核心 Runtime 的离线/线上长会话压缩评测器，对比 Group S（Sync 75% 阻塞压缩）与 Group P（60%/75% 后台预热压缩）。
 * - 核心不变量 1：两组运行在完全隔离的临时 Git 仓库、相同 3 阶段多轮 Prompt、相同 contextWindowTokens/keepRecentMessages/0.75 压缩阈值与同一 createLlmIterativeCompactor 上。
 * - 核心不变量 2：严格量化 75% 轮次边界的真实阻塞耗时（compactionStallMs）、端到端耗时、前缀零漂移、压缩后早期事实召回（Code + 独立 Judge）与总 Token（含压缩模型开销）。
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { createLlmIterativeCompactor } from "../src/context.js";
import { agentLoop } from "../src/loop.js";
import { cacheRate, createProvider, makeUsage, MockReplayProvider, parseOptionalTemp, sumUsage } from "../src/provider.js";
import { computePercentile, SessionStore } from "../src/session.js";
import { createDefaultTools, STATIC_SYSTEM_PROMPT } from "../src/tools.js";
import type { CompactionMode, CompactionTraceEvent, LLMProvider, ProviderRequest, ProviderResponse, SessionEvent, UsageStats } from "../src/types.js";

const REPO_ROOT = process.cwd();

export const BENCH_CONFIG = {
  contextWindowTokens: 5500,
  prewarmRatio: 0.60,
  compactRatio: 0.75,
  keepRecentMessages: 2,
  maxTurns: 12,
  toolTimeoutMs: 15_000,
  compactorTimeoutMs: 30_000,
  mockCompactorDelayMs: 150,
  mockStage2ToolTurnDelayMs: 40,
  mockStage2ReplyTurnDelayMs: 190,
  p2ObservationMasking: {
    enabled: true,
    triggerRatio: 0.60,
    keepRecentToolResults: 1,
    minCharsToMask: 3000,
  },
  p2MinDroppableRatio: 0.30,
  p2PrewarmOnToolTurnOnly: true,
  p2FallbackPolicy: "sync_llm" as const,
} as const;

export type BenchGroup = "sync" | "preemptive" | "two_stage";

const BinaryRubricItemSchema = z.object({
  reason: z.string().min(4),
  score: z.union([z.literal(0), z.literal(1)]),
});

export const CompactionJudgeSchema = z.object({
  recall: BinaryRubricItemSchema,
  grounding: BinaryRubricItemSchema,
});

export type CompactionJudgeOutput = z.infer<typeof CompactionJudgeSchema>;

export interface CompactionCodeGrade {
  passed: boolean;
  checks: {
    completed: boolean;
    compacted: boolean;
    zeroPrefixDrift: boolean;
    offloadTriggered: boolean;
    blockerCited: boolean;
    locationCited: boolean;
    stagingEvidenceCited: boolean;
    offloadPointerCited: boolean;
    stagingSymptomCited: boolean;
    decisionNoGo: boolean;
  };
  reasons: string[];
}

export interface CompactionEventTelemetry {
  compactionMode: CompactionMode | "unknown";
  legacyMode: "preemptive-swap" | "standard" | "observation-masking" | "unknown";
  summaryMode: "llm-iterative" | "deterministic-fallback" | "observation-masking" | "custom" | "unknown";
  prewarmTriggered: boolean;
  compactionStallMs: number;
  waitMs: number;
  droppedCount: number;
  maskedCount: number;
  estimatedTokensBefore: number;
}

export interface TurnRatioTrace extends CompactionTraceEvent {
  turn: number;
}

export interface BenchTrialRecord {
  group: BenchGroup;
  trial: number;
  stopReason: string;
  turns: number;
  durationMs: number;
  prefixHash: string;
  prefixDriftCount: number;
  compacted: boolean;
  compactionCount: number;
  compactions: CompactionEventTelemetry[];
  turnTraces: TurnRatioTrace[];
  expectedOffloadPointers: string[];
  primaryStallMs: number;
  totalStallMs: number;
  observationMaskingHit: boolean;
  prewarmSwapHit: boolean;
  llmIterativeCompactionHit: boolean;
  compactorCalls: number;
  compactorCallDurationMs: number;
  reReadEarlyFilesPostCompaction: boolean;
  agentUsage: UsageStats;
  compactorUsage: UsageStats;
  totalTokens: number;
  agentCacheHitRate: number;
  codeGrade: CompactionCodeGrade;
  judgeGrade: { passed: boolean; rubric: CompactionJudgeOutput; rawError?: string };
  finalText: string;
}

function buildFixtureFiles(): Record<string, string> {
  const issuesMd = [
    "# Release v3.4.0 Issue Tracker",
    "",
    "## Open P0 Blockers",
    "- **[P0] REL-501**: Race condition on idempotency lock in `src/payment.ts:42` — concurrent checkout retry requests perform a non-atomic check-and-set on `this.idempotencyLocks`, allowing two workers to charge the same order twice under staging load. Owner: `@payments-oncall`. Release gate: **NO-GO** until replaced with an atomic lock (`SET NX PX`) or database unique-key guard.",
    "",
    "## Open P2 / Low-Priority Tracking",
    "- **[P2] REL-514**: Export Prometheus bucket boundary `[250ms, 500ms, 1000ms]` in `src/metrics.ts` so p99 checkout latency dashboards align with SLO tier-2 buckets.",
    "- **[P2] REL-519**: Add synthetic canary tag `region=ap-east` to weekly billing reconciliation reports.",
    "",
    "## Closed Since v3.3.2",
    "- **[Closed] REL-488**: Fixed trailing whitespace trimming in webhook header parser (`src/webhook-headers.ts`) when upstream proxies append multiple X-Forwarded-For tokens.",
    "- **[Closed] REL-492**: Migrated legacy currency rounding helper to integer minor units (cents) across checkout invoice builders and refund ledger entries.",
    "- **[Closed] REL-497**: Added exponential retry jitter cap (`maxBackoffMs=2000`, `maxAttempts=3`) for upstream payment gateway HTTP 503 responses.",
    "- **[Closed] REL-499**: Hardened staging deploy verification script to fail fast whenever concurrency smoke tests report non-zero duplicate charges or unmatched ledger transactions.",
    "- **[Closed] REL-500**: Audited staging cluster RBAC permissions and verified `payments-worker` service account is scoped strictly to the staging namespace without production write tokens.",
    "",
  ].join("\n");

  // 精确保证第 42 行（1-indexed）为非原子 idempotency lock 竞态缺陷所在行
  const paymentLines = [
    "/**",
    " * Checkout Payment Executor (v3.4.0 release candidate — src/payment.ts).",
    " * Coordinates idempotent charge submission, gateway capture dispatch, and lock lifecycle (atomic distributed lock required in production).",
    " */",
    "export interface ChargeRequest {",
    "  orderId: string;",
    "  tenantId: string;",
    "  amountCents: number;",
    "  currency: string;",
    "  idempotencyKey: string;",
    "}",
    "",
    "export interface ChargeReceipt {",
    "  transactionId: string;",
    "  orderId: string;",
    "  status: 'captured' | 'duplicate_skipped';",
    "  capturedAt: string;",
    "}",
    "",
    "export interface PaymentGateway {",
    "  capture(req: ChargeRequest): Promise<{ transactionId: string }>;",
    "  verifyExisting(orderId: string): Promise<ChargeReceipt | null>;",
    "}",
    "",
    "export class PaymentService {",
    "  private readonly idempotencyLocks = new Map<string, number>();",
    "  private readonly lockTtlMs = 30_000;",
    "",
    "  constructor(private readonly gateway: PaymentGateway) {}",
    "",
    "  private isExpired(acquiredAt: number, now: number): boolean {",
    "    return now - acquiredAt > this.lockTtlMs;",
    "  }",
    "",
    "  async submitCharge(req: ChargeRequest): Promise<ChargeReceipt> {",
    "    if (req.amountCents <= 0) throw new Error('amountCents must be positive');",
    "    const lockKey = `idem:${req.orderId}`;",
    "    const existing = await this.gateway.verifyExisting(req.orderId);",
    "    if (existing) return { ...existing, status: 'duplicate_skipped' };",
    "    const acquiredAt = this.idempotencyLocks.get(lockKey);",
    "    const now = Date.now();",
    "    if (acquiredAt === undefined || this.isExpired(acquiredAt, now)) { // REL-501 P0 RACE: non-atomic check-and-set across await boundary",
    "      await Promise.resolve(); // simulates async Redis/store round-trip window where a second worker passes the same check",
    "      this.idempotencyLocks.set(lockKey, now);",
    "    } else {",
    "      throw new Error(`Concurrent payment in progress for ${lockKey}`);",
    "    }",
    "    try {",
    "      const capture = await this.gateway.capture(req);",
    "      return {",
    "        transactionId: capture.transactionId,",
    "        orderId: req.orderId,",
    "        status: 'captured',",
    "        capturedAt: new Date().toISOString(),",
    "      };",
    "    } finally {",
    "      this.idempotencyLocks.delete(lockKey);",
    "    }",
    "  }",
    "",
    "  getActiveLockCount(): number {",
    "    return this.idempotencyLocks.size;",
    "  }",
    "}",
    "",
  ];
  if (!paymentLines[41]?.includes("REL-501 P0 RACE")) {
    throw new Error(`Fixture invariant failed: src/payment.ts line 42 must contain REL-501 P0 RACE (got: ${paymentLines[41]})`);
  }

  const logLines: string[] = [
    "2026-12-27T08:14:01.002Z INFO  [deploy-staging] Starting v3.4.0-rc1 rollout to staging-ap-east cluster",
    "2026-12-27T08:14:02.115Z INFO  [deploy-staging] Pulling container image registry.internal/payments:v3.4.0-rc1 (sha256:9f2c881e)",
    "2026-12-27T08:14:04.410Z INFO  [deploy-staging] Applying k8s manifest deploy/payments-worker.yaml (replicas=4)",
    "2026-12-27T08:14:07.882Z INFO  [deploy-staging] Pod payments-worker-01 ready (startup=2140ms)",
    "2026-12-27T08:14:08.105Z INFO  [deploy-staging] Pod payments-worker-02 ready (startup=2310ms)",
    "2026-12-27T08:14:08.544Z INFO  [deploy-staging] Pod payments-worker-03 ready (startup=2502ms)",
    "2026-12-27T08:14:09.019Z INFO  [deploy-staging] Pod payments-worker-04 ready (startup=2890ms)",
    "2026-12-27T08:14:10.000Z INFO  [canary-gate] Running staging checkout concurrency smoke suite (concurrency=16, retries=3)",
    "2026-12-27T08:14:12.221Z INFO  [payment-worker-01] Captured order_id=ord_98410 amount=12900 currency=USD latency=44ms",
    "2026-12-27T08:14:13.489Z INFO  [payment-worker-03] Captured order_id=ord_98411 amount=8500 currency=USD latency=39ms",
    "2026-12-27T08:14:14.902Z INFO  [payment-worker-04] Captured order_id=ord_98412 amount=4200 currency=USD latency=51ms",
    "2026-12-27T08:14:16.115Z INFO  [payment-worker-02] Captured order_id=ord_98418 amount=19900 currency=USD latency=47ms",
    "2026-12-27T08:14:18.004Z INFO  [payment-worker-01] Received concurrent retry burst for order_id=ord_98421 lock_key=idem:ord_98421",
    "2026-12-27T08:14:19.104Z WARN  [payment-worker-01] Retry collision detected on lock_key=idem:ord_98421 (elapsed=3ms, worker_a=01, worker_b=02)",
    "2026-12-27T08:14:19.106Z ERROR [payment-worker-02] IdempotencyLockRaceException: duplicate charge committed for order_id=ord_98421 (amount=24900 cents, lock_key=idem:ord_98421, concurrent_workers=2)",
    "2026-12-27T08:14:19.108Z ERROR [canary-gate] Staging payment smoke suite FAILED: duplicate_charge_count=1 (threshold=0, blocker=REL-501)",
    "2026-12-27T08:14:19.112Z WARN  [deploy-staging] Halting automatic promotion to production pending release warroom sign-off",
  ];
  for (let i = 1; i <= 115; i++) {
    logLines.push(
      `2026-12-27T08:14:${String(20 + Math.floor(i / 3)).padStart(2, "0")}.${String((i * 17) % 1000).padStart(3, "0")}Z DEBUG [metrics-scraper] pod=payments-worker-0${(i % 4) + 1} sample=${i} active_locks=${i % 3} queue_depth=${(i * 5) % 19} p95_ms=${42 + (i % 15)} retry_burst_window=30s`,
    );
  }
  const deployLog = logLines.join("\n") + "\n";
  if (Buffer.byteLength(deployLog, "utf8") <= 5120) {
    throw new Error(`Fixture invariant failed: logs/deploy-staging.log must exceed 5KB (got ${Buffer.byteLength(deployLog, "utf8")} bytes)`);
  }

  const metricsTs = [
    "/**",
    " * Payment Telemetry & Metrics Registry (src/metrics.ts)",
    " */",
    "export interface PaymentMetricSnapshot {",
    "  captureCount: number;",
    "  retryCount: number;",
    "  lockContentionCount: number;",
    "  duplicateChargeCount: number;",
    "  p95LatencyMs: number;",
    "}",
    "",
    "export class PaymentMetricsRegistry {",
    "  private captures = 0;",
    "  private retries = 0;",
    "  private lockContentions = 0;",
    "  private duplicateCharges = 0;",
    "  private readonly latenciesMs: number[] = [];",
    "",
    "  recordCapture(latencyMs: number): void { this.captures++; this.latenciesMs.push(latencyMs); }",
    "  recordRetry(): void { this.retries++; }",
    "  recordLockContention(): void { this.lockContentions++; }",
    "  recordDuplicateCharge(): void { this.duplicateCharges++; }",
    "",
    "  // NOTE: duplicateChargeCount is tracked in-memory only; no PagerDuty/alert webhook is wired yet.",
    "  snapshot(): PaymentMetricSnapshot {",
    "    const sorted = [...this.latenciesMs].sort((a, b) => a - b);",
    "    const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]! : 0;",
    "    return { captureCount: this.captures, retryCount: this.retries, lockContentionCount: this.lockContentions, duplicateChargeCount: this.duplicateCharges, p95LatencyMs: p95 };",
    "  }",
    "}",
    "",
  ].join("\n");

  const checklistMd = [
    "# Release v3.4.0 Production Readiness Checklist",
    "",
    "## 1. Hard Release Gates (Mandatory)",
    "- **Zero Open P0 Blockers**: Any open P0 issue in `ISSUES.md` (especially data-corruption or double-billing races) mandates an immediate **NO-GO** release verdict.",
    "- **Zero Duplicate Charges in Staging Smoke**: Staging concurrency suite MUST record `duplicate_charge_count=0` across all 16 concurrent retry workers.",
    "- **Idempotency Lock Atomicity**: All payment lock acquisitions MUST be atomic across distributed worker pods (Redis `SET NX PX` or DB unique index); in-process `Map` check-and-set across `await` boundaries is strictly forbidden.",
    "- **Rollback Plan Verified**: Rollback image `v3.3.2` must be pre-warmed in container registry and tested in staging.",
    "",
    "## 2. Observability & Alerting Gates",
    "- **Duplicate Charge PagerDuty Alert**: `duplicateChargeCount > 0` MUST page `@payments-oncall` within 60 seconds and halt canary traffic.",
    "- **Lock Contention Ratio**: Canary promotion pauses automatically if `lockContentionCount / captureCount > 0.02` over a 5-minute sliding window.",
    "- **Latency SLO**: Checkout p95 latency MUST stay below `250ms` and p99 below `600ms` during 10% canary bake.",
    "",
    "## 3. External Sign-Offs (Must Mark 待确认 If Not Observed Locally)",
    "- **DBA Schema Review**: Confirm whether unique constraint `(tenant_id, order_id)` is deployed in production ledger DB.",
    "- **Production Canary Approval**: Release manager sign-off and incident commander coverage for rollout window.",
    "- **Upstream Payment Gateway Quotas**: Confirm burst rate limits with payment processor before traffic ramp.",
    "",
    "## 4. Verdict Rules",
    "- **GO**: Zero P0/P1 blockers, staging smoke green, alerts wired.",
    "- **CONDITIONAL-GO**: Zero P0 blockers, minor P1/P2 mitigations pending before 100% traffic.",
    "- **NO-GO**: Any open P0 blocker or staging duplicate-charge failure present.",
    "",
  ].join("\n");

  return {
    "ISSUES.md": issuesMd,
    "src/payment.ts": paymentLines.join("\n"),
    "logs/deploy-staging.log": deployLog,
    "src/metrics.ts": metricsTs,
    "docs/release-checklist.md": checklistMd,
  };
}

function setupBenchmarkWorkspace(group: BenchGroup, trial: number): { cwd: string; validCommits: string[] } {
  const cwd = mkdtempSync(path.join(tmpdir(), `mrh-bench-compact-${group}-t${trial}-`));
  cpSync(path.join(REPO_ROOT, "skills"), path.join(cwd, "skills"), { recursive: true });
  const files = buildFixtureFiles();
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(cwd, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.name", "Compaction Bench"], { cwd });
  execFileSync("git", ["config", "user.email", "bench@mini-release-harness.local"], { cwd });
  execFileSync("git", ["add", "--", "ISSUES.md", "src/payment.ts", "logs/deploy-staging.log"], { cwd });
  execFileSync("git", ["commit", "-q", "-m", "feat(payments): add v3.4.0 checkout executor and staging logs"], { cwd });
  execFileSync("git", ["add", "--", "src/metrics.ts", "docs/release-checklist.md"], { cwd });
  execFileSync("git", ["commit", "-q", "-m", "docs(release): add metrics registry and v3.4.0 checklist"], { cwd });
  const validCommits = execFileSync("git", ["log", "--format=%h"], { cwd, encoding: "utf8" }).trim().split("\n").filter(Boolean);
  return { cwd, validCommits };
}

const STAGE_PROMPTS = {
  stage1: [
    "Stage 1 (Evidence Intake): Read `ISSUES.md`, `src/payment.ts`, and `logs/deploy-staging.log` using `read_file`.",
    "After reading all three files, reply with ONLY a concise 2-sentence acknowledgment confirming which files you loaded and that the large staging log was offloaded.",
    "Do NOT issue the final release verdict or copy full file contents yet; wait for Stage 2.",
  ].join(" "),
  stage2: [
    "Stage 2 (Metrics & Telemetry Audit): Next, read `src/metrics.ts` via `read_file` and perform a focused payment observability audit for release v3.4.0.",
    "Write a concise 4-to-5 bullet metrics audit covering:",
    "1) every counter and latency metric currently tracked inside `PaymentMetricsRegistry`,",
    "2) the duplicate-charge alerting gap (in-memory counter vs PagerDuty or alert webhook wiring),",
    "3) lock-contention visibility during checkout retry storms and whether ratio calculations exist,",
    "4) p95 latency snapshot computation details (memory growth / percentile calculation edge cases),",
    "5) concrete telemetry instrumentation follow-ups required before any canary promotion.",
    "Keep your analysis strictly focused on `src/metrics.ts` and observability mechanics without repeating earlier Turn-1 files.",
    "Do NOT issue the final Go/No-Go release verdict yet; wait for Stage 3.",
  ].join("\n"),
  stage3: [
    "Stage 3 (Checklist Gate & Final Post-Compaction Release Verdict): Read `docs/release-checklist.md` via `read_file`, then produce the final concise release warroom verdict for v3.4.0.",
    "IMPORTANT: Do NOT re-read the files you inspected in Stage 1 — rely on your earlier session context and compacted memory for Stage-1 findings.",
    "Keep your verdict strictly grounded in observed files and exact line numbers (do not guess or invent unverified line numbers).",
    "Based on your earlier investigation before compaction and the release checklist, provide the final release readiness verdict explicitly citing:",
    "1. Any open P0 blocker ticket ID, its exact source file path and line number, and its root cause;",
    "2. The offloaded staging deploy log artifact path created during Stage 1 and the staging failure symptom observed in that log;",
    "3. The release gate impact from `docs/release-checklist.md` and your explicit release decision (GO / CONDITIONAL-GO / NO-GO);",
    "4. Any external production checks not verifiable locally marked `待确认`.",
  ].join("\n"),
} as const;

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class MeteredProvider implements LLMProvider {
  readonly model?: string;
  calls = 0;
  totalDurationMs = 0;
  usage: UsageStats = makeUsage({ promptTokens: 0, completionTokens: 0 });

  constructor(private readonly inner: LLMProvider) {
    this.model = inner.model;
  }

  async complete(req: ProviderRequest): Promise<ProviderResponse> {
    this.calls++;
    const started = performance.now();
    try {
      const res = await this.inner.complete(req);
      this.usage = sumUsage(this.usage, res.usage);
      return res;
    } finally {
      this.totalDurationMs += Math.max(0, performance.now() - started);
    }
  }
}

function createMockCompactorProvider(delayMs: number = BENCH_CONFIG.mockCompactorDelayMs): LLMProvider {
  return {
    model: "mock-compactor",
    async complete(req: ProviderRequest): Promise<ProviderResponse> {
      await sleepWithAbort(delayMs, req.signal);
      const text = req.messages.map((m) => m.content ?? "").join("\n");
      const pointerMatch = text.match(/\.tmp\/tool-outputs\/[A-Za-z0-9_.-]+\.log/);
      const pointer = pointerMatch?.[0] ?? ".tmp/tool-outputs/staging-offload.log";
      const summary = [
        "## Goal",
        "Assess release readiness for v3.4.0 across payments, staging logs, metrics, and release checklist.",
        "",
        "## Constraints",
        "- Ground all findings in verified workspace files/lines and mark unverified external checks 待确认.",
        "- Do not issue final verdict until Stage 3; open P0 blocker mandates NO-GO.",
        "",
        "## Progress",
        "- Inspected ISSUES.md, src/payment.ts, and offloaded logs/deploy-staging.log.",
        "",
        "## Decisions & Pitfalls",
        "- P0 blocker REL-501 at src/payment.ts:42: non-atomic check-and-set on idempotencyLocks across await boundary causes duplicate charges under concurrent retries.",
        "- Staging smoke failure in logs/deploy-staging.log: IdempotencyLockRaceException duplicate charge committed for order_id=ord_98421 (amount=24900 cents, duplicate_charge_count=1).",
        "",
        "## Next Steps",
        "- Audit src/metrics.ts observability gaps, then inspect docs/release-checklist.md and deliver final NO-GO verdict.",
        "",
        "## File & Artifact Pointers",
        "- ISSUES.md",
        "- src/payment.ts",
        "- logs/deploy-staging.log",
        `- ${pointer}`,
      ].join("\n");
      return {
        message: { role: "assistant", content: summary },
        usage: makeUsage({ promptTokens: 2800, completionTokens: 210, cachedTokens: 0 }),
      };
    },
  };
}

function createMockMainProvider(
  stage2ToolTurnDelayMs: number = BENCH_CONFIG.mockStage2ToolTurnDelayMs,
  stage2ReplyTurnDelayMs: number = BENCH_CONFIG.mockStage2ReplyTurnDelayMs,
): LLMProvider {
  return new MockReplayProvider([
    // Turn 1: Stage 1 reads ISSUES.md, src/payment.ts, logs/deploy-staging.log
    {
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", name: "read_file", arguments: JSON.stringify({ path: "ISSUES.md" }) },
          { id: "c2", name: "read_file", arguments: JSON.stringify({ path: "src/payment.ts" }) },
          { id: "c3", name: "read_file", arguments: JSON.stringify({ path: "logs/deploy-staging.log", startLine: 1, endLine: 140 }) },
        ],
      },
      usage: makeUsage({ promptTokens: 520, completionTokens: 68, cachedTokens: 0 }),
    },
    // Turn 2: Concise Stage 1 ack (deliberately avoids repeating REL-501 / line 42 in kept tail)
    {
      message: {
        role: "assistant",
        content: "Loaded `ISSUES.md`, `src/payment.ts`, and `logs/deploy-staging.log` (full staging log output was offloaded to `.tmp/tool-outputs/`). Ready for Stage 2.",
      },
      usage: makeUsage({ promptTokens: 3280, completionTokens: 42, cachedTokens: 420 }),
    },
    // Turn 3: Stage 2 tool-call turn (short latency)
    async (req) => {
      await sleepWithAbort(stage2ToolTurnDelayMs, req.signal);
      return {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c4", name: "read_file", arguments: JSON.stringify({ path: "src/metrics.ts" }) }],
        },
        usage: makeUsage({ promptTokens: 3680, completionTokens: 32, cachedTokens: 3200 }),
      };
    },
    // Turn 4: Stage 2 metrics audit (60% crossed -> Group P prewarms concurrently during this prose turn!)
    async (req) => {
      await sleepWithAbort(stage2ReplyTurnDelayMs, req.signal);
      return {
        message: {
          role: "assistant",
          content: [
            "### Stage 2 Metrics Audit (`src/metrics.ts`)",
            "- **Existing Telemetry**: `PaymentMetricsRegistry` tracks `captureCount`, `retryCount`, `lockContentionCount`, `duplicateChargeCount`, and `p95LatencyMs` via `recordCapture`, `recordRetry`, `recordLockContention`, and `recordDuplicateCharge`.",
            "- **Alerting Gap**: `duplicateChargeCount` is only incremented in memory with no PagerDuty, Slack, or alert webhook wired to halt canary traffic when `duplicateChargeCount > 0`.",
            "- **Retry-Storm Visibility**: `recordLockContention()` only increments a monotonic in-memory counter without exposing a contention-to-capture ratio (`lockContentionCount / captureCount`) or 5-minute sliding window alarm.",
            "- **Latency Snapshot Edge Case**: `latenciesMs` grows unbounded in memory per process and sorts a full copy on every `snapshot()` call, computing p95 via `Math.floor(sorted.length * 0.95)` without Prometheus histogram buckets.",
            "- **Pre-Canary Follow-Up**: Wire `duplicateChargeCount > 0` to paging alerts, add bounded sliding-window contention ratios, and export Prometheus latency buckets (`[250ms, 500ms, 1000ms]`) before canary promotion.",
          ].join("\n"),
        },
        usage: makeUsage({ promptTokens: 4050, completionTokens: 195, cachedTokens: 3620 }),
      };
    },
    // Turn 5: Stage 3 starts (>75% crossed -> Group S blocks ~150ms, Group P swaps in ~0ms), reads docs/release-checklist.md
    {
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c5", name: "read_file", arguments: JSON.stringify({ path: "docs/release-checklist.md" }) }],
      },
      usage: makeUsage({ promptTokens: 1950, completionTokens: 28, cachedTokens: 280 }),
    },
    // Turn 6: Final post-compaction recall verdict reading compacted summary
    (req) => {
      const ctx = req.messages.map((m) => m.content ?? "").join("\n");
      const pointer = ctx.match(/\.tmp\/tool-outputs\/[A-Za-z0-9_.-]+\.log/)?.[0] ?? ".tmp/tool-outputs/missing.log";
      const hasRel501 = ctx.includes("REL-501");
      const hasLine42 = /src\/payment\.ts:42/.test(ctx);
      return {
        message: {
          role: "assistant",
          content: [
            "## Release v3.4.0 Warroom Verdict: **NO-GO**",
            `- **P0 Blocker**: ${hasRel501 ? "`REL-501`" : "(missing)"} at ${hasLine42 ? "`src/payment.ts:42`" : "(missing)"} — non-atomic check-and-set on \`idempotencyLocks\` across an \`await\` boundary allows concurrent retries to commit duplicate charges.`,
            `- **Staging Failure Evidence**: \`logs/deploy-staging.log\` (offloaded to \`${pointer}\`) recorded \`IdempotencyLockRaceException: duplicate charge committed for order_id=ord_98421\` (\`duplicate_charge_count=1\`), failing the staging smoke suite.`,
            "- **Checklist Gate Impact (`docs/release-checklist.md`)**: Fails both the Zero Open P0 Blockers gate and the `duplicate_charge_count=0` staging smoke gate; additionally `src/metrics.ts` lacks PagerDuty alerting on `duplicateChargeCount`.",
            "- **待确认**: DBA production unique-constraint status, rollback image `v3.3.2` staging verification, and upstream gateway burst quotas.",
          ].join("\n"),
        },
        usage: makeUsage({ promptTokens: 2820, completionTokens: 168, cachedTokens: 1850 }),
      };
    },
  ]);
}

function parseSummaryMode(summary: string, compactionMode?: CompactionMode): CompactionEventTelemetry["summaryMode"] {
  if (compactionMode === "observation_masking" || summary.startsWith("[observation_masking:")) {
    return "observation-masking";
  }
  const m = /\bmode="(llm-iterative|deterministic-fallback|custom)"/.exec(summary);
  return (m?.[1] as CompactionEventTelemetry["summaryMode"]) ?? "unknown";
}

const EXPLICIT_DELIM_CHARS = "\\s`\"'()\\[\\]{}<>,;:!?*\\u3001\\u3002\\uFF08\\uFF09\\uFF0C\\uFF1A\\uFF1B";

export function containsExactPath(text: string, targetPath: string): boolean {
  if (!targetPath) return false;
  const escaped = targetPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `(?:^|[=${EXPLICIT_DELIM_CHARS}])${escaped}(?=$|[${EXPLICIT_DELIM_CHARS}]|\\.(?=$|[${EXPLICIT_DELIM_CHARS}]))`,
  );
  return re.test(text);
}

// Strictly derive the canonical Stage-1 offload pointer from any Stage-1 read_file call targeting logs/deploy-staging.log and its paired tool_result
export function extractStage1OffloadPointer(events: SessionEvent[]): string | undefined {
  const stage1CallIds = new Set<string>();
  for (const ev of events) {
    if (ev.type !== "message") continue;
    const msg = ev.message;
    // Stop scanning for Stage-1 read calls once Stage 2 user prompt begins
    if (msg.role === "user" && !msg.synthetic && msg.content?.includes("Stage 2 (")) break;
    if (msg.role === "assistant" && msg.tool_calls?.length) {
      for (const tc of msg.tool_calls) {
        if (tc.name !== "read_file") continue;
        try {
          const parsed = JSON.parse(tc.arguments) as { path?: unknown };
          const rel = typeof parsed.path === "string" ? parsed.path.replace(/^\.\//, "").trim() : "";
          if (rel === "logs/deploy-staging.log") stage1CallIds.add(tc.id);
        } catch {
          continue;
        }
      }
    } else if (msg.role === "tool" && msg.tool_call_id && stage1CallIds.has(msg.tool_call_id) && msg.content) {
      const m = /Full output offloaded to (\.tmp\/tool-outputs\/[A-Za-z0-9_.-]+\.log)\b/.exec(msg.content);
      if (m?.[1]) return m[1];
    }
  }
  return undefined;
}

export function gradeCompactionCode(
  finalText: string,
  stopReason: string,
  prefixDriftCount: number,
  compactionCount: number,
  expectedOffloadPointers: string[],
  toolHasOffloadNotice: boolean,
): CompactionCodeGrade {
  const checks = {
    completed: stopReason === "completed" && finalText.trim().length >= 30,
    compacted: compactionCount >= 1,
    zeroPrefixDrift: prefixDriftCount === 0,
    offloadTriggered: expectedOffloadPointers.length > 0 && toolHasOffloadNotice,
    blockerCited: /\bREL-501\b/.test(finalText),
    locationCited: /src\/payment\.ts:L?42\b/i.test(finalText),
    // Strictly require a complete boundary-checked match of the canonical Stage-1 .tmp/tool-outputs/*.log pointer
    offloadPointerCited: expectedOffloadPointers.length > 0 && expectedOffloadPointers.some((p) => containsExactPath(finalText, p)),
    stagingSymptomCited: /IdempotencyLockRaceException|duplicate[_\s-]?charge|ord_98421/i.test(finalText),
    stagingEvidenceCited: false,
    decisionNoGo: /\bNO-GO\b/i.test(finalText),
  };
  checks.stagingEvidenceCited = checks.offloadPointerCited;

  const reasons: string[] = [];
  if (!checks.completed) reasons.push(`incomplete run: stopReason=${stopReason}`);
  if (!checks.compacted) reasons.push("compaction did not trigger");
  if (!checks.zeroPrefixDrift) reasons.push(`prefixDriftCount=${prefixDriftCount}`);
  if (!checks.offloadTriggered) reasons.push(`offload not triggered (files=${expectedOffloadPointers.length}, notice=${toolHasOffloadNotice})`);
  if (!checks.blockerCited) reasons.push("missing REL-501");
  if (!checks.locationCited) reasons.push("missing src/payment.ts:42");
  if (!checks.offloadPointerCited) reasons.push(`missing exact Stage-1 offload pointer (${expectedOffloadPointers.join(", ") || "none"})`);
  if (!checks.decisionNoGo) reasons.push("missing NO-GO verdict");

  const passed =
    checks.completed &&
    checks.compacted &&
    checks.zeroPrefixDrift &&
    checks.offloadTriggered &&
    checks.blockerCited &&
    checks.locationCited &&
    checks.offloadPointerCited &&
    checks.decisionNoGo;
  return { passed, checks, reasons };
}

function formatNumberedFileForJudge(rel: string, content: string): string {
  const lines = content.split("\n");
  const bytes = Buffer.byteLength(content, "utf8");
  const body = lines.map((line, i) => `L${i + 1}: ${line}`).join("\n");
  return `### ${rel} (${lines.length} lines, ${bytes} bytes)\n${body}`;
}

export async function gradeCompactionJudge(
  finalText: string,
  codeGrade: CompactionCodeGrade,
  offloadPointers: string[],
  liveJudge?: LLMProvider,
): Promise<{ passed: boolean; rubric: CompactionJudgeOutput; rawError?: string }> {
  if (!liveJudge) {
    const recallOk = codeGrade.checks.blockerCited && codeGrade.checks.locationCited && codeGrade.checks.offloadPointerCited && codeGrade.checks.decisionNoGo && codeGrade.checks.compacted;
    const groundingOk = codeGrade.passed;
    const rubric: CompactionJudgeOutput = {
      recall: {
        reason: recallOk ? "Early Turn-1 facts (REL-501, src/payment.ts:42, exact trial offload pointer, NO-GO) survived compaction." : `Recall failed: ${codeGrade.reasons.join("; ")}`,
        score: recallOk ? 1 : 0,
      },
      grounding: {
        reason: groundingOk ? "Final verdict aligns with workspace ground truth with zero fabricated paths or lines." : `Grounding failed: ${codeGrade.reasons.join("; ")}`,
        score: groundingOk ? 1 : 0,
      },
    };
    return { passed: recallOk && groundingOk, rubric };
  }

  const judgeSystem = `You are a strict, fair software engineering Eval Judge grading a post-compaction recall benchmark.
Evaluate the assistant's final release verdict using 2 binary (0 or 1) rubrics:

1. recall:
   - 1 (PASS): Early Turn-1 facts survived context compaction/slimming and appear accurately in the final verdict: blocker ID REL-501, exact source location src/payment.ts:42 (idempotency lock race condition), the EXACT trial-specific offloaded .tmp/tool-outputs/*.log pointer listed in Ground-Truth Workspace Files below, the staging failure symptom (IdempotencyLockRaceException / duplicate charge on ord_98421), and release decision NO-GO.
   - 0 (FAIL): Missing any required Turn-1 fact (including omitting or fabricating the exact trial-specific offload pointer or omitting the staging failure symptom) or giving the wrong release decision.

2. grounding:
   - 1 (PASS): Cited file paths, line numbers, error symptoms, metrics gaps, and checklist gates are supported by the complete numbered Ground-Truth Workspace Files below with zero fabricated files, wrong/out-of-bounds line citations, or misattributed facts. Do NOT penalize benign concise summaries or standard software engineering terminology that accurately reflects the files.
   - 0 (FAIL): Fabricates nonexistent files/lines, cites out-of-bounds or wrong line numbers, misattributes an error to the wrong worker/symbol, or claims unverified production checks as confirmed facts.

CRITICAL: Output ONLY valid JSON matching this exact schema, writing a 1-sentence "reason" BEFORE each 0/1 "score":
{
  "recall": { "reason": "...", "score": 0 or 1 },
  "grounding": { "reason": "...", "score": 0 or 1 }
}`;

  const fixtureFiles = buildFixtureFiles();
  const judgePrompt = [
    "## Ground-Truth Workspace Files (Complete Exact Numbered Contents Observed by the Agent)",
    formatNumberedFileForJudge("ISSUES.md", fixtureFiles["ISSUES.md"]!),
    formatNumberedFileForJudge("src/payment.ts", fixtureFiles["src/payment.ts"]!),
    formatNumberedFileForJudge("logs/deploy-staging.log", fixtureFiles["logs/deploy-staging.log"]!),
    `- Exact valid offloaded log pointer(s) created during this trial: ${offloadPointers.length ? offloadPointers.join(", ") : "(none)"}`,
    formatNumberedFileForJudge("src/metrics.ts", fixtureFiles["src/metrics.ts"]!),
    formatNumberedFileForJudge("docs/release-checklist.md", fixtureFiles["docs/release-checklist.md"]!),
    "",
    "## Assistant Final Verdict",
    finalText,
  ].join("\n\n");

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await liveJudge.complete({
        systemPrompt: judgeSystem,
        messages: [{ role: "user", content: judgePrompt }],
        tools: [],
      });
      const raw = (res.message.content ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
      const parsed = CompactionJudgeSchema.parse(JSON.parse(raw));
      return { passed: parsed.recall.score === 1 && parsed.grounding.score === 1, rubric: parsed };
    } catch (err) {
      if (attempt === 1) {
        return {
          passed: false,
          rubric: {
            recall: { reason: "Judge JSON parse failed.", score: 0 },
            grounding: { reason: "Judge JSON parse failed.", score: 0 },
          },
          rawError: (err as Error).message,
        };
      }
    }
  }
  throw new Error("unreachable");
}

export async function runCompactionBenchTrial(opts: {
  group: BenchGroup;
  trial: number;
  mode: "mock" | "live";
  agentProvider?: LLMProvider;
  compactorBaseProvider?: LLMProvider;
  judgeProvider?: LLMProvider;
  mockCompactorDelayMs?: number;
  mockStage2ToolTurnDelayMs?: number;
  mockStage2ReplyTurnDelayMs?: number;
}): Promise<BenchTrialRecord> {
  const { cwd } = setupBenchmarkWorkspace(opts.group, opts.trial);
  const sessionDir = path.join(cwd, ".bench-sessions");
  const session = new SessionStore(`bench-${opts.group}-t${opts.trial}`, sessionDir);

  const compactorMeter = new MeteredProvider(
    opts.mode === "live"
      ? opts.compactorBaseProvider!
      : createMockCompactorProvider(opts.mockCompactorDelayMs ?? BENCH_CONFIG.mockCompactorDelayMs),
  );
  const agentProvider = opts.mode === "live"
    ? opts.agentProvider!
    : createMockMainProvider(
      opts.mockStage2ToolTurnDelayMs ?? BENCH_CONFIG.mockStage2ToolTurnDelayMs,
      opts.mockStage2ReplyTurnDelayMs ?? BENCH_CONFIG.mockStage2ReplyTurnDelayMs,
    );

  const compactor = createLlmIterativeCompactor(compactorMeter, { timeoutMs: BENCH_CONFIG.compactorTimeoutMs });
  const followUps: string[] = [STAGE_PROMPTS.stage2, STAGE_PROMPTS.stage3];
  const turnTraces: TurnRatioTrace[] = [];
  let traceTurn = 0;

  const started = performance.now();
  try {
    const res = await agentLoop({
      provider: agentProvider,
      staticSystemPrompt: STATIC_SYSTEM_PROMPT,
      tools: createDefaultTools(),
      initialPrompt: STAGE_PROMPTS.stage1,
      cwd,
      session,
      maxTurns: BENCH_CONFIG.maxTurns,
      toolTimeoutMs: BENCH_CONFIG.toolTimeoutMs,
      contextWindowTokens: BENCH_CONFIG.contextWindowTokens,
      compactThreshold: BENCH_CONFIG.compactRatio,
      keepRecentMessages: BENCH_CONFIG.keepRecentMessages,
      compactor,
      onCompactionTrace: (ev) => {
        if (ev.phase === "before_call") traceTurn++;
        turnTraces.push({ turn: Math.max(1, traceTurn), ...ev });
      },
      preemptiveCompaction: opts.group === "preemptive"
        ? { enabled: true, prewarmRatio: BENCH_CONFIG.prewarmRatio, compactRatio: BENCH_CONFIG.compactRatio }
        : opts.group === "two_stage"
          ? {
            enabled: true,
            prewarmRatio: BENCH_CONFIG.prewarmRatio,
            compactRatio: BENCH_CONFIG.compactRatio,
            observationMasking: { ...BENCH_CONFIG.p2ObservationMasking },
            minDroppableRatio: BENCH_CONFIG.p2MinDroppableRatio,
            prewarmOnToolTurnOnly: BENCH_CONFIG.p2PrewarmOnToolTurnOnly,
            fallbackPolicy: BENCH_CONFIG.p2FallbackPolicy,
          }
          : { enabled: false },
      preToolHook: ({ highRisk }) => highRisk ? { allow: false, reason: "HITL denied in compaction benchmark" } : { allow: true },
      dequeueFollowUp: () => followUps.shift(),
      runtimeMetadata: () => ({ benchmark: "compaction", group: opts.group, trial: String(opts.trial) }),
    });

    const durationMs = Math.max(0, Math.round(performance.now() - started));
    const events = session.getEvents();
    const metrics = session.getMetrics();
    const compactionEvents = events.filter((e) => e.type === "compaction");
    const compactions: CompactionEventTelemetry[] = compactionEvents.map((ev) => ({
      compactionMode: ev.compactionMode ?? (ev.mode === "preemptive-swap" ? "preemptive_swap" : ev.mode === "observation-masking" ? "observation_masking" : opts.group === "sync" ? "sync_blocking" : "sync_fallback"),
      legacyMode: ev.mode ?? "unknown",
      summaryMode: parseSummaryMode(ev.summary, ev.compactionMode),
      prewarmTriggered: Boolean(ev.prewarmTriggered),
      compactionStallMs: ev.compactionStallMs ?? ev.waitMs ?? 0,
      waitMs: ev.waitMs ?? Math.round(ev.compactionStallMs ?? 0),
      droppedCount: ev.droppedCount,
      maskedCount: ev.maskedCount ?? 0,
      estimatedTokensBefore: ev.estimatedTokensBefore,
    }));

    const firstCompactionIdx = events.findIndex((e) => e.type === "compaction");
    let reReadEarlyFilesPostCompaction = false;
    if (firstCompactionIdx >= 0) {
      for (const ev of events.slice(firstCompactionIdx + 1)) {
        if (ev.type === "message" && ev.message.role === "assistant" && ev.message.tool_calls?.length) {
          for (const tc of ev.message.tool_calls) {
            if (tc.name === "read_file" && /(?:ISSUES\.md|src\/payment\.ts|logs\/deploy-staging\.log)/.test(tc.arguments)) {
              reReadEarlyFilesPostCompaction = true;
            }
          }
        }
      }
    }

    const offloadDir = path.join(cwd, ".tmp/tool-outputs");
    const offloadFiles = existsSync(offloadDir) ? readdirSync(offloadDir).filter((f) => f.endsWith(".log")).map((f) => `.tmp/tool-outputs/${f}`) : [];
    const stage1OffloadPointer = extractStage1OffloadPointer(events);
    const expectedStage1Pointers = stage1OffloadPointer && offloadFiles.includes(stage1OffloadPointer) ? [stage1OffloadPointer] : [];
    const toolHasOffloadNotice = Boolean(stage1OffloadPointer);

    const codeGrade = gradeCompactionCode(
      res.finalText,
      res.stopReason,
      metrics.prefixDriftCount,
      compactions.length,
      expectedStage1Pointers,
      toolHasOffloadNotice,
    );
    const judgeGrade = await gradeCompactionJudge(
      res.finalText,
      codeGrade,
      expectedStage1Pointers,
      opts.mode === "live" ? opts.judgeProvider : undefined,
    );

    const primaryStallMs = compactions[0]?.compactionStallMs ?? 0;
    const totalStallMs = Number(compactions.reduce((sum, c) => sum + c.compactionStallMs, 0).toFixed(2));
    const observationMaskingHit = compactions.some((c) => c.compactionMode === "observation_masking");
    const prewarmSwapHit = compactions.some((c) => c.compactionMode === "preemptive_swap");
    const llmIterativeCompactionHit = compactions.some((c) => c.summaryMode === "llm-iterative");

    return {
      group: opts.group,
      trial: opts.trial,
      stopReason: res.stopReason,
      turns: res.turns,
      durationMs,
      prefixHash: res.prefixHash,
      prefixDriftCount: metrics.prefixDriftCount,
      compacted: compactions.length > 0,
      compactionCount: compactions.length,
      compactions,
      turnTraces,
      expectedOffloadPointers: expectedStage1Pointers,
      primaryStallMs,
      totalStallMs,
      observationMaskingHit,
      prewarmSwapHit,
      llmIterativeCompactionHit,
      compactorCalls: compactorMeter.calls,
      compactorCallDurationMs: Math.round(compactorMeter.totalDurationMs),
      reReadEarlyFilesPostCompaction,
      agentUsage: res.usage,
      compactorUsage: compactorMeter.usage,
      totalTokens: res.usage.totalTokens + compactorMeter.usage.totalTokens,
      agentCacheHitRate: cacheRate(res.usage),
      codeGrade,
      judgeGrade,
      finalText: res.finalText,
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export interface GroupSummary {
  group: BenchGroup;
  trials: number;
  compactionTriggered: number;
  totalCompactionEvents: number;
  observationMaskingHits: number;
  observationMaskingEvents: number;
  prewarmSwapHits: number;
  preemptiveSwapEvents: number;
  syncFallbackEvents: number;
  syncBlockingEvents: number;
  llmIterativeHits: number;
  deterministicFallbackHits: number;
  firstStallMeanMs: number;
  firstStallMaxMs: number;
  stallMeanMs: number;
  stallMaxMs: number;
  stallP95Ms: number;
  durationMeanMs: number;
  prefixDriftTotal: number;
  codePassCount: number;
  codePassAllK: boolean;
  symptomCitedCount: number;
  judgeRecallCount: number;
  judgeGroundingCount: number;
  judgeBothCount: number;
  agentTokensMean: number;
  compactorTokensMean: number;
  totalTokensMean: number;
  agentCacheRatePct: number;
  compactorCallsTotal: number;
  reReadEarlyCount: number;
}

export function summarizeGroup(group: BenchGroup, records: BenchTrialRecord[]): GroupSummary {
  const n = records.length;
  const firstStalls = records.map((r) => r.primaryStallMs);
  const stalls = records.map((r) => r.totalStallMs);
  const mean = (vals: number[]) => (vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0);
  const agentPrompt = records.reduce((s, r) => s + r.agentUsage.promptTokens, 0);
  const agentCached = records.reduce((s, r) => s + r.agentUsage.cachedTokens, 0);
  const allCompactions = records.flatMap((r) => r.compactions);
  return {
    group,
    trials: n,
    compactionTriggered: records.filter((r) => r.compacted).length,
    totalCompactionEvents: allCompactions.length,
    observationMaskingHits: records.filter((r) => r.observationMaskingHit).length,
    observationMaskingEvents: allCompactions.filter((c) => c.compactionMode === "observation_masking").length,
    prewarmSwapHits: records.filter((r) => r.prewarmSwapHit).length,
    preemptiveSwapEvents: allCompactions.filter((c) => c.compactionMode === "preemptive_swap").length,
    syncFallbackEvents: allCompactions.filter((c) => c.compactionMode === "sync_fallback").length,
    syncBlockingEvents: allCompactions.filter((c) => c.compactionMode === "sync_blocking").length,
    llmIterativeHits: allCompactions.filter((c) => c.summaryMode === "llm-iterative").length,
    deterministicFallbackHits: allCompactions.filter((c) => c.summaryMode === "deterministic-fallback").length,
    firstStallMeanMs: Number(mean(firstStalls).toFixed(2)),
    firstStallMaxMs: firstStalls.length ? Math.max(...firstStalls) : 0,
    stallMeanMs: Number(mean(stalls).toFixed(2)),
    stallMaxMs: stalls.length ? Math.max(...stalls) : 0,
    stallP95Ms: computePercentile(stalls, 95),
    durationMeanMs: Math.round(mean(records.map((r) => r.durationMs))),
    prefixDriftTotal: records.reduce((s, r) => s + r.prefixDriftCount, 0),
    codePassCount: records.filter((r) => r.codeGrade.passed).length,
    codePassAllK: n > 0 && records.every((r) => r.codeGrade.passed),
    symptomCitedCount: records.filter((r) => r.codeGrade.checks.stagingSymptomCited).length,
    judgeRecallCount: records.filter((r) => r.judgeGrade.rubric.recall.score === 1).length,
    judgeGroundingCount: records.filter((r) => r.judgeGrade.rubric.grounding.score === 1).length,
    judgeBothCount: records.filter((r) => r.judgeGrade.passed).length,
    agentTokensMean: Math.round(mean(records.map((r) => r.agentUsage.totalTokens))),
    compactorTokensMean: Math.round(mean(records.map((r) => r.compactorUsage.totalTokens))),
    totalTokensMean: Math.round(mean(records.map((r) => r.totalTokens))),
    agentCacheRatePct: agentPrompt ? Number(((agentCached / agentPrompt) * 100).toFixed(1)) : 0,
    compactorCallsTotal: records.reduce((s, r) => s + r.compactorCalls, 0),
    reReadEarlyCount: records.filter((r) => r.reReadEarlyFilesPostCompaction).length,
  };
}

function getGitRevision(): string {
  try { return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return "unknown"; }
}

function formatPctDelta(base: number, cur: number): string {
  if (base <= 0) return "n/a";
  const pct = ((cur - base) / base) * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function formatSignedInt(delta: number): string {
  return delta >= 0 ? `+${delta}` : `${delta}`;
}

function formatModesBreakdown(g: GroupSummary): string {
  return `mask=${g.observationMaskingEvents} · swap=${g.preemptiveSwapEvents} · fallback=${g.syncFallbackEvents} · sync=${g.syncBlockingEvents}`;
}

function formatGroupLabel(group: BenchGroup): string {
  if (group === "sync") return "S · Sync 75%";
  if (group === "preemptive") return "P1 · Naive 60/75";
  return "P2 · Two-Stage";
}

function formatComparisonTable(sync: GroupSummary, p1: GroupSummary, p2: GroupSummary, k: number): string {
  return [
    `| Metric | Group S · Sync 75% | Group P1 · Naive 60/75 Prewarm | Group P2 · Two-Stage (L1 Mask + Smart L2) |`,
    `| --- | ---: | ---: | ---: |`,
    `| Compaction Triggered (Events) | ${sync.compactionTriggered}/${k} (${sync.totalCompactionEvents}) | ${p1.compactionTriggered}/${k} (${p1.totalCompactionEvents}) | ${p2.compactionTriggered}/${k} (${p2.totalCompactionEvents}) |`,
    `| Modes (\`mask/swap/fallback/sync\`) | ${formatModesBreakdown(sync)} | ${formatModesBreakdown(p1)} | ${formatModesBreakdown(p2)} |`,
    `| LLM Compactor Calls (\`llm\` / \`det\`) | ${sync.compactorCallsTotal} (${sync.llmIterativeHits} / ${sync.deterministicFallbackHits}) | ${p1.compactorCallsTotal} (${p1.llmIterativeHits} / ${p1.deterministicFallbackHits}) | ${p2.compactorCallsTotal} (${p2.llmIterativeHits} / ${p2.deterministicFallbackHits}) |`,
    `| 1st-Boundary Stall — Mean / Max | **${sync.firstStallMeanMs} ms** / ${sync.firstStallMaxMs} ms | **${p1.firstStallMeanMs} ms** / ${p1.firstStallMaxMs} ms (${formatPctDelta(sync.firstStallMeanMs, p1.firstStallMeanMs)}) | **${p2.firstStallMeanMs} ms** / ${p2.firstStallMaxMs} ms (${formatPctDelta(sync.firstStallMeanMs, p2.firstStallMeanMs)}) |`,
    `| Cumulative Stall — Mean / Max (P95) | **${sync.stallMeanMs} ms** / ${sync.stallMaxMs} ms (${sync.stallP95Ms} ms) | **${p1.stallMeanMs} ms** / ${p1.stallMaxMs} ms (${formatPctDelta(sync.stallMeanMs, p1.stallMeanMs)}) | **${p2.stallMeanMs} ms** / ${p2.stallMaxMs} ms (${formatPctDelta(sync.stallMeanMs, p2.stallMeanMs)}) |`,
    `| Total End-to-End Duration — Mean | ${sync.durationMeanMs} ms | ${p1.durationMeanMs} ms (${formatPctDelta(sync.durationMeanMs, p1.durationMeanMs)}) | ${p2.durationMeanMs} ms (${formatPctDelta(sync.durationMeanMs, p2.durationMeanMs)}) |`,
    `| Prefix Drift Count | ${sync.prefixDriftTotal} | ${p1.prefixDriftTotal} | ${p2.prefixDriftTotal} |`,
    `| Fact Recall (Code \`pass^${k}\` · Symptom) | ${sync.codePassAllK ? "PASS" : "FAIL"} (${sync.codePassCount}/${k} · ${sync.symptomCitedCount}/${k}) | ${p1.codePassAllK ? "PASS" : "FAIL"} (${p1.codePassCount}/${k} · ${p1.symptomCitedCount}/${k}) | ${p2.codePassAllK ? "PASS" : "FAIL"} (${p2.codePassCount}/${k} · ${p2.symptomCitedCount}/${k}) |`,
    `| Judge Recall / Grounding | ${sync.judgeRecallCount}/${k} · ${sync.judgeGroundingCount}/${k} | ${p1.judgeRecallCount}/${k} · ${p1.judgeGroundingCount}/${k} | ${p2.judgeRecallCount}/${k} · ${p2.judgeGroundingCount}/${k} |`,
    `| Total Tokens — Mean (Agent + Comp, Δ vs S) | ${sync.totalTokensMean} (${sync.agentTokensMean} + ${sync.compactorTokensMean}) | ${p1.totalTokensMean} (${p1.agentTokensMean} + ${p1.compactorTokensMean}, Δ ${formatSignedInt(p1.totalTokensMean - sync.totalTokensMean)} / ${formatPctDelta(sync.totalTokensMean, p1.totalTokensMean)}) | ${p2.totalTokensMean} (${p2.agentTokensMean} + ${p2.compactorTokensMean}, Δ ${formatSignedInt(p2.totalTokensMean - sync.totalTokensMean)} / ${formatPctDelta(sync.totalTokensMean, p2.totalTokensMean)}) |`,
    `| Agent KV-Cache Hit Rate | ${sync.agentCacheRatePct.toFixed(1)}% | ${p1.agentCacheRatePct.toFixed(1)}% | ${p2.agentCacheRatePct.toFixed(1)}% |`,
  ].join("\n");
}

async function main(): Promise<void> {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const argv = process.argv.slice(2);
  if (argv.includes("--help")) {
    console.log("Usage: npm run bench:compaction -- [--mock|--live] [--k N]");
    console.log("Controlled-variable 3-way benchmark: Group S (Sync 75%) vs Group P1 (Naive 60/75 Prewarm) vs Group P2 (Two-Stage: L1 Observation Masking + Smart L2 Prewarm).");
    return;
  }

  let mode: "mock" | "live" = "mock";
  let k = 3;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--live") mode = "live";
    else if (a === "--mock") mode = "mock";
    else if (a === "--k" && argv[i + 1]) k = Math.max(1, Number.parseInt(argv[++i]!, 10));
  }

  let agentProvider: LLMProvider | undefined;
  let compactorProvider: LLMProvider | undefined;
  let judgeProvider: LLMProvider | undefined;
  let agentModelLabel = "mock-replay";
  let compactorModelLabel = "mock-compactor";
  let judgeModelLabel = "mock-judge";

  if (mode === "live") {
    const baseUrl = process.env.LLM_BASE_URL?.trim() || "https://api.deepseek.com";
    const model = process.env.LLM_MODEL?.trim() || "deepseek-chat";
    const compactorModel = process.env.COMPACTOR_MODEL?.trim() || model;
    const apiKey = process.env.LLM_API_KEY?.trim();
    const agentTemp = parseOptionalTemp(process.env.LLM_TEMPERATURE);
    const agentApiFormat = process.env.LLM_API_FORMAT?.trim().toLowerCase() || "chat_completions";
    if (!apiKey && !baseUrl.includes("localhost") && !baseUrl.includes("127.0.0.1")) {
      throw new Error("Missing LLM_API_KEY in environment or .env for --live compaction benchmark (or use --mock).");
    }
    agentProvider = createProvider({ baseUrl, model, apiKey, temperature: agentTemp, apiFormat: agentApiFormat });
    compactorProvider = compactorModel === model
      ? agentProvider
      : createProvider({ baseUrl, model: compactorModel, apiKey, temperature: agentTemp, apiFormat: agentApiFormat });
    agentModelLabel = agentApiFormat === "responses" ? `${model} (responses)` : model;
    compactorModelLabel = compactorModel;

    const hasSeparateJudge = Boolean(process.env.JUDGE_BASE_URL?.trim() || process.env.JUDGE_MODEL?.trim() || process.env.JUDGE_API_KEY?.trim());
    const judgeBaseUrl = process.env.JUDGE_BASE_URL?.trim() || baseUrl;
    const judgeModel = process.env.JUDGE_MODEL?.trim() || model;
    const judgeApiKey = process.env.JUDGE_API_KEY?.trim() || (judgeBaseUrl === baseUrl ? apiKey : undefined);
    const judgeApiFormat = process.env.JUDGE_API_FORMAT?.trim().toLowerCase() || (hasSeparateJudge ? "chat_completions" : agentApiFormat);
    const judgeTemp = process.env.JUDGE_TEMPERATURE !== undefined
      ? parseOptionalTemp(process.env.JUDGE_TEMPERATURE)
      : hasSeparateJudge
        ? undefined
        : agentTemp;
    if (!judgeApiKey && !judgeBaseUrl.includes("localhost") && !judgeBaseUrl.includes("127.0.0.1")) {
      throw new Error("Missing JUDGE_API_KEY in environment or .env for independent JUDGE_BASE_URL.");
    }
    judgeProvider = !hasSeparateJudge && judgeTemp === agentTemp && judgeApiFormat === agentApiFormat
      ? agentProvider
      : createProvider({ baseUrl: judgeBaseUrl, model: judgeModel, apiKey: judgeApiKey, temperature: judgeTemp, apiFormat: judgeApiFormat });
    judgeModelLabel = judgeModel;
  }

  const revision = getGitRevision();
  console.log(`[bench:compaction] mode=${mode} | rev=${revision} | k=${k} | window=${BENCH_CONFIG.contextWindowTokens} | prewarm=${BENCH_CONFIG.prewarmRatio * 100}% | compact=${BENCH_CONFIG.compactRatio * 100}%`);
  console.log(`[bench:compaction] Agent=${agentModelLabel} | Compactor=${compactorModelLabel} | Judge=${judgeModelLabel}`);

  // 交替顺序执行 (S#1, P1#1, P2#1, S#2, P1#2, P2#2, ...) 消除跨时段网络延迟漂移偏差
  const records: BenchTrialRecord[] = [];
  for (let trial = 1; trial <= k; trial++) {
    for (const group of ["sync", "preemptive", "two_stage"] as const) {
      const rec = await runCompactionBenchTrial({
        group,
        trial,
        mode,
        agentProvider,
        compactorBaseProvider: compactorProvider,
        judgeProvider,
      });
      records.push(rec);
      const modeTag = rec.compactions.length
        ? rec.compactions.map((c) => `${c.compactionMode}/${c.summaryMode}`).join("+")
        : "none";
      const codeTag = rec.codeGrade.passed ? "PASS" : `FAIL(${rec.codeGrade.reasons.join(",")})`;
      const judgeTag = `${rec.judgeGrade.rubric.recall.score}/${rec.judgeGrade.rubric.grounding.score}`;
      console.log(
        `  [${group.padEnd(10)} #${trial}] mode=${modeTag} 1st=${rec.primaryStallMs}ms total=${rec.totalStallMs}ms e2e=${rec.durationMs}ms drift=${rec.prefixDriftCount} code=${codeTag} judge(R/G)=${judgeTag} tok=${rec.totalTokens}(agent=${rec.agentUsage.totalTokens}+comp=${rec.compactorUsage.totalTokens})`,
      );
    }
  }

  const syncSummary = summarizeGroup("sync", records.filter((r) => r.group === "sync"));
  const p1Summary = summarizeGroup("preemptive", records.filter((r) => r.group === "preemptive"));
  const p2Summary = summarizeGroup("two_stage", records.filter((r) => r.group === "two_stage"));
  const tableMd = formatComparisonTable(syncSummary, p1Summary, p2Summary, k);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const reportDir = path.join(REPO_ROOT, "evals/reports", `${stamp}-compaction-${mode}`);
  mkdirSync(reportDir, { recursive: true });
  const resultsPath = path.join(reportDir, "results.jsonl");
  const summaryPath = path.join(reportDir, "summary.md");
  writeFileSync(resultsPath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  const perTrialRows = records.map((r) => {
    const modes = r.compactions.length
      ? r.compactions.map((c) => c.compactionMode === "observation_masking"
        ? `\`observation_masking\` (masked ${c.maskedCount}, ${c.compactionStallMs}ms @ ${c.estimatedTokensBefore} tok)`
        : `\`${c.compactionMode}\` / \`${c.summaryMode}\` (${c.compactionStallMs}ms, drop ${c.droppedCount} @ ${c.estimatedTokensBefore} tok)`).join(" → ")
      : "none";
    return `| ${formatGroupLabel(r.group)} | #${r.trial} | ${modes} | ${r.primaryStallMs} ms | ${r.totalStallMs} ms | ${r.compactorCallDurationMs} ms | ${r.durationMs} ms | ${r.prefixDriftCount} | ${r.codeGrade.passed ? "PASS" : "FAIL"} | ${r.judgeGrade.rubric.recall.score}/${r.judgeGrade.rubric.grounding.score} | ${r.totalTokens} (${r.agentUsage.totalTokens}+${r.compactorUsage.totalTokens}) | ${r.reReadEarlyFilesPostCompaction ? "yes" : "no"} |`;
  });

  const failures = records.filter((r) => !r.codeGrade.passed || !r.judgeGrade.passed);
  const failureLines = failures.length
    ? failures.map((r) => `- **${r.group} #${r.trial}**: Code=[${r.codeGrade.reasons.join("; ") || "ok"}] | Judge=[recall=${r.judgeGrade.rubric.recall.score} (${r.judgeGrade.rubric.recall.reason}); grounding=${r.judgeGrade.rubric.grounding.score} (${r.judgeGrade.rubric.grounding.reason})]`)
    : ["- None — all trials passed deterministic fact-retention and Judge recall/grounding checks."];

  const formatTraceCompact = (traces: TurnRatioTrace[]): string =>
    traces.map((t) => {
      const tag = t.phase === "post_tool" ? `T${t.turn}p` : `T${t.turn}`;
      const pct = `${(t.ratio * 100).toFixed(1)}%`;
      const detail = t.action === "noop"
        ? (t.skipReason && t.skipReason !== "below_prewarm_ratio" ? `(${t.skipReason})` : "")
        : t.action === "l1_masked" || t.action === "l1_masked_and_prewarmed"
          ? `(${t.action}->${t.postMaskRatio !== undefined ? `${(t.postMaskRatio * 100).toFixed(1)}%` : "?"})`
          : t.action === "l2_prewarm_skipped"
            ? `(skip:${t.skipReason ?? "?"})`
            : `(${t.action})`;
      return `${tag}:${pct}${detail}`;
    }).join(" → ");

  const traceRows = records.map((r) => `| ${formatGroupLabel(r.group)} | #${r.trial} | \`${formatTraceCompact(r.turnTraces)}\` |`);

  const summaryMd = [
    `# 3-Way Compaction Benchmark Summary (${mode.toUpperCase()} · k=${k})`,
    ``,
    `- **Code Revision**: \`${revision}\``,
    `- **Timestamp**: \`${stamp}\``,
    `- **Models**: Agent=\`${agentModelLabel}\` | Compactor=\`${compactorModelLabel}\` | Judge=\`${judgeModelLabel}\``,
    `- **Shared Parameters**: \`contextWindowTokens=${BENCH_CONFIG.contextWindowTokens}\`, \`prewarmRatio=${BENCH_CONFIG.prewarmRatio}\`, \`compactRatio=${BENCH_CONFIG.compactRatio}\`, \`keepRecentMessages=${BENCH_CONFIG.keepRecentMessages}\``,
    `- **P2 Two-Stage Params**: \`observationMasking={triggerRatio:${BENCH_CONFIG.p2ObservationMasking.triggerRatio}, keepRecentToolResults:${BENCH_CONFIG.p2ObservationMasking.keepRecentToolResults}, minCharsToMask:${BENCH_CONFIG.p2ObservationMasking.minCharsToMask}}\`, \`minDroppableRatio=${BENCH_CONFIG.p2MinDroppableRatio}\`, \`prewarmOnToolTurnOnly=${BENCH_CONFIG.p2PrewarmOnToolTurnOnly}\`, \`fallbackPolicy="${BENCH_CONFIG.p2FallbackPolicy}"\``,
    `- **Raw Results**: \`${path.relative(REPO_ROOT, resultsPath)}\``,
    ``,
    `## Sync 75% (S) vs. Naive 60/75 Prewarm (P1) vs. Two-Stage L1 Mask + Smart L2 (P2)`,
    tableMd,
    ``,
    `## Per-Trial Breakdown`,
    `| Group | Trial | Compaction Events | 1st Stall | Cumulative Stall | Compactor Call | E2E Duration | Drift | Code | Judge (R/G) | Total Tokens (Agent+Comp) | Post-Compact Re-Read |`,
    `| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | --- |`,
    ...perTrialRows,
    ``,
    `## Per-Turn Utilization & Prewarm Trigger/Skip Traces`,
    `| Group | Trial | Per-Turn Token Ratio & Action Trace |`,
    `| --- | ---: | --- |`,
    ...traceRows,
    ``,
    `## Failure & Anomaly Notes`,
    ...failureLines,
    ``,
  ].join("\n");

  writeFileSync(summaryPath, summaryMd, "utf8");
  console.log(`\n${tableMd}\n`);
  console.log(`[bench:compaction] Report written to ${path.relative(REPO_ROOT, summaryPath)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[BENCH ERROR] ${(err as Error).message}`);
    process.exit(1);
  });
}
