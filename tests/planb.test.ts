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
import { createLlmIterativeCompactor, estimateTokens, PreemptiveCompaction, transformContextAsync } from "../src/context.js";
import { agentLoop } from "../src/loop.js";
import { makeUsage, MockReplayProvider, OpenAICompatibleProvider, OpenAIResponsesProvider } from "../src/provider.js";
import { estimateSessionCostUsd, SessionStore } from "../src/session.js";
import type { AgentMessage, LLMProvider, ProviderResponse, ToolDef } from "../src/types.js";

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

  it("runs offline bench:compaction --mock --k 2 cleanly with P stall << S stall, zero drift, and 100% fact retention", () => {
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
    assert.equal(records.length, 4);
    const syncRecs = records.filter((r) => r.group === "sync");
    const preRecs = records.filter((r) => r.group === "preemptive");
    assert.equal(syncRecs.length, 2);
    assert.equal(preRecs.length, 2);
    for (const r of records) {
      assert.equal(r.compacted, true);
      assert.equal(r.llmIterativeCompactionHit, true);
      assert.equal(r.prefixDriftCount, 0);
      assert.equal(r.codeGrade.passed, true);
      assert.equal(r.judgeGrade.passed, true);
    }
    assert.ok(preRecs.every((r) => r.prewarmSwapHit));
    assert.ok(syncRecs.every((r) => !r.prewarmSwapHit));
    const syncMeanStall = syncRecs.reduce((s, r) => s + r.primaryStallMs, 0) / syncRecs.length;
    const preMeanStall = preRecs.reduce((s, r) => s + r.primaryStallMs, 0) / preRecs.length;
    assert.ok(syncMeanStall >= 120, `Expected sync mean stall >= 120ms, got ${syncMeanStall}`);
    assert.ok(preMeanStall < 25, `Expected preemptive mean stall < 25ms, got ${preMeanStall}`);
    assert.ok(preMeanStall * 5 < syncMeanStall, `Expected preemptive stall << sync stall (${preMeanStall} vs ${syncMeanStall})`);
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
