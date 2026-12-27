import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { z } from "zod";
import { makeUsage, MockReplayProvider } from "../src/provider.js";
import { createHarnessServer, type HarnessServer, type SessionDetailResponse } from "../src/server.js";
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
): Promise<{ status: number; body: string }> {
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
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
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

      // Oversized request body with Content-Length header -> 413
      const bigBody = JSON.stringify({ title: "x".repeat(2048) });
      const r7 = await rawHttpRequest(url, "POST", "/api/sessions", {
        headers: { "Content-Type": "application/json" },
        body: bigBody,
      });
      assert.equal(r7.status, 413);

      // Oversized request body with Transfer-Encoding: chunked (no Content-Length) -> 413
      const r8 = await rawHttpRequest(url, "POST", "/api/sessions", {
        headers: { "Content-Type": "application/json" },
        body: bigBody,
        chunked: true,
      });
      assert.equal(r8.status, 413);
    } finally {
      await server.close();
    }
  });
});
