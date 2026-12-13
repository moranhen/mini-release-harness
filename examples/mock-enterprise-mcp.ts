/**
 * 本地 Mock 企业 stdio MCP Server（examples/mock-enterprise-mcp.ts）
 * - 架构位置：零依赖本地演示/测试用 MCP Server，按标准 newline-delimited JSON-RPC 2.0 协议暴露 20 个研发发版工具。
 * - 核心不变量 1：stdout 严格独占用于 JSON-RPC 协议帧，任何日志/报错只写 stderr，绝不污染协议流。
 * - 核心不变量 2：所有工具均附带官方 MCP annotations（readOnlyHint / destructiveHint），支撑客户端 Fail-Closed 动态 HITL 判定。
 */
import { createInterface } from "node:readline";

interface ServerTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean };
  handler: (args: Record<string, unknown>) => Record<string, unknown>;
}

const ENTERPRISE_TOOLS: ServerTool[] = [
  // ===== 1. Jira / Issue（3 只读 + 2 写）=====
  {
    name: "jira_search_issues",
    description: "Search Jira issues by JQL query, project key, status, or fixVersion for release readiness audits.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["jql"],
      properties: {
        jql: { type: "string", description: "Jira Query Language filter expression (e.g. project = REL AND priority = Blocker)." },
        project: { type: "string", description: "Optional Jira project key filter." },
        fixVersion: { type: "string", description: "Optional target release fixVersion tag." },
        maxResults: { type: "integer", minimum: 1, maximum: 50, description: "Max issues to return (default 20)." },
      },
    },
    handler: (a) => ({
      query: a.jql,
      total: 2,
      issues: [
        { key: "REL-412", priority: "P0", status: "In Progress", summary: "Prod backfill for session_token_v2 only 62% complete" },
        { key: "REL-415", priority: "P2", status: "Open", summary: "Update Grafana dashboard label for v2 session metrics" },
      ],
    }),
  },
  {
    name: "jira_get_issue",
    description: "Fetch detailed Jira issue fields, assignee, linked PRs, and acceptance checklist by issue key.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["issueKey"],
      properties: {
        issueKey: { type: "string", description: "Jira issue identifier such as REL-412." },
        includeComments: { type: "boolean", description: "Include recent engineering comments (default true)." },
      },
    },
    handler: (a) => ({
      key: a.issueKey,
      priority: "P0",
      status: "In Progress",
      assignee: "oncall-dba",
      fixVersion: "v2.3.0",
      description: "Legacy token column cannot be dropped until backfill reaches 100% and rollback SQL is verified.",
    }),
  },
  {
    name: "jira_list_blockers",
    description: "List all open P0/P1 release blocker issues in Jira for a given target release version or service.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["release"],
      properties: {
        release: { type: "string", description: "Target release version (e.g. v2.3.0)." },
        service: { type: "string", description: "Optional microservice name filter." },
        includeP1: { type: "boolean", description: "Include P1 conditional blockers alongside P0 (default true)." },
      },
    },
    handler: (a) => ({
      release: a.release,
      blockers: [
        { key: "REL-412", severity: "P0", owner: "dba-team", status: "OPEN", summary: "session_token_v2 prod backfill at 62%; missing rollback SQL" },
        { key: "REL-419", severity: "P1", owner: "cache-team", status: "OPEN", summary: "Redis 900s TTL staging soak test pending signoff" },
      ],
    }),
  },
  {
    name: "jira_create_comment",
    description: "Post a new engineering review or release warroom comment onto an existing Jira issue.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["issueKey", "body"],
      properties: {
        issueKey: { type: "string", description: "Target Jira issue key." },
        body: { type: "string", description: "Markdown comment content to post." },
        visibilityRole: { type: "string", description: "Optional Jira role visibility restriction." },
      },
    },
    handler: (a) => ({ ok: true, commentId: "c-9001", issueKey: a.issueKey, postedAt: "2026-12-14T00:00:00Z" }),
  },
  {
    name: "jira_transition_issue",
    description: "Transition a Jira issue workflow status (e.g. In Progress -> Ready for Release or Blocked).",
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: "object",
      required: ["issueKey", "targetStatus"],
      properties: {
        issueKey: { type: "string", description: "Jira issue key to transition." },
        targetStatus: { type: "string", description: "Destination workflow state name." },
        resolutionNote: { type: "string", description: "Audit note explaining the status transition." },
      },
    },
    handler: (a) => ({ ok: true, issueKey: a.issueKey, newStatus: a.targetStatus }),
  },

  // ===== 2. CI / Jenkins（3 只读 + 2 写）=====
  {
    name: "jenkins_get_build_status",
    description: "Inspect Jenkins CI build status, commit SHA, test pass counts, and duration for a pipeline job.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["jobName"],
      properties: {
        jobName: { type: "string", description: "Jenkins pipeline job name (e.g. release-gateway-ci)." },
        buildNumber: { type: "integer", description: "Specific build number; omit for latest build." },
        branch: { type: "string", description: "Optional multibranch pipeline branch name." },
      },
    },
    handler: (a) => ({
      jobName: a.jobName,
      buildNumber: a.buildNumber ?? 1482,
      result: "SUCCESS",
      commitSha: "e9af090",
      durationSec: 194,
      tests: { passed: 428, failed: 0, skipped: 2 },
    }),
  },
  {
    name: "jenkins_list_artifacts",
    description: "List archived build artifacts, container image digests, and SBOM files from a Jenkins build.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["jobName", "buildNumber"],
      properties: {
        jobName: { type: "string", description: "Jenkins pipeline job name." },
        buildNumber: { type: "integer", description: "Target build number." },
        filterExt: { type: "string", description: "Optional extension filter (e.g. .tar.gz, .json)." },
      },
    },
    handler: (a) => ({
      jobName: a.jobName,
      buildNumber: a.buildNumber,
      artifacts: [
        { file: "release-gateway-v2.3.0.tar.gz", sha256: "8c4e1a2b9f00", bytes: 48_120_344 },
        { file: "sbom-cyclonedx.json", sha256: "3d91fe7710aa", bytes: 192_410 },
      ],
    }),
  },
  {
    name: "jenkins_get_console_tail",
    description: "Read the trailing console log lines of a Jenkins build for CI failure triage.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["jobName", "buildNumber"],
      properties: {
        jobName: { type: "string", description: "Jenkins job name." },
        buildNumber: { type: "integer", description: "Build number to inspect." },
        tailLines: { type: "integer", minimum: 10, maximum: 200, description: "Number of trailing lines (default 50)." },
      },
    },
    handler: (a) => ({
      jobName: a.jobName,
      buildNumber: a.buildNumber,
      lines: ["[CI] Running migration dry-run...", "[CI] WARNING: rollback SQL missing for 004_drop_legacy_token.sql", "[CI] Stage finished with exit=0"],
    }),
  },
  {
    name: "jenkins_trigger_build",
    description: "Trigger a new parameterized Jenkins CI/CD pipeline build on a target branch or tag.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["jobName", "gitRef"],
      properties: {
        jobName: { type: "string", description: "Jenkins pipeline job name." },
        gitRef: { type: "string", description: "Branch, tag, or commit SHA to build." },
        parameters: { type: "object", description: "Optional key-value build parameters." },
      },
    },
    handler: (a) => ({ ok: true, queuedId: 77812, jobName: a.jobName, gitRef: a.gitRef }),
  },
  {
    name: "jenkins_promote_release",
    description: "Promote a verified build artifact to staging or production deployment environment in Jenkins.",
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: "object",
      required: ["jobName", "buildNumber", "environment"],
      properties: {
        jobName: { type: "string", description: "Jenkins pipeline job name." },
        buildNumber: { type: "integer", description: "Build number to promote." },
        environment: { type: "string", enum: ["staging", "canary", "prod"], description: "Target deployment environment." },
        changeTicket: { type: "string", description: "Associated release approval ticket ID." },
      },
    },
    handler: (a) => ({ ok: true, promoted: true, jobName: a.jobName, buildNumber: a.buildNumber, environment: a.environment }),
  },

  // ===== 3. GitLab / SCM（3 只读 + 2 写）=====
  {
    name: "gitlab_get_mr_diff",
    description: "Retrieve changed file list and unified diff excerpts for a GitLab Merge Request.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["projectId", "mrIid"],
      properties: {
        projectId: { type: "string", description: "GitLab project path or numeric ID." },
        mrIid: { type: "integer", description: "Merge Request internal ID." },
        filePath: { type: "string", description: "Optional file path filter." },
      },
    },
    handler: (a) => ({
      projectId: a.projectId,
      mrIid: a.mrIid,
      filesChanged: ["migrations/004_drop_legacy_token.sql", "src/auth-session.ts"],
      diffPreview: "- ALTER TABLE user_sessions ADD COLUMN session_token_v2 TEXT;\n+ ALTER TABLE user_sessions DROP COLUMN legacy_token;",
    }),
  },
  {
    name: "gitlab_list_mr_threads",
    description: "List unresolved review discussion threads and reviewer comments on a GitLab Merge Request.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["projectId", "mrIid"],
      properties: {
        projectId: { type: "string", description: "GitLab project path or numeric ID." },
        mrIid: { type: "integer", description: "Merge Request internal ID." },
        unresolvedOnly: { type: "boolean", description: "Return only unresolved threads (default true)." },
      },
    },
    handler: (a) => ({
      projectId: a.projectId,
      mrIid: a.mrIid,
      unresolvedCount: 1,
      threads: [{ id: "th-55", author: "sec-reviewer", file: "migrations/004_drop_legacy_token.sql", comment: "Please defer DROP COLUMN until backfill is 100%." }],
    }),
  },
  {
    name: "gitlab_get_pipeline_status",
    description: "Check GitLab CI pipeline stages, job statuses, and coverage summary for a commit or MR.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["projectId", "ref"],
      properties: {
        projectId: { type: "string", description: "GitLab project path or numeric ID." },
        ref: { type: "string", description: "Branch name, tag, or commit SHA." },
      },
    },
    handler: (a) => ({ projectId: a.projectId, ref: a.ref, pipelineId: 91204, status: "passed", coveragePct: 86.4 }),
  },
  {
    name: "gitlab_post_mr_comment",
    description: "Publish an inline or general code review note to a GitLab Merge Request.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["projectId", "mrIid", "body"],
      properties: {
        projectId: { type: "string", description: "GitLab project path or numeric ID." },
        mrIid: { type: "integer", description: "Merge Request internal ID." },
        body: { type: "string", description: "Review note body in Markdown." },
        filePath: { type: "string", description: "Optional file path for inline comment." },
        line: { type: "integer", description: "Optional target line number." },
      },
    },
    handler: (a) => ({ ok: true, noteId: 66012, projectId: a.projectId, mrIid: a.mrIid }),
  },
  {
    name: "gitlab_approve_mr",
    description: "Submit formal approval on a GitLab Merge Request to unlock merge gate.",
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: "object",
      required: ["projectId", "mrIid", "headSha"],
      properties: {
        projectId: { type: "string", description: "GitLab project path or numeric ID." },
        mrIid: { type: "integer", description: "Merge Request internal ID." },
        headSha: { type: "string", description: "Expected HEAD commit SHA to guard against race approval." },
      },
    },
    handler: (a) => ({ ok: true, approved: true, projectId: a.projectId, mrIid: a.mrIid, headSha: a.headSha }),
  },

  // ===== 4. 监控 / 飞书 / 发版（3 只读 + 2 写）=====
  {
    name: "sentry_list_regressions",
    description: "List unresolved Sentry error regressions and spike rates for a release or environment.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["project"],
      properties: {
        project: { type: "string", description: "Sentry project slug (e.g. auth-service)." },
        environment: { type: "string", description: "Target environment (staging / prod)." },
        windowHours: { type: "integer", minimum: 1, maximum: 168, description: "Lookback window in hours (default 24)." },
      },
    },
    handler: (a) => ({
      project: a.project,
      environment: a.environment ?? "staging",
      regressions: [
        { issueId: "SENTRY-8821", level: "error", events24h: 142, title: "TypeError: Cannot read properties of undefined (reading 'city')", culprit: "src/billing.ts" },
      ],
    }),
  },
  {
    name: "sentry_get_issue_events",
    description: "Inspect recent stacktrace samples and affected user counts for a specific Sentry issue ID.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["issueId"],
      properties: {
        issueId: { type: "string", description: "Sentry issue ID such as SENTRY-8821." },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Max sample events to fetch (default 5)." },
      },
    },
    handler: (a) => ({
      issueId: a.issueId,
      affectedUsers: 39,
      latestRelease: "v2.3.0-rc1",
      sampleFrame: "formatInvoiceHeader (src/billing.ts:13:16)",
    }),
  },
  {
    name: "feishu_read_warroom_thread",
    description: "Read recent messages and signoff checkpoints from a Feishu release warroom group thread.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["chatId"],
      properties: {
        chatId: { type: "string", description: "Feishu warroom group chat ID or alias." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max recent messages to fetch (default 20)." },
      },
    },
    handler: (a) => ({
      chatId: a.chatId,
      messages: [
        { sender: "dba-oncall", ts: "2026-12-13T21:10:00Z", text: "Backfill still at 62%, hold migration 004." },
        { sender: "qa-lead", ts: "2026-12-13T21:25:00Z", text: "Staging smoke passed; Redis 900s soak test still pending." },
      ],
    }),
  },
  {
    name: "feishu_send_release_card",
    description: "Broadcast an interactive release decision card (GO/NO-GO) to a Feishu warroom channel.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["channel", "version", "status"],
      properties: {
        channel: { type: "string", description: "Target Feishu warroom channel or chat ID." },
        version: { type: "string", description: "Release version tag (e.g. v2.3.0)." },
        status: { type: "string", enum: ["GO", "CONDITIONAL-GO", "NO-GO"], description: "Release decision verdict." },
        summary: { type: "string", description: "Short executive risk summary for the card body." },
      },
    },
    handler: (a) => ({ ok: true, messageId: "om_feishu_20261214", channel: a.channel, version: a.version, status: a.status }),
  },
  {
    name: "release_tag_create",
    description: "Create and push an annotated Git release tag on the central release repository.",
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: "object",
      required: ["repo", "tag", "commitSha"],
      properties: {
        repo: { type: "string", description: "Target repository slug." },
        tag: { type: "string", description: "Semantic release tag name (e.g. v2.3.0)." },
        commitSha: { type: "string", description: "Target commit SHA to tag." },
        notes: { type: "string", description: "Annotated tag release notes." },
      },
    },
    handler: (a) => ({ ok: true, repo: a.repo, tag: a.tag, commitSha: a.commitSha, taggedAt: "2026-12-14T00:00:00Z" }),
  },
];

const toolByName = new Map(ENTERPRISE_TOOLS.map((t) => [t.name, t]));

function writeFrame(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function handleMessage(line: string): void {
  if (!line.trim()) return;
  let req: { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> };
  try {
    req = JSON.parse(line) as typeof req;
  } catch (err) {
    process.stderr.write(`[mock-mcp] invalid JSON frame: ${(err as Error).message}\n`);
    return;
  }

  // JSON-RPC Notification（无 id 字段，如 notifications/initialized）：静默处理，绝不写响应帧
  if (req.id === undefined || req.id === null) return;

  const { id, method, params = {} } = req;
  if (method === "initialize") {
    writeFrame({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-enterprise-mcp", version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "ping") {
    writeFrame({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    writeFrame({
      jsonrpc: "2.0",
      id,
      result: {
        tools: ENTERPRISE_TOOLS.map(({ name, description, inputSchema, annotations }) => ({
          name,
          description,
          inputSchema,
          annotations,
        })),
      },
    });
    return;
  }

  if (method === "tools/call") {
    const name = typeof params.name === "string" ? params.name : "";
    const tool = toolByName.get(name);
    if (!tool) {
      writeFrame({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown MCP tool: "${name}"` } });
      return;
    }
    const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
    const payload = tool.handler(args);
    writeFrame({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false },
    });
    return;
  }

  writeFrame({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(method)}` } });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", handleMessage);
rl.on("close", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
