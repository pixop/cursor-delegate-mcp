#!/usr/bin/env node
import process from "node:process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DEFAULT_MODEL, runDelegate as runDelegateDefault } from "./delegate.js";
import { runDoctor as runDoctorDefault } from "./doctor.js";
import { VERSION, readPackageVersion } from "./version.js";
import { DETACHED } from "./proc.js";
import { PLAN_PRIORITIES, PLAN_STATUSES, TODO_STATUSES } from "./acp-enums.js";
import { createCheckpointStore } from "./checkpoint.js";

const ICON_BASE = `https://raw.githubusercontent.com/andreilungeanu/cursor-delegate-mcp/v${VERSION}/assets`;
/** @type {Array<{ src: string, mimeType: string, sizes: string[], theme: "light" | "dark" }>} */
const SERVER_ICONS = [
  { src: `${ICON_BASE}/logo-light.png`, mimeType: "image/png", sizes: ["1024x1024"], theme: "light" },
  { src: `${ICON_BASE}/logo-dark.png`, mimeType: "image/png", sizes: ["1024x1024"], theme: "dark" },
];

const nodeMajor = Number(process.versions.node.split(".")[0]);
if (nodeMajor < 20) {
  console.error(`cursor-delegate-mcp requires Node 20+ (found ${process.versions.node})`);
  process.exit(1);
}

// sessionId -> the set of delegations currently running on it. A set, not a single handle,
// because a resume can race the turn it resumes: both are live, both are cancellable, and
// keying one handle per id let whichever finished first deregister the other — after which
// cancel reported a running session as already ended.
const inFlight = new Map();
function registerInFlight(map, sessionId, handle) {
  const handles = map.get(sessionId);
  if (handles) handles.add(handle);
  else map.set(sessionId, new Set([handle]));
}
/** @returns {import("@modelcontextprotocol/sdk/types.js").CallToolResult} */
function cancelResult(status, sessionId) {
  return { content: [{ type: "text", text: JSON.stringify({ status, sessionId }) }] };
}
function unregisterInFlight(map, sessionId, handle) {
  const handles = map.get(sessionId);
  if (!handles) return;
  handles.delete(handle);
  if (handles.size === 0) map.delete(sessionId);
}
// Delegations whose session has not opened yet. inFlight is keyed by session id, and that id
// arrives about 3.4s after the agent process does — so between client.start() and session/new
// there is a live, auto-approved agent that the map cannot name. Shutdown walks this too.
// cancel deliberately does not: an id the caller has never been given is not one it can pass.
const pendingDelegations = new Set();

// Session ids seen this process, kept after the turn ends so cancel can tell a finished
// session (resumable, only the turn is over) from an id that never existed. Bounded so a
// long-lived server does not grow without limit.
const seenSessions = new Set();
const SEEN_SESSIONS_CAP = 500;
function rememberSession(set, id) {
  if (id == null) return;
  // Set iteration order makes the delete-then-add a small LRU: a session that is still being
  // resumed moves back to the recent end, so it outlives an equally old id that was seen once
  // and never again. Without it the id a caller is actually working with ages out on insertion
  // order alone, and cancel then calls a live, resumable session one that never existed.
  if (set.has(id)) set.delete(id);
  set.add(id);
  if (set.size > SEEN_SESSIONS_CAP) set.delete(set.values().next().value);
}

// Loaded at connect, before any tool schema is, so this carries only pre-call facts: what a
// caller needs to decide whether to delegate at all. Call-time facts belong on the parameter
// descriptions, read while the call is being written.
export const SERVER_INSTRUCTIONS = `Delegate coding work to Cursor through delegate for short calls, or delegate_start plus delegate_poll when the host has a short request deadline or the work may run for minutes. Every permission the agent requests is auto-approved, in every mode: agent/plan/ask reach any file the user account can, and mode instructs the agent rather than limiting it. Scope workspace tightly and review the git diff after every run — filesReportedByEditTools carries only what the agent's edit tools reported; the diff is authoritative. Pixop ChatGPT hosts: time-box orchestration to about 12–15 minutes per turn, poll delegate_poll while jobs run, call checkpoint_note before handing off, and start the next turn with checkpoint_read — the server cannot end or start ChatGPT turns automatically.`;

const planEntrySchema = z.object({
  content: z.string(),
  priority: z.enum(PLAN_PRIORITIES).optional(),
  status: z.enum(PLAN_STATUSES).optional(),
}).passthrough();

// No outputSchema: that also requires structuredContent, and a host that reads both (Codex)
// puts the payload in context twice. One JSON text block; the .strict() copy is in
// delegate.test.js. Field meanings: skills/delegate/reference.md. cancel status lives on
// its tool description.
export const delegateOutputShape = {
  result: z.string(),
  resultSource: z.enum(["pre-tool-fallback", "none"]).optional(),
  effectiveModel: z.string().optional(),
  effectiveEffort: z.record(z.string(), z.string()).optional(),
  stopReason: z.string().optional(),
  sessionId: z.string(),
  filesReportedByEditTools: z.array(z.string()).optional(),
  resumed: z.boolean().optional(),
  cancelRequested: z.boolean().optional(),
  protocolWarnings: z.array(z.string()).optional(),
  plan: z.object({
    entries: z.array(planEntrySchema),
    overview: z.string().optional(),
    detail: z.string().optional(),
  }).optional(),
  todos: z.array(z.object({
    id: z.string(),
    content: z.string(),
    status: z.enum(TODO_STATUSES).optional(),
  })).optional(),
  todoProgress: z.object({
    total: z.number(),
    completed: z.number(),
    inProgress: z.number(),
    pending: z.number(),
    cancelled: z.number(),
  }).optional(),
};

// Same in-repo contract as delegateOutputShape. Relayed agent fields stay unknown so a
// weird protocolVersion is a diagnostic, not a failed call. doctor.test.js holds the
// strict copy. Handshake is its own shape: a .strict() on agent does not look inside it.
export const doctorHandshakeShape = {
  ok: z.boolean(),
  error: z.string().optional(),
  protocolVersion: z.unknown().optional(),
  agentCapabilities: z.unknown().optional(),
  models: z.array(z.unknown()).optional(),
  currentModel: z.unknown().optional(),
  modes: z.array(z.unknown()).optional(),
  // Built here rather than relayed, so it gets a real type where its neighbours get z.unknown().
  currentModelOptions: z.array(z.object({
    id: z.string(),
    name: z.string().optional(),
    category: z.string().optional(),
    values: z.array(z.string()),
    currentValue: z.string().optional(),
  })).optional(),
};

export const doctorAgentShape = {
  found: z.boolean(),
  command: z.string(),
  version: z.string().nullable(),
  error: z.string().optional(),
  handshake: z.object(doctorHandshakeShape).passthrough().optional(),
};

// agent is split out because a top-level .strict() does not look inside a nested object.
export const doctorOutputShape = {
  plugin: z.object({ version: z.string() }).passthrough(),
  client: z.object({
    name: z.string().nullable(),
    version: z.string().nullable(),
    capabilities: z.record(z.string(), z.unknown()),
  }).passthrough(),
  agent: z.object(doctorAgentShape).passthrough(),
  runtime: z.object({
    node: z.string(),
    platform: z.string(),
    arch: z.string(),
    cwd: z.string(),
    transport: z.literal("stdio"),
  }),
  env: z.record(z.string(), z.unknown()),
};

export const delegateInputSchema = z.object({
  spec: z.string().trim().min(1, "spec must not be blank").describe("Task brief: goal, scope, fixed decisions quoted exactly, acceptance criteria. Sent as written. Point at files to read rather than pasting code, or attach them with contextFiles."),
  mode: z.enum(["agent", "plan", "ask"]).default("agent").describe("agent implements; plan and ask are instructions to the agent, not limits."),
  resumeSessionId: z.string().optional().describe("Continue an existing ACP session."),
  workspace: z.string().trim().min(1, "workspace must not be blank").describe("The agent's working directory, not a limit. Smallest directory holding the task's files; with no such directory the project root is the floor. Must already exist; never create one for the call."),
  model: z.string().trim().min(1, "model must be a non-empty string").default(DEFAULT_MODEL).describe("Bare ACP family id, version included: composer-2.5, grok-4.5, claude-opus-5, gpt-5.6-sol. doctor deep:true lists every id."),
  fast: z.boolean().default(false).describe("Fast tier; higher cost — only when the user asks."),
  // Which values a model offers is only knowable after selecting it, so this stays an open
  // string and the bridge validates the exact token against the live option list.
  effort: z.string().trim().min(1).optional().describe("Exact Cursor thinking-effort value for the selected model. Values differ per model and some expose no effort option; invalid values fail before the prompt and name the accepted set. Pass only when the user asks for Cursor effort — the host's own reasoning setting is unrelated."),
  context: z.string().trim().min(1).optional().describe("Context window size; gpt-5.x accepts 272k and 1m. Do not pass speculatively."),
  contextFiles: z.array(z.string()).optional().describe("Paths to attach instead of pasting contents into spec. Text becomes references the agent may open; images (png/jpg/gif/webp, <5MB) are sent inline. Relative paths resolve against workspace but are not limited to it. Skips are reported in protocolWarnings, never fatal."),
});

/**
 * @param {{
 *   args: any, extra?: any,
 *   runDelegate: (opts: any) => Promise<any>,
 *   inFlight: Map<string, Set<any>>,
 *   pending?: Set<any>,
 *   seenSessions?: Set<string>,
 *   onJobProgress?: (message: string) => void,
 *   onJobSessionReady?: (sessionId: string) => void,
 * }} deps
 * @returns {Promise<import("@modelcontextprotocol/sdk/types.js").CallToolResult>}
 */
export async function runDelegateTool({ args, extra, runDelegate, inFlight, pending = new Set(), seenSessions = new Set(), onJobProgress, onJobSessionReady }) {
  const { spec, mode, resumeSessionId, workspace, model, fast, effort, context, contextFiles } = args;

  const progressToken = extra?._meta?.progressToken;
  let progress = 0;
  /** @type {(message: string) => void} */
  const onProgress = (message) => {
    // Async jobs keep their latest progress even when the MCP host supplied no progressToken.
    // This is deliberately separate from MCP progress: ChatGPT web currently omits the token,
    // while delegate_start/delegate_poll must still expose useful liveness.
    try { onJobProgress?.(message); } catch {}
    if (progressToken == null) return;
    // sendNotification is async: its rejection settles outside this try and would exit the
    // server. The try stays for a sync throw, which lands before Promise.resolve can wrap it.
    try {
      Promise.resolve(extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken, progress: ++progress, message },
      })).catch(() => {});
    } catch {}
  };

  let capturedSessionId;
  let handle;
  try {
    const out = await runDelegate({
      spec,
      mode,
      resumeSessionId,
      workspace,
      model,
      fast,
      effort,
      context,
      contextFiles,
      onProgress,
      signal: extra?.signal,
      onClientReady: (client) => {
        handle = { client, cancelRequested: false };
        pending.add(handle);
      },
      onSessionReady: (sessionId, client) => {
        capturedSessionId = sessionId;
        // The same handle moves across, so a shutdown racing this boundary finds it on exactly
        // one side of it rather than on neither.
        handle ??= { client, cancelRequested: false };
        pending.delete(handle);
        registerInFlight(inFlight, sessionId, handle);
        rememberSession(seenSessions, sessionId);
        try { onJobSessionReady?.(sessionId); } catch {}
        // Emit the id the moment the session opens, before the turn finishes, so a host that
        // can call tools concurrently has something to pass to cancel mid-run — otherwise the
        // id only arrives when delegate returns, by which point there is nothing to cancel.
        // (Hosts that serialize tool calls still cannot cancel in flight; that is a host limit.)
        onProgress(`session ready: ${sessionId}`);
      },
    });
    if (handle?.cancelRequested) out.cancelRequested = true;
    return { content: [{ type: "text", text: JSON.stringify(out) }] };
  } catch (err) {
    return {
      // The reason is already decided upstream; naming it here saves the caller parsing
      // prose to tell a timeout from a rejected argument.
      content: [{ type: "text", text: `delegate failed${err?.reason ? ` [${err.reason}]` : ""}: ` + (err?.message || String(err)) }],
      isError: true,
    };
  } finally {
    // Drops only this delegation's own handle; the id stays registered while another turn
    // is still running on it. A delegation that failed before its session opened is only ever
    // in pending, and one that opened is only ever in the map — the delete covers both.
    if (handle) pending.delete(handle);
    if (capturedSessionId) unregisterInFlight(inFlight, capturedSessionId, handle);
  }
}

/**
 * @param {{
 *   runDelegate?: (opts: any) => Promise<any>,
 *   runDoctor?: (opts: any) => Promise<any>,
 *   forceGraceMs?: number,
 * }} [opts]
 */
export function buildServer({
  runDelegate: runDelegateInjected,
  runDoctor: runDoctorInjected,
  forceGraceMs = 5000,
  checkpointStore: checkpointStoreInjected,
  checkpointRoot,
} = {}) {
  const runDelegate = runDelegateInjected || runDelegateDefault;
  const runDoctor = runDoctorInjected || runDoctorDefault;

  // Async delegation is intentionally process-local. It exists for MCP hosts with short
  // request deadlines (notably ChatGPT web): start returns immediately, Cursor continues
  // independently of that request, and poll reads the latest state. A server restart stops
  // in-flight agents through the normal signal cleanup and forgets completed jobs.
  const asyncJobs = new Map();
  const checkpointStore = checkpointStoreInjected ?? createCheckpointStore({
    root: checkpointRoot,
    isJobLive: (jobId) => {
      const job = asyncJobs.get(jobId);
      return job?.status === "running";
    },
  });
  const ASYNC_JOBS_CAP = 200;
  const pruneAsyncJobs = () => {
    if (asyncJobs.size < ASYNC_JOBS_CAP) return;
    for (const [jobId, job] of asyncJobs) {
      if (job.status === "running") continue;
      asyncJobs.delete(jobId);
      if (asyncJobs.size < ASYNC_JOBS_CAP) break;
    }
  };
  const jobPayload = (job) => {
    const out = { jobId: job.jobId, status: job.status };
    if (job.sessionId) out.sessionId = job.sessionId;
    if (job.status === "running" && job.progress) out.progress = job.progress;
    if (job.status === "completed") out.result = job.result;
    if (job.status === "failed") out.error = job.error;
    return out;
  };
  const startAsyncJob = (args) => {
    pruneAsyncJobs();
    const job = { jobId: `job_${randomUUID()}`, status: "running", progress: "starting" };
    asyncJobs.set(job.jobId, job);
    try {
      checkpointStore.onJobStart({
        jobId: job.jobId,
        workspace: args.workspace,
        mode: args.mode,
        model: args.model,
        resumeSessionId: args.resumeSessionId,
      });
    } catch {}

    // Do NOT forward the delegate_start request's AbortSignal. The whole point is that Cursor
    // outlives the short initiating MCP request; cancellation remains explicit via sessionId.
    Promise.resolve(runDelegateTool({
      args,
      extra: {},
      runDelegate,
      inFlight,
      pending: pendingDelegations,
      seenSessions,
      onJobProgress: (message) => {
        job.progress = message;
        try { checkpointStore.onJobProgress(job.jobId, message); } catch {}
      },
      onJobSessionReady: (sessionId) => {
        job.sessionId = sessionId;
        try { checkpointStore.onSessionReady(job.jobId, sessionId); } catch {}
      },
    })).then((response) => {
      const textPart = response?.content?.find((part) => part.type === "text");
      const responseText = textPart?.type === "text" ? textPart.text : "";
      if (response?.isError) {
        job.status = "failed";
        job.error = responseText || "delegate failed";
        try {
          checkpointStore.onJobFailed(job.jobId, { sessionId: job.sessionId, error: job.error });
        } catch {}
        return;
      }
      try {
        job.result = JSON.parse(responseText);
        job.status = "completed";
        job.sessionId ||= job.result?.sessionId;
        try {
          checkpointStore.onJobCompleted(job.jobId, { sessionId: job.sessionId, result: job.result });
        } catch {}
      } catch (err) {
        job.status = "failed";
        job.error = `delegate result parse failed: ${err?.message || String(err)}`;
        try {
          checkpointStore.onJobFailed(job.jobId, { sessionId: job.sessionId, error: job.error });
        } catch {}
      }
    }).catch((err) => {
      job.status = "failed";
      job.error = `delegate failed: ${err?.message || String(err)}`;
      try {
        checkpointStore.onJobFailed(job.jobId, { sessionId: job.sessionId, error: job.error });
      } catch {}
    });
    return job;
  };

  const server = new McpServer(
    { name: "cursor-delegate-mcp", version: VERSION, icons: SERVER_ICONS },
    { instructions: SERVER_INSTRUCTIONS }
  );

  server.registerTool(
    "delegate",
    {
      description:
        `Delegate a coding task to cursor-agent over ACP. Never shell out to cursor-agent — use this tool only. Auto-approves every permission the agent requests, in any mode and anywhere on disk. Clarifying questions arrive as prose in result — resume with resumeSessionId to answer. Keep model (${DEFAULT_MODEL}), fast and effort at their defaults unless the user explicitly asks. See the delegate skill.`,
      inputSchema: delegateInputSchema,
      annotations: {
        title: "Delegate coding task to Cursor",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => runDelegateTool({ args, extra, runDelegate, inFlight, pending: pendingDelegations, seenSessions })
  );

  server.registerTool(
    "delegate_start",
    {
      description:
        `Start a Cursor delegation in the background and return immediately. Use this instead of delegate when the MCP host may time out on long calls. Poll with delegate_poll. The job is process-local: restarting this MCP server loses its job record and stops its agent. Permissions and arguments are otherwise identical to delegate.`,
      inputSchema: delegateInputSchema,
      annotations: {
        title: "Start async Cursor delegation",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      const job = startAsyncJob(args);
      return { content: [{ type: "text", text: JSON.stringify(jobPayload(job)) }] };
    }
  );

  server.registerTool(
    "delegate_poll",
    {
      description:
        "Poll an async delegation started by delegate_start. Returns running with latest progress and sessionId when available; completed with the normal delegate result; failed with the delegate error; or not-found after a server restart/eviction or for an invalid jobId.",
      inputSchema: {
        jobId: z.string().trim().min(1, "jobId must not be blank"),
      },
      annotations: {
        title: "Poll async Cursor delegation",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ jobId }) => {
      const job = asyncJobs.get(jobId);
      const out = job ? jobPayload(job) : { jobId, status: "not-found" };
      return { content: [{ type: "text", text: JSON.stringify(out) }] };
    }
  );

  server.registerTool(
    "cancel",
    {
      description:
        "Best-effort cancel of an in-flight delegation by sessionId. session/cancel is advisory — the agent may finish the turn anyway, and the delegate result then carries cancelRequested. Status: cancelled, killed (agent process observed to exit), not-running (turn already ended, still resumable), not-found (id not in this process's recent session history).",
      inputSchema: {
        sessionId: z.string(),
        force: z.boolean().default(false).describe("Kill the agent process if the turn is still running after a short grace period."),
      },
      annotations: {
        title: "Cancel Cursor delegation",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ sessionId, force }) => {
      const handles = inFlight.get(sessionId);
      if (!handles || handles.size === 0) {
        // A finished session and a garbage id are both "not in flight". Reporting them alike
        // would read as "bad id" for a session that ran and is still resumable.
        const known = seenSessions.has(sessionId);
        return cancelResult(known ? "not-running" : "not-found", sessionId);
      }
      // Cancel every turn running on the id: the caller named a session, not one of the
      // turns that happen to share it.
      for (const handle of handles) handle.cancelRequested = true;
      await Promise.all([...handles].map((handle) => handle.client.cancel(sessionId).catch(() => {})));
      if (!force) {
        // The handles stay registered: session/cancel is best-effort, so the turn may still
        // be running. Dropping them here made the natural escalation — cancel, wait, cancel
        // with force — report not-found while the agent was alive. Each delegation's own
        // finally removes its handle when the turn actually settles.
        return cancelResult("cancelled", sessionId);
      }
      await new Promise((r) => setTimeout(r, forceGraceMs));
      const stillRunning = inFlight.get(sessionId);
      if (!stillRunning || stillRunning.size === 0) return cancelResult("cancelled", sessionId);
      // Snapshot before awaiting stop. A resume that registers during teardown must not be
      // swept out of the map — it was never killed, and inFlight.delete(sessionId) would
      // hide it from cancel and shutdown.
      const toKill = [...stillRunning];
      const observed = await Promise.all(
        toKill.map((handle) => Promise.resolve(handle.client.stop()).catch(() => false))
      );
      // "killed" claims the process is gone, so it needs the exit, not just a dispatched signal.
      // When one does not follow, the handles stay registered and force can be tried again.
      if (!observed.every(Boolean)) return cancelResult("cancelled", sessionId);
      for (const handle of toKill) unregisterInFlight(inFlight, sessionId, handle);
      return cancelResult("killed", sessionId);
    }
  );

  const workspaceArg = z.string().trim().min(1, "workspace must not be blank")
    .describe("Agent working directory (must exist). Checkpoints are keyed by canonical path outside the git worktree.");

  server.registerTool(
    "checkpoint_read",
    {
      description:
        "Read the latest durable Pixop checkpoint for a workspace (outside git: XDG state). Use at the start of a new ChatGPT turn after a handoff — then delegate_poll if mcpJobLive is true, or delegate_start with resumeSessionId if interrupted but the Cursor session may still exist. Does not persist task briefs. The host cannot force ChatGPT to end a turn; orchestrators should checkpoint and return around 12–15 minutes.",
      inputSchema: { workspace: workspaceArg },
      annotations: {
        title: "Read durable delegation checkpoint",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspace }) => {
      let out;
      try {
        out = checkpointStore.readForWorkspace(workspace);
      } catch (err) {
        out = { status: "error", error: err?.message || String(err) };
      }
      return { content: [{ type: "text", text: JSON.stringify(out) }] };
    }
  );

  server.registerTool(
    "checkpoint_note",
    {
      description:
        "Save a decision-level handoff (concise summary and next steps) for work done outside Cursor or before ending a ChatGPT turn. Does not store full specs or secrets. Pair with checkpoint_read on the next turn. Optional jobId must match the active checkpoint job when set.",
      inputSchema: {
        workspace: workspaceArg,
        conciseSummary: z.string().trim().min(1).describe("Short factual summary of what was decided or done."),
        nextSteps: z.string().trim().min(1).describe("Concrete next actions for the following turn."),
        jobId: z.string().trim().min(1).optional(),
      },
      annotations: {
        title: "Write checkpoint handoff note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ workspace, conciseSummary, nextSteps, jobId }) => {
      let out;
      try {
        out = checkpointStore.writeHandoff(workspace, { conciseSummary, nextSteps, jobId });
      } catch (err) {
        out = { status: "error", error: err?.message || String(err) };
      }
      return { content: [{ type: "text", text: JSON.stringify(out) }] };
    }
  );

  server.registerTool(
    "delegate_list",
    {
      description:
        "List in-process delegate_start jobs only. Empty after MCP restart — use checkpoint_read(workspace) for durable last-known state. Never blindly retry a side-effecting command; confirm git state first.",
      inputSchema: {},
      annotations: {
        title: "List async delegate jobs (process-local)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const out = checkpointStore.listDelegateJobs(asyncJobs);
      return { content: [{ type: "text", text: JSON.stringify(out) }] };
    }
  );

  server.registerTool(
    "doctor",
    {
      description:
        "Setup diagnostics: plugin version, MCP client capabilities, cursor-agent launcher resolution. Run when delegation fails or agent.found is false.",
      inputSchema: {
        deep: z
          .boolean()
          .default(false)
          .describe("Run an ACP handshake (start → initialize → newSession) to verify the agent is usable; adds models, modes and the current model's options."),
      },
      annotations: {
        title: "Diagnose Cursor delegation setup",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ deep }) => {
      const out = await runDoctor({
        deep,
        getClientInfo: () => ({
          capabilities: server.server.getClientCapabilities(),
          version: server.server.getClientVersion(),
        }),
      });
      return { content: [{ type: "text", text: JSON.stringify(out) }] };
    }
  );

  return server;
}

const __filename = fileURLToPath(import.meta.url);
let isMain = false;
if (process.argv[1]) {
  try {
    isMain = realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    // An imported module must not fail just because argv[1] is not a file.
  }
}

// Kill what is still running, then exit, on any way the host has of going away.
export function installSignalCleanup(map, {
  pending = new Set(),
  exit = (code) => process.exit(code),
  setExitCode = (code) => { process.exitCode = code; },
  schedule = (fn) => setImmediate(fn),
  stdin = process.stdin,
} = {}) {
  let shuttingDown = false;
  const shutdown = (code) => {
    // A second trigger skips the wait below: the kills are already dispatched, and a caller
    // that has asked twice wants out now.
    if (shuttingDown) return exit(code);
    shuttingDown = true;
    // Set in the handler, not left to the exit below: a loop that runs dry on its own still
    // has to die with the code the signal asked for, and the scheduled exit may never get a
    // turn to run.
    setExitCode(code);
    const stops = [];
    const dispatch = (handle) => {
      try { stops.push(Promise.resolve(handle.client.stop()).catch(() => {})); } catch {}
    };
    for (const handles of map.values()) for (const handle of handles) dispatch(handle);
    // Delegations still inside their handshake. The agent is already running for these, and this
    // is the only place it is reachable from — they have no session id to be keyed under yet.
    for (const handle of pending) dispatch(handle);
    // On Windows the kill is a separate taskkill process: exiting before it walks the tree
    // orphans everything below the shell wrapper — the ps1 launcher and the versioned agent
    // were measured surviving the server's exit. stop() bounds itself (observed exit or its
    // own deadline), so this wait is short and finite on every platform.
    // Scheduled rather than called from the kill's own continuation, so the exit runs on a
    // clean loop turn instead of on the settlement stack.
    const leave = () => schedule(() => exit(code));
    Promise.all(stops).then(leave, leave);
  };
  // Each agent runs in its own process group on POSIX, so a signal aimed at this process no
  // longer reaches it. Installing a handler replaces Node's default; swallowing Ctrl-C would
  // leak the agent. shutdown() already walks pending, so this covers spawn through session/new.
  if (DETACHED) {
    const signals = /** @type {[NodeJS.Signals, number][]} */ ([["SIGINT", 130], ["SIGTERM", 143]]);
    for (const [signal, code] of signals) process.on(signal, () => shutdown(code));
  }
  // Closing the server's stdin is how a stdio host shuts the transport down, and it is what a
  // host reaches for before it resorts to a signal. The SDK transport does not listen for it —
  // it subscribes to `data` and `error` only — so EOF leaves this process up with a delegation
  // still running and nobody left to hand it to.
  stdin.on("end", () => shutdown(0));
}

if (isMain) {
  // Without this the flag falls through to the transport, which owns stdout and waits on stdin —
  // so confirming an install meant wiring the server into a host first. Reads the package.json
  // beside this file, so it reports the code that is actually running rather than what a
  // manifest pinned. stdout is free here because the transport never starts.
  const argv = process.argv.slice(2);
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(readPackageVersion());
  } else {
    const server = buildServer();
    installSignalCleanup(inFlight, { pending: pendingDelegations });
    await server.connect(new StdioServerTransport());
  }
}
