import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import vm from "node:vm";
import { z } from "zod";
import { renderDashboardHtml } from "../src/dashboard.js";
import { runDream } from "../src/dream.js";
import { makeUsage, MockReplayProvider } from "../src/provider.js";
import { createHarnessServer, createInteractiveMockProvider, type HarnessServer, type SessionDetailResponse } from "../src/server.js";
import { ORPHAN_TOOL_RESULT_CONTENT, SessionStore } from "../src/session.js";
import type { SessionEvent, SessionSummary, ToolDef } from "../src/types.js";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "mini-release-harness-server-test-"));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, timeoutMs = 4000, intervalMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(intervalMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

interface ParsedSseEvent {
  id: number;
  event: string;
  data: SessionEvent;
}

// 真实 HTTP SSE 客户端（支持 Last-Event-ID 头与主动断连），用于端到端验证流式推送与断线重连补发
function openSseStream(
  url: string,
  opts: { lastEventId?: number } = {},
): {
  events: ParsedSseEvent[];
  connected: Promise<void>;
  waitForEvent: (predicate: (ev: ParsedSseEvent) => boolean, timeoutMs?: number) => Promise<ParsedSseEvent>;
  close: () => void;
} {
  const events: ParsedSseEvent[] = [];
  const waiters: Array<{ predicate: (ev: ParsedSseEvent) => boolean; resolve: (ev: ParsedSseEvent) => void }> = [];
  const u = new URL(url);
  const headers: Record<string, string> = { Accept: "text/event-stream" };
  if (opts.lastEventId !== undefined) headers["Last-Event-ID"] = String(opts.lastEventId);

  let req: http.ClientRequest | undefined;
  let resStream: http.IncomingMessage | undefined;

  const connected = new Promise<void>((resolve, reject) => {
    req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: "GET",
        headers,
      },
      (res) => {
        resStream = res;
        if (res.statusCode !== 200) {
          reject(new Error(`Unexpected SSE HTTP status ${res.statusCode}`));
          return;
        }
        resolve();
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let sep = buffer.indexOf("\n\n");
          while (sep !== -1) {
            const frame = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            sep = buffer.indexOf("\n\n");

            if (!frame.trim() || frame.startsWith(":") || frame.startsWith("retry:")) continue;
            let id = 0;
            let event = "message";
            const dataLines: string[] = [];
            for (const line of frame.split("\n")) {
              if (line.startsWith("id:")) id = Number.parseInt(line.slice(3).trim(), 10);
              else if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (!dataLines.length) continue;
            const parsed: ParsedSseEvent = { id, event, data: JSON.parse(dataLines.join("\n")) as SessionEvent };
            events.push(parsed);
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i]!.predicate(parsed)) {
                const w = waiters.splice(i, 1)[0]!;
                w.resolve(parsed);
              }
            }
          }
        });
      },
    );
    req.on("error", () => { /* expected when aborted via close() */ });
    req.end();
  });

  const waitForEvent = (predicate: (ev: ParsedSseEvent) => boolean, timeoutMs = 4000): Promise<ParsedSseEvent> => {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`)), timeoutMs);
      waiters.push({
        predicate,
        resolve: (ev) => {
          clearTimeout(timer);
          resolve(ev);
        },
      });
    });
  };

  const close = () => {
    resStream?.destroy();
    req?.destroy();
  };

  return { events, connected, waitForEvent, close };
}

function rawHttpRequest(
  baseUrl: string,
  method: string,
  rawPath: string,
  opts: { headers?: Record<string, string>; body?: string; chunked?: boolean } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const u = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.body !== undefined && !opts.chunked) {
      headers["Content-Length"] = String(Buffer.byteLength(opts.body, "utf8"));
    } else if (opts.chunked) {
      headers["Transfer-Encoding"] = "chunked";
    }
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: rawPath, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) {
      if (opts.chunked) {
        const mid = Math.floor(opts.body.length / 2);
        req.write(opts.body.slice(0, mid));
        req.end(opts.body.slice(mid));
      } else {
        req.end(opts.body);
      }
    } else {
      req.end();
    }
  });
}

describe("server.ts — Native HTTP/SSE Multi-Session Server, Async HITL & Observability", () => {
  it("serves built-in dashboard HTML, creates/lists sessions, and isolates concurrent multi-session runs", async () => {
    const workspace = path.join(tmpRoot, "ws-concurrent");
    const sessionsDir = path.join(tmpRoot, "sessions-concurrent");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(workspace, "note.txt"), "hello workspace\n", "utf8");

    let activeCount = 0;
    let maxObservedConcurrency = 0;

    const server = createHarnessServer({
      port: 0,
      workspaceRoot: workspace,
      sessionsDir,
      modeLabel: "mock",
      provider: ({ sessionId, prompt }) =>
        new MockReplayProvider([
          async () => {
            activeCount++;
            maxObservedConcurrency = Math.max(maxObservedConcurrency, activeCount);
            await delay(80);
            activeCount--;
            return {
              message: { role: "assistant", content: `Reply for ${sessionId}: ${prompt}` },
              usage: makeUsage({ promptTokens: 500, completionTokens: 40, cachedTokens: 250 }),
            };
          },
        ]),
    });

    try {
      const { url } = await server.listen(0);

      // Dashboard HTML & health
      const dashRes = await fetch(`${url}/`);
      assert.equal(dashRes.status, 200);
      assert.match(dashRes.headers.get("content-type") ?? "", /text\/html/);
      const html = await dashRes.text();
      assert.ok(html.includes("mini-release-harness"));
      assert.ok(html.includes("Prefix SHA-256"));
      assert.ok(html.includes("ASYNC HITL APPROVAL REQUIRED"));

      const health = (await (await fetch(`${url}/api/health`)).json()) as { ok: boolean; mode: string };
      assert.equal(health.ok, true);
      assert.equal(health.mode, "mock");

      // Create two sessions
      const sA = (await (await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-alpha", title: "Alpha Release" }),
      })).json()) as SessionSummary;
      const sB = (await (await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-beta", title: "Beta PR" }),
      })).json()) as SessionSummary;
      assert.equal(sA.sessionId, "sess-alpha");
      assert.equal(sB.sessionId, "sess-beta");

      // Fire both concurrently
      const [rA, rB] = await Promise.all([
        fetch(`${url}/api/sessions/sess-alpha/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "Check alpha target" }),
        }),
        fetch(`${url}/api/sessions/sess-beta/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "Check beta target" }),
        }),
      ]);
      assert.equal(rA.status, 202);
      assert.equal(rB.status, 202);

      // Wait for both to return to idle
      const detailA = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-alpha`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 1 ? d : false;
      });
      const detailB = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-beta`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 1 ? d : false;
      });

      assert.equal(maxObservedConcurrency, 2, "Two distinct sessions must run concurrently");
      const assistantA = detailA.messages.find((m) => m.role === "assistant")?.content ?? "";
      const assistantB = detailB.messages.find((m) => m.role === "assistant")?.content ?? "";
      assert.ok(assistantA.includes("sess-alpha") && !assistantA.includes("beta"));
      assert.ok(assistantB.includes("sess-beta") && !assistantB.includes("alpha"));

      const listBody = (await (await fetch(`${url}/api/sessions`)).json()) as { sessions: SessionSummary[] };
      assert.equal(listBody.sessions.length, 2);
      assert.ok(listBody.sessions.some((s) => s.sessionId === "sess-alpha" && s.turnCount === 1));
      assert.ok(listBody.sessions.some((s) => s.sessionId === "sess-beta" && s.turnCount === 1));
    } finally {
      await server.close();
    }
  });

  it("streams SSE events live and replays missed events without duplicates on Last-Event-ID reconnect", async () => {
    const workspace = path.join(tmpRoot, "ws-sse");
    const sessionsDir = path.join(tmpRoot, "sessions-sse");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(workspace, "hello.md"), "# Hello\nline2\n", "utf8");

    let releaseTurn2!: () => void;
    const turn2Gate = new Promise<void>((r) => { releaseTurn2 = r; });

    const server = createHarnessServer({
      port: 0,
      workspaceRoot: workspace,
      sessionsDir,
      heartbeatIntervalMs: 5000,
      provider: () =>
        new MockReplayProvider([
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "sse_tc_1", name: "read_file", arguments: JSON.stringify({ path: "hello.md" }) }],
            },
            usage: makeUsage({ promptTokens: 400, completionTokens: 20, cachedTokens: 0 }),
          },
          async () => {
            await turn2Gate;
            return {
              message: { role: "assistant", content: "SSE final grounded answer." },
              usage: makeUsage({ promptTokens: 600, completionTokens: 30, cachedTokens: 400 }),
            };
          },
        ]),
    });

    try {
      const { url } = await server.listen(0);
      await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-sse", title: "SSE Replay Test" }),
      });

      const sse1 = openSseStream(`${url}/api/sessions/sess-sse/events`);
      await sse1.connected;

      const postRes = await fetch(`${url}/api/sessions/sess-sse/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Read hello.md" }),
      });
      assert.equal(postRes.status, 202);

      // Wait until tool result message arrives on first SSE connection, then deliberately disconnect mid-run
      const toolMsgEv = await sse1.waitForEvent((e) => e.event === "message" && e.data.type === "message" && e.data.message.role === "tool");
      const lastSeenId = toolMsgEv.id;
      const firstBatchIds = sse1.events.map((e) => e.id);
      sse1.close();

      // Release Turn 2 while client is disconnected (disconnecting SSE must NOT abort the session!)
      releaseTurn2();
      await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-sse`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 2 ? d : false;
      });

      // Reconnect with Last-Event-ID header and verify exact gap-free, duplicate-free replay
      const sse2 = openSseStream(`${url}/api/sessions/sess-sse/events`, { lastEventId: lastSeenId });
      await sse2.connected;
      await sse2.waitForEvent((e) => e.event === "run_completed");
      const secondBatchIds = sse2.events.map((e) => e.id);
      sse2.close();

      assert.ok(secondBatchIds.length >= 3, "Reconnected stream must replay Turn 2 usage, metrics, assistant message, and run_completed");
      assert.ok(secondBatchIds.every((id) => id > lastSeenId), "No replayed event may have seq <= Last-Event-ID");
      assert.equal(secondBatchIds[0], lastSeenId + 1, "Replay must resume immediately at Last-Event-ID + 1");

      const combined = [...firstBatchIds.filter((id) => id <= lastSeenId), ...secondBatchIds];
      const unique = new Set(combined);
      assert.equal(unique.size, combined.length, "Combined event stream must have zero duplicates");
      for (let i = 0; i < combined.length; i++) {
        assert.equal(combined[i], i + 1, "Sequence numbers must be strictly monotonic 1..N");
      }

      // Also verify ?lastEventId= query param fallback
      const sseQuery = openSseStream(`${url}/api/sessions/sess-sse/events?lastEventId=${lastSeenId}`);
      await sseQuery.connected;
      await sseQuery.waitForEvent((e) => e.event === "run_completed");
      assert.deepEqual(sseQuery.events.map((e) => e.id), secondBatchIds);
      sseQuery.close();
    } finally {
      await server.close();
    }
  });

  it("enforces single-session lock by routing mid-run messages into live steering queue", async () => {
    const workspace = path.join(tmpRoot, "ws-steer");
    const sessionsDir = path.join(tmpRoot, "sessions-steer");
    mkdirSync(workspace, { recursive: true });

    let tool1Started!: () => void;
    const tool1StartedPromise = new Promise<void>((r) => { tool1Started = r; });
    let releaseTool1!: () => void;
    const tool1Gate = new Promise<void>((r) => { releaseTool1 = r; });
    const executedTools: string[] = [];

    const tools: ToolDef[] = [
      {
        name: "slow_step",
        description: "First tool that pauses for steering injection",
        parameters: z.object({}),
        execute: async () => {
          executedTools.push("slow_step");
          tool1Started();
          await tool1Gate;
          return "slow_step done";
        },
      },
      {
        name: "second_step",
        description: "Second tool that should be skipped on steering",
        parameters: z.object({}),
        execute: () => {
          executedTools.push("second_step");
          return "second_step done";
        },
      },
    ];

    let providerInstantiations = 0;
    const mockProvider = new MockReplayProvider([
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "st_1", name: "slow_step", arguments: "{}" },
            { id: "st_2", name: "second_step", arguments: "{}" },
          ],
        },
        usage: makeUsage({ promptTokens: 300, completionTokens: 20, cachedTokens: 0 }),
      },
      (req) => ({
        message: {
          role: "assistant",
          content: `Steered reply saw: ${req.messages[req.messages.length - 1]?.content ?? ""}`,
        },
        usage: makeUsage({ promptTokens: 450, completionTokens: 25, cachedTokens: 300 }),
      }),
    ]);

    const server = createHarnessServer({
      port: 0,
      workspaceRoot: workspace,
      sessionsDir,
      tools,
      provider: () => {
        providerInstantiations++;
        return mockProvider;
      },
    });

    try {
      const { url } = await server.listen(0);
      await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-steer" }),
      });

      const firstRes = await fetch(`${url}/api/sessions/sess-steer/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run both steps" }),
      });
      assert.equal(firstRes.status, 202);
      assert.deepEqual(await firstRes.json(), { sessionId: "sess-steer", status: "running", queued: false });

      // Wait until slow_step is actively running, then post a 2nd message to the SAME session
      await tool1StartedPromise;
      const secondRes = await fetch(`${url}/api/sessions/sess-steer/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "STOP second_step and summarize instead" }),
      });
      assert.equal(secondRes.status, 202);
      assert.deepEqual(await secondRes.json(), { sessionId: "sess-steer", status: "running", queued: "steering" });

      releaseTool1();

      const detail = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-steer`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 2 ? d : false;
      });

      assert.equal(providerInstantiations, 1, "Must NOT start a second overlapping agentLoop");
      assert.deepEqual(executedTools, ["slow_step"], "second_step must be skipped by steering");
      const skippedToolMsg = detail.messages.find((m) => m.role === "tool" && m.name === "second_step");
      assert.ok(skippedToolMsg?.synthetic, "Skipped sibling tool_call must have synthetic tool_result");
      assert.match(skippedToolMsg?.content ?? "", /Skipped due to user steering/);
      const finalAssistant = [...detail.messages].reverse().find((m) => m.role === "assistant")?.content ?? "";
      assert.ok(finalAssistant.includes("STOP second_step and summarize instead"));
    } finally {
      await server.close();
    }
  });

  it("handles Async HITL approve, deny, 409 while waiting_hitl, idempotent duplicate calls, and Fail-Closed timeout", async () => {
    const workspace = path.join(tmpRoot, "ws-hitl");
    const sessionsDir = path.join(tmpRoot, "sessions-hitl");
    mkdirSync(workspace, { recursive: true });

    let draftExecutions = 0;
    const customTools: ToolDef[] = [
      {
        name: "publish_release_draft",
        description: "High-risk release draft writer",
        highRisk: true,
        parameters: z.object({ version: z.string(), title: z.string(), body: z.string() }),
        execute: ({ version, title, body }) => {
          draftExecutions++;
          const out = path.join(workspace, `${version}.md`);
          writeFileSync(out, `# ${title}\n${body}\n`, "utf8");
          return `Saved ${version}.md`;
        },
      },
    ];

    const makeHitlProvider = (version: string) =>
      new MockReplayProvider([
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: `tc_${version}`, name: "publish_release_draft", arguments: JSON.stringify({ version, title: "Draft", body: "Notes" }) }],
          },
          usage: makeUsage({ promptTokens: 400, completionTokens: 25, cachedTokens: 0 }),
        },
        (req) => ({
          message: { role: "assistant", content: `Outcome: ${[...req.messages].reverse().find((m) => m.role === "tool")?.content ?? ""}` },
          usage: makeUsage({ promptTokens: 520, completionTokens: 20, cachedTokens: 380 }),
        }),
      ]);

    const server = createHarnessServer({
      port: 0,
      workspaceRoot: workspace,
      sessionsDir,
      tools: customTools,
      hitlTimeoutMs: 10_000,
      provider: ({ sessionId }) => makeHitlProvider(sessionId),
    });

    try {
      const { url } = await server.listen(0);

      // --- 1) Approve + 409 during waiting_hitl + idempotency ---
      await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "hitl-approve" }),
      });

      const sse = openSseStream(`${url}/api/sessions/hitl-approve/events`);
      await sse.connected;

      await fetch(`${url}/api/sessions/hitl-approve/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Publish draft" }),
      });

      const hitlEv = await sse.waitForEvent((e) => e.event === "hitl_required");
      assert.equal(hitlEv.data.type, "hitl_required");
      const approvalId = hitlEv.data.approvalId;

      // Verify status === waiting_hitl and posting a new message is rejected with 409 Conflict
      const waitingDetail = (await (await fetch(`${url}/api/sessions/hitl-approve`)).json()) as SessionDetailResponse;
      assert.equal(waitingDetail.status, "waiting_hitl");
      assert.equal(waitingDetail.pendingHitl.length, 1);
      assert.equal(waitingDetail.pendingHitl[0]!.approvalId, approvalId);

      const blockedMsg = await fetch(`${url}/api/sessions/hitl-approve/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Should be blocked while waiting HITL" }),
      });
      assert.equal(blockedMsg.status, 409);

      // Approve HITL
      const approveRes = await fetch(`${url}/api/sessions/hitl-approve/hitl/${approvalId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved: true, reason: "LGTM from release captain" }),
      });
      assert.equal(approveRes.status, 200);
      const approveJson = (await approveRes.json()) as { ok: boolean; alreadyResolved: boolean; approved: boolean };
      assert.equal(approveJson.ok, true);
      assert.equal(approveJson.alreadyResolved, false);
      assert.equal(approveJson.approved, true);

      await sse.waitForEvent((e) => e.event === "run_completed");
      sse.close();

      assert.equal(draftExecutions, 1);
      assert.ok(existsSync(path.join(workspace, "hitl-approve.md")));

      // Idempotent duplicate approve returns 200 alreadyResolved without re-executing tool
      const dupApprove = await fetch(`${url}/api/sessions/hitl-approve/hitl/${approvalId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved: true }),
      });
      assert.equal(dupApprove.status, 200);
      assert.equal(((await dupApprove.json()) as { alreadyResolved: boolean }).alreadyResolved, true);
      assert.equal(draftExecutions, 1, "Duplicate HITL approval must NOT re-execute tool");

      // Conflicting decision on already-resolved approval returns 409 cleanly
      const conflictDeny = await fetch(`${url}/api/sessions/hitl-approve/hitl/${approvalId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved: false }),
      });
      assert.equal(conflictDeny.status, 409);
      assert.equal(draftExecutions, 1);

      // --- 2) Explicit Deny ---
      await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "hitl-deny" }),
      });
      const sseDeny = openSseStream(`${url}/api/sessions/hitl-deny/events`);
      await sseDeny.connected;
      await fetch(`${url}/api/sessions/hitl-deny/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Publish draft" }),
      });
      const denyReq = await sseDeny.waitForEvent((e) => e.event === "hitl_required");
      assert.equal(denyReq.data.type, "hitl_required");

      const denyRes = await fetch(`${url}/api/sessions/hitl-deny/hitl/${denyReq.data.approvalId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved: false, reason: "Freeze window active" }),
      });
      assert.equal(denyRes.status, 200);
      await sseDeny.waitForEvent((e) => e.event === "run_completed");
      sseDeny.close();

      assert.equal(draftExecutions, 1, "Denied tool must NOT execute");
      assert.equal(existsSync(path.join(workspace, "hitl-deny.md")), false);
      const denyDetail = (await (await fetch(`${url}/api/sessions/hitl-deny`)).json()) as SessionDetailResponse;
      assert.ok(denyDetail.messages.some((m) => m.role === "assistant" && (m.content ?? "").includes("Freeze window active")));
    } finally {
      await server.close();
    }

    // --- 3) Fail-Closed Timeout ---
    const timeoutServer = createHarnessServer({
      port: 0,
      workspaceRoot: workspace,
      sessionsDir,
      tools: customTools,
      hitlTimeoutMs: 120,
      provider: () => makeHitlProvider("hitl-timeout"),
    });
    try {
      const { url } = await timeoutServer.listen(0);
      await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "hitl-timeout" }),
      });
      const sseTo = openSseStream(`${url}/api/sessions/hitl-timeout/events`);
      await sseTo.connected;
      await fetch(`${url}/api/sessions/hitl-timeout/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Publish draft" }),
      });
      const reqEv = await sseTo.waitForEvent((e) => e.event === "hitl_required");
      assert.equal(reqEv.data.type, "hitl_required");

      const resolvedEv = await sseTo.waitForEvent((e) => e.event === "hitl_resolved");
      assert.equal(resolvedEv.data.type, "hitl_resolved");
      assert.equal(resolvedEv.data.approved, false);
      assert.equal(resolvedEv.data.timedOut, true);
      await sseTo.waitForEvent((e) => e.event === "run_completed");
      sseTo.close();

      assert.equal(draftExecutions, 1, "Timed-out HITL must Fail-Closed and never execute");
      assert.equal(existsSync(path.join(workspace, "hitl-timeout.md")), false);

      // Late approval after timeout returns 409 without triggering execution
      const lateApprove = await fetch(`${url}/api/sessions/hitl-timeout/hitl/${reqEv.data.approvalId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved: true }),
      });
      assert.equal(lateApprove.status, 409);
      const lateJson = (await lateApprove.json()) as { alreadyResolved: boolean; timedOut: boolean; approved: boolean };
      assert.equal(lateJson.alreadyResolved, true);
      assert.equal(lateJson.timedOut, true);
      assert.equal(lateJson.approved, false);
      assert.equal(draftExecutions, 1);
    } finally {
      await timeoutServer.close();
    }
  });

  it("computes observability metrics accurately, supports abort, and recovers sessions across server restarts", async () => {
    const workspace = path.join(tmpRoot, "ws-restart");
    const sessionsDir = path.join(tmpRoot, "sessions-restart");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(workspace, "readme.txt"), "hello\n", "utf8");

    const makeServer = (providerFn: ConstructorParameters<typeof HarnessServer>[0]["provider"]) =>
      createHarnessServer({
        port: 0,
        workspaceRoot: workspace,
        sessionsDir,
        provider: providerFn,
      });

    // Instance #1: run a 2-turn session with controlled latency and usage
    const server1 = makeServer(() =>
      new MockReplayProvider([
        async () => {
          await delay(30);
          return {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "m_1", name: "read_file", arguments: JSON.stringify({ path: "readme.txt" }) }],
            },
            usage: makeUsage({ promptTokens: 1000, completionTokens: 50, cachedTokens: 0 }),
          };
        },
        async () => {
          await delay(60);
          return {
            message: { role: "assistant", content: "First run complete." },
            usage: makeUsage({ promptTokens: 1500, completionTokens: 100, cachedTokens: 1000 }),
          };
        },
      ]),
    );

    let hashBeforeRestart = "";
    let lastSeqBeforeRestart = 0;
    try {
      const { url } = await server1.listen(0);
      await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-persist", title: "Restart Recovery" }),
      });
      await fetch(`${url}/api/sessions/sess-persist/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Inspect readme.txt" }),
      });
      const d1 = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-persist`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 2 ? d : false;
      });

      assert.equal(d1.metrics.prefixDriftCount, 0);
      assert.ok(d1.metrics.prefixHash && d1.metrics.prefixHash.length === 64);
      hashBeforeRestart = d1.metrics.prefixHash;
      lastSeqBeforeRestart = d1.lastSeq;
      // promptTokens = 1000 + 1500 = 2500, cachedTokens = 1000 => kvCacheHitRate = 0.4
      assert.equal(d1.metrics.totalTokens, 2650);
      assert.equal(d1.metrics.kvCacheHitRate, 1000 / 2500);
      assert.equal(d1.metrics.turnLatenciesMs.length, 2);
      assert.ok(d1.metrics.p95LatencyMs >= 50, `Expected p95 >= 50ms, got ${d1.metrics.p95LatencyMs}`);
      assert.equal(d1.metrics.p95LatencyMs, d1.metrics.p95TurnLatencyMs);
      assert.ok(d1.metrics.estimatedCostUsd > 0);
    } finally {
      await server1.close();
    }

    // Instance #2 (simulated restart): inspect persisted session, resume with new message, and test abort
    let seenHistoryLen = 0;
    const server2 = makeServer(({ sessionId }) => {
      if (sessionId === "sess-abort") {
        return new MockReplayProvider([
          async (req) => {
            await new Promise<void>((_, reject) => {
              req.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
            });
            throw new Error("Unreachable");
          },
        ]);
      }
      return new MockReplayProvider([
        (req) => {
          seenHistoryLen = req.messages.length;
          return {
            message: { role: "assistant", content: "Resumed cleanly after restart." },
            usage: makeUsage({ promptTokens: 2000, completionTokens: 50, cachedTokens: 1500 }),
          };
        },
      ]);
    });

    try {
      const { url } = await server2.listen(0);

      // Persisted session appears immediately in listing
      const list = (await (await fetch(`${url}/api/sessions`)).json()) as { sessions: SessionSummary[] };
      assert.ok(list.sessions.some((s) => s.sessionId === "sess-persist" && s.totalTokens === 2650 && s.turnCount === 2));

      // Resume with a new message after restart
      const resumeRes = await fetch(`${url}/api/sessions/sess-persist/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Continue after server restart" }),
      });
      assert.equal(resumeRes.status, 202);

      const d2 = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-persist`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 3 ? d : false;
      });
      assert.ok(seenHistoryLen >= 5, "Resumed run must include prior persisted messages");
      assert.equal(d2.metrics.prefixHash, hashBeforeRestart, "Prefix hash must remain identical after server restart");
      assert.equal(d2.metrics.prefixDriftCount, 0);
      assert.equal(d2.metrics.totalTokens, 4700);
      assert.ok(d2.lastSeq > lastSeqBeforeRestart);

      // Replay only post-restart events via Last-Event-ID
      const sseAfter = openSseStream(`${url}/api/sessions/sess-persist/events`, { lastEventId: lastSeqBeforeRestart });
      await sseAfter.connected;
      await sseAfter.waitForEvent((e) => e.event === "run_completed");
      assert.ok(sseAfter.events.every((e) => e.id > lastSeqBeforeRestart));
      sseAfter.close();

      // Test Abort endpoint
      await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-abort" }),
      });
      await fetch(`${url}/api/sessions/sess-abort/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Long running request" }),
      });
      await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-abort`)).json()) as SessionDetailResponse;
        return d.status === "running" ? d : false;
      });
      const abortRes = await fetch(`${url}/api/sessions/sess-abort/abort`, { method: "POST" });
      assert.equal(abortRes.status, 200);
      assert.equal(((await abortRes.json()) as { aborted: boolean }).aborted, true);

      const afterAbort = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-abort`)).json()) as SessionDetailResponse;
        return d.status === "idle" ? d : false;
      });
      assert.equal(afterAbort.status, "idle");
    } finally {
      await server2.close();
    }
  });

  it("rejects invalid/path-traversal sessionIds with 400 and oversized request bodies with 413", async () => {
    const workspace = path.join(tmpRoot, "ws-sec");
    const sessionsDir = path.join(tmpRoot, "sessions-sec");
    mkdirSync(workspace, { recursive: true });

    const server = createHarnessServer({
      port: 0,
      workspaceRoot: workspace,
      sessionsDir,
      maxBodyBytes: 1024,
      provider: () => new MockReplayProvider([]),
    });

    try {
      const { url } = await server.listen(0);

      // Path traversal & invalid sessionId checks (raw HTTP paths so client doesn't normalize "..")
      const r1 = await rawHttpRequest(url, "GET", "/api/sessions/..%2F..%2Fetc%2Fpasswd");
      assert.equal(r1.status, 400);

      const r2 = await rawHttpRequest(url, "GET", "/api/sessions/../secret");
      assert.equal(r2.status, 400);

      const r3 = await rawHttpRequest(url, "GET", "/api/sessions/invalid.dot");
      assert.equal(r3.status, 400);

      const r4 = await rawHttpRequest(url, "GET", `/api/sessions/${"a".repeat(65)}`);
      assert.equal(r4.status, 400);

      const r5 = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "../pwn" }),
      });
      assert.equal(r5.status, 400);

      const r6 = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceRoot: "../../etc" }),
      });
      assert.equal(r6.status, 400);

      // Oversized request body with Content-Length header -> 413 + Connection: close
      const bigBody = JSON.stringify({ title: "x".repeat(2048) });
      const r7 = await rawHttpRequest(url, "POST", "/api/sessions", {
        headers: { "Content-Type": "application/json" },
        body: bigBody,
      });
      assert.equal(r7.status, 413);
      assert.equal(r7.headers.connection, "close");

      // Oversized request body with Transfer-Encoding: chunked (no Content-Length) -> 413 + Connection: close
      const r8 = await rawHttpRequest(url, "POST", "/api/sessions", {
        headers: { "Content-Type": "application/json" },
        body: bigBody,
        chunked: true,
      });
      assert.equal(r8.status, 413);
      assert.equal(r8.headers.connection, "close");

      // Invalid approvalId rejected with 400
      const r9 = await rawHttpRequest(url, "POST", "/api/sessions/valid-sess/hitl/bad.id!", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved: true }),
      });
      assert.equal(r9.status, 400);
    } finally {
      await server.close();
    }
  });

  it("blocks cross-origin CSRF POSTs with 403 and non-JSON Content-Type with 415 on mutating routes", async () => {
    const workspace = path.join(tmpRoot, "ws-csrf");
    const sessionsDir = path.join(tmpRoot, "sessions-csrf");
    mkdirSync(workspace, { recursive: true });

    const server = createHarnessServer({
      port: 0,
      workspaceRoot: workspace,
      sessionsDir,
      provider: () =>
        new MockReplayProvider([
          {
            message: { role: "assistant", content: "ok" },
            usage: makeUsage({ promptTokens: 100, completionTokens: 10, cachedTokens: 0 }),
          },
        ]),
    });

    try {
      const { url } = await server.listen(0);
      const u = new URL(url);

      // Cross-origin Origin header rejected with 403 on POST /api/sessions
      const badCreate = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ sessionId: "csrf-blocked" }),
      });
      assert.equal(badCreate.status, 403);

      // Null Origin also rejected with 403
      const nullOrigin = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "null" },
        body: JSON.stringify({ sessionId: "csrf-null" }),
      });
      assert.equal(nullOrigin.status, 403);

      // Non-JSON Content-Type rejected with 415 on POST /api/sessions
      const textCreate = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ sessionId: "csrf-text" }),
      });
      assert.equal(textCreate.status, 415);

      // Same-origin Origin + application/json succeeds (case-insensitive origin match)
      const okCreate = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", Origin: `HTTP://${u.host.toUpperCase()}` },
        body: JSON.stringify({ sessionId: "csrf-ok" }),
      });
      assert.equal(okCreate.status, 201);

      // Cross-origin POST to /messages, /hitl/:id, /abort all rejected with 403
      const badMsg = await fetch(`${url}/api/sessions/csrf-ok/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ content: "evil" }),
      });
      assert.equal(badMsg.status, 403);

      const badHitl = await fetch(`${url}/api/sessions/csrf-ok/hitl/hitl_1234`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ approved: true }),
      });
      assert.equal(badHitl.status, 403);

      const badAbort = await fetch(`${url}/api/sessions/csrf-ok/abort`, {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      });
      assert.equal(badAbort.status, 403);

      // text/plain and missing Content-Type rejected with 415 on /messages and /hitl/:id
      const plainMsg = await fetch(`${url}/api/sessions/csrf-ok/messages`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ content: "simple-post-csrf" }),
      });
      assert.equal(plainMsg.status, 415);

      const noCtMsg = await rawHttpRequest(url, "POST", "/api/sessions/csrf-ok/messages", {
        body: JSON.stringify({ content: "missing-ct" }),
      });
      assert.equal(noCtMsg.status, 415);

      const plainHitl = await fetch(`${url}/api/sessions/csrf-ok/hitl/hitl_1234`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ approved: true }),
      });
      assert.equal(plainHitl.status, 415);

      // Empty-body POST /abort without Content-Type still allowed for same-origin/non-browser clients
      const okAbort = await fetch(`${url}/api/sessions/csrf-ok/abort`, { method: "POST" });
      assert.equal(okAbort.status, 200);
    } finally {
      await server.close();
    }
  });

  it("clears stranded steeringQueue on error/abort, rejects POST /messages with 409 during abort unwind, and handles sync throw + premature disconnect", async () => {
    const workspace = path.join(tmpRoot, "ws-stranded");
    const sessionsDir = path.join(tmpRoot, "sessions-stranded");
    mkdirSync(workspace, { recursive: true });

    // --- Subcase 1: Steering queued before an errored run must NOT leak into next run ---
    let run1Started!: () => void;
    const run1StartedPromise = new Promise<void>((r) => { run1Started = r; });
    let failRun1!: () => void;
    const run1FailGate = new Promise<void>((r) => { failRun1 = r; });
    const receivedPrompts: string[] = [];

    // --- Subcase 2: Abort unwind rejects POST /messages with 409 ---
    let unwindToolStarted!: () => void;
    const unwindToolStartedPromise = new Promise<void>((r) => { unwindToolStarted = r; });
    let releaseUnwindTool!: () => void;
    const unwindToolGate = new Promise<void>((r) => { releaseUnwindTool = r; });

    const tools: ToolDef[] = [
      {
        name: "unwind_tool",
        description: "Stays alive briefly after abort signal to test abort unwind guard",
        parameters: z.object({}),
        execute: async () => {
          unwindToolStarted();
          await unwindToolGate;
          return "unwound";
        },
      },
    ];

    let syncThrowOnce = true;

    const server = createHarnessServer({
      port: 0,
      workspaceRoot: workspace,
      sessionsDir,
      tools,
      provider: ({ sessionId, prompt, runCount }) => {
        if (sessionId === "sess-sync-throw" && syncThrowOnce) {
          syncThrowOnce = false;
          throw new Error("Sync provider factory failure");
        }
        if (sessionId === "sess-err-steer") {
          receivedPrompts.push(prompt);
          if (runCount === 1) {
            return new MockReplayProvider([
              async () => {
                run1Started();
                await run1FailGate;
                throw new Error("Upstream LLM 500");
              },
            ]);
          }
          return new MockReplayProvider([
            (req) => ({
              message: { role: "assistant", content: `Run2 saw ${req.messages.length} msgs` },
              usage: makeUsage({ promptTokens: 200, completionTokens: 15, cachedTokens: 0 }),
            }),
          ]);
        }
        if (sessionId === "sess-abort-unwind") {
          if (runCount === 1) {
            return new MockReplayProvider([
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{ id: "uw_1", name: "unwind_tool", arguments: "{}" }],
                },
                usage: makeUsage({ promptTokens: 200, completionTokens: 15, cachedTokens: 0 }),
              },
            ]);
          }
          return new MockReplayProvider([
            {
              message: { role: "assistant", content: `After unwind: ${prompt}` },
              usage: makeUsage({ promptTokens: 220, completionTokens: 15, cachedTokens: 0 }),
            },
          ]);
        }
        return new MockReplayProvider([
          {
            message: { role: "assistant", content: `Recovered: ${prompt}` },
            usage: makeUsage({ promptTokens: 150, completionTokens: 10, cachedTokens: 0 }),
          },
        ]);
      },
    });

    try {
      const { url } = await server.listen(0);

      // 1) Queue steering while run 1 is running, then fail run 1
      await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-err-steer" }),
      });
      await fetch(`${url}/api/sessions/sess-err-steer/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run1 prompt" }),
      });
      await run1StartedPromise;

      const steerRes = await fetch(`${url}/api/sessions/sess-err-steer/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "STALE STEERING THAT MUST NOT LEAK" }),
      });
      assert.equal(steerRes.status, 202);
      assert.deepEqual(await steerRes.json(), { sessionId: "sess-err-steer", status: "running", queued: "steering" });

      failRun1();
      await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-err-steer`)).json()) as SessionDetailResponse;
        return d.status === "error" ? d : false;
      });

      // Start run 2 with a fresh prompt and ensure stale steering never ran
      const run2Res = await fetch(`${url}/api/sessions/sess-err-steer/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run2 clean prompt" }),
      });
      assert.equal(run2Res.status, 202);
      const dErr = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-err-steer`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 1 ? d : false;
      });
      assert.deepEqual(receivedPrompts, ["Run1 prompt", "Run2 clean prompt"]);
      assert.equal(
        dErr.messages.some((m) => (m.content ?? "").includes("STALE STEERING")),
        false,
        "Stranded steering from errored run must never leak into next run",
      );

      // 2) Abort unwind returns 409 on POST /messages
      await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-abort-unwind" }),
      });
      await fetch(`${url}/api/sessions/sess-abort-unwind/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Start unwind tool" }),
      });
      await unwindToolStartedPromise;

      const ab = await fetch(`${url}/api/sessions/sess-abort-unwind/abort`, { method: "POST" });
      assert.equal(ab.status, 200);

      // While unwind_tool has not finished yet, signal.aborted is true -> POST /messages must return 409
      const duringUnwind = await fetch(`${url}/api/sessions/sess-abort-unwind/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Should be 409 during abort unwind" }),
      });
      assert.equal(duringUnwind.status, 409);

      releaseUnwindTool();
      await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-abort-unwind`)).json()) as SessionDetailResponse;
        return d.status === "idle" ? d : false;
      });

      // Next run after abort unwind succeeds cleanly
      const postUnwind = await fetch(`${url}/api/sessions/sess-abort-unwind/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Fresh after abort" }),
      });
      assert.equal(postUnwind.status, 202);
      const dUnwind = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-abort-unwind`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.messages.some((m) => (m.content ?? "").includes("After unwind: Fresh after abort")) ? d : false;
      });
      assert.equal(dUnwind.messages.some((m) => (m.content ?? "").includes("Should be 409")), false);

      // 3) Synchronous throw inside provider factory cleanly clears activeRun and allows recovery
      await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-sync-throw" }),
      });
      await fetch(`${url}/api/sessions/sess-sync-throw/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Trigger sync throw" }),
      });
      await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-sync-throw`)).json()) as SessionDetailResponse;
        return d.status === "error" ? d : false;
      });
      const retryAfterSync = await fetch(`${url}/api/sessions/sess-sync-throw/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Retry after sync throw" }),
      });
      assert.equal(retryAfterSync.status, 202);
      assert.deepEqual(await retryAfterSync.json(), { sessionId: "sess-sync-throw", status: "running", queued: false });
      await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-sync-throw`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.messages.some((m) => (m.content ?? "").includes("Recovered: Retry after sync throw")) ? d : false;
      });

      // 4) Premature client disconnect mid-body settles readJsonBody cleanly without hanging server
      const u = new URL(url);
      await new Promise<void>((resolve) => {
        const req = http.request({
          hostname: u.hostname,
          port: u.port,
          path: "/api/sessions",
          method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": "100" },
        });
        req.on("error", () => resolve());
        req.write('{"title":"partial');
        setTimeout(() => { req.destroy(); resolve(); }, 30);
      });
      await delay(30);
      const healthAfterDrop = await fetch(`${url}/api/health`);
      assert.equal(healthAfterDrop.status, 200);
    } finally {
      await server.close();
    }
  });

  it("serves Chinese bilingual cockpit with valid JS (vm.Script), legacy-session isolation, and XSS-safe Markdown rendering", async () => {
    const workspace = path.join(tmpRoot, "ws-dash");
    const sessionsDir = path.join(tmpRoot, "sessions-dash");
    mkdirSync(workspace, { recursive: true });

    const server = createHarnessServer({
      port: 0,
      workspaceRoot: workspace,
      sessionsDir,
      modeLabel: "mock",
      provider: () => new MockReplayProvider([]),
    });

    try {
      const { url } = await server.listen(0);
      const res = await fetch(`${url}/`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /text\/html/);
      const html = await res.text();

      // Verify /api/health reports currentPrefixHash for legacy session separation
      const health = (await (await fetch(`${url}/api/health`)).json()) as { ok: boolean; currentPrefixHash: string | null };
      assert.equal(health.ok, true);
      assert.match(health.currentPrefixHash ?? "", /^[0-9a-f]{64}$/);

      // Verify Chinese bilingual cockpit labels, collapsed legacy <details>, 4 metric cards, SSE inspector, HITL & 3 one-click demos
      const requiredLabels = [
        "+ 新建演示会话",
        "当前新会话",
        "历史会话（旧前缀基线，仅供查看）",
        "高危写操作拦截 — 已挂起等待人工审批",
        "批准执行 (Approve)",
        "拒绝 (Deny)",
        "🚀 演示：发版评估 + 异步 HITL 审批",
        "🔍 演示：只读 PR 风险评审",
        "⚡ 演示：运行中插话 (Steering)",
        "前缀守卫 (Prefix SHA-256)",
        "KV-Cache 命中率",
        "性能与成本 (Turn P95)",
        "风控与上下文",
        "工程可观测 &amp; SSE 实时流",
        "模拟断线续传",
      ];
      for (const label of requiredLabels) {
        assert.ok(html.includes(label), `Dashboard HTML missing expected UI label: ${label}`);
      }
      // Legacy <details> must NOT have the `open` attribute by default
      assert.match(html, /<details class="legacy-details" id="legacySessionsDetails"[^>]*>/);
      assert.doesNotMatch(html, /<details[^>]*id="legacySessionsDetails"[^>]*\bopen\b/);

      // Extract inline <script> from served HTML and verify zero syntax errors via vm.Script
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch?.[1], "Dashboard HTML must include an inline <script> block");
      const script = new vm.Script(scriptMatch[1], { filename: "dashboard-inline.js" });

      // Execute extracted script in isolated sandbox with auto-init disabled to test the exact live Markdown renderer & legacy classifier
      const mockWindow: Record<string, unknown> = { __DASHBOARD_NO_AUTO_INIT__: true };
      const sandbox = vm.createContext({
        window: mockWindow,
        document: { getElementById: () => null, querySelectorAll: () => [] },
        console,
      });
      script.runInContext(sandbox);

      const hooks = mockWindow.__harnessDashboard as {
        summarizeSseEvent: (event: Record<string, unknown>) => string;
        renderSafeMarkdown: (md: string) => string;
        isLegacySession: (s: Record<string, unknown>) => boolean;
        setCurrentPrefixHash: (h: string | null) => void;
        setServerWorkspaceRoot: (w: string | null) => void;
      };
      assert.equal(typeof hooks?.renderSafeMarkdown, "function");
      assert.equal(typeof hooks?.isLegacySession, "function");
      assert.equal(typeof hooks?.setServerWorkspaceRoot, "function");
      assert.match(html, /const eventTypes = \[[^\]]*"phase_route"/);
      assert.match(html, /const eventTypes = \[[^\]]*"prefix_rebased"/);
      assert.equal(hooks.summarizeSseEvent({ type: "phase_route", probeModel: "probe", arbiterModel: "strong",
        status: "applied", arbiterLatencyMs: 42, arbiterUsage: { totalTokens: 123 } }), "probe → strong · 已采用 · 42ms · 123 tok");
      assert.equal(
        hooks.summarizeSseEvent({ type: "prefix_rebased", turn: 1, reason: "memory_upgraded", previousMemoryVersion: 1, newMemoryVersion: 2, previousHash: "aaaa11112222", newHash: "bbbb33334444" }),
        "PREFIX REBASED · reason=memory_upgraded · memory v1->v2 · aaaa1111 -> bbbb3333",
      );
      assert.equal(
        hooks.summarizeSseEvent({ type: "prefix_drift", turn: 2, expectedHash: "aaaa11112222", actualHash: "cccc55556666" }),
        "PREFIX DRIFT ALERT · Turn 2 · aaaa1111 -> cccc5555",
      );

      // 1. XSS defense & attribute integrity tests: <script>, <img onerror>, javascript:/data: links, code-in-URL breakout, emphasis-vs-href/target="_blank"
      const xssInput = [
        "<script>alert(1)</script>",
        "<img src=x onerror=alert(1)>",
        "[click](javascript:alert(1))",
        "[upper](JAVASCRIPT:alert(2))",
        "[data](data:text/html,<script>alert(3)</script>)",
        '[quote](https://example.com/"onclick="alert(4))',
        "[code-url](https://a.com/`x`)",
        "[nul-forge](https://a.com/\u0000CODE0\u0000)",
      ].join("\n\n");
      const xssHtml = hooks.renderSafeMarkdown(xssInput);
      assert.equal(xssHtml.includes("<script>"), false, "Raw <script> tag must be escaped");
      assert.equal(xssHtml.includes("<img"), false, "Raw <img> tag must be escaped");
      assert.equal(/href\s*=\s*["']?\s*javascript:/i.test(xssHtml), false, "javascript: href must be blocked");
      assert.equal(/href\s*=\s*["']?\s*data:/i.test(xssHtml), false, "data: href must be blocked");
      assert.equal(/\sonerror\s*=/.test(xssHtml.replace(/&lt;img[^&]*&gt;/g, "")), false, "No executable onerror attribute");
      assert.equal(xssHtml.includes('href="https://a.com/<code'), false, "Inline code placeholder must never enter href");
      assert.ok(xssHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
      assert.ok(xssHtml.includes("&lt;img src=x onerror=alert(1)&gt;"));
      assert.ok(xssHtml.includes("md-blocked-link"));
      assert.ok(xssHtml.includes("&quot;onclick=&quot;"), "Quotes inside URLs must stay HTML-escaped");

      // Link emphasis isolation: URLs with _..._ or trailing _ must never corrupt href or target="_blank"
      const linkEdgeHtml = hooks.renderSafeMarkdown(
        "[docs](https://a.com/_foo_/_bar_) · [x_](https://a.com) · [a](https://a.com) [b](https://b.com) c_ · [`read_file`](https://a.com/ref)",
      );
      assert.ok(linkEdgeHtml.includes('href="https://a.com/_foo_/_bar_" target="_blank" rel="noopener noreferrer">docs</a>'));
      assert.ok(linkEdgeHtml.includes('href="https://a.com" target="_blank" rel="noopener noreferrer">x_</a>'));
      assert.ok(linkEdgeHtml.includes('href="https://b.com" target="_blank" rel="noopener noreferrer">b</a> c_'));
      assert.ok(linkEdgeHtml.includes('href="https://a.com/ref" target="_blank" rel="noopener noreferrer"><code class="md-inline-code">read_file</code></a>'));
      assert.equal(linkEdgeHtml.includes('target="<em>blank'), false, 'target="_blank" must never be corrupted by _ emphasis');
      assert.equal(linkEdgeHtml.includes("https://a.com/<em>"), false, "href must never be corrupted by _ emphasis");

      // 2. Valid Markdown rendering tests: headings, bold, nested bold+italic, snake_case, inline/fenced code, lists, blockquote, tables (including pipe in inline code), safe links
      const mdInput = [
        "# 一级标题",
        "## 二级标题",
        "### 三级标题",
        "",
        "支持 **粗体文本**、**bold with *italic* inside**、*斜体文本*、`collect_release_context` 与裸标识符 publish_release_draft，以及 [安全文档](https://example.com/docs?a=1&b=2)。",
        "",
        "> 引用提示：静态前缀不可变。",
        "",
        "- 无序项 A",
        "- 无序项 B",
        "",
        "1. 有序项 1",
        "2. 有序项 2",
        "",
        "| 模块 | 表达式 | 状态 |",
        "| --- | --- | --- |",
        "| `server.ts` | `a | b` | **通过** |",
        "",
        "```ts",
        "const html = \"<b>escaped inside code</b>\";",
        "```",
      ].join("\n");
      const mdHtml = hooks.renderSafeMarkdown(mdInput);
      assert.ok(mdHtml.includes('<h1 class="md-h1">一级标题</h1>'));
      assert.ok(mdHtml.includes('<h2 class="md-h2">二级标题</h2>'));
      assert.ok(mdHtml.includes('<h3 class="md-h3">三级标题</h3>'));
      assert.ok(mdHtml.includes("<strong>粗体文本</strong>"));
      assert.ok(mdHtml.includes("<strong>bold with <em>italic</em> inside</strong>"));
      assert.ok(mdHtml.includes("<em>斜体文本</em>"));
      assert.ok(mdHtml.includes("publish_release_draft"), "Snake_case identifiers must not be mangled into <em>");
      assert.equal(mdHtml.includes("publish<em>release</em>draft"), false);
      assert.ok(mdHtml.includes('<code class="md-inline-code">collect_release_context</code>'));
      assert.ok(mdHtml.includes('<a href="https://example.com/docs?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">安全文档</a>'));
      assert.ok(mdHtml.includes('<blockquote class="md-quote">'));
      assert.ok(mdHtml.includes('<ul class="md-list"><li>无序项 A</li><li>无序项 B</li></ul>'));
      assert.ok(mdHtml.includes('<ol class="md-list"><li>有序项 1</li><li>有序项 2</li></ol>'));
      assert.ok(mdHtml.includes('<table class="md-table">'));
      assert.ok(mdHtml.includes("<th>模块</th><th>表达式</th><th>状态</th>"));
      assert.ok(mdHtml.includes('<td><code class="md-inline-code">a | b</code></td>'), "Pipe inside inline code must not split table cells");
      assert.ok(mdHtml.includes('<pre class="md-code-block"><code data-lang="ts">'));
      assert.ok(mdHtml.includes("&lt;b&gt;escaped inside code&lt;/b&gt;"));

      // 3. Legacy session classification cleanly isolates stale / drifted / old CLI sessions while keeping valid sub-workspace sessions current
      hooks.setServerWorkspaceRoot("/ws");
      hooks.setCurrentPrefixHash("aaaa1111");
      assert.equal(hooks.isLegacySession({ sessionId: "smoke-mcp-live", status: "idle", prefixHash: "bbbb2222", prefixDriftCount: 0 }), true);
      assert.equal(hooks.isLegacySession({ sessionId: "sess_drifted", workspaceRoot: "/ws", status: "idle", prefixHash: "aaaa1111", prefixDriftCount: 1 }), true);
      assert.equal(hooks.isLegacySession({ sessionId: "sess_old_same_ws", workspaceRoot: "/ws", status: "idle", prefixHash: "bbbb2222", prefixDriftCount: 0 }), true);
      assert.equal(hooks.isLegacySession({ sessionId: "sess_sub_ws", workspaceRoot: "/ws/sub", status: "idle", prefixHash: "other999", prefixDriftCount: 0 }), false);
      assert.equal(hooks.isLegacySession({ sessionId: "sess_fresh", workspaceRoot: "/ws", status: "idle", prefixHash: null, prefixDriftCount: 0 }), false);
      assert.equal(hooks.isLegacySession({ sessionId: "sess_current", workspaceRoot: "/ws", status: "idle", prefixHash: "aaaa1111", prefixDriftCount: 0 }), false);

      // Verify selectToken generation guard and chat-empty-hint wiring exist in served script
      assert.ok(scriptMatch[1].includes("selectToken"));
      assert.ok(scriptMatch[1].includes("chat-empty-hint"));

      // Direct renderDashboardHtml call escapes modeLabel cleanly
      const escapedModeHtml = renderDashboardHtml({ modeLabel: '<script>x</script>' });
      assert.equal(escapedModeHtml.includes('<span class="pill pill-sky" id="modeBadge"><script>'), false);
    } finally {
      await server.close();
    }
  });

  it("createInteractiveMockProvider evaluates steering strictly per-run (multi-turn PR -> Warroom HITL works without false steering)", async () => {
    const workspace = path.join(tmpRoot, "ws-mock-multi");
    const sessionsDir = path.join(tmpRoot, "sessions-mock-multi");
    mkdirSync(path.join(workspace, "skills"), { recursive: true });
    writeFileSync(path.join(workspace, "skills/pr-review.md"), "# PR SOP\n", "utf8");
    writeFileSync(path.join(workspace, "skills/release-warroom.md"), "# Warroom SOP\n", "utf8");

    const server = createHarnessServer({
      port: 0,
      workspaceRoot: workspace,
      sessionsDir,
      modeLabel: "mock",
      hitlTimeoutMs: 10_000,
      provider: createInteractiveMockProvider({ delayMs: 25 }),
    });

    try {
      const { url } = await server.listen(0);
      await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "mock-reuse", title: "Multi-turn Mock Reuse" }),
      });

      // Run 1: PR review finishes cleanly without HITL
      const r1 = await fetch(`${url}/api/sessions/mock-reuse/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "请加载 skills/pr-review.md，做只读 PR review。" }),
      });
      assert.equal(r1.status, 202);
      const d1 = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/mock-reuse`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 2 ? d : false;
      });
      assert.ok(d1.messages.some((m) => m.role === "assistant" && (m.content ?? "").includes("只读 PR 风险评审报告")));

      // Run 2 on the SAME session: Warroom must trigger real Async HITL (NOT falsely trigger Steering!)
      const sse = openSseStream(`${url}/api/sessions/mock-reuse/events`, { lastEventId: d1.lastSeq });
      await sse.connected;

      const r2 = await fetch(`${url}/api/sessions/mock-reuse/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "请加载 skills/release-warroom.md，准备发版草稿 release draft。" }),
      });
      assert.equal(r2.status, 202);

      const hitlEv = await sse.waitForEvent((e) => e.event === "hitl_required");
      assert.equal(hitlEv.data.type, "hitl_required");
      assert.equal(hitlEv.data.toolName, "publish_release_draft");

      const denyRes = await fetch(`${url}/api/sessions/mock-reuse/hitl/${hitlEv.data.approvalId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved: false, reason: "Denied in multi-turn mock test" }),
      });
      assert.equal(denyRes.status, 200);
      await sse.waitForEvent((e) => e.event === "run_completed");
      sse.close();

      const d2 = (await (await fetch(`${url}/api/sessions/mock-reuse`)).json()) as SessionDetailResponse;
      assert.equal(d2.status, "idle");
      assert.ok(d2.messages.some((m) => m.role === "assistant" && (m.content ?? "").includes("发版评估与 HITL 审批报告")));
    } finally {
      await server.close();
    }
  });

  it("enforces Snapshot-per-Session + TTL hybrid rebase policy (memory v1->v2, toolset_changed, within-TTL drift guard) and heals crash orphans on server resume", async () => {
    const workspace = path.join(tmpRoot, "ws-hybrid-rebase");
    const sessionsDir = path.join(tmpRoot, "sessions-hybrid-rebase");
    const dreamSourceDir = path.join(tmpRoot, "dream-src-hybrid");
    const memoryDir = path.join(tmpRoot, "memory-hybrid");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(dreamSourceDir, { recursive: true });
    writeFileSync(path.join(workspace, "AGENTS.md"), "# Workspace Rules v1\n", "utf8");

    // Seed Dreaming v1
    const srcStore = new SessionStore("dream-seed-1", dreamSourceDir);
    srcStore.append({ type: "message", message: { role: "assistant", content: "Verified fact: release branch requires green smoke suite in v1." } });
    const v1 = await runDream({ sessionsDir: dreamSourceDir, memoryDir });
    assert.equal(v1.version, 1);

    const toolA: ToolDef<{ x: string }> = {
      name: "tool_alpha",
      description: "Alpha tool",
      parameters: z.object({ x: z.string() }),
      execute: ({ x }) => `alpha:${x}`,
    };
    const toolB: ToolDef<{ y: string }> = {
      name: "tool_beta",
      description: "Beta tool",
      parameters: z.object({ y: z.string() }),
      execute: ({ y }) => `beta:${y}`,
    };

    const seenSystemPrompts: string[] = [];
    const makeRecordingProvider = () => new MockReplayProvider([
      (req) => {
        seenSystemPrompts.push(req.systemPrompt);
        return { message: { role: "assistant", content: `ack-${seenSystemPrompts.length}` }, usage: makeUsage({ promptTokens: 200, cachedTokens: 150 }) };
      },
    ]);

    // 1. Server 1 creates session with memory v1 & toolA, runs Turn 1
    const server1 = createHarnessServer({
      port: 0, workspaceRoot: workspace, sessionsDir, memoryDir, cacheTtlMs: 600_000,
      tools: [toolA], provider: makeRecordingProvider,
    });
    try {
      const { url } = await server1.listen(0);
      const created = await fetch(`${url}/api/sessions`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-hybrid" }),
      });
      assert.equal(created.status, 201);
      await fetch(`${url}/api/sessions/sess-hybrid/messages`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run 1" }),
      });
      await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-hybrid`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 1 ? d : false;
      });
    } finally {
      await server1.close();
    }
    assert.ok(seenSystemPrompts[0]!.includes('version="v1"'));
    const storeCheck1 = new SessionStore("sess-hybrid", sessionsDir, { strictId: true });
    assert.equal(storeCheck1.getSessionMeta().memoryVersion, 1);
    assert.ok(storeCheck1.getSessionMeta().toolsetHash);

    // Offline Dreaming upgrades memory v1 -> v2 (v1 remains intact via CoW)
    const srcStore2 = new SessionStore("dream-seed-2", dreamSourceDir);
    srcStore2.append({ type: "message", message: { role: "assistant", content: "Verified fact: v2 adds mandatory rollback drill verification." } });
    const v2 = await runDream({ sessionsDir: dreamSourceDir, memoryDir });
    assert.equal(v2.version, 2);

    // 2. Server 2 resumes within TTL -> keeps pinned v1 (0 drift, 0 rebase, hot cache preserved!)
    const server2 = createHarnessServer({
      port: 0, workspaceRoot: workspace, sessionsDir, memoryDir, cacheTtlMs: 600_000,
      tools: [toolA], provider: makeRecordingProvider,
    });
    try {
      const { url } = await server2.listen(0);
      await fetch(`${url}/api/sessions/sess-hybrid/messages`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run 2 within TTL" }),
      });
      const d2 = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-hybrid`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 2 ? d : false;
      });
      assert.equal(d2.metrics.prefixDriftCount, 0);
    } finally {
      await server2.close();
    }
    assert.ok(seenSystemPrompts[1]!.includes('version="v1"'), "Hot cache within TTL must stay pinned to v1");
    assert.equal(new SessionStore("sess-hybrid", sessionsDir, { strictId: true }).getEvents().filter((e) => e.type === "prefix_rebased").length, 0);

    // 3. Server 3 resumes AFTER TTL expiration (cacheTtlMs: 0) -> upgrades to v2 and emits prefix_rebased(memory_upgraded)
    const server3 = createHarnessServer({
      port: 0, workspaceRoot: workspace, sessionsDir, memoryDir, cacheTtlMs: 0,
      tools: [toolA], provider: makeRecordingProvider,
    });
    try {
      const { url } = await server3.listen(0);
      await fetch(`${url}/api/sessions/sess-hybrid/messages`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run 3 after TTL" }),
      });
      const d3 = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-hybrid`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 3 ? d : false;
      });
      assert.equal(d3.metrics.prefixDriftCount, 0);
    } finally {
      await server3.close();
    }
    assert.ok(seenSystemPrompts[2]!.includes('version="v2"'), "Expired TTL must upgrade to latest memory v2");
    const storeCheck3 = new SessionStore("sess-hybrid", sessionsDir, { strictId: true });
    const rebaseEvs = storeCheck3.getEvents().filter((e) => e.type === "prefix_rebased");
    assert.equal(rebaseEvs.length, 1);
    assert.equal(rebaseEvs[0]!.reason, "memory_upgraded");
    assert.equal(rebaseEvs[0]!.previousMemoryVersion, 1);
    assert.equal(rebaseEvs[0]!.newMemoryVersion, 2);
    assert.equal(storeCheck3.getSessionMeta().memoryVersion, 2);

    // 4. Server 4 resumes within TTL with SAME v2 -> State-Machine Continuity: NO redundant rebase, 0 drift!
    const server4 = createHarnessServer({
      port: 0, workspaceRoot: workspace, sessionsDir, memoryDir, cacheTtlMs: 600_000,
      tools: [toolA], provider: makeRecordingProvider,
    });
    try {
      const { url } = await server4.listen(0);
      await fetch(`${url}/api/sessions/sess-hybrid/messages`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run 4 post-rebase continuity" }),
      });
      const d4 = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-hybrid`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 4 ? d : false;
      });
      assert.equal(d4.metrics.prefixDriftCount, 0);
    } finally {
      await server4.close();
    }
    assert.ok(seenSystemPrompts[3]!.includes('version="v2"'));
    assert.equal(new SessionStore("sess-hybrid", sessionsDir, { strictId: true }).getEvents().filter((e) => e.type === "prefix_rebased").length, 1);

    // 5. Server 5 restarts with a different toolset (toolA + toolB) within TTL -> emits prefix_rebased(toolset_changed) and updates toolsetHash
    const server5 = createHarnessServer({
      port: 0, workspaceRoot: workspace, sessionsDir, memoryDir, cacheTtlMs: 600_000,
      tools: [toolA, toolB], provider: makeRecordingProvider,
    });
    try {
      const { url } = await server5.listen(0);
      await fetch(`${url}/api/sessions/sess-hybrid/messages`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run 5 toolset changed" }),
      });
      const d5 = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-hybrid`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 5 ? d : false;
      });
      assert.equal(d5.metrics.prefixDriftCount, 0);

      // Run 6 on same server5 must NOT re-trigger toolset_changed
      await fetch(`${url}/api/sessions/sess-hybrid/messages`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run 6 after toolset rebase" }),
      });
      await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-hybrid`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 6 ? d : false;
      });
    } finally {
      await server5.close();
    }
    const allRebases = new SessionStore("sess-hybrid", sessionsDir, { strictId: true }).getEvents().filter((e) => e.type === "prefix_rebased");
    assert.equal(allRebases.length, 2);
    assert.equal(allRebases[1]!.reason, "toolset_changed");
    assert.ok(allRebases[1]!.newToolsetHash);

    // 6. Unexplained AGENTS.md edit within TTL with identical memoryVersion & toolsetHash STILL fires prefix_drift / PrefixDriftError
    writeFileSync(path.join(workspace, "AGENTS.md"), "# Workspace Rules v2 UNEXPECTED HOT EDIT\n", "utf8");
    const server6 = createHarnessServer({
      port: 0, workspaceRoot: workspace, sessionsDir, memoryDir, cacheTtlMs: 600_000,
      tools: [toolA, toolB], provider: makeRecordingProvider,
    });
    try {
      const { url } = await server6.listen(0);
      await fetch(`${url}/api/sessions/sess-hybrid/messages`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run 7 unexpected AGENTS.md drift" }),
      });
      const dErr = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-hybrid`)).json()) as SessionDetailResponse;
        return d.status === "error" ? d : false;
      });
      assert.match(dErr.lastError ?? "", /KV-cache prefix drift/);
      assert.equal(dErr.metrics.prefixDriftCount, 1);
    } finally {
      await server6.close();
    }

    // 6b. Pinned snapshot file deleted within TTL -> upgrades cleanly to latest v2 with prefix_rebased(memory_upgraded)
    writeFileSync(path.join(workspace, "AGENTS.md"), "# Workspace Rules v1\n", "utf8");
    const memMissingDir = path.join(tmpRoot, "memory-pinned-gone");
    await runDream({ sessionsDir: dreamSourceDir, memoryDir: memMissingDir }); // v1
    const sPin1 = createHarnessServer({
      port: 0, workspaceRoot: workspace, sessionsDir, memoryDir: memMissingDir, cacheTtlMs: 600_000,
      tools: [toolA], provider: makeRecordingProvider,
    });
    try {
      const { url } = await sPin1.listen(0);
      await fetch(`${url}/api/sessions`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-pinned-gone" }),
      });
      await fetch(`${url}/api/sessions/sess-pinned-gone/messages`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Pin v1" }),
      });
      await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-pinned-gone`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 1 ? d : false;
      });
    } finally {
      await sPin1.close();
    }
    const srcStore3 = new SessionStore("dream-seed-3", dreamSourceDir);
    srcStore3.append({ type: "message", message: { role: "assistant", content: "Verified fact: v2 replaces deleted v1 cleanly." } });
    await runDream({ sessionsDir: dreamSourceDir, memoryDir: memMissingDir }); // v2
    rmSync(path.join(memMissingDir, "snapshots", "v1"), { recursive: true, force: true });
    const sPin2 = createHarnessServer({
      port: 0, workspaceRoot: workspace, sessionsDir, memoryDir: memMissingDir, cacheTtlMs: 600_000,
      tools: [toolA], provider: makeRecordingProvider,
    });
    try {
      const { url } = await sPin2.listen(0);
      await fetch(`${url}/api/sessions/sess-pinned-gone/messages`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Resume after v1 deleted" }),
      });
      const dPin2 = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-pinned-gone`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 2 ? d : false;
      });
      assert.equal(dPin2.metrics.prefixDriftCount, 0);
    } finally {
      await sPin2.close();
    }
    const pinRebases = new SessionStore("sess-pinned-gone", sessionsDir, { strictId: true }).getEvents().filter((e) => e.type === "prefix_rebased");
    assert.equal(pinRebases.length, 1);
    assert.equal(pinRebases[0]!.reason, "memory_upgraded");
    assert.equal(pinRebases[0]!.previousMemoryVersion, 1);
    assert.equal(pinRebases[0]!.newMemoryVersion, 2);

    // 7. Crash orphan tool_call in JSONL heals read-only on GET /api/sessions/:id and resumes cleanly on POST /messages
    const crashedStore = new SessionStore("sess-crashed-orphan", sessionsDir, { strictId: true });
    crashedStore.append({ type: "session_meta", title: "Crashed Run", workspaceRoot: workspace });
    crashedStore.append({ type: "message", message: { role: "user", content: "Run alpha" } });
    crashedStore.append({
      type: "message",
      message: { role: "assistant", content: null, tool_calls: [{ id: "crash_tc_1", name: "tool_alpha", arguments: '{"x":"1"}' }] },
    });
    const crashedRawBefore = readFileSync(crashedStore.filePath, "utf8");
    let receivedMessages: unknown[] = [];
    const server7 = createHarnessServer({
      port: 0, workspaceRoot: workspace, sessionsDir, cacheTtlMs: 600_000,
      tools: [toolA],
      provider: () => new MockReplayProvider([
        (req) => {
          receivedMessages = [...req.messages];
          return { message: { role: "assistant", content: "Resumed cleanly after crash heal." }, usage: makeUsage({ promptTokens: 120 }) };
        },
      ]),
    });
    try {
      const { url } = await server7.listen(0);
      const detailBefore = (await (await fetch(`${url}/api/sessions/sess-crashed-orphan`)).json()) as SessionDetailResponse;
      assert.equal(detailBefore.messages.length, 3);
      assert.equal(detailBefore.messages[2]!.role, "tool");
      assert.equal(detailBefore.messages[2]!.tool_call_id, "crash_tc_1");
      assert.equal(detailBefore.messages[2]!.synthetic, true);
      assert.equal(detailBefore.messages[2]!.content, ORPHAN_TOOL_RESULT_CONTENT);
      assert.equal(readFileSync(crashedStore.filePath, "utf8"), crashedRawBefore, "GET detail must not mutate crashed JSONL");

      await fetch(`${url}/api/sessions/sess-crashed-orphan/messages`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Continue after crash" }),
      });
      const detailAfter = await waitFor(async () => {
        const d = (await (await fetch(`${url}/api/sessions/sess-crashed-orphan`)).json()) as SessionDetailResponse;
        return d.status === "idle" && d.metrics.turnCount === 1 ? d : false;
      });
      assert.ok(detailAfter.messages.some((m) => m.role === "assistant" && m.content === "Resumed cleanly after crash heal."));
      assert.equal(receivedMessages.length, 4);
    } finally {
      await server7.close();
    }
  });
});
