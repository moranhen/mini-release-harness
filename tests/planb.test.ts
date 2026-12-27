import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { z } from "zod";
import { createArbiter, GroundingEvidence } from "../src/arbiter.js";
import { createLlmIterativeCompactor, estimateTokens, maskStaleToolResults, PreemptiveCompaction, transformContextAsync } from "../src/context.js";
import { agentLoop } from "../src/loop.js";
import { makeUsage, MockReplayProvider, OpenAICompatibleProvider, OpenAIResponsesProvider } from "../src/provider.js";
import { estimateSessionCostUsd, SessionStore } from "../src/session.js";
import type { AgentMessage, CompactionTraceEvent, LLMProvider, ProviderResponse, SessionEvent, ToolDef } from "../src/types.js";
import { extractStage1OffloadPointer, gradeCompactionCode } from "../evals/bench-compaction.js";

const root = mkdtempSync(path.join(tmpdir(), "planb-"));
after(() => rmSync(root, { recursive: true, force: true }));

function answer(content: string): ProviderResponse {
  return { message: { role: "assistant", content }, usage: makeUsage() };
}

function call(name = "read_file"): ProviderResponse {
  return {
    message: { role: "assistant", content: null, tool_calls: [
      { id: "read", name, arguments: JSON.stringify({ path: "src/test.ts", startLine: 2, endLine: 3 }) },
    ] },
    usage: makeUsage({ cachedTokens: 50 }),
  };
}

const read: ToolDef = {
  name: "read_file", description: "Read code", parameters: z.object({ path: z.string() }),
  execute: () => "[src/test.ts L2-L3]\nL2: const value = 7;\nL3: return value;",
};
const common = { staticSystemPrompt: "", tools: [read] };
const options = { contextWindowTokens: 1000, keepRecentMessages: 1 };
const pointer = ".tmp/tool-outputs/test.log";

// 2100 ASCII bytes produce exactly 600 estimated tokens. Keep one user message in the live tail.
function history(): AgentMessage[] {
  return [
    { role: "user", content: ("NEVER publish " + pointer + " ").padEnd(2090, "x") },
    { role: "assistant", content: "done" },
    { role: "user", content: "latest" },
  ];
}

describe("Pre-emptive compaction", () => {
  it("prewarms at exactly 60% without mutation and swaps the ready prefix at exactly 75%", async () => {
    const scheduler = new PreemptiveCompaction({});
    const messages = history();
    const original = structuredClone(messages);
    let calls = 0;
    const config = { ...options, compactor: () => { calls++; return "ready"; } };
    assert.equal(estimateTokens(messages), 600);
    assert.equal((await scheduler.beforeCall(messages, config)).messages, messages);
    await nextTick();
    assert.deepEqual(messages, original);
    messages.push({ role: "user", content: "new".padEnd(520, "!") });
    assert.equal((await scheduler.beforeCall(messages, config)).compacted, false);
    messages.push({ role: "assistant", content: "extra" });
    assert.equal(estimateTokens(messages), 750);
    const result = await scheduler.beforeCall(messages, config);
    assert.equal(calls, 1);
    assert.equal(result.mode, "preemptive-swap");
    assert.equal(result.droppedCount, 2);
    assert.ok(result.summary.indexOf(pointer) >= 0 && result.summary.indexOf(pointer) < result.summary.indexOf("</compacted_context>"));
    assert.deepEqual(result.messages.map(m => m.role), ["user", "assistant"]);
    assert.match(result.messages[0]!.content!, /ready[\s\S]*latest\n\nnew!/);
    assert.equal(result.messages[1]!.content, "extra");
  });

  it("continues the Probe before prewarm resolves, reuses the pending call, and persists the live tool tail", async () => {
    const session = new SessionStore("swap", root);
    for (const message of history()) session.append({ type: "message", message });
    let calls = 0, resolve!: (summary: string) => void;
    const pending = new Promise<string>(done => { resolve = done; });
    const provider = new MockReplayProvider([call(), answer("done")]);
    const run = agentLoop({
      ...common, ...options, session, provider, tools: [{ ...read, execute: () => "z".repeat(800) }],
      preemptiveCompaction: { enabled: true },
      compactor: ({ droppedMessages }) => {
        calls++;
        droppedMessages[0]!.content = "snapshot only";
        return pending;
      },
    });
    await nextTick();
    assert.equal(calls, 1);
    assert.equal(provider.calls.length, 1);
    assert.deepEqual(provider.calls[0]!.messages, history());
    assert.equal(session.getMetrics().compactionCount, 0);
    resolve("summary");
    const result = await run;
    assert.equal(calls, 1);
    assert.equal(session.getMetrics().prefixDriftCount, 0);
    assert.equal(new Set(session.getEvents().filter(e => e.type === "usage").map(e => e.prefixHash)).size, 1);
    const checkpoint = session.getEvents().find(e => e.type === "compaction")!;
    assert.equal(checkpoint.mode, "preemptive-swap");
    assert.ok(checkpoint.waitMs! >= 0);
    assert.equal(checkpoint.messages[1]!.tool_calls![0]!.id, checkpoint.messages[2]!.tool_call_id);
    assert.equal(checkpoint.messages[2]!.content, "z".repeat(800));
    assert.deepEqual(session.loadMessages(), JSON.parse(JSON.stringify(result.messages)));
  });

  it("moves the split before a multi-result tool group even if keepRecentMessages is one", async () => {
    const scheduler = new PreemptiveCompaction({});
    const messages: AgentMessage[] = [
      { role: "user", content: "x".repeat(2050) },
      { ...call().message, tool_calls: ["one", "two"].map(id => ({ id, name: "read_file", arguments: "{}" })) },
      { role: "tool", tool_call_id: "one", content: "result" },
      { role: "tool", tool_call_id: "two", content: "result" },
    ];
    await scheduler.beforeCall(messages, options);
    messages.push({ role: "assistant", content: "y".repeat(600) });
    const result = await scheduler.beforeCall(messages, options);
    assert.equal(result.mode, "preemptive-swap");
    assert.equal(result.droppedCount, 1);
    assert.deepEqual(result.messages.slice(1), messages.slice(1));
  });

  it("falls back deterministically after a rejected prewarm without a second network request", async () => {
    const scheduler = new PreemptiveCompaction({});
    let calls = 0;
    const config = { ...options, compactor: async () => { calls++; throw new Error("offline"); } };
    const messages = history();
    await scheduler.beforeCall(messages, config);
    await nextTick();
    messages.push({ role: "assistant", content: "y".repeat(600) });
    const result = await scheduler.beforeCall(messages, config);
    assert.equal(result.mode, "standard");
    assert.equal(calls, 1);
    assert.match(result.summary, /deterministic-fallback[\s\S]*## Constraints[\s\S]*NEVER publish/);
    assert.ok(result.summary.includes(pointer));
  });

  it("invalidates an edited prefix and aborts its draft before foreground replacement", async () => {
    const scheduler = new PreemptiveCompaction({});
    let old!: AbortSignal;
    const messages = history();
    await scheduler.beforeCall(messages, { ...options, compactor: ({ signal }) => {
      old = signal!;
      return new Promise(() => {});
    } });
    messages[0]!.content = "updated ".repeat(400);
    const result = await scheduler.beforeCall(messages, { ...options, compactor: () => "replacement" });
    assert.ok(old.aborted);
    assert.equal(result.mode, "standard");
    assert.match(result.summary, /replacement/);
  });

  it("propagates parent cancellation while waiting even when the provider ignores abort", async () => {
    const controller = new AbortController();
    let child!: AbortSignal;
    const provider = new MockReplayProvider([call()]);
    const run = agentLoop({
      ...common, ...options, messages: history(), signal: controller.signal, provider,
      tools: [{ ...read, execute: () => "z".repeat(800) }], preemptiveCompaction: { enabled: true },
      compactor: createLlmIterativeCompactor({ complete: ({ signal }) => {
        child = signal!;
        return new Promise(() => {});
      } }, { timeoutMs: 60_000 }),
    });
    await nextTick();
    controller.abort();
    assert.equal((await run).stopReason, "aborted");
    assert.ok(child.aborted);
    assert.equal(provider.calls.length, 1);
    assert.equal(getEventListeners(child, "abort").length, 0);
  });

  it("cleans up on normal and exceptional exits and observes late rejections", async () => {
    for (const failure of [false, true]) {
      let child!: AbortSignal, reject!: (err: Error) => void;
      const run = agentLoop({
        ...common, ...options, messages: history(), preemptiveCompaction: { enabled: true },
        provider: new MockReplayProvider([failure ? new Error("probe error") : answer("finished")]),
        compactor: ({ signal }) => {
          child = signal!;
          return new Promise((_, fail) => { reject = fail; });
        },
      });
      if (failure) await assert.rejects(run, /probe error/);
      else assert.equal((await run).finalText, "finished");
      assert.ok(child.aborted);
      reject(new Error("late rejection"));
      await nextTick();
      assert.equal(getEventListeners(child, "abort").length, 0);
    }
  });

  it("supports custom ratios and leaves disabled behavior unchanged at 75%", async () => {
    assert.throws(() => new PreemptiveCompaction({ prewarmRatio: 0.8 }), /prewarmRatio/);
    const messages = history();
    let count = 0;
    const compactor = () => { count++; return "custom"; };
    const scheduler = new PreemptiveCompaction({ prewarmRatio: 0.5, compactRatio: 0.6 });
    assert.equal((await scheduler.beforeCall(messages, { ...options, compactor })).mode, "standard");
    messages.push({ role: "assistant", content: "y".repeat(525) });
    await agentLoop({ ...common, ...options, messages, provider: new MockReplayProvider([answer("done")]),
      preemptiveCompaction: { enabled: false }, compactor });
    assert.equal(count, 1);
  });

  it("records accurate compactionStallMs and compactionMode across sync blocking, preemptive swap, and sync fallback", async () => {
    const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const slowCompactor = async () => { await delay(65); return "compacted-summary"; };

    // 1. Sync blocking path records full compactor wait
    const syncMessages = [...history(), { role: "assistant" as const, content: "y".repeat(600) }];
    const syncSession = new SessionStore("stall-sync", root);
    for (const m of syncMessages) syncSession.append({ type: "message", message: m });
    await agentLoop({
      ...common, ...options, session: syncSession, provider: new MockReplayProvider([answer("done")]),
      preemptiveCompaction: { enabled: false }, compactor: slowCompactor,
    });
    const syncEv = syncSession.getEvents().find((e) => e.type === "compaction");
    assert.ok(syncEv && syncEv.type === "compaction");
    assert.equal(syncEv.compactionMode, "sync_blocking");
    assert.equal(syncEv.mode, "standard");
    assert.equal(syncEv.prewarmTriggered, false);
    assert.ok((syncEv.compactionStallMs ?? 0) >= 50, `Expected sync stall >= 50ms, got ${syncEv.compactionStallMs}`);
    assert.equal(syncEv.waitMs, Math.round(syncEv.compactionStallMs!));

    // Direct transformContextAsync also reports sync_blocking telemetry
    const directSync = await transformContextAsync(syncMessages, { ...options, compactor: slowCompactor });
    assert.equal(directSync.compactionMode, "sync_blocking");
    assert.equal(directSync.prewarmTriggered, false);
    assert.ok((directSync.compactionStallMs ?? 0) >= 50);

    // 2. Pre-emptive ready draft records near-0ms critical-path stall at 75%
    const preSession = new SessionStore("stall-preemptive", root);
    for (const m of history()) preSession.append({ type: "message", message: m });
    const preProvider = new MockReplayProvider([
      async () => { await delay(95); return call(); },
      answer("done"),
    ]);
    await agentLoop({
      ...common, ...options, session: preSession, provider: preProvider,
      tools: [{ ...read, execute: () => "z".repeat(800) }],
      preemptiveCompaction: { enabled: true }, compactor: slowCompactor,
    });
    const preEv = preSession.getEvents().find((e) => e.type === "compaction");
    assert.ok(preEv && preEv.type === "compaction");
    assert.equal(preEv.compactionMode, "preemptive_swap");
    assert.equal(preEv.mode, "preemptive-swap");
    assert.equal(preEv.prewarmTriggered, true);
    assert.ok((preEv.compactionStallMs ?? 999) < 25, `Expected preemptive ready swap stall < 25ms, got ${preEv.compactionStallMs}`);
    assert.ok(preEv.compactionStallMs! < syncEv.compactionStallMs! / 2);

    // 3. Jump straight over 60% -> >=75% records sync_fallback with prewarmTriggered=false
    const jumpScheduler = new PreemptiveCompaction({});
    const jumpRes = await jumpScheduler.beforeCall(syncMessages, { ...options, compactor: slowCompactor });
    assert.equal(jumpRes.compactionMode, "sync_fallback");
    assert.equal(jumpRes.mode, "standard");
    assert.equal(jumpRes.prewarmTriggered, false);
    assert.ok((jumpRes.compactionStallMs ?? 0) >= 50);
  });

  it("runs offline bench:compaction --mock --k 2 cleanly across S, P1, and P2 with zero drift and 100% fact retention", () => {
    const cwd = mkdtempSync(path.join(root, "bench-cli-"));
    cpSync("skills", path.join(cwd, "skills"), { recursive: true });
    const output = execFileSync(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), path.resolve("evals/bench-compaction.ts"), "--mock", "--k", "2"],
      { cwd, encoding: "utf8" },
    );
    const reportRel = output.match(/Report written to (.*summary\.md)/)?.[1];
    assert.ok(reportRel, `Expected report path in output:\n${output}`);
    const reportDir = path.dirname(path.join(cwd, reportRel));
    const records = readFileSync(path.join(reportDir, "results.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(records.length, 6);
    const syncRecs = records.filter((r) => r.group === "sync");
    const preRecs = records.filter((r) => r.group === "preemptive");
    const p2Recs = records.filter((r) => r.group === "two_stage");
    assert.equal(syncRecs.length, 2);
    assert.equal(preRecs.length, 2);
    assert.equal(p2Recs.length, 2);
    for (const r of records) {
      assert.equal(r.compacted, true);
      assert.equal(r.prefixDriftCount, 0);
      assert.equal(r.codeGrade.passed, true);
      assert.equal(r.judgeGrade.passed, true);
      assert.ok(Array.isArray(r.turnTraces) && r.turnTraces.length >= 6, "Expected per-turn utilization traces");
      assert.ok(Array.isArray(r.expectedOffloadPointers) && r.expectedOffloadPointers.length >= 1);
      assert.ok(r.finalText.includes(r.expectedOffloadPointers[0]), "Final text must cite the exact trial-specific offload pointer");
    }
    // Strict negative check: generic/fabricated .tmp/ pointer must fail gradeCompactionCode
    const badPointerGrade = gradeCompactionCode(
      "REL-501 at src/payment.ts:42 with IdempotencyLockRaceException and .tmp/tool-outputs/fake-pointer.log => NO-GO",
      "completed",
      0,
      1,
      [".tmp/tool-outputs/real-trial-pointer.log"],
      true,
    );
    assert.equal(badPointerGrade.passed, false);
    assert.equal(badPointerGrade.checks.offloadPointerCited, false);
    assert.ok(syncRecs.every((r) => r.llmIterativeCompactionHit && !r.prewarmSwapHit));
    assert.ok(preRecs.every((r) => r.llmIterativeCompactionHit && r.prewarmSwapHit));
    assert.ok(p2Recs.every((r) => r.observationMaskingHit));
    const syncMeanStall = syncRecs.reduce((s, r) => s + r.totalStallMs, 0) / syncRecs.length;
    const preMeanStall = preRecs.reduce((s, r) => s + r.totalStallMs, 0) / preRecs.length;
    const p2MeanStall = p2Recs.reduce((s, r) => s + r.totalStallMs, 0) / p2Recs.length;
    const syncMeanTok = syncRecs.reduce((s, r) => s + r.totalTokens, 0) / syncRecs.length;
    const p2MeanTok = p2Recs.reduce((s, r) => s + r.totalTokens, 0) / p2Recs.length;
    assert.ok(syncMeanStall >= 120, `Expected sync mean stall >= 120ms, got ${syncMeanStall}`);
    assert.ok(preMeanStall < 25, `Expected P1 mean stall < 25ms, got ${preMeanStall}`);
    assert.ok(p2MeanStall < 25, `Expected P2 mean stall < 25ms, got ${p2MeanStall}`);
    assert.ok(preMeanStall * 5 < syncMeanStall, `Expected P1 stall << S stall (${preMeanStall} vs ${syncMeanStall})`);
    assert.ok(p2MeanTok < syncMeanTok, `Expected P2 mean tokens (${p2MeanTok}) < S mean tokens (${syncMeanTok})`);
  });

  it("L1 maskStaleToolResults preserves tool_call_id pairing, guards invariants, keeps offload pointers, never mutates input, and replays through SessionStore", async () => {
    const offloadLog = ".tmp/tool-outputs/staging-42.log";
    const messages: AgentMessage[] = [
      { role: "user", content: "Inspect staging logs and payment lock." },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "tc_offload", name: "read_file", arguments: '{"path":"logs/deploy-staging.log"}' },
          { id: "tc_code", name: "read_file", arguments: '{"path":"src/payment.ts"}' },
          { id: "tc_synth", name: "read_file", arguments: '{"path":"src/skipped.ts"}' },
          { id: "tc_hitl", name: "publish_release_draft", arguments: '{"version":"v3.4.0"}' },
          { id: "tc_short", name: "grep_files", arguments: '{"pattern":"REL-501"}' },
          { id: "tc_already", name: "read_file", arguments: '{"path":"old.ts"}' },
          { id: "tc_recent_1", name: "read_file", arguments: '{"path":"src/metrics.ts"}' },
          { id: "tc_recent_2", name: "read_file", arguments: '{"path":"docs/release-checklist.md"}' },
        ],
      },
      {
        role: "tool",
        tool_call_id: "tc_offload",
        name: "read_file",
        content: `${"staging line ".repeat(60)}\n[Output truncated: 9000 bytes. Full output offloaded to ${offloadLog}. Use read_file with line range to inspect.]`,
      },
      {
        role: "tool",
        tool_call_id: "tc_code",
        name: "read_file",
        content: `[src/payment.ts L1-L64]\nL1: export class PaymentService {}\n${"body-line ".repeat(70)}`,
      },
      {
        role: "tool",
        tool_call_id: "tc_synth",
        name: "read_file",
        synthetic: true,
        content: "Skipped due to user steering ".repeat(30),
      },
      {
        role: "tool",
        tool_call_id: "tc_hitl",
        name: "publish_release_draft",
        content: `Tool "publish_release_draft" blocked by PreToolHook: Operator denied release ${"detail ".repeat(70)}`,
      },
      {
        role: "tool",
        tool_call_id: "tc_short",
        name: "grep_files",
        content: "src/payment.ts:42: REL-501",
      },
      {
        role: "tool",
        tool_call_id: "tc_already",
        name: "read_file",
        content: `[masked tool_result: read_file (900 chars cleared to preserve context budget; preview: "${"p".repeat(420)}"; re-read if needed)]`,
      },
      {
        role: "tool",
        tool_call_id: "tc_recent_1",
        name: "read_file",
        content: `recent-1 ${"metrics ".repeat(80)}`,
      },
      {
        role: "tool",
        tool_call_id: "tc_recent_2",
        name: "read_file",
        content: `recent-2 ${"checklist ".repeat(80)}`,
      },
    ];
    const snapshot = structuredClone(messages);

    // Below triggerRatio -> untouched
    const skipped = maskStaleToolResults(messages, { contextWindowTokens: 50_000, triggerRatio: 0.60 });
    assert.equal(skipped.masked, false);
    assert.equal(skipped.messages, messages);

    // Above triggerRatio -> masks only tc_offload and tc_code
    const masked = maskStaleToolResults(messages, {
      contextWindowTokens: 1200,
      triggerRatio: 0.60,
      keepRecentToolResults: 2,
      minCharsToMask: 400,
    });
    assert.deepEqual(messages, snapshot, "Input messages array must never be mutated in place");
    assert.equal(masked.masked, true);
    assert.equal(masked.maskedCount, 2);
    assert.deepEqual(masked.maskedToolCallIds, ["tc_offload", "tc_code"]);
    assert.ok(masked.estimatedTokensAfter < masked.estimatedTokensBefore);
    assert.equal(masked.messages.length, messages.length, "Must never delete tool messages");

    // Verify tool_call_id and name pairing preserved for every tool message
    for (let i = 2; i < messages.length; i++) {
      assert.equal(masked.messages[i]!.role, "tool");
      assert.equal(masked.messages[i]!.tool_call_id, messages[i]!.tool_call_id);
      assert.equal(masked.messages[i]!.name, messages[i]!.name);
    }

    // Offload pointer format
    const mOffload = masked.messages[2]!.content!;
    assert.match(mOffload, /^\[masked tool_result: read_file \(\d+ chars cleared; full output offloaded at \.tmp\/tool-outputs\/staging-42\.log; use read_file if needed\)\]$/);
    // Preview format (<= 120 chars, single-line)
    const mCode = masked.messages[3]!.content!;
    assert.match(mCode, /^\[masked tool_result: read_file \(\d+ chars cleared to preserve context budget; preview: "[^"\n]{1,120}"; re-read if needed\)\]$/);
    // Protected messages untouched verbatim
    assert.equal(masked.messages[4]!.content, messages[4]!.content, "synthetic tool result must never be masked");
    assert.equal(masked.messages[5]!.content, messages[5]!.content, "HITL denial must never be masked");
    assert.equal(masked.messages[6]!.content, messages[6]!.content, "short output (< minCharsToMask) must never be masked");
    assert.equal(masked.messages[7]!.content, messages[7]!.content, "already-masked output must never be re-masked");
    assert.equal(masked.messages[8]!.content, messages[8]!.content, "recent tool result #1 must stay verbatim");
    assert.equal(masked.messages[9]!.content, messages[9]!.content, "recent tool result #2 must stay verbatim");

    // Round-trip through agentLoop + SessionStore.loadMessages() losslessly (post-mask drops < 60% -> 0 L2 calls)
    const session = new SessionStore("mask-replay", root);
    for (const m of messages) session.append({ type: "message", message: m });
    let compactorCalls = 0;
    const provider = new MockReplayProvider([answer("verified after masking")]);
    const loopRes = await agentLoop({
      ...common,
      session,
      provider,
      contextWindowTokens: 2200,
      keepRecentMessages: 2,
      compactor: () => { compactorCalls++; return "should-not-run"; },
      preemptiveCompaction: {
        enabled: true,
        prewarmRatio: 0.60,
        compactRatio: 0.75,
        observationMasking: { enabled: true, triggerRatio: 0.60, keepRecentToolResults: 2, minCharsToMask: 400 },
      },
    });
    assert.equal(compactorCalls, 0, "L1 masking should avoid L2 LLM compaction & prewarm when post-mask ratio < 60%");
    const compEv = session.getEvents().find((e) => e.type === "compaction");
    assert.ok(compEv && compEv.type === "compaction");
    assert.equal(compEv.compactionMode, "observation_masking");
    assert.equal(compEv.maskedCount, 2);
    assert.deepEqual(compEv.maskedToolCallIds, ["tc_offload", "tc_code"]);
    assert.equal(compEv.prewarmTriggered, false);
    assert.equal(compEv.droppedCount, 0);
    // SessionStore.loadMessages() must reconstruct the exact masked history + final reply
    assert.deepEqual(session.loadMessages(), JSON.parse(JSON.stringify(loopRes.messages)));
    assert.ok(session.loadMessages()[2]!.content!.includes(offloadLog));

    // When post-masking ratio remains in [60%, 75%) and blind prewarm is allowed, L2 prewarm arms on masked messages
    let prewarmAfterMaskCalls = 0;
    const postMaskScheduler = new PreemptiveCompaction({
      prewarmRatio: 0.60,
      compactRatio: 0.75,
      observationMasking: { enabled: true, triggerRatio: 0.60, keepRecentToolResults: 2, minCharsToMask: 400 },
    });
    const postMaskWindow = Math.ceil(masked.estimatedTokensAfter / 0.65);
    const postMaskRes = await postMaskScheduler.beforeCall(messages, {
      contextWindowTokens: postMaskWindow,
      keepRecentMessages: 2,
      compactor: () => { prewarmAfterMaskCalls++; return "post-mask-prewarm"; },
    });
    assert.equal(postMaskRes.compactionMode, "observation_masking");
    assert.equal(prewarmAfterMaskCalls, 1, "Post-masking ratio still in [60%, 75%) should arm L2 prewarm");
    postMaskScheduler.dispose();
  });

  it("L2 minDroppableRatio skips premature shallow prewarm and fires once droppable ratio is sufficient", async () => {
    const scheduler = new PreemptiveCompaction({ prewarmRatio: 0.60, compactRatio: 0.75, minDroppableRatio: 0.30 });
    let calls = 0;
    const cfg = { contextWindowTokens: 1000, keepRecentMessages: 2, compactor: () => { calls++; return "ready"; } };

    // Shallow prefix (~15% of tokens) + large kept tail (~48%) -> total 63% >= 60%, but droppable < 30%
    const shallow: AgentMessage[] = [
      { role: "user", content: "x".repeat(520) },
      { role: "assistant", content: "y".repeat(900) },
      { role: "user", content: "z".repeat(800) },
    ];
    assert.ok(estimateTokens(shallow) >= 600 && estimateTokens(shallow) < 750);
    await scheduler.beforeCall(shallow, cfg);
    assert.equal(calls, 0, "Must skip prewarm when droppable prefix ratio < minDroppableRatio");

    // Push more turns so droppable prefix grows >= 30% while total stays in [60%, 75%)
    const deep: AgentMessage[] = [
      { role: "user", content: "a".repeat(1200) },
      { role: "assistant", content: "b".repeat(400) },
      { role: "user", content: "c".repeat(300) },
      { role: "assistant", content: "d".repeat(300) },
    ];
    assert.ok(estimateTokens(deep) >= 600 && estimateTokens(deep) < 750);
    await scheduler.beforeCall(deep, cfg);
    assert.equal(calls, 1, "Must fire prewarm once droppable prefix ratio >= minDroppableRatio");
    scheduler.dispose();
  });

  it("L2 prewarmOnToolTurnOnly eliminates 60%-74% terminal-turn speculative waste and arms cleanly on tool-call turns", async () => {
    // 1. Terminal prose turn at 60%-74% -> zero speculative compactor calls!
    let terminalCalls = 0;
    const termRes = await agentLoop({
      ...common,
      ...options,
      messages: history(), // exactly 600 / 1000 = 60%
      provider: new MockReplayProvider([answer("done without tools")]),
      preemptiveCompaction: { enabled: true, prewarmOnToolTurnOnly: true },
      compactor: () => { terminalCalls++; return "wasted"; },
    });
    assert.equal(termRes.finalText, "done without tools");
    assert.equal(terminalCalls, 0, "prewarmOnToolTurnOnly must NOT fire speculative prewarm on terminal no-tool turn");

    // 2. Tool-call turn in 60%-74% -> arms prewarm via maybePrewarm() after tool results and swaps at >=75%!
    let toolTurnCalls = 0;
    const session = new SessionStore("tool-turn-prewarm", root);
    for (const m of history()) session.append({ type: "message", message: m });
    // Start at 58% (< 60%), Turn 1 calls tool (+400 chars -> ~65% -> maybePrewarm arms!), Turn 2 calls tool (+600 chars -> >=75% -> swaps!)
    const baseMsgs: AgentMessage[] = [
      { role: "user", content: ("NEVER publish " + pointer + " ").padEnd(1800, "x") },
      { role: "assistant", content: "ack" },
      { role: "user", content: "inspect" },
    ];
    const toolSession = new SessionStore("tool-turn-prewarm-2", root);
    for (const m of baseMsgs) toolSession.append({ type: "message", message: m });
    let toolIdx = 0;
    const toolRes = await agentLoop({
      ...common,
      contextWindowTokens: 1000,
      keepRecentMessages: 2,
      session: toolSession,
      provider: new MockReplayProvider([call(), call(), answer("final")]),
      tools: [{ ...read, execute: () => (toolIdx++ === 0 ? "m".repeat(520) : "n".repeat(700)) }],
      preemptiveCompaction: { enabled: true, prewarmRatio: 0.60, compactRatio: 0.75, prewarmOnToolTurnOnly: true },
      compactor: () => { toolTurnCalls++; return "prewarmed-after-tool"; },
    });
    assert.equal(toolRes.finalText, "final");
    assert.equal(toolTurnCalls, 1, "maybePrewarm must fire exactly once after tool turn in [60%, 75%)");
    const compEv = toolSession.getEvents().find((e) => e.type === "compaction");
    assert.ok(compEv && compEv.type === "compaction");
    assert.equal(compEv.compactionMode, "preemptive_swap");
    assert.equal(compEv.prewarmTriggered, true);
  });

  it("L2 fallbackPolicy supports deterministic (default) vs sync_llm on M2 overshoot and degrades safely if sync_llm throws", async () => {
    // 1. Default deterministic fallback: 1 compactor call total, deterministic-fallback summary
    const detScheduler = new PreemptiveCompaction({ fallbackPolicy: "deterministic" });
    let detCalls = 0;
    const detMsgs = history();
    const detCfg = { ...options, compactor: () => { detCalls++; return "early-draft"; } };
    await detScheduler.beforeCall(detMsgs, detCfg);
    detMsgs.push({ role: "assistant", content: "a".repeat(3500) }, { role: "user", content: "final question" });
    const detRes = await detScheduler.beforeCall(detMsgs, detCfg);
    assert.equal(detCalls, 1);
    assert.equal(detRes.compactionMode, "sync_fallback");
    assert.match(detRes.summary, /deterministic-fallback/);

    // 2. sync_llm fallback: re-runs compactor synchronously on fresh safeSplit for higher fidelity
    const llmScheduler = new PreemptiveCompaction({ fallbackPolicy: "sync_llm" });
    let llmCalls = 0;
    const llmMsgs = history();
    const llmCfg = {
      ...options,
      compactor: () => {
        llmCalls++;
        return llmCalls === 1 ? "early-draft" : "fresh-sync-llm-summary";
      },
    };
    await llmScheduler.beforeCall(llmMsgs, llmCfg);
    llmMsgs.push({ role: "assistant", content: "a".repeat(3500) }, { role: "user", content: "final question" });
    const llmRes = await llmScheduler.beforeCall(llmMsgs, llmCfg);
    assert.equal(llmCalls, 2);
    assert.equal(llmRes.compactionMode, "sync_fallback");
    assert.match(llmRes.summary, /fresh-sync-llm-summary/);
    assert.ok(llmRes.summary.includes(pointer));

    // 3. sync_llm retry throws -> still degrades gracefully to deterministicSixElementSummarize
    const throwScheduler = new PreemptiveCompaction({ fallbackPolicy: "sync_llm" });
    let throwCalls = 0;
    const throwMsgs = history();
    const throwCfg = {
      ...options,
      compactor: async () => {
        throwCalls++;
        if (throwCalls === 1) return "early-draft";
        throw new Error("compactor 503 during sync_llm fallback");
      },
    };
    await throwScheduler.beforeCall(throwMsgs, throwCfg);
    throwMsgs.push({ role: "assistant", content: "a".repeat(3500) }, { role: "user", content: "final question" });
    const throwRes = await throwScheduler.beforeCall(throwMsgs, throwCfg);
    assert.equal(throwCalls, 2);
    assert.equal(throwRes.compactionMode, "sync_fallback");
    assert.match(throwRes.summary, /deterministic-fallback/);
    assert.ok(throwRes.summary.includes(pointer));
  });

  it("L1->L2 two-stage orchestration disposes invalidated drafts, falls through to L2 when still >= 75%, and works in standalone transformContextAsync", async () => {
    // 1. Standalone transformContextAsync with L1 observationMasking bringing usage < 75% (0 LLM compactor calls)
    let standaloneCalls = 0;
    const toolMsgs: AgentMessage[] = [
      { role: "user", content: "Audit logs" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "t1", name: "read_file", arguments: '{"path":"logs/a.log"}' },
          { id: "t2", name: "read_file", arguments: '{"path":"src/b.ts"}' },
        ],
      },
      { role: "tool", tool_call_id: "t1", name: "read_file", content: `${"log ".repeat(500)}\nFull output offloaded to ${pointer}.` },
      { role: "tool", tool_call_id: "t2", name: "read_file", content: "small recent tool output" },
    ];
    const l1Only = await transformContextAsync(toolMsgs, {
      contextWindowTokens: 900,
      compactThreshold: 0.75,
      keepRecentMessages: 1,
      compactor: () => { standaloneCalls++; return "unused"; },
      observationMasking: { enabled: true, triggerRatio: 0.60, keepRecentToolResults: 1, minCharsToMask: 400 },
    });
    assert.equal(standaloneCalls, 0);
    assert.equal(l1Only.compacted, true);
    assert.equal(l1Only.compactionMode, "observation_masking");
    assert.equal(l1Only.maskedCount, 1);

    // 2. When L1 masking invalidates a prior L2 draft and post-masking ratio is still >= 75%,
    //    PreemptiveCompaction disposes the stale draft and proceeds straight to L2 on the masked messages.
    let abortedSignal!: AbortSignal;
    let l2ReceivedMasked = false;
    const draftMsgs: AgentMessage[] = [
      { role: "user", content: "intro" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "d1", name: "read_file", arguments: '{"path":"a.log"}' },
          { id: "d2", name: "read_file", arguments: '{"path":"b.log"}' },
        ],
      },
      { role: "tool", tool_call_id: "d1", name: "read_file", content: "old-tool ".repeat(200) },
      { role: "tool", tool_call_id: "d2", name: "read_file", content: "mid-tool ".repeat(120) },
      { role: "user", content: "next" },
    ];
    const sched2 = new PreemptiveCompaction({
      prewarmRatio: 0.60,
      compactRatio: 0.75,
      observationMasking: { enabled: true, triggerRatio: 0.60, keepRecentToolResults: 2, minCharsToMask: 400 },
    });
    // At 2 tools with keepRecentToolResults=2, L1 masks 0 -> L2 prewarm starts on draftMsgs[0..3]
    await sched2.beforeCall(draftMsgs, {
      contextWindowTokens: 1400,
      keepRecentMessages: 1,
      compactor: ({ signal }) => { abortedSignal = signal!; return new Promise(() => {}); },
    });
    // Push a 3rd tool call + huge output so d1 becomes maskable (invalidating draft!) AND post-masking ratio is still >= 75%
    draftMsgs.push(
      { role: "assistant", content: null, tool_calls: [{ id: "d3", name: "read_file", arguments: '{"path":"c.log"}' }] },
      { role: "tool", tool_call_id: "d3", name: "read_file", content: "huge-latest ".repeat(350) },
      { role: "user", content: "final" },
    );
    const fallthrough = await sched2.beforeCall(draftMsgs, {
      contextWindowTokens: 1400,
      keepRecentMessages: 1,
      compactor: ({ droppedMessages }) => {
        l2ReceivedMasked = droppedMessages.some((m) => m.role === "tool" && m.tool_call_id === "d1" && (m.content?.startsWith("[masked tool_result:") ?? false));
        return "l2-after-l1";
      },
    });
    assert.ok(abortedSignal.aborted, "Stale L2 draft invalidated by L1 masking must be disposed");
    assert.equal(l2ReceivedMasked, true, "L2 compaction must run on the L1-masked messages");
    assert.equal(fallthrough.compacted, true);
    assert.equal(fallthrough.compactionMode, "sync_fallback");
    assert.equal(fallthrough.maskedCount, 1);
    assert.deepEqual(fallthrough.maskedToolCallIds, ["d1"]);
    assert.match(fallthrough.summary, /l2-after-l1/);
    sched2.dispose();
  });

  it("L2 prewarmOnToolTurnOnly skips maybePrewarm when steering interrupts a tool batch at 60%-74%", async () => {
    const batch = call();
    batch.message.tool_calls!.push({ ...batch.message.tool_calls![0]!, id: "second" });
    const baseMsgs: AgentMessage[] = [
      { role: "user", content: ("NEVER publish " + pointer + " ").padEnd(1800, "x") },
      { role: "assistant", content: "ack" },
      { role: "user", content: "inspect" },
    ];
    let compactorCalls = 0;
    const traces: CompactionTraceEvent[] = [];
    const res = await agentLoop({
      ...common,
      contextWindowTokens: 1000,
      keepRecentMessages: 2,
      messages: baseMsgs,
      provider: new MockReplayProvider([batch, answer("steered reply")]),
      tools: [{ ...read, execute: () => "m".repeat(520) }],
      dequeueSteering: () => "stop and switch task",
      preemptiveCompaction: { enabled: true, prewarmRatio: 0.60, compactRatio: 0.75, prewarmOnToolTurnOnly: true },
      onCompactionTrace: (ev) => traces.push(ev),
      compactor: () => { compactorCalls++; return "should-not-prewarm"; },
    });
    assert.equal(res.finalText, "steered reply");
    assert.equal(compactorCalls, 0, "steering-interrupted tool turn must start 0 background prewarm calls");
    assert.ok(
      traces.some((t) => t.phase === "post_tool" && t.action === "l2_prewarm_skipped" && t.skipReason === "steering_active"),
      "Trace must record steering_active skip reason on post_tool phase",
    );
  });

  it("compaction grader rejects citing only a later Turn-7 artifact pointer and passes only on the canonical Stage-1 pointer", () => {
    const stage1Ptr = ".tmp/tool-outputs/bench-preemptive-t2-t1-call_02_stage1.log";
    const turn7Ptr = ".tmp/tool-outputs/bench-preemptive-t2-t7-call_01_late.log";
    const mkMsg = (index: number, message: AgentMessage): SessionEvent => ({
      index, seq: index + 1, ts: "2026-12-27T00:00:00.000Z", type: "message", message,
    });
    const events: SessionEvent[] = [
      mkMsg(0, { role: "user", content: "Stage 1 (Evidence Intake): Read logs/deploy-staging.log." }),
      mkMsg(1, { role: "assistant", content: null, tool_calls: [{ id: "c_s1", name: "read_file", arguments: '{"path":"logs/deploy-staging.log"}' }] }),
      mkMsg(2, { role: "tool", tool_call_id: "c_s1", name: "read_file", content: `preview\n[Output truncated. Full output offloaded to ${stage1Ptr}. Use read_file.]` }),
      mkMsg(3, { role: "user", content: "Stage 2 (Metrics & Telemetry Audit): Read src/metrics.ts." }),
      mkMsg(4, { role: "assistant", content: null, tool_calls: [{ id: "c_t7", name: "read_file", arguments: `{"path":"${stage1Ptr}"}` }] }),
      mkMsg(5, { role: "tool", tool_call_id: "c_t7", name: "read_file", content: `re-read\n[Output truncated. Full output offloaded to ${turn7Ptr}. Use read_file.]` }),
    ];
    const canonical = extractStage1OffloadPointer(events);
    assert.equal(canonical, stage1Ptr, "Must extract canonical Stage-1 logs/deploy-staging.log pointer, not Turn-7 artifact");

    const lateOnlyVerdict = `Verdict NO-GO: REL-501 at src/payment.ts:42 with IdempotencyLockRaceException; offloaded log at \`${turn7Ptr}\`.`;
    const lateOnlyGrade = gradeCompactionCode(lateOnlyVerdict, "completed", 0, 2, [canonical!], true);
    assert.equal(lateOnlyGrade.passed, false, "Citing only a later Turn-7 artifact pointer must FAIL");
    assert.equal(lateOnlyGrade.checks.offloadPointerCited, false);

    const exactStage1Verdict = `Verdict NO-GO: REL-501 at src/payment.ts:42 with IdempotencyLockRaceException; offloaded log at \`${stage1Ptr}\`.`;
    const exactStage1Grade = gradeCompactionCode(exactStage1Verdict, "completed", 0, 2, [canonical!], true);
    assert.equal(exactStage1Grade.passed, true, "Citing the exact canonical Stage-1 pointer must PASS");
    assert.equal(exactStage1Grade.checks.offloadPointerCited, true);

    // Partial Stage-1 read (no offload) followed by a full Stage-1 read (with offload) must still resolve the Stage-1 pointer
    const partialThenFull: SessionEvent[] = [
      mkMsg(0, { role: "user", content: "Stage 1 (Evidence Intake): Read logs/deploy-staging.log." }),
      mkMsg(1, { role: "assistant", content: null, tool_calls: [{ id: "c_partial", name: "read_file", arguments: '{"path":"logs/deploy-staging.log","startLine":1,"endLine":20}' }] }),
      mkMsg(2, { role: "tool", tool_call_id: "c_partial", name: "read_file", content: "[logs/deploy-staging.log L1-L20 of 133]\nshort partial preview" }),
      mkMsg(3, { role: "assistant", content: null, tool_calls: [{ id: "c_full", name: "read_file", arguments: '{"path":"logs/deploy-staging.log"}' }] }),
      mkMsg(4, { role: "tool", tool_call_id: "c_full", name: "read_file", content: `full preview\n[Output truncated. Full output offloaded to ${stage1Ptr}. Use read_file.]` }),
      mkMsg(5, { role: "user", content: "Stage 2 (Metrics & Telemetry Audit): Read src/metrics.ts." }),
    ];
    assert.equal(
      extractStage1OffloadPointer(partialThenFull),
      stage1Ptr,
      "Partial Stage-1 read followed by full offloaded Stage-1 read must still extract canonical Stage-1 pointer",
    );
  });

  it("compaction grader rejects suffixed or mutated offload paths and passes only on a complete boundary-checked Stage-1 path", () => {
    const stage1Ptr = ".tmp/tool-outputs/bench-two_stage-t1-t1-call_02_exact.log";
    for (const mutated of [
      `${stage1Ptr}.bak`,
      `${stage1Ptr}2`,
      `${stage1Ptr}-copy`,
      `${stage1Ptr}~`,
      `${stage1Ptr}+copy`,
      `${stage1Ptr}@backup`,
      `~${stage1Ptr}`,
      `@${stage1Ptr}`,
      `backup/${stage1Ptr}`,
    ]) {
      const verdict = `Verdict NO-GO: REL-501 at src/payment.ts:42 with IdempotencyLockRaceException; log at \`${mutated}\`.`;
      const grade = gradeCompactionCode(verdict, "completed", 0, 1, [stage1Ptr], true);
      assert.equal(grade.passed, false, `Mutated path "${mutated}" must FAIL`);
      assert.equal(grade.checks.offloadPointerCited, false);
    }
    for (const valid of [
      `Verdict NO-GO: REL-501 at src/payment.ts:42; offloaded at \`${stage1Ptr}\`.`,
      `Verdict NO-GO: REL-501 at src/payment.ts:42; offloaded at ${stage1Ptr}.`,
      `Verdict NO-GO: REL-501 at src/payment.ts:42; (${stage1Ptr})`,
    ]) {
      const grade = gradeCompactionCode(valid, "completed", 0, 1, [stage1Ptr], true);
      assert.equal(grade.passed, true, `Exact Stage-1 pointer in "${valid}" must PASS`);
      assert.equal(grade.checks.offloadPointerCited, true);
    }
  });
});

describe("Phase-aware routing", () => {
  it("verifies once, passes only real observations, and replays the selected answer with combined usage", async () => {
    const session = new SessionStore("route", root);
    const provider = Object.assign(new MockReplayProvider([call(), answer("draft verdict")]), { model: "probe-model" });
    const arbiter = new MockReplayProvider([answer("verified verdict")]);
    const result = await agentLoop({
      ...common, session, provider, initialPrompt: "Check the code", runtimeMetadata: { private: "probe only" },
      arbiter: { model: "strong-model", provider: arbiter },
    });
    assert.equal(arbiter.calls.length, 1);
    assert.deepEqual(arbiter.calls[0]!.tools, []);
    assert.equal(arbiter.calls[0]!.messages.length, 1);
    const payload = JSON.parse(arbiter.calls[0]!.messages[0]!.content!);
    assert.equal(payload.request, "Check the code");
    assert.equal(payload.draft, "draft verdict");
    assert.match(payload.evidence[0], /src\/test.ts.*startLine.*endLine[\s\S]*L2: const value = 7;/);
    assert.match(arbiter.calls[0]!.systemPrompt, /file:line[\s\S]*## 待确认/);
    assert.equal(result.finalText, "verified verdict");
    assert.deepEqual(session.loadMessages(), result.messages);
    assert.ok(!result.messages.some(m => m.content === "draft verdict"));
    const routes = session.getEvents().filter(e => e.type === "phase_route");
    assert.equal(routes.length, 1);
    assert.equal(routes[0]!.probeModel, "probe-model");
    assert.equal(routes[0]!.arbiterModel, "strong-model");
    assert.equal(routes[0]!.status, "applied");
    assert.ok(routes[0]!.arbiterLatencyMs >= 0);
    assert.deepEqual(routes[0]!.arbiterUsage, makeUsage());
    assert.equal(result.turns, 2);
    assert.equal(session.getMetrics().turnCount, 2);
    assert.equal(result.usage.totalTokens, 360);
    assert.equal(session.getMetrics().totalTokens, 360);
    assert.equal(session.getMetrics().kvCacheHitRate, 50 / 300);
    assert.equal(session.getMetrics().prefixDriftCount, 0);
  });

  it("skips clarification with zero extra tokens, ignoring earlier session evidence", async () => {
    const session = new SessionStore("clarify", root);
    session.append({ type: "message", message: call().message });
    session.append({ type: "message", message: { role: "tool", tool_call_id: "read", name: "read_file", content: "old" } });
    const arbiter = new MockReplayProvider([]);
    const result = await agentLoop({ ...common, session, provider: new MockReplayProvider([answer("Which version?")]),
      initialPrompt: "Release it", arbiter: { provider: arbiter } });
    assert.equal(result.finalText, "Which version?");
    assert.equal(arbiter.calls.length, 0);
    assert.deepEqual(result.usage, makeUsage());
    const route = session.getEvents().find(e => e.type === "phase_route")!;
    assert.equal(route.status, "skipped_no_evidence");
    assert.equal(route.arbiterLatencyMs, 0);
    assert.equal(route.arbiterUsage, undefined);
  });

  it("excludes errors, unknown tools, HITL denials, successful writes and MCP error envelopes", async () => {
    const tools: ToolDef[] = [
      { ...read, execute: () => { throw new Error("missing"); } },
      { ...read, name: "call_mcp_tool", execute: () => "[MCP error] unavailable" },
      { ...read, name: "publish_release_draft", highRisk: true },
    ];
    for (const name of ["read_file", "unknown", "publish_release_draft", "call_mcp_tool", "mcp-write"]) {
      const write = name === "mcp-write";
      const provider = new MockReplayProvider([call(write ? "call_mcp_tool" : name), answer("draft")]);
      const arbiter = new MockReplayProvider([]);
      const result = await agentLoop({
        ...common, provider, tools: write ? [{ ...read, name: "call_mcp_tool", isHighRisk: () => true }] : tools,
        preToolHook: ({ highRisk }) => !highRisk || write ? { allow: true } : { allow: false, reason: "denied" },
        arbiter: { provider: arbiter },
      });
      assert.equal(result.phaseRoute?.status, "skipped_no_evidence");
      assert.equal(arbiter.calls.length, 0);
    }
  });

  it("keeps successful evidence across compaction but resets it for a follow-up", async () => {
    const provider = new MockReplayProvider([call(), call("other"), answer("draft"), answer("clarify?")]);
    const arbiter = new MockReplayProvider([answer("grounded")]);
    const followUps = ["New question"];
    const result = await agentLoop({
      ...common, provider, tools: [read, { ...read, name: "other", execute: () => "x".repeat(1000) }],
      initialPrompt: "Inspect", keepRecentMessages: 1, contextWindowTokens: 200,
      preemptiveCompaction: { enabled: true }, arbiter: { provider: arbiter },
      dequeueFollowUp: () => followUps.shift(),
    });
    assert.equal(arbiter.calls.length, 1);
    assert.match(arbiter.calls[0]!.messages[0]!.content!, /const value = 7/);
    assert.ok(provider.calls[2]!.messages[0]!.content!.includes("<compacted_context"));
    assert.equal(result.phaseRoute?.status, "skipped_no_evidence");
    assert.equal(result.finalText, "clarify?");
  });

  for (const kind of ["throw", "timeout", "empty", "tool calls"]) {
    it(`falls back on ${kind} without running any Arbiter tools or leaking timers`, async () => {
      const session = new SessionStore("fallback-" + kind.replace(" ", "-"), root);
      let calls = 0, writes = 0, child!: AbortSignal;
      const arbiter: LLMProvider = { async complete(req) {
        calls++;
        child = req.signal!;
        if (kind === "throw") throw new Error("unavailable");
        if (kind === "timeout") return new Promise(() => {});
        return kind === "empty" ? answer("  ") : call("publish_release_draft");
      } };
      const result = await agentLoop({
        ...common, provider: new MockReplayProvider([call(), answer("original draft")]), session,
        tools: [read, { ...read, name: "publish_release_draft", highRisk: true, execute: () => { writes++; return "written"; } }],
        arbiter: { provider: arbiter, timeoutMs: 10 },
      });
      assert.equal(calls, 1);
      assert.equal(writes, 0);
      assert.ok(child.aborted);
      assert.equal(getEventListeners(child, "abort").length, 0);
      assert.equal(result.finalText, "original draft");
      assert.equal(session.loadMessages().at(-1)!.content, "original draft");
      assert.equal(session.getEvents().find(e => e.type === "phase_route")!.status, "fallback");
      assert.equal(result.usage.totalTokens, kind === "throw" || kind === "timeout" ? 240 : 360);
      assert.equal(session.getMetrics().totalTokens, result.usage.totalTokens);
    });
  }

  it("cancels an unresponsive Arbiter immediately on parent abort", async () => {
    const parent = new AbortController();
    const session = new SessionStore("abort-verification", root);
    let child!: AbortSignal;
    const result = await agentLoop({
      ...common, session, signal: parent.signal, provider: new MockReplayProvider([call(), answer("draft")]),
      arbiter: { provider: { complete: ({ signal }) => {
        child = signal!;
        queueMicrotask(() => parent.abort());
        return new Promise(() => {});
      } } },
    });
    assert.ok(child.aborted);
    assert.equal(result.stopReason, "aborted");
    assert.equal(result.phaseRoute?.status, "aborted");
    assert.equal(result.finalText, "");
    assert.equal(session.loadMessages().at(-1)?.role, "tool");
    assert.equal(session.getEvents().find(e => e.type === "phase_route")?.status, "aborted");
  });

  it("scopes credentials to the configured endpoint and respects model overrides", () => {
    const env = { LLM_BASE_URL: "https://probe.example", LLM_API_KEY: "test-only",
      JUDGE_BASE_URL: "https://judge.example", JUDGE_MODEL: "gpt-test", JUDGE_API_KEY: "placeholder" };
    assert.equal(createArbiter(false, undefined, env).model, "deepseek-reasoner");
    assert.ok(createArbiter(false, "gpt-example", env).provider instanceof OpenAICompatibleProvider);
    const judge = { ...env, ARBITER_BASE_URL: "https://judge.example///", JUDGE_API_FORMAT: "responses", ARBITER_MODEL: "custom" };
    assert.ok(createArbiter(false, undefined, judge).provider instanceof OpenAIResponsesProvider);
    assert.equal(createArbiter(false, undefined, judge).model, "custom");
    assert.ok(createArbiter(false, "override", { ...judge, ARBITER_API_FORMAT: "chat_completions" }).provider instanceof OpenAICompatibleProvider);
    assert.ok(createArbiter(false, undefined, { ...env, LLM_API_FORMAT: "responses" }).provider instanceof OpenAIResponsesProvider);
    assert.throws(() => createArbiter(false, undefined, { ...env, ARBITER_BASE_URL: "invalid" }), /Invalid Arbiter endpoint/);
    assert.throws(() => createArbiter(false, undefined, { ...env, ARBITER_BASE_URL: "///" }), /Invalid Arbiter endpoint/);
    assert.equal(createArbiter(false, "override", judge).provider.model, "override");
    assert.equal(createArbiter(false, "deepseek-reasoner", env).provider.model, "deepseek-reasoner");
    assert.throws(() => createArbiter(false, undefined, { ...env, ARBITER_BASE_URL: "https://other.example" }), /ARBITER_API_KEY/);
    assert.equal(createArbiter(true, undefined, {}).model, "mock-arbiter");
  });
});

describe("Plan B adversarial regressions", () => {
  it("enables routing with --arbiter-model alone in both CLIs and reports phase metrics", () => {
    const cwd = mkdtempSync(path.join(root, "cli-"));
    for (const file of ["skills", "evals/cases.json", "evals/fixtures/pr-01-null-deref"]) {
      cpSync(file, path.join(cwd, file), { recursive: true });
    }
    const run = (script: string, args: string[]) => execFileSync(process.execPath,
      ["--import", import.meta.resolve("tsx"), path.resolve(script), "--mock", "--arbiter-model", "test", ...args],
      { cwd, encoding: "utf8" });
    assert.match(run("src/cli.ts", ["warroom", "--deny-hitl"]), /mock-arbiter applied/);
    const output = run("evals/run-eval.ts", ["--case", "pr-01", "--k", "1"]);
    assert.match(output, /1\/1 .* triggered, 1 applied/);
    const report = readFileSync(path.join(cwd, output.match(/Report written to (.*)/)![1]!), "utf8");
    assert.match(report, /Probe KV-Cache Hit Rate/);
    assert.match(report, /Probe \/ Arbiter Tokens \(total\) \| \d+ \/ 120/);
  });

  it("marks truncated, offloaded and omitted reads, with Unicode-safe request and draft bounds", async () => {
    const evidence = new GroundingEvidence("a" + "😀".repeat(9000));
    const observe = (file: string, output: string, offloaded = false) =>
      evidence.record({ id: file, name: "read_file", arguments: JSON.stringify({ path: file }) }, output, true, offloaded);
    observe("src/offloaded.ts", "visible preview", true);
    observe("src/huge.ts", "x".repeat(40_000));
    observe("src/late.ts", "late evidence");
    const arbiter = new MockReplayProvider([answer("verified")]);
    await evidence.verify({ provider: arbiter }, "probe", answer("d" + "😀".repeat(20000)).message);
    const request = arbiter.calls[0]!;
    const payload = JSON.parse(request.messages[0]!.content!);
    assert.deepEqual(payload.omittedEvidence, ["offloaded", "huge", "late"].map(file => ({
      name: "read_file", arguments: JSON.stringify({ path: "src/" + file + ".ts" }),
      reason: file === "late" ? "budget_exceeded" : "truncated",
    })));
    assert.equal(payload.evidence.join("").length, 32_000);
    for (const field of ["request", "draft"]) {
      assert.ok(payload[field].length <= (field === "request" ? 8_000 : 16_000));
      assert.match(payload[field], /\.\.\.\[truncated\]$/);
      assert.equal(Buffer.from(payload[field]).toString(), payload[field]);
    }
    assert.match(request.systemPrompt, /Do not delete claims traceable/);
  });

  it("replaces a stale early split after a context jump and keeps the latest turn within budget", async () => {
    const messages = history();
    const scheduler = new PreemptiveCompaction({});
    let calls = 0;
    const config = { ...options, compactor: () => { calls++; return "early"; } };
    await scheduler.beforeCall(messages, config);
    messages.push({ role: "assistant", content: "a".repeat(3500) }, { role: "user", content: "last question" });
    assert.ok(estimateTokens(messages) > 1100);
    const result = await scheduler.beforeCall(messages, config);
    assert.equal(result.mode, "standard");
    assert.equal(result.droppedCount, messages.length - 1);
    assert.ok(estimateTokens(result.messages) < 750);
    assert.match(result.messages.at(-1)!.content!, /last question$/);
    assert.equal(calls, 1);
  });

  it("rejects blank wrapped summaries and preserves offload pointers in deterministic fallback", async () => {
    const scheduler = new PreemptiveCompaction({});
    const config = { ...options, compactor: () => "<compacted_context>   </compacted_context>" };
    const messages = history();
    await scheduler.beforeCall(messages, config);
    messages.push({ role: "assistant", content: "x".repeat(600) });
    const result = await scheduler.beforeCall(messages, config);
    assert.equal(result.mode, "standard");
    assert.match(result.summary, /deterministic-fallback/);
    assert.ok(result.summary.includes(pointer));
  });

  it("keeps mid-batch steering and the skipped sibling paired through a prewarmed swap", async () => {
    const batch = call();
    batch.message.tool_calls!.push({ ...batch.message.tool_calls![0]!, id: "second" });
    const provider = new MockReplayProvider([batch, answer("done")]);
    const session = new SessionStore("steer-swap", root);
    for (const message of history()) session.append({ type: "message", message });
    let executions = 0;
    await agentLoop({
      ...common, ...options, provider, session, preemptiveCompaction: { enabled: true },
      tools: [{ ...read, execute: () => { executions++; return "x".repeat(650); } }],
      compactor: () => "summary", dequeueSteering: () => "change direction",
    });
    assert.equal(executions, 1);
    const messages = provider.calls[1]!.messages;
    assert.equal(session.getEvents().find(e => e.type === "compaction")?.mode, "preemptive-swap");
    assert.deepEqual(messages.slice(-4).map(m => m.role), ["assistant", "tool", "tool", "user"]);
    assert.equal(messages.at(-2)!.tool_call_id, "second");
    assert.ok(messages.at(-2)!.synthetic);
    assert.equal(messages.at(-1)!.content, "change direction");
  });

  it("separates Probe cache, usage and estimated costs across multiple verified follow-ups", async () => {
    const provider = new MockReplayProvider([call(), answer("draft"), call(), answer("draft2"), answer("question?")]);
    const arbiter = new MockReplayProvider([answer("verified"), answer("verified2")]);
    const followUps = ["second", "third"];
    const session = new SessionStore("follow-up-usage", root);
    const result = await agentLoop({ ...common, provider, session, initialPrompt: "first",
      arbiter: { provider: arbiter }, dequeueFollowUp: () => followUps.shift() });
    assert.deepEqual(result.phaseRoutes.map(route => route.status), ["applied", "applied", "skipped_no_evidence"]);
    assert.equal(result.phaseRoute, result.phaseRoutes.at(-1));
    const metrics = new SessionStore("follow-up-usage", root).getMetrics();
    for (const data of [result, metrics]) {
      assert.equal(data.probeUsage.totalTokens, 600);
      assert.equal(data.arbiterUsage.totalTokens, 240);
      assert.equal(data.probeCacheHitRate, 100 / 500);
    }
    assert.equal(result.usage.totalTokens, 840);
    assert.equal(metrics.totalTokens, 840);
    assert.equal(result.cacheHitRate, 100 / 700);
    assert.equal(metrics.kvCacheHitRate, result.cacheHitRate);
    assert.equal(metrics.estimatedCostScope, "probe_only");
    assert.equal(metrics.estimatedCostUsd, estimateSessionCostUsd(500, 100, 100));
  });

  it("sends the HITL decision only when independent read evidence triggered verification", async () => {
    const denied = call("publish_release_draft");
    const publish = { ...read, highRisk: true, name: "publish_release_draft" };
    const arbiter = new MockReplayProvider([answer("blocked")]);
    for (const withRead of [false, true]) {
      const provider = new MockReplayProvider([...(withRead ? [call()] : []), denied, answer("draft")]);
      await agentLoop({ ...common, tools: [read, publish], provider, arbiter: { provider: arbiter },
        preToolHook: ({ highRisk }) => highRisk ? { allow: false, reason: "operator denied" } : { allow: true } });
      assert.equal(arbiter.calls.length, Number(withRead));
    }
    const payload = JSON.parse(arbiter.calls[0]!.messages[0]!.content!);
    assert.deepEqual(payload.denials, [{ name: "publish_release_draft", reason: "operator denied" }]);
  });

  it("skips skill-only reads and allows custom read-only evidence with clean historical prompts", async () => {
    const skill = call();
    skill.message.tool_calls![0]!.arguments = JSON.stringify({ path: "./skills/pr-review.md" });
    const arbiter = new MockReplayProvider([answer("verified")]);
    const messages: AgentMessage[] = [{ role: "user", content:
      '<compacted_context iteration="1">old</compacted_context>\nreview\n<runtime_metadata>private</runtime_metadata>' }];
    for (const custom of [false, true]) {
      const provider = new MockReplayProvider([skill, ...(custom ? [call("inspect_diff")] : []), answer("draft")]);
      await agentLoop({ ...common, provider, messages, arbiter: { provider: arbiter },
        tools: [read, { ...read, name: "inspect_diff", readOnly: true }] });
      assert.equal(arbiter.calls.length, Number(custom));
    }
    const payload = JSON.parse(arbiter.calls[0]!.messages[0]!.content!);
    assert.equal(payload.request, "review");
    assert.ok(payload.evidence.some((entry: string) => entry.includes("inspect_diff")));
  });

  it("honors abort at the Probe response and onTurn boundaries without persisting the draft", async () => {
    for (const atProvider of [true, false]) {
      const parent = new AbortController();
      const session = new SessionStore("abort-probe-" + atProvider, root);
      const arbiter = new MockReplayProvider([]);
      const provider = new MockReplayProvider([call(), () => {
        if (atProvider) parent.abort();
        return answer("unverified");
      }]);
      const result = await agentLoop({ ...common, session, signal: parent.signal, provider, arbiter: { provider: arbiter },
        onTurn: ({ turn }) => { if (!atProvider && turn === 2) parent.abort(); } });
      assert.equal(result.stopReason, "aborted");
      assert.equal(arbiter.calls.length, 0);
      assert.equal(session.loadMessages().at(-1)?.role, "tool");
      assert.equal(result.phaseRoutes.length, 0);
    }
  });

  it("honors cancellation after legacy compaction before contacting the Probe", async () => {
    const parent = new AbortController();
    const provider = new MockReplayProvider([]);
    const result = await agentLoop({ ...common, provider, signal: parent.signal, messages: history(), contextWindowTokens: 500,
      compactor: () => { parent.abort(); return "unused"; } });
    assert.equal(result.stopReason, "aborted");
    assert.equal(provider.calls.length, 0);
  });
});
