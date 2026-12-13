import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { z } from "zod";
import {
  createLlmIterativeCompactor,
  deterministicSixElementSummarize,
  transformContextAsync,
} from "../src/context.js";
import { agentLoop } from "../src/loop.js";
import { makeUsage, MockReplayProvider } from "../src/provider.js";
import { SessionStore } from "../src/session.js";
import type { AgentMessage, ToolDef } from "../src/types.js";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "mini-release-harness-compact-"));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

const SIX_HEADINGS = [
  "## Goal",
  "## Constraints",
  "## Progress",
  "## Decisions & Pitfalls",
  "## Next Steps",
  "## File & Artifact Pointers",
] as const;

function assertValidMessageStructure(messages: AgentMessage[]): void {
  // 校验 1：不得出现连续两条 role === "user" 消息（防止严格模型 API 校验报错）
  for (let i = 1; i < messages.length; i++) {
    assert.notEqual(
      messages[i - 1]!.role === "user" && messages[i]!.role === "user",
      true,
      `Found consecutive user messages at indices ${i - 1} and ${i}`,
    );
  }
  // 校验 2：每条 role === "tool" 都必须能追溯到紧邻前序的 assistant(tool_calls)，原子对绝不被切断
  const activeToolIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && m.tool_calls?.length) {
      activeToolIds.clear();
      for (const tc of m.tool_calls) activeToolIds.add(tc.id);
    } else if (m.role === "tool") {
      assert.ok(
        m.tool_call_id && activeToolIds.has(m.tool_call_id),
        `Orphan tool message "${m.tool_call_id}" found after compaction`,
      );
    } else {
      activeToolIds.clear();
    }
  }
}

function seedSession(session: SessionStore, messages: AgentMessage[]): void {
  for (const message of messages) session.append({ type: "message", message });
}

const shortInspectTool: ToolDef = {
  name: "inspect_log",
  description: "Read a short slice of an inspection log",
  parameters: z.object({ target: z.string() }),
  execute: ({ target }) => `Inspected ${target}: status=ok.`,
};

const mediumInspectTool: ToolDef = {
  name: "inspect_log",
  description: "Read a medium slice of an inspection log",
  parameters: z.object({ target: z.string() }),
  execute: ({ target }) => `Inspected ${target}: status=ok. ${"padding ".repeat(45)}`,
};

describe("context.ts & loop.ts — Pluggable 6-Element LLM Iterative Compaction", () => {
  it("runs single-round >75% 6-element LLM compaction, restores omitted offload pointers, preserves tool atomicity & zero prefix drift", async () => {
    const session = new SessionStore("compact-single", path.join(tmpRoot, "sessions"));

    // 构造超过 75% 阈值的历史上下文：含安全红线、被拦截/报错踩坑记录、.tmp/tool-outputs/run-1.log 落盘指针与末尾原子 tool_call 对
    const history: AgentMessage[] = [
      {
        role: "user",
        content: [
          "Audit release v2.4.0 for auth and billing regressions.",
          "NEVER bypass PreToolHook HITL confirmation for publish_release_draft.",
          "MUST keep static system prompt immutable across turns.",
          "Context detail: " + "audit-notes ".repeat(65),
        ].join("\n"),
      },
      {
        role: "assistant",
        content: "Checking src/auth.ts and running initial log scan.",
        tool_calls: [{ id: "call_scan_1", name: "inspect_log", arguments: '{"target":"src/auth.ts"}' }],
      },
      {
        role: "tool",
        tool_call_id: "call_scan_1",
        name: "inspect_log",
        content:
          "Line 1: warning\n" +
          "trace ".repeat(85) +
          "\n[Output truncated: 51200 bytes / 900 lines. Full output offloaded to .tmp/tool-outputs/run-1.log. Use read_file with line range to inspect.]",
      },
      {
        role: "assistant",
        content: "Attempted release draft before approval to test gate.",
        tool_calls: [{ id: "call_blocked_1", name: "publish_release_draft", arguments: '{"version":"v2.4.0"}' }],
      },
      {
        role: "tool",
        tool_call_id: "call_blocked_1",
        name: "publish_release_draft",
        content: 'Tool "publish_release_draft" blocked by PreToolHook: Operator denied publish',
      },
      // 保留尾部包含一个完整的 assistant(tool_calls) + tool 原子对，验证 split 点绝不落在该 tool 消息上
      {
        role: "assistant",
        content: "Now inspecting billing retry logic in src/billing.ts.",
        tool_calls: [{ id: "call_tail_1", name: "inspect_log", arguments: '{"target":"src/billing.ts"}' }],
      },
      {
        role: "tool",
        tool_call_id: "call_tail_1",
        name: "inspect_log",
        content: "src/billing.ts retry loop verified with bounded backoff.",
      },
    ];

    // 刻意在 Mock 压缩 LLM 返回中“漏写” .tmp/tool-outputs/run-1.log，验证指针防丢确定性护栏能自动补回
    const compactorProvider = new MockReplayProvider([
      {
        message: {
          role: "assistant",
          content: [
            "## Goal",
            "Audit release v2.4.0 for auth and billing regressions.",
            "",
            "## Constraints",
            "- NEVER bypass PreToolHook HITL confirmation for publish_release_draft.",
            "- MUST keep static system prompt immutable across turns.",
            "",
            "## Progress",
            "- Completed initial scan of src/auth.ts and verified HITL gate.",
            "",
            "## Decisions & Pitfalls",
            "- publish_release_draft was blocked by PreToolHook as expected.",
            "",
            "## Next Steps",
            "- Finalize v2.4.0 risk summary using billing findings.",
            "",
            "## File & Artifact Pointers",
            "- src/auth.ts",
          ].join("\n"),
        },
        usage: makeUsage({ promptTokens: 200, completionTokens: 90 }),
      },
    ]);

    const mainProvider = new MockReplayProvider([
      {
        message: {
          role: "assistant",
          content: "One final check before summary.",
          tool_calls: [{ id: "call_final", name: "inspect_log", arguments: '{"target":"src/billing.ts"}' }],
        },
        usage: makeUsage({ promptTokens: 320, cachedTokens: 160 }),
      },
      {
        message: { role: "assistant", content: "v2.4.0 audit completed cleanly." },
        usage: makeUsage({ promptTokens: 360, cachedTokens: 300 }),
      },
    ]);

    seedSession(session, history);
    const res = await agentLoop({
      provider: mainProvider,
      staticSystemPrompt: "You are a concise release auditor.",
      tools: [shortInspectTool],
      session,
      contextWindowTokens: 560,
      compactThreshold: 0.75,
      keepRecentMessages: 2,
      compactor: createLlmIterativeCompactor(compactorProvider),
    });

    assert.equal(res.stopReason, "completed");
    assert.equal(compactorProvider.calls.length, 1);

    const events = session.getEvents();
    const compactionEvents = events.filter((e) => e.type === "compaction");
    const driftEvents = events.filter((e) => e.type === "prefix_drift");
    assert.equal(compactionEvents.length, 1);
    assert.equal(driftEvents.length, 0, "KV-cache prefix_drift must remain 0 across compaction");

    const summary = compactionEvents[0]!.summary;
    assert.match(summary, /^<compacted_context mode="llm-iterative" iteration="1" dropped_messages="\d+">/);
    for (const h of SIX_HEADINGS) {
      assert.ok(summary.includes(h), `Missing required heading: ${h}`);
    }
    assert.ok(summary.includes("NEVER bypass PreToolHook HITL confirmation"), "Redline constraint lost");
    assert.ok(summary.includes(".tmp/tool-outputs/run-1.log"), "Offload pointer guardrail failed to restore run-1.log");

    // 确认传给主模型第 1 轮的消息结构合法：tool 原子对未被切断，且不存在连续两条 user
    const firstMainMsgs = mainProvider.calls[0]!.messages;
    assertValidMessageStructure(firstMainMsgs);
    assert.equal(firstMainMsgs[0]!.role, "user");
    assert.equal(firstMainMsgs[1]!.role, "assistant");
    assert.equal(firstMainMsgs[1]!.tool_calls?.[0]?.id, "call_tail_1");
    assert.equal(firstMainMsgs[2]!.role, "tool");
    assert.equal(firstMainMsgs[2]!.tool_call_id, "call_tail_1");
  });

  it("performs multi-round iterative merge (Iteration 1 -> Iteration 2) without nested tags and preserves Iteration 1 constraints & pointers", async () => {
    const session = new SessionStore("compact-iterative", path.join(tmpRoot, "sessions"));

    // 先验证 tail[0] 为 user 时的合并边界 + 多轮连续超窗增量合并
    const initialHistory: AgentMessage[] = [
      {
        role: "user",
        content: [
          "Prepare release warroom report for v3.0.0.",
          "NEVER auto-publish without human approval (HITL redline).",
          "Initial diff scan on src/auth.ts produced offload pointer .tmp/tool-outputs/iter1.log.",
          "Detail: " + "alpha ".repeat(130),
        ].join("\n"),
      },
      {
        role: "assistant",
        content: "Reviewed src/auth.ts and noted token rotation pitfall. " + "beta ".repeat(130),
      },
      {
        role: "user",
        content: "Next, inspect src/cache.ts for key collision issues.",
      },
    ];

    const compactorProvider = new MockReplayProvider([
      // Iteration 1 压缩响应（刻意用外层标签包裹，验证会被自动剥离不出现嵌套）
      {
        message: {
          role: "assistant",
          content: [
            '<compacted_context mode="llm-iterative" iteration="1" dropped_messages="2">',
            "## Goal",
            "Prepare release warroom report for v3.0.0.",
            "",
            "## Constraints",
            "- NEVER auto-publish without human approval (HITL redline).",
            "",
            "## Progress",
            "- Audited src/auth.ts and recorded token rotation pitfall.",
            "",
            "## Decisions & Pitfalls",
            "- Token rotation edge case in src/auth.ts requires regression test.",
            "",
            "## Next Steps",
            "- Inspect src/cache.ts for key collision issues.",
            "",
            "## File & Artifact Pointers",
            "- src/auth.ts",
            "- .tmp/tool-outputs/iter1.log",
            "</compacted_context>",
          ].join("\n"),
        },
        usage: makeUsage({ promptTokens: 180, completionTokens: 80 }),
      },
      // Iteration 2 增量合并响应（把 iter1 的旧约束/指针与 iter2 新进展合并，且刻意漏写 iter1.log 验证护栏仍保底）
      {
        message: {
          role: "assistant",
          content: [
            "## Goal",
            "Prepare release warroom report for v3.0.0.",
            "",
            "## Constraints",
            "- NEVER auto-publish without human approval (HITL redline).",
            "",
            "## Progress",
            "- Audited src/auth.ts and inspected src/cache.ts (cache key missing tenantId).",
            "",
            "## Decisions & Pitfalls",
            "- Token rotation edge case in src/auth.ts.",
            "- Cache key collision found in src/cache.ts.",
            "",
            "## Next Steps",
            "- Write final warroom risk verdict.",
            "",
            "## File & Artifact Pointers",
            "- src/auth.ts",
            "- src/cache.ts",
            "- .tmp/tool-outputs/iter2.log",
          ].join("\n"),
        },
        usage: makeUsage({ promptTokens: 240, completionTokens: 95 }),
      },
    ]);

    const followUps = [
      "Summarize everything now and include both auth and cache findings.",
    ];

    const mainProvider = new MockReplayProvider([
      // Turn 1（已触发 Iteration 1 压缩）：产出大量分析并触发一次长工具结果，推动上下文再次突破 75%
      {
        message: {
          role: "assistant",
          content: "Running deep scan on src/cache.ts.",
          tool_calls: [{ id: "call_iter2", name: "inspect_log", arguments: '{"target":"src/cache.ts"}' }],
        },
        usage: makeUsage({ promptTokens: 260, cachedTokens: 100 }),
      },
      // Turn 2：再补充一段较长结论收口内循环，随后外循环注入 followUp，推动 Turn 3 触发 Iteration 2 压缩
      {
        message: {
          role: "assistant",
          content:
            "Found missing tenantId in src/cache.ts; full trace offloaded to .tmp/tool-outputs/iter2.log. " +
            "gamma ".repeat(110),
        },
        usage: makeUsage({ promptTokens: 420, cachedTokens: 200 }),
      },
      // Turn 3（已触发 Iteration 2 压缩）：给出最终回复
      {
        message: { role: "assistant", content: "Final v3.0.0 warroom report delivered." },
        usage: makeUsage({ promptTokens: 310, cachedTokens: 180 }),
      },
    ]);

    seedSession(session, initialHistory);
    const res = await agentLoop({
      provider: mainProvider,
      staticSystemPrompt: "You are a release warroom analyst.",
      tools: [mediumInspectTool],
      session,
      contextWindowTokens: 560,
      compactThreshold: 0.75,
      keepRecentMessages: 1,
      compactor: createLlmIterativeCompactor(compactorProvider),
      dequeueFollowUp: () => followUps.shift(),
    });

    assert.equal(res.stopReason, "completed");
    assert.equal(compactorProvider.calls.length, 2, "Expected exactly 2 compaction iterations");

    // 验证 Iteration 1 合并了 tail[0] 的 user 消息，未产生连续两条 user
    assertValidMessageStructure(mainProvider.calls[0]!.messages);

    // 验证 Iteration 2 压缩 Prompt 显式携带 Iteration 1 的 <previous_summary>，且无嵌套 <compacted_context>
    const iter2Prompt = compactorProvider.calls[1]!.messages[0]!.content ?? "";
    assert.ok(iter2Prompt.includes("<previous_summary>"), "Iteration 2 prompt must pass previous_summary");
    assert.ok(iter2Prompt.includes("NEVER auto-publish without human approval"), "previous_summary missing Iteration 1 constraint");
    assert.ok(iter2Prompt.includes("Next, inspect src/cache.ts"), "Merged real user text from Iteration 1 tail must be preserved in delta_messages");
    assert.equal(iter2Prompt.includes("<compacted_context"), false, "Delta prompt must not contain nested <compacted_context> tags");

    const events = session.getEvents();
    const compactionEvents = events.filter((e) => e.type === "compaction");
    assert.equal(compactionEvents.length, 2);
    assert.equal(events.filter((e) => e.type === "prefix_drift").length, 0);

    const summary1 = compactionEvents[0]!.summary;
    const summary2 = compactionEvents[1]!.summary;
    assert.match(summary1, /iteration="1"/);
    assert.match(summary2, /iteration="2"/);

    // 严禁双层嵌套 <compacted_context> 标签
    assert.equal((summary2.match(/<compacted_context\b/g) ?? []).length, 1, "Nested opening <compacted_context> tag detected");
    assert.equal((summary2.match(/<\/compacted_context>/g) ?? []).length, 1, "Nested closing </compacted_context> tag detected");

    // 验证 Iteration 1 的原始红线与旧文件指针在 Iteration 2 后依然完整保留（含护栏自动保底的 iter1.log）
    assert.ok(summary2.includes("NEVER auto-publish without human approval"));
    assert.ok(summary2.includes("src/auth.ts"));
    assert.ok(summary2.includes(".tmp/tool-outputs/iter1.log"));
    assert.ok(summary2.includes(".tmp/tool-outputs/iter2.log"));
    assertValidMessageStructure(mainProvider.calls[2]!.messages);
  });

  it("gracefully degrades to deterministic-fallback 6-element summary when compactor LLM throws HTTP 500 or returns malformed output", async () => {
    const session = new SessionStore("compact-fallback", path.join(tmpRoot, "sessions"));

    const history: AgentMessage[] = [
      {
        role: "user",
        content: [
          "Review hotfix branch for payment timeout.",
          "红线：禁止跳过 HITL 确认直接发布草稿。",
          "Detail: " + "hotfix ".repeat(110),
        ].join("\n"),
      },
      {
        role: "assistant",
        content: "Checked src/payment.ts and observed retry timeout.",
        tool_calls: [{ id: "call_err", name: "inspect_log", arguments: '{"target":"src/payment.ts"}' }],
      },
      {
        role: "tool",
        tool_call_id: "call_err",
        name: "inspect_log",
        content:
          "Error: Tool \"inspect_log\" failed: timeout reading shard\n" +
          "Full output offloaded to .tmp/tool-outputs/fallback-1.log. Use read_file with line range to inspect.",
      },
      {
        role: "user",
        content: "Proceed with final report.",
      },
    ];

    // 场景 A：压缩模型抛出 HTTP 500 异常 -> agentLoop 不得崩溃，自动降级为 deterministic-fallback
    const failingCompactorProvider = new MockReplayProvider([
      new Error("LLM HTTP 500: Upstream compaction service unavailable"),
    ]);

    const mainProvider = new MockReplayProvider([
      {
        message: { role: "assistant", content: "Completed after graceful compaction fallback." },
        usage: makeUsage({ promptTokens: 280, cachedTokens: 120 }),
      },
    ]);

    seedSession(session, history);
    const res = await agentLoop({
      provider: mainProvider,
      staticSystemPrompt: "You are a resilient release reviewer.",
      tools: [shortInspectTool],
      session,
      contextWindowTokens: 420,
      compactThreshold: 0.75,
      keepRecentMessages: 1,
      compactor: createLlmIterativeCompactor(failingCompactorProvider),
    });

    assert.equal(res.stopReason, "completed");
    assert.equal(res.finalText, "Completed after graceful compaction fallback.");
    assert.equal(failingCompactorProvider.calls.length, 1);

    const compEv = session.getEvents().find((e) => e.type === "compaction");
    assert.ok(compEv && compEv.type === "compaction");
    assert.match(compEv.summary, /mode="deterministic-fallback"/);
    assert.match(compEv.summary, /iteration="1"/);
    for (const h of SIX_HEADINGS) {
      assert.ok(compEv.summary.includes(h), `Fallback summary missing heading: ${h}`);
    }
    assert.ok(compEv.summary.includes("禁止跳过 HITL 确认"), "Fallback dropped redline constraint");
    assert.ok(compEv.summary.includes(".tmp/tool-outputs/fallback-1.log"), "Fallback dropped offload pointer");
    assert.ok(compEv.summary.includes("Error:"), "Fallback dropped tool failure pitfall");
    assertValidMessageStructure(mainProvider.calls[0]!.messages);

    // 场景 B：压缩模型返回残缺格式（缺少 6 要素骨架）-> 同样降级为 deterministic-fallback
    const malformedProvider = new MockReplayProvider([
      {
        message: { role: "assistant", content: "Just a freeform paragraph without required H2 sections." },
        usage: makeUsage({ promptTokens: 100, completionTokens: 20 }),
      },
    ]);
    const malformedResult = await transformContextAsync(history, {
      systemPrompt: "sys",
      contextWindowTokens: 420,
      compactThreshold: 0.75,
      keepRecentMessages: 1,
      compactor: createLlmIterativeCompactor(malformedProvider),
    });
    assert.equal(malformedResult.compacted, true);
    assert.match(malformedResult.summary, /mode="deterministic-fallback"/);
    for (const h of SIX_HEADINGS) assert.ok(malformedResult.summary.includes(h));

    // 直接调用 deterministicSixElementSummarize 验证纯 6 要素继承
    const directIter2 = deterministicSixElementSummarize({
      previousSummary: compEv.summary.replace(/^<compacted_context[^>]*>|<\/compacted_context>$/g, "").trim(),
      droppedMessages: [{ role: "assistant", content: "Verified src/retry.ts backoff cap." }],
      iteration: 2,
    });
    assert.ok(directIter2.includes("禁止跳过 HITL 确认"));
    assert.ok(directIter2.includes(".tmp/tool-outputs/fallback-1.log"));
    assert.ok(directIter2.includes("src/retry.ts"));
  });

  it("does not invoke compactor when estimated tokens stay below the 75% threshold (KV-cache untouched)", async () => {
    const session = new SessionStore("compact-below-threshold", path.join(tmpRoot, "sessions"));
    const compactorProvider = new MockReplayProvider([
      { message: { role: "assistant", content: "should never be called" }, usage: makeUsage() },
    ]);
    const mainProvider = new MockReplayProvider([
      { message: { role: "assistant", content: "All good under threshold." }, usage: makeUsage({ promptTokens: 90, cachedTokens: 60 }) },
    ]);

    const res = await agentLoop({
      provider: mainProvider,
      staticSystemPrompt: "You are a concise assistant.",
      tools: [shortInspectTool],
      initialPrompt: "Check tiny status update.",
      session,
      contextWindowTokens: 32_000,
      compactThreshold: 0.75,
      compactor: createLlmIterativeCompactor(compactorProvider),
    });

    assert.equal(res.stopReason, "completed");
    assert.equal(compactorProvider.calls.length, 0, "Compactor MUST NOT be called below 75% threshold");
    assert.equal(session.getEvents().filter((e) => e.type === "compaction").length, 0);
    assert.equal(session.getEvents().filter((e) => e.type === "prefix_drift").length, 0);
  });
});
