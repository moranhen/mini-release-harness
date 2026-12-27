import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { z } from "zod";
import { createArbiter } from "../src/arbiter.js";
import { createLlmIterativeCompactor, estimateTokens, PreemptiveCompaction } from "../src/context.js";
import { agentLoop } from "../src/loop.js";
import { makeUsage, MockReplayProvider } from "../src/provider.js";
import { SessionStore } from "../src/session.js";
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
    let child!: AbortSignal;
    const result = await agentLoop({
      ...common, signal: parent.signal, provider: new MockReplayProvider([call(), answer("draft")]),
      arbiter: { provider: { complete: ({ signal }) => {
        child = signal!;
        queueMicrotask(() => parent.abort());
        return new Promise(() => {});
      } } },
    });
    assert.ok(child.aborted);
    assert.equal(result.stopReason, "aborted");
    assert.equal(result.phaseRoute?.status, "fallback");
    assert.equal(result.finalText, "draft");
  });

  it("scopes credentials to the configured endpoint and respects model overrides", () => {
    const env = { LLM_BASE_URL: "https://probe.example", LLM_API_KEY: "test-only",
      JUDGE_BASE_URL: "https://judge.example", JUDGE_MODEL: "gpt-test", JUDGE_API_KEY: "placeholder" };
    assert.equal(createArbiter(false, undefined, env).model, "gpt-6.2-sol");
    assert.equal(createArbiter(false, "deepseek-reasoner", env).provider.model, "deepseek-reasoner");
    assert.throws(() => createArbiter(false, undefined, { ...env, ARBITER_BASE_URL: "https://other.example" }), /ARBITER_API_KEY/);
    assert.equal(createArbiter(true, undefined, {}).model, "mock-arbiter");
  });
});
