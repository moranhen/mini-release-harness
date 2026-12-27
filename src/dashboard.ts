/**
 * 内置零构建 Observability + Async HITL Web Dashboard（src/dashboard.ts）
 * - 架构位置：由 src/server.ts 在 GET / 直接下发的自包含单页应用（纯 HTML/CSS/Vanilla JS，零外部 CDN 与前端构建步骤）。
 * - 核心特性：多会话侧边栏、KV-Cache 前缀零漂移徽章、Turn P95/Token/成本指标条、SSE Last-Event-ID 断线续传指示、实时 Trace 时间线、中途中途插话（Steering）与高危工具异步 HITL 审批弹窗。
 */

export interface DashboardRenderOptions {
  modeLabel?: string;
}

export function renderDashboardHtml(opts: DashboardRenderOptions = {}): string {
  const modeLabel = (opts.modeLabel ?? "live").replace(/[<>&"']/g, "");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>mini-release-harness v3 — Observability &amp; HITL Dashboard</title>
<style>
  :root {
    --bg: #090e1a;
    --surface: #111827;
    --surface-2: #172033;
    --surface-3: #1e293b;
    --border: #283548;
    --border-strong: #3b4b63;
    --text: #e2e8f0;
    --text-dim: #94a3b8;
    --text-muted: #64748b;
    --emerald: #10b981;
    --emerald-bg: rgba(16, 185, 129, 0.14);
    --amber: #f59e0b;
    --amber-bg: rgba(245, 158, 11, 0.16);
    --rose: #f43f5e;
    --rose-bg: rgba(244, 63, 94, 0.15);
    --sky: #38bdf8;
    --sky-bg: rgba(56, 189, 248, 0.14);
    --violet: #a78bfa;
    --violet-bg: rgba(167, 139, 250, 0.14);
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 14px; line-height: 1.5; }
  .app { display: grid; grid-template-columns: 290px 1fr; height: 100vh; overflow: hidden; }

  /* Sidebar */
  .sidebar { background: var(--surface); border-right: 1px solid var(--border); display: flex; flex-direction: column; min-height: 0; }
  .brand { padding: 16px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .brand-title { font-weight: 700; font-size: 14px; letter-spacing: -0.01em; display: flex; align-items: center; gap: 8px; }
  .brand-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--emerald); box-shadow: 0 0 8px var(--emerald); }
  .mode-pill { font-family: var(--mono); font-size: 11px; padding: 2px 7px; border-radius: 999px; background: var(--surface-3); color: var(--sky); border: 1px solid var(--border-strong); text-transform: uppercase; }
  .new-session-box { padding: 12px 14px; border-bottom: 1px solid var(--border); display: flex; gap: 8px; }
  .input-sm { flex: 1; min-width: 0; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 7px 10px; font-size: 13px; outline: none; }
  .input-sm:focus { border-color: var(--sky); }
  .btn { cursor: pointer; border: 1px solid var(--border-strong); background: var(--surface-3); color: var(--text); border-radius: 7px; padding: 7px 12px; font-size: 12.5px; font-weight: 600; transition: background 0.12s, border-color 0.12s, opacity 0.12s; white-space: nowrap; }
  .btn:hover:not(:disabled) { background: #273549; border-color: #4f6483; }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-primary { background: #0284c7; border-color: #0ea5e9; color: #fff; }
  .btn-primary:hover:not(:disabled) { background: #0369a1; }
  .btn-steer { background: #b45309; border-color: var(--amber); color: #fff; }
  .btn-steer:hover:not(:disabled) { background: #92400e; }
  .btn-approve { background: #059669; border-color: var(--emerald); color: #fff; }
  .btn-approve:hover:not(:disabled) { background: #047857; }
  .btn-deny { background: #be123c; border-color: var(--rose); color: #fff; }
  .btn-deny:hover:not(:disabled) { background: #9f1239; }
  .btn-ghost { background: transparent; border-color: var(--border); color: var(--text-dim); padding: 4px 9px; font-size: 12px; }

  .session-list { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 6px; }
  .session-item { padding: 10px 11px; border-radius: 9px; border: 1px solid transparent; background: var(--surface-2); cursor: pointer; transition: border-color 0.12s, background 0.12s; }
  .session-item:hover { border-color: var(--border-strong); }
  .session-item.active { border-color: var(--sky); background: rgba(56, 189, 248, 0.08); }
  .session-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .session-title { font-weight: 600; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .session-meta { margin-top: 5px; font-family: var(--mono); font-size: 11px; color: var(--text-muted); display: flex; justify-content: space-between; gap: 8px; }
  .status-badge { font-family: var(--mono); font-size: 10.5px; font-weight: 700; padding: 2px 7px; border-radius: 999px; text-transform: uppercase; letter-spacing: 0.02em; flex-shrink: 0; }
  .status-idle { background: rgba(148, 163, 184, 0.14); color: var(--text-dim); }
  .status-running { background: var(--sky-bg); color: var(--sky); }
  .status-waiting_hitl { background: var(--amber-bg); color: var(--amber); animation: pulse 1.6s infinite; }
  .status-error { background: var(--rose-bg); color: var(--rose); }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.55; } }

  /* Main Workspace */
  .main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  .metrics-strip { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; padding: 12px 16px; background: var(--surface); border-bottom: 1px solid var(--border); }
  .metric-card { background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; padding: 10px 12px; min-width: 0; }
  .metric-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted); display: flex; justify-content: space-between; align-items: center; gap: 4px; }
  .metric-val { font-family: var(--mono); font-size: 16px; font-weight: 700; margin-top: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .metric-sub { font-family: var(--mono); font-size: 11px; color: var(--text-dim); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pill-ok { background: var(--emerald-bg); color: var(--emerald); padding: 1px 6px; border-radius: 999px; font-family: var(--mono); font-size: 10px; font-weight: 700; }
  .pill-bad { background: var(--rose-bg); color: var(--rose); padding: 1px 6px; border-radius: 999px; font-family: var(--mono); font-size: 10px; font-weight: 700; }
  .pill-warn { background: var(--amber-bg); color: var(--amber); padding: 1px 6px; border-radius: 999px; font-family: var(--mono); font-size: 10px; font-weight: 700; }
  .bar-track { height: 4px; background: var(--bg); border-radius: 999px; overflow: hidden; margin-top: 6px; }
  .bar-fill { height: 100%; background: linear-gradient(90deg, #0ea5e9, #10b981); width: 0%; transition: width 0.25s; }

  .sse-bar { padding: 8px 16px; background: #0d1424; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: 12px; color: var(--text-dim); }
  .sse-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .sse-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--text-muted); }
  .sse-dot.connected { background: var(--emerald); box-shadow: 0 0 6px var(--emerald); }
  .sse-dot.reconnecting { background: var(--amber); }
  .mono { font-family: var(--mono); }

  /* Async HITL Banner */
  .hitl-banner { margin: 12px 16px 0; padding: 14px 16px; border-radius: 10px; border: 1.5px solid var(--amber); background: linear-gradient(135deg, rgba(245, 158, 11, 0.14), rgba(180, 83, 9, 0.08)); display: none; flex-direction: column; gap: 10px; }
  .hitl-banner.visible { display: flex; }
  .hitl-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .hitl-title { font-weight: 700; color: #fcd34d; display: flex; align-items: center; gap: 8px; }
  .hitl-args { margin: 0; padding: 10px 12px; border-radius: 7px; background: rgba(9, 14, 26, 0.85); border: 1px solid rgba(245, 158, 11, 0.35); font-family: var(--mono); font-size: 12px; color: #f8fafc; max-height: 180px; overflow: auto; white-space: pre-wrap; word-break: break-word; }
  .hitl-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .hitl-actions input { flex: 1; min-width: 180px; }

  /* Timeline */
  .timeline { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 10px; }
  .empty-state { margin: auto; text-align: center; max-width: 440px; color: var(--text-dim); }
  .empty-state h2 { color: var(--text); font-size: 18px; margin: 0 0 8px; }
  .ev-card { border-radius: 10px; border: 1px solid var(--border); background: var(--surface); padding: 11px 14px; }
  .ev-card.role-user { background: rgba(56, 189, 248, 0.07); border-color: rgba(56, 189, 248, 0.28); }
  .ev-card.role-assistant { background: var(--surface-2); border-color: var(--border-strong); }
  .ev-card.role-tool { background: #0d1526; border-color: #243248; }
  .ev-card.kind-compaction { background: rgba(245, 158, 11, 0.08); border-color: rgba(245, 158, 11, 0.4); }
  .ev-card.kind-alert { background: rgba(244, 63, 94, 0.09); border-color: rgba(244, 63, 94, 0.45); }
  .ev-card.kind-hitl { background: rgba(167, 139, 250, 0.08); border-color: rgba(167, 139, 250, 0.4); }
  .ev-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; font-size: 11.5px; color: var(--text-muted); }
  .ev-tag { font-family: var(--mono); font-weight: 700; text-transform: uppercase; font-size: 11px; color: var(--sky); }
  .ev-body { white-space: pre-wrap; word-break: break-word; font-size: 13.5px; color: var(--text); }
  .ev-pre { margin: 6px 0 0; padding: 9px 11px; border-radius: 7px; background: var(--bg); border: 1px solid var(--border); font-family: var(--mono); font-size: 12px; color: #cbd5e1; max-height: 260px; overflow: auto; white-space: pre-wrap; word-break: break-word; }
  .trace-pill { align-self: flex-start; font-family: var(--mono); font-size: 11.5px; color: var(--text-dim); background: var(--surface); border: 1px solid var(--border); border-radius: 999px; padding: 3px 10px; display: inline-flex; align-items: center; gap: 8px; }
  .offload-chip { display: inline-block; margin-top: 6px; font-family: var(--mono); font-size: 11px; padding: 2px 8px; border-radius: 6px; background: var(--violet-bg); color: var(--violet); border: 1px solid rgba(167, 139, 250, 0.35); }
  .meta-chip { display: inline-block; margin-top: 6px; font-family: var(--mono); font-size: 11px; padding: 2px 8px; border-radius: 6px; background: var(--surface-3); color: var(--text-dim); }

  /* Composer */
  .composer-wrap { padding: 12px 16px 14px; background: var(--surface); border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
  .quick-chips { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .chip { cursor: pointer; font-size: 11.5px; color: var(--text-dim); background: var(--surface-2); border: 1px solid var(--border); border-radius: 999px; padding: 3px 10px; }
  .chip:hover { color: var(--text); border-color: var(--sky); }
  .composer-row { display: flex; gap: 10px; align-items: flex-end; }
  .composer-input { flex: 1; min-height: 44px; max-height: 140px; resize: vertical; background: var(--bg); color: var(--text); border: 1px solid var(--border-strong); border-radius: 9px; padding: 10px 12px; font-family: var(--sans); font-size: 13.5px; outline: none; }
  .composer-input:focus { border-color: var(--sky); }
  .composer-hint { font-size: 11.5px; color: var(--text-muted); display: flex; justify-content: space-between; }

  @media (max-width: 980px) {
    .app { grid-template-columns: 1fr; }
    .sidebar { display: none; }
    .metrics-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
</style>
</head>
<body>
<div class="app">
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-title"><span class="brand-dot"></span>mini-release-harness</div>
      <span class="mode-pill" id="modeBadge">${modeLabel}</span>
    </div>
    <div class="new-session-box">
      <input class="input-sm" id="newSessionTitle" placeholder="Session title (optional)" maxlength="64">
      <button class="btn btn-primary" id="btnNewSession">+ New</button>
    </div>
    <div class="session-list" id="sessionList"></div>
  </aside>

  <main class="main">
    <section class="metrics-strip">
      <div class="metric-card">
        <div class="metric-label"><span>Prefix SHA-256</span><span id="driftBadge" class="pill-ok">ZERO DRIFT</span></div>
        <div class="metric-val mono" id="metricPrefix">—</div>
        <div class="metric-sub" id="metricDriftSub">0 drifts</div>
      </div>
      <div class="metric-card">
        <div class="metric-label"><span>KV-Cache Hit %</span></div>
        <div class="metric-val" id="metricCacheRate">0.0%</div>
        <div class="bar-track"><div class="bar-fill" id="cacheBar"></div></div>
        <div class="metric-sub" id="metricCacheSub">0 / 0 prompt tok</div>
      </div>
      <div class="metric-card">
        <div class="metric-label"><span>Turn P95 (ms)</span></div>
        <div class="metric-val" id="metricP95">0 ms</div>
        <div class="metric-sub" id="metricTurnsSub">0 turns</div>
      </div>
      <div class="metric-card">
        <div class="metric-label"><span>Tokens &amp; Est. Cost</span></div>
        <div class="metric-val" id="metricTokens">0</div>
        <div class="metric-sub" id="metricCost">$0.000000</div>
      </div>
      <div class="metric-card">
        <div class="metric-label"><span>Compactions / Breakers</span></div>
        <div class="metric-val" id="metricSafety">0 / 0</div>
        <div class="metric-sub" id="metricStatusSub">status: idle</div>
      </div>
    </section>

    <div class="sse-bar">
      <div class="sse-left">
        <span class="sse-dot" id="sseDot"></span>
        <span id="sseStatus">No session selected</span>
        <span class="mono" id="sseLastId">Last-Event-ID: #0</span>
      </div>
      <div style="display:flex;gap:8px;align-items:center;">
        <button class="btn btn-ghost" id="btnReconnect" disabled>Reconnect SSE</button>
        <button class="btn btn-deny" id="btnAbort" style="padding:4px 10px;font-size:12px;" disabled>Abort Run</button>
      </div>
    </div>

    <section class="hitl-banner" id="hitlBanner" aria-live="assertive">
      <div class="hitl-head">
        <div class="hitl-title">⚠ ASYNC HITL APPROVAL REQUIRED · <span class="mono" id="hitlToolName"></span></div>
        <span class="pill-warn" id="hitlCountdown">Fail-Closed</span>
      </div>
      <div style="font-size:12.5px;color:#fde68a;" id="hitlReason"></div>
      <pre class="hitl-args" id="hitlArgs"></pre>
      <div class="hitl-actions">
        <input class="input-sm" id="hitlComment" placeholder="Optional operator reason / note">
        <button class="btn btn-approve" id="btnHitlApprove">Approve &amp; Execute</button>
        <button class="btn btn-deny" id="btnHitlDeny">Deny (Fail-Closed)</button>
      </div>
    </section>

    <section class="timeline" id="timeline">
      <div class="empty-state">
        <h2>Multi-Session Harness Console</h2>
        <p>Create a session on the left to stream live SSE turns, watch KV-cache prefix stability, steer mid-run, and approve high-risk HITL tool calls asynchronously.</p>
      </div>
    </section>

    <section class="composer-wrap">
      <div class="quick-chips">
        <span style="font-size:11.5px;color:var(--text-muted);">Quick prompts:</span>
        <button class="chip" data-prompt="Load skills/release-warroom.md, run collect_release_context, and prepare a release draft for v0.1.0-rc1.">Release Warroom + HITL</button>
        <button class="chip" data-prompt="Load skills/pr-review.md and review the latest repository changes with verified file:line evidence.">PR Review (Read-only)</button>
        <button class="chip" data-prompt="Pivot: skip remaining checks and summarize top 2 release risks concisely.">Mid-run Steering Prompt</button>
      </div>
      <div class="composer-row">
        <textarea class="composer-input" id="composerInput" rows="2" placeholder="Select or create a session to send a prompt..."></textarea>
        <button class="btn btn-primary" id="btnSend" style="height:44px;min-width:128px;">Send</button>
      </div>
      <div class="composer-hint">
        <span id="composerHint">Cmd/Ctrl + Enter to send · Sending while running queues mid-run steering</span>
        <span class="mono" id="activeSessionLabel"></span>
      </div>
    </section>
  </main>
</div>

<script>
(() => {
  const state = {
    sessions: [],
    activeId: null,
    activeDetail: null,
    sse: null,
    lastSeq: 0,
    seenSeqs: new Set(),
    pendingHitl: [],
    hitlTimer: null,
    refreshTimer: null,
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  async function api(url, opts) {
    const res = await fetch(url, { headers: { "Content-Type": "application/json" }, ...opts });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    return data;
  }

  function formatPct(ratio) {
    return ((Number(ratio) || 0) * 100).toFixed(1) + "%";
  }

  function renderSessions() {
    const list = $("sessionList");
    if (!state.sessions.length) {
      list.innerHTML = '<div style="padding:16px;text-align:center;color:var(--text-muted);font-size:12.5px;">No sessions yet.<br>Click <b>+ New</b> to start.</div>';
      return;
    }
    list.innerHTML = state.sessions.map((s) => {
      const active = s.sessionId === state.activeId ? " active" : "";
      return '<div class="session-item' + active + '" data-id="' + esc(s.sessionId) + '">'
        + '<div class="session-row">'
        + '<span class="session-title" title="' + esc(s.title) + '">' + esc(s.title) + '</span>'
        + '<span class="status-badge status-' + esc(s.status) + '">' + esc(s.status) + '</span>'
        + '</div>'
        + '<div class="session-meta">'
        + '<span>' + esc(s.sessionId.slice(0, 18)) + '</span>'
        + '<span>' + s.turnCount + 't · ' + formatPct(s.kvCacheHitRate) + '</span>'
        + '</div>'
        + '</div>';
    }).join("");
    list.querySelectorAll(".session-item").forEach((el) => {
      el.addEventListener("click", () => selectSession(el.dataset.id));
    });
  }

  function renderMetrics(detail) {
    const m = detail?.metrics;
    const status = detail?.status || "idle";
    $("metricPrefix").textContent = m?.prefixHash ? m.prefixHash.slice(0, 14) + "…" : "—";
    $("metricPrefix").title = m?.prefixHash || "";
    const driftCount = m?.prefixDriftCount || 0;
    const driftBadge = $("driftBadge");
    driftBadge.className = driftCount === 0 ? "pill-ok" : "pill-bad";
    driftBadge.textContent = driftCount === 0 ? "ZERO DRIFT" : "DRIFT (" + driftCount + ")";
    $("metricDriftSub").textContent = driftCount === 0 ? "KV prefix locked" : driftCount + " prefix drift(s)";

    const rate = Number(m?.kvCacheHitRate || 0);
    $("metricCacheRate").textContent = formatPct(rate);
    $("cacheBar").style.width = Math.min(100, Math.round(rate * 100)) + "%";
    $("metricCacheSub").textContent = (m?.cachedTokens || 0) + " / " + (m?.promptTokens || 0) + " prompt tok";

    $("metricP95").textContent = (m?.p95LatencyMs || 0) + " ms";
    $("metricTurnsSub").textContent = (m?.turnCount || 0) + " turns";

    $("metricTokens").textContent = String(m?.totalTokens || 0);
    $("metricCost").textContent = "$" + Number(m?.estimatedCostUsd || 0).toFixed(6);

    $("metricSafety").textContent = (m?.compactionCount || 0) + " / " + (m?.circuitBreakerCount || 0);
    $("metricStatusSub").textContent = "status: " + status;

    const btnSend = $("btnSend");
    const btnAbort = $("btnAbort");
    const input = $("composerInput");
    btnAbort.disabled = !(status === "running" || status === "waiting_hitl");
    if (!state.activeId) {
      btnSend.disabled = true;
      btnSend.className = "btn btn-primary";
      btnSend.textContent = "Send";
      input.disabled = true;
      input.placeholder = "Select or create a session first...";
    } else if (status === "waiting_hitl") {
      btnSend.disabled = true;
      btnSend.className = "btn btn-primary";
      btnSend.textContent = "Awaiting HITL";
      input.disabled = true;
      input.placeholder = "Resolve the pending HITL approval banner above before sending a new message...";
    } else if (status === "running") {
      btnSend.disabled = false;
      btnSend.className = "btn btn-steer";
      btnSend.textContent = "Send Steering";
      input.disabled = false;
      input.placeholder = "Session is running — type mid-run steering guidance to redirect the agent...";
    } else {
      btnSend.disabled = false;
      btnSend.className = "btn btn-primary";
      btnSend.textContent = "Send";
      input.disabled = false;
      input.placeholder = "Ask mini-release-harness to review a PR, assess release readiness, or draft release notes...";
    }
    $("activeSessionLabel").textContent = state.activeId ? ("session: " + state.activeId) : "";
  }

  function renderHitlBanner() {
    const banner = $("hitlBanner");
    clearInterval(state.hitlTimer);
    const current = state.pendingHitl[0];
    if (!current) {
      banner.classList.remove("visible");
      return;
    }
    banner.classList.add("visible");
    $("hitlToolName").textContent = current.toolName + " (" + current.approvalId + ")";
    $("hitlReason").textContent = current.reason || "High-risk tool execution requires explicit human approval.";
    $("hitlArgs").textContent = JSON.stringify(current.args ?? {}, null, 2);
    const updateCountdown = () => {
      if (!current.expiresAt) return;
      const remainMs = Math.max(0, new Date(current.expiresAt).getTime() - Date.now());
      $("hitlCountdown").textContent = "Fail-Closed in " + Math.ceil(remainMs / 1000) + "s";
    };
    updateCountdown();
    state.hitlTimer = setInterval(updateCountdown, 1000);
  }

  function appendEventCard(ev) {
    if (state.seenSeqs.has(ev.seq)) return;
    state.seenSeqs.add(ev.seq);
    if (ev.seq > state.lastSeq) {
      state.lastSeq = ev.seq;
      $("sseLastId").textContent = "Last-Event-ID: #" + state.lastSeq;
    }

    const timeline = $("timeline");
    const empty = timeline.querySelector(".empty-state");
    if (empty) empty.remove();

    const tsShort = ev.ts ? ev.ts.slice(11, 19) : "";
    const el = document.createElement("div");

    if (ev.type === "session_meta") {
      el.className = "trace-pill";
      el.innerHTML = '<span>#' + ev.seq + '</span><span>Session initialized</span><span style="color:var(--text-muted)">' + esc(ev.workspaceRoot || "") + '</span>';
    } else if (ev.type === "message") {
      const m = ev.message;
      el.className = "ev-card role-" + (m.role || "assistant");
      let bodyHtml = "";
      if (m.role === "user") {
        const raw = m.content || "";
        const stripped = raw.replace(/<runtime_metadata>[\\s\\S]*?<\\/runtime_metadata>/g, "").trim();
        const hasMeta = raw.includes("<runtime_metadata>");
        bodyHtml = '<div class="ev-body">' + esc(stripped || raw) + '</div>'
          + (hasMeta ? '<div class="meta-chip">+ runtime_metadata (dynamic tail, prefix untouched)</div>' : "");
      } else if (m.role === "assistant") {
        if (m.content) bodyHtml += '<div class="ev-body">' + esc(m.content) + '</div>';
        if (m.tool_calls?.length) {
          for (const tc of m.tool_calls) {
            let prettyArgs = tc.arguments;
            try { prettyArgs = JSON.stringify(JSON.parse(tc.arguments), null, 2); } catch {}
            bodyHtml += '<pre class="ev-pre">tool_call: ' + esc(tc.name) + ' (' + esc(tc.id) + ')\\n' + esc(prettyArgs) + '</pre>';
          }
        }
      } else if (m.role === "tool") {
        const txt = m.content || "";
        const offloadMatch = txt.match(/Full output offloaded to ([^\\s\\]]+)/);
        bodyHtml = '<pre class="ev-pre">' + esc(txt) + '</pre>'
          + (offloadMatch ? '<div class="offload-chip">Offload Pointer: ' + esc(offloadMatch[1]) + '</div>' : "");
      }
      const roleLabel = m.role === "tool" ? ("tool · " + (m.name || "")) : (m.synthetic ? (m.role + " · synthetic") : m.role);
      el.innerHTML = '<div class="ev-head"><span class="ev-tag">' + esc(roleLabel) + '</span><span class="mono">#' + ev.seq + ' · ' + esc(tsShort) + '</span></div>' + bodyHtml;
    } else if (ev.type === "turn_metrics") {
      const rate = ev.usage.promptTokens > 0 ? ((ev.usage.cachedTokens / ev.usage.promptTokens) * 100).toFixed(1) : "0.0";
      el.className = "trace-pill";
      el.innerHTML = '<span>#' + ev.seq + '</span><span style="color:var(--sky)">Turn ' + ev.turn + '</span><span>' + ev.latencyMs + 'ms</span><span>Cache ' + rate + '%</span><span>tok ' + ev.usage.totalTokens + '</span><span>prefix ' + esc((ev.prefixHash || "").slice(0, 10)) + '</span>';
    } else if (ev.type === "usage") {
      return; // turn_metrics renders the compact per-turn pill; usage feeds metrics strip
    } else if (ev.type === "compaction") {
      el.className = "ev-card kind-compaction";
      el.innerHTML = '<div class="ev-head"><span class="ev-tag" style="color:var(--amber)">COMPACTION (&gt;75% BLOCK)</span><span class="mono">#' + ev.seq + ' · dropped ' + ev.droppedCount + ' msgs</span></div>'
        + '<pre class="ev-pre">' + esc(ev.summary) + '</pre>';
    } else if (ev.type === "prefix_drift") {
      el.className = "ev-card kind-alert";
      el.innerHTML = '<div class="ev-head"><span class="ev-tag" style="color:var(--rose)">PREFIX DRIFT ALERT</span><span class="mono">#' + ev.seq + ' · Turn ' + ev.turn + '</span></div>'
        + '<div class="ev-body mono">expected=' + esc(ev.expectedHash) + '\\nactual=' + esc(ev.actualHash) + '</div>';
    } else if (ev.type === "tool_intercepted") {
      el.className = "ev-card kind-alert";
      el.innerHTML = '<div class="ev-head"><span class="ev-tag" style="color:var(--rose)">TOOL INTERCEPTED</span><span class="mono">#' + ev.seq + ' · ' + esc(ev.toolName) + '</span></div>'
        + '<div class="ev-body">' + esc(ev.reason) + '</div>';
    } else if (ev.type === "circuit_breaker") {
      el.className = "ev-card kind-alert";
      el.innerHTML = '<div class="ev-head"><span class="ev-tag" style="color:var(--rose)">CIRCUIT BREAKER TRIPPED</span><span class="mono">#' + ev.seq + ' · ' + esc(ev.toolName) + ' (' + ev.consecutiveFailures + 'x)</span></div>'
        + '<div class="ev-body">' + esc(ev.reason) + '</div>';
    } else if (ev.type === "hitl_required") {
      el.className = "ev-card kind-hitl";
      el.innerHTML = '<div class="ev-head"><span class="ev-tag" style="color:var(--amber)">HITL REQUIRED</span><span class="mono">#' + ev.seq + ' · ' + esc(ev.toolName) + ' · ' + esc(ev.approvalId) + '</span></div>'
        + '<div class="ev-body">' + esc(ev.reason) + '</div>';
    } else if (ev.type === "hitl_resolved") {
      el.className = "ev-card kind-hitl";
      const badge = ev.approved ? '<span class="pill-ok">APPROVED</span>' : '<span class="pill-bad">' + (ev.timedOut ? 'TIMED OUT (DENIED)' : 'DENIED') + '</span>';
      el.innerHTML = '<div class="ev-head"><span class="ev-tag" style="color:var(--violet)">HITL RESOLVED</span><span>' + badge + '</span></div>'
        + '<div class="ev-body">' + esc(ev.toolName) + ' (' + esc(ev.approvalId) + '): ' + esc(ev.reason) + '</div>';
    } else if (ev.type === "run_completed") {
      el.className = "trace-pill";
      el.innerHTML = '<span>#' + ev.seq + '</span><span style="color:var(--emerald)">Run completed</span><span>stop=' + esc(ev.stopReason) + '</span><span>turns=' + ev.turns + '</span><span>cache=' + formatPct(ev.cacheHitRate) + '</span>';
    } else if (ev.type === "run_error") {
      el.className = "ev-card kind-alert";
      el.innerHTML = '<div class="ev-head"><span class="ev-tag" style="color:var(--rose)">RUN ERROR</span><span class="mono">#' + ev.seq + '</span></div>'
        + '<div class="ev-body">' + esc(ev.message) + '</div>';
    } else {
      el.className = "trace-pill";
      el.textContent = "#" + ev.seq + " " + ev.type;
    }

    timeline.appendChild(el);
    timeline.scrollTop = timeline.scrollHeight;
  }

  function closeSse() {
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }
  }

  function scheduleRefresh() {
    if (state.refreshTimer) clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = null;
      refreshActiveDetail();
      refreshSessions();
    }, 100);
  }

  function connectSse(sessionId, fromSeq) {
    closeSse();
    const url = "/api/sessions/" + encodeURIComponent(sessionId) + "/events?lastEventId=" + encodeURIComponent(String(fromSeq || 0));
    const es = new EventSource(url);
    state.sse = es;
    $("sseDot").className = "sse-dot reconnecting";
    $("sseStatus").textContent = "Connecting SSE (" + sessionId + ")...";
    $("btnReconnect").disabled = false;

    es.onopen = () => {
      if (state.activeId !== sessionId || state.sse !== es) return;
      $("sseDot").className = "sse-dot connected";
      $("sseStatus").textContent = "SSE Connected · " + sessionId;
    };
    es.onerror = () => {
      if (state.activeId !== sessionId || state.sse !== es) return;
      $("sseDot").className = "sse-dot reconnecting";
      $("sseStatus").textContent = "SSE Reconnecting (Last-Event-ID #" + state.lastSeq + ")...";
    };

    const eventTypes = [
      "session_meta", "message", "usage", "compaction", "prefix_drift",
      "tool_intercepted", "circuit_breaker", "hitl_required", "hitl_resolved",
      "turn_metrics", "run_completed", "run_error"
    ];
    for (const t of eventTypes) {
      es.addEventListener(t, (msg) => {
        if (state.activeId !== sessionId || state.sse !== es) return;
        try {
          const ev = JSON.parse(msg.data);
          appendEventCard(ev);
          if (ev.type === "hitl_required") {
            if (!state.pendingHitl.some((h) => h.approvalId === ev.approvalId)) {
              state.pendingHitl.push({
                approvalId: ev.approvalId,
                toolCallId: ev.toolCallId,
                toolName: ev.toolName,
                args: ev.args,
                reason: ev.reason,
                timeoutMs: ev.timeoutMs,
                expiresAt: ev.expiresAt,
              });
            }
            renderHitlBanner();
          } else if (ev.type === "hitl_resolved") {
            state.pendingHitl = state.pendingHitl.filter((h) => h.approvalId !== ev.approvalId);
            renderHitlBanner();
          }
          if (["usage", "turn_metrics", "prefix_drift", "compaction", "circuit_breaker", "hitl_required", "hitl_resolved", "run_completed", "run_error"].includes(ev.type)) {
            scheduleRefresh();
          }
        } catch {}
      });
    }
  }

  async function refreshSessions() {
    try {
      const data = await api("/api/sessions");
      state.sessions = data.sessions || [];
      renderSessions();
    } catch {}
  }

  async function refreshActiveDetail() {
    const targetId = state.activeId;
    if (!targetId) return;
    try {
      const detail = await api("/api/sessions/" + encodeURIComponent(targetId));
      if (state.activeId !== targetId) return;
      state.activeDetail = detail;
      state.pendingHitl = detail.pendingHitl || [];
      renderMetrics(detail);
      renderHitlBanner();
    } catch {}
  }

  async function selectSession(sessionId) {
    closeSse();
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
    state.activeId = sessionId;
    state.lastSeq = 0;
    state.seenSeqs.clear();
    state.pendingHitl = [];
    $("timeline").innerHTML = "";
    $("sseLastId").textContent = "Last-Event-ID: #0";
    renderHitlBanner();
    renderSessions();
    await refreshActiveDetail();
    if (state.activeId !== sessionId) return;
    connectSse(sessionId, 0);
  }

  async function createSession() {
    const title = $("newSessionTitle").value.trim();
    const created = await api("/api/sessions", {
      method: "POST",
      body: JSON.stringify(title ? { title } : {}),
    });
    $("newSessionTitle").value = "";
    await refreshSessions();
    await selectSession(created.sessionId);
  }

  async function sendMessage() {
    const content = $("composerInput").value.trim();
    if (!content) return;
    if (!state.activeId) await createSession();
    $("composerInput").value = "";
    try {
      const res = await api("/api/sessions/" + encodeURIComponent(state.activeId) + "/messages", {
        method: "POST",
        body: JSON.stringify({ content }),
      });
      $("composerHint").textContent = res.queued === "steering"
        ? "Queued into live steering queue!"
        : "Run started asynchronously (HTTP 202 Accepted)";
      await refreshActiveDetail();
      await refreshSessions();
    } catch (err) {
      $("composerHint").textContent = "Error: " + err.message;
    }
  }

  async function resolveHitl(approved) {
    const current = state.pendingHitl[0];
    if (!current || !state.activeId) return;
    const reason = $("hitlComment").value.trim() || (approved ? "Approved by dashboard operator" : "Denied by dashboard operator");
    $("hitlComment").value = "";
    try {
      await api("/api/sessions/" + encodeURIComponent(state.activeId) + "/hitl/" + encodeURIComponent(current.approvalId), {
        method: "POST",
        body: JSON.stringify({ approved, reason }),
      });
      state.pendingHitl = state.pendingHitl.filter((h) => h.approvalId !== current.approvalId);
      renderHitlBanner();
      await refreshActiveDetail();
      await refreshSessions();
    } catch (err) {
      $("composerHint").textContent = "HITL Error: " + err.message;
    }
  }

  $("btnNewSession").addEventListener("click", () => createSession().catch((e) => { $("composerHint").textContent = e.message; }));
  $("newSessionTitle").addEventListener("keydown", (e) => { if (e.key === "Enter") createSession().catch(() => {}); });
  $("btnSend").addEventListener("click", () => sendMessage());
  $("composerInput").addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); sendMessage(); } });
  $("btnHitlApprove").addEventListener("click", () => resolveHitl(true));
  $("btnHitlDeny").addEventListener("click", () => resolveHitl(false));
  $("btnReconnect").addEventListener("click", () => { if (state.activeId) connectSse(state.activeId, state.lastSeq); });
  $("btnAbort").addEventListener("click", async () => {
    if (!state.activeId) return;
    await api("/api/sessions/" + encodeURIComponent(state.activeId) + "/abort", { method: "POST" }).catch(() => {});
    await refreshActiveDetail();
    await refreshSessions();
  });
  document.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      $("composerInput").value = chip.dataset.prompt || "";
      $("composerInput").focus();
    });
  });

  (async function init() {
    await refreshSessions();
    if (state.sessions.length > 0) {
      await selectSession(state.sessions[0].sessionId);
    } else {
      renderMetrics(null);
    }
    setInterval(refreshSessions, 4000);
  })();
})();
</script>
</body>
</html>`;
}
