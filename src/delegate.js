import process from "node:process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { existsSync, statSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
// Async: a sync read would stall every other delegation on this thread. The statSync calls stay
// sync: they validate arguments before the spawn.
import { readFile } from "node:fs/promises";
import { AcpClient } from "./acp-client.js";
import { resolveWorkspacePath } from "./checkpoint.js";
import { DEFAULT_HARD_CAP_MS, SessionSupervisor } from "./session-supervisor.js";
import { normalizeAgentReportedFiles } from "./agent-reported-files.js";
import { makeTurnState } from "./turn-state.js";
import { makeError } from "./errors.js";
import { PLAN_PRIORITIES, PLAN_STATUSES } from "./acp-enums.js";
import { isThoughtLevel, resolveEffort } from "./model-options.js";
import { transcriptFrames } from "./jsonrpc.js";
import { DEFAULT_MODEL, delegateEnvMs, isCursorEngine } from "./engine-profile.js";
import {
  EFFORT_SETTING,
  SETTING_VALUE,
  DEFAULT_DISCOVERY_MS,
  assertVerifiedPrePrompt,
  applyConfig,
  applyEffortConfig,
  applyFastSeparate,
  bareModelId,
  readObservedModel,
  discoveryEngineProfile,
  effectiveEffortProjection,
  advertisedFastTrueVariant,
  guardDiscoveryClient,
  mergeConfigObservation,
  parseInlineModelParams,
  probeModelCapabilities,
  restoreSessionSettings,
  selectModelInline,
  setModelId,
  setupObservationDiffers,
  snapshotModelSessionSettings,
  snapshotSessionSettings,
  usesInlineModelSettings,
  verifyFastTier,
} from "./acp-verification.js";

/** Warn when the prompt reply's serving model id disagrees with verified setup. */
function promptServingWarnings(replyModelId, verified) {
  if (typeof replyModelId !== "string" || !replyModelId) return [];
  const warnings = [];
  const servedBare = bareModelId(replyModelId);
  if (verified.effectiveModel && servedBare !== verified.effectiveModel) {
    warnings.push(
      `the prompt reply reports model ${JSON.stringify(servedBare)} but the verified selection was ${JSON.stringify(verified.effectiveModel)}.`,
    );
  }
  try {
    const params = parseInlineModelParams(replyModelId);
    if (params.fast !== undefined && verified.effectiveFast !== undefined) {
      const servedFast = params.fast === "true";
      if (servedFast !== verified.effectiveFast) {
        warnings.push(
          `the prompt reply reports fast=${params.fast} but verified setup was fast=${verified.effectiveFast}.`,
        );
      }
    }
    if (params.reasoning_effort !== undefined && verified.effectiveEffort !== undefined
      && params.reasoning_effort !== verified.effectiveEffort) {
      warnings.push(
        `the prompt reply reports reasoning_effort=${JSON.stringify(params.reasoning_effort)}`
          + ` but verified setup was ${JSON.stringify(verified.effectiveEffort)}.`,
      );
    }
  } catch (err) {
    warnings.push(`the prompt reply model id has contradictory inline settings: ${err?.message || String(err)}`);
  }
  return warnings;
}

/** Fail closed when the prompt reply contradicts verified tier or effort. */
function assertServingMatchesVerified(replyModelId, verified) {
  const warnings = promptServingWarnings(replyModelId, verified);
  const fatal = warnings.filter((w) => /fast=|reasoning_effort|Contradictory inline/.test(w));
  if (fatal.length) {
    throw makeError("serving-mismatch", fatal.join(" "));
  }
  return warnings;
}

export { DEFAULT_MODEL };
export const DEFAULT_HANDSHAKE_MS = 60000;
const DEFAULT_HEARTBEAT_MS = 30000;

// A malformed or non-positive value falls back to the default, so a blank var (Number("") is 0)
// cannot arm a zero-length deadline.

function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

// A blank spec costs a billed turn that only replies "No prompt content provided".
function assertSpec(spec) {
  if (typeof spec === "string" && spec.trim() === "") {
    throw makeError("invalid-spec", "spec is empty. Provide a task brief.");
  }
}

// Required, never defaulted: under npx or a plugin launch the server's cwd is a cache directory or
// the user's home, where an auto-approved agent would then work. Must exist, or the agent's first
// write turns a typo into a new empty tree.
function assertWorkspace(workspace) {
  if (typeof workspace !== "string" || workspace.trim() === "") {
    throw makeError("invalid-workspace", "workspace is required. Name the directory the agent should work in.");
  }
  let stat;
  try {
    stat = statSync(workspace);
  } catch {
    throw makeError("invalid-workspace", `workspace ${workspace} does not exist. Create it first, or point at an existing directory.`);
  }
  if (!stat.isDirectory()) {
    throw makeError("invalid-workspace", `workspace ${workspace} is not a directory.`);
  }
}

const IMAGE_MIME = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp",
};
// Base64 inflates by a third and every byte lands in the prompt, unlike a link.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

// A resource_link hands the agent a path, so a file costs prompt space only if opened; it works
// outside the workspace too. Images have no such form and go inline, gated on the advertised
// capability: cursor-agent drops an unsupported block without error. Every skip is reported.
async function buildContextBlocks(contextFiles, workspace, client, warnings) {
  const blocks = [];
  // A glob plus an explicit path can resolve to one file; sending it twice wastes prompt space.
  const seen = new Set();
  // One warning for every miss, since a wrong workspace misses them all at once. Other skip
  // reasons are reported per entry.
  const notFound = [];
  const root = path.resolve(workspace || process.cwd());
  const identKey = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  for (const entry of contextFiles || []) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const abs = path.resolve(workspace || process.cwd(), entry);
    let canonical;
    try {
      canonical = realpathSync(abs);
    } catch {
      const missKey = identKey(abs);
      if (seen.has(missKey)) continue;
      seen.add(missKey);
      notFound.push(entry);
      continue;
    }
    const key = identKey(canonical);
    if (seen.has(key)) continue;
    seen.add(key);
    let stat;
    try {
      stat = statSync(canonical);
    } catch {
      notFound.push(entry);
      continue;
    }
    if (!stat.isFile()) {
      warnings.push(`contextFile ${entry} skipped: not a file`);
      continue;
    }
    const mimeType = IMAGE_MIME[path.extname(canonical).toLowerCase()];
    if (mimeType) {
      if (!client?.agentCapabilities?.promptCapabilities?.image) {
        warnings.push(`contextFile ${entry} skipped: this agent does not accept image prompts`);
        continue;
      }
      if (stat.size > MAX_IMAGE_BYTES) {
        warnings.push(`contextFile ${entry} skipped: ${Math.round(stat.size / 1024)}KB exceeds the ${MAX_IMAGE_BYTES / 1024 / 1024}MB image limit`);
        continue;
      }
      try {
        blocks.push({ type: "image", mimeType, data: (await readFile(canonical)).toString("base64") });
      } catch (err) {
        warnings.push(`contextFile ${entry} skipped: could not read image (${err?.code || "read failed"})`);
      }
      continue;
    }
    blocks.push({ type: "resource_link", uri: pathToFileURL(canonical).href, name: path.basename(canonical) });
  }
  if (notFound.length) {
    warnings.push(
      `contextFile${notFound.length > 1 ? "s" : ""} skipped: ${notFound.length} not found under ${root}`
      + ` — ${notFound.join(", ")}`
    );
  }
  return blocks;
}

// Only a missing session justifies a fresh one. Code and wording together: 2026.08.11 returns
// -32602 `Session "<id>" not found` when missing, but -32603 `Failed to load session "<id>": <cause>`
// when restore fails, and the cause can carry the same words. A missed match costs a recoverable
// resume-failed; a false one, a turn run without the caller's context.
function isMissingSession(err) {
  // Grok Build 2.0.6: -32603 FS_NOT_FOUND. A load from another existing directory succeeds
  // (measured), and the workspace was checked, so the path it cannot find is the session's.
  if (err?.code === -32603 && err?.dataCode === "FS_NOT_FOUND") return true;
  const message = err?.message || "";
  return err?.code === -32602
    && /\bsession\b/i.test(message)
    && /\bnot found\b|\bdoes not exist\b|\bunknown session\b|\bno such session\b/i.test(message);
}

// The request and code of an error the agent answered with, as " (session/new JSON-RPC -32603)"; else "".
function rpcNote(err) {
  if (err?.reason || typeof err?.code !== "number") return "";
  return ` (${err.method ? `${err.method} ` : ""}JSON-RPC ${err.code})`;
}

async function openSession(client, resumeSessionId, workspace) {
  if (!resumeSessionId) return client.newSession(workspace);
  try {
    await client.loadSession(resumeSessionId, workspace);
  } catch (err) {
    if (!isMissingSession(err)) {
      throw makeError(
        "resume-failed",
        `session ${resumeSessionId} could not be loaded: ${err?.message || String(err)}${rpcNote(err)}.`
        + ` The session was not resumed and no fresh session was started — retry, or omit`
        + ` resumeSessionId to start fresh deliberately.`
      );
    }
    return { ...(await client.newSession(workspace)), resumeMissed: true };
  }
  // Grok Build opens a loaded session in the folder it was started in, whatever cwd the load
  // names (measured), so a turn would run where the caller did not point it.
  const opened = client.sessionCwd;
  if (typeof opened === "string" && opened && !sameDirectory(opened, workspace)) {
    throw makeError(
      "resume-workspace-mismatch",
      existsSync(opened)
        ? `session ${resumeSessionId} belongs to ${opened} and opens there, not in ${workspace}.`
          + ` Resume it with workspace ${opened}, or omit resumeSessionId to start fresh in ${workspace}.`
        : `session ${resumeSessionId} belongs to ${opened}, which no longer exists.`
          + ` Omit resumeSessionId to start fresh in ${workspace}.`
    );
  }
  return { sessionId: resumeSessionId }; // load does not echo sessionId
}

// One directory under two spellings: a link, a trailing separator, or on win32 letter case, an
// 8.3 short name or the \\?\ long-path prefix (\\?\UNC\ for a share). The native realpath
// expands a short name; the prefix is stripped for a folder that no longer exists.
export function sameDirectory(a, b) {
  const canonical = (p) => {
    let real;
    const plain = p.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
    try { real = realpathSync.native(plain); } catch { real = path.resolve(plain); }
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return canonical(a) === canonical(b);
}

// Rejected here, where session/new's model list can be named; set_model's own error does not.
// Agents that report no list are left alone.
function assertKnownModel(client, model) {
  const available = client?.sessionModels?.availableModels;
  if (!Array.isArray(available) || available.length === 0) return;
  const ids = available.map((m) => m?.modelId).filter((id) => typeof id === "string");
  if (ids.length === 0 || ids.includes(model)) return;
  throw makeError("unknown-model", `Unknown model ${JSON.stringify(model)}. This agent offers: ${ids.join(", ")}.`);
}

// With no model named: on a resume the model the session ran on, which the load reply reports
// (measured); otherwise the default where the account offers it, else the model the session opened on.
function chooseModel(client, model, resumed) {
  const ids = (client?.sessionModels?.availableModels ?? []).map((m) => m?.modelId);
  if (model !== undefined && /[[\]]/.test(model)) {
    throw makeError("unknown-model", `Unknown model ${JSON.stringify(model)}: pass the bare id, and its settings as effort, fast and context.${ids.length ? ` This agent offers: ${ids.join(", ")}.` : ""}`);
  }
  if (model !== undefined) {
    assertKnownModel(client, model);
    return model;
  }
  const current = client?.sessionModels?.currentModelId;
  if (resumed && typeof current === "string" && current && (!ids.length || ids.includes(current))) return current;
  if (!ids.length || ids.includes(DEFAULT_MODEL)) return DEFAULT_MODEL;
  throw makeError(
    "unknown-model",
    `Default model ${DEFAULT_MODEL} is not on offer. Pass model explicitly instead of running on the provider's opening model.`,
  );
}

// The id the agent lists for a mode: Grok Build names agent mode `default`.
function modeIdFor(client, mode) {
  const ids = (client?.sessionModes?.availableModes ?? []).map((m) => m?.id);
  return mode === "agent" && !ids.includes("agent") && ids.includes("default") ? "default" : mode;
}

const USAGE_FIELDS = ["inputTokens", "outputTokens", "totalTokens", "cachedReadTokens", "cacheCreationTokens", "reasoningTokens"];

// The turn's token counts from the prompt reply's _meta.usage; undefined when none is a number.
function usageFrom(res) {
  const usage = res?._meta?.usage;
  const counts = USAGE_FIELDS.filter((k) => Number.isFinite(usage?.[k])).map((k) => [k, usage[k]]);
  return counts.length ? Object.fromEntries(counts) : undefined;
}

// For a model that lists an effort option: only an exact value it advertised passes, so a bad
// token never reaches a billed prompt. Missing capability data is not reported as a caller mistake.
function checkEffort(model, value, modelOptions) {
  const resolved = resolveEffort(modelOptions, value);
  if (resolved.status === "unavailable") {
    throw makeError(
      "effort-options-unavailable",
      `Cannot validate effort ${JSON.stringify(value)} for ${JSON.stringify(model)}:`
        + " the selected model did not report a usable effort option list."
    );
  }
  if (resolved.status === "invalid") {
    throw makeError(
      "invalid-effort",
      `Invalid effort ${JSON.stringify(value)} for ${JSON.stringify(model)}.`
        + ` Accepted: ${JSON.stringify(resolved.accepted)}.`
    );
  }
  return resolved;
}

function failRefusedSettings(refused, settingWarnings) {
  for (const line of refused) {
    if (/^fast /.test(line)) throw makeError("invalid-fast-tier", line);
    if (/^effort /.test(line)) throw makeError("invalid-effort", line);
    settingWarnings.push(line);
  }
}

/**
 * @param {{
 *   spec?: string, mode?: string, resumeSessionId?: string, workspace?: string,
 *   model?: string, effort?: string, fast?: boolean, context?: string,
 *   contextFiles?: string[], clientFactory?: (opts: any) => any,
 *   handshakeMs?: number, hardCapMs?: number, timeoutMs?: number,
 *   onClientReady?: (client: any) => void,
 *   onSessionReady?: (sessionId: string, client: any) => void,
 *   onPromptSent?: (sessionId: string, resumeNote?: string) => void,
 *   onTurnEnd?: () => void,
 *   onProgress?: (message: string) => void,
 *   progressThrottleMs?: number, heartbeatMs?: number, signal?: AbortSignal,
 *   inlineModelSettings?: boolean,
 * }} [opts]
 */
export async function runDelegate({
  spec, mode = "agent", resumeSessionId, workspace,
  model, effort, fast = false, context, contextFiles, clientFactory,
  handshakeMs, hardCapMs, timeoutMs,
  onClientReady, onSessionReady, onPromptSent, onTurnEnd, onProgress, progressThrottleMs = 2000,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  signal, inlineModelSettings,
} = {}) {
  // No await before the abort listener below: addEventListener does not replay an abort that
  // already fired. Throw, not supervisor.abort(): tripping before supervise() installs its reject
  // settles the supervisor with nothing listening.
  if (signal?.aborted) {
    throw makeError("aborted", "delegation aborted by MCP host.");
  }
  // Before the spawn: validating later costs a process, a handshake and a billed turn.
  assertWorkspace(workspace);
  const workspaceDir = resolveWorkspacePath(workspace);
  assertSpec(spec);
  const promptText = spec;
  const capMs = hardCapMs ?? timeoutMs ?? delegateEnvMs("HARD_CAP_MS", DEFAULT_HARD_CAP_MS);
  const shakeMs = handshakeMs ?? delegateEnvMs("HANDSHAKE_MS", DEFAULT_HANDSHAKE_MS);
  const state = makeTurnState({ onProgress, progressThrottleMs });

  // ACP bounds priority and status. An entry without text is dropped and a value outside the
  // bounds removed, so the result keeps its shape.
  const sanitizeTodos = () => {
    const todos = state.planEntries.filter((raw) => typeof raw?.content === "string").map((raw) => ({
      content: raw.content,
      ...(PLAN_PRIORITIES.includes(raw.priority) ? { priority: raw.priority } : {}),
      ...(PLAN_STATUSES.includes(raw.status) ? { status: raw.status } : {}),
    }));
    const count = (status) => todos.filter((t) => t.status === status).length;
    return {
      todos,
      todoProgress: { total: todos.length, completed: count("completed"), inProgress: count("in_progress"), pending: count("pending") },
    };
  };

  const make = clientFactory || ((opts) => new AcpClient(opts));
  const client = make({
    workspace: workspaceDir,
    onPlanHandoff: state.recordPlanHandoff,
    onQuestions: state.recordQuestions,
    // Grok Build subagents are off; cursor-agent has no equivalent knob on this path.
    ...(isCursorEngine() ? {} : { agentEnv: { GROK_SUBAGENTS: "0" } }),
  });
  // Handed over before the spawn, because from client.start() there is an agent process and the
  // caller needs something that can stop it. onSessionReady is roughly 3.4s later — a host going
  // away inside that window used to exit with the agent already running and nothing holding it.
  onClientReady?.(client);
  const supervisor = new SessionSupervisor(client, { handshakeMs: shakeMs, hardCapMs: capMs });
  const onAbort = () => supervisor.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  // The bridge cannot see inside a running shell command, so a long silence is reported
  // rather than acted on: the caller gets elapsed time and frame age and can decide.
  let promptInFlight = false;
  let heartbeat = null;
  const startHeartbeat = () => {
    // Setup orphaned by a trip must not arm a timer the teardown has already cleared.
    if (!(heartbeatMs > 0) || supervisor.settled) return;
    const startedAt = Date.now();
    heartbeat = setInterval(() => {
      const parts = [
        `still working — ${fmtDuration(Date.now() - startedAt)} elapsed`,
        `last agent frame ${fmtDuration(supervisor.msSinceActivity())} ago`,
      ];
      const todo = state.todoLabel();
      if (todo) parts.push(todo);
      if (state.lastToolLabel) parts.push(`running: ${state.lastToolLabel}`);
      try { onProgress?.(parts.join(", ").slice(0, 200)); } catch {}
    }, heartbeatMs);
    heartbeat.unref?.();
  };

  // Malformed frames seen mid-turn; merged into protocolWarnings at the end.
  const frameWarnings = [];

  // One line of at most 200 characters for progress and a stall error's "last tool call": a
  // command's title is the command verbatim, a whole script included.
  const labelTool = (started) => {
    const { title, path } = state.lastTool;
    const label = (String(title) + (path && !String(title).includes(path) ? " — " + path : "")).replace(/\s+/g, " ").trim().slice(0, 200);
    if (!started && label === state.lastToolLabel) return;
    state.lastToolLabel = label;
    try { onProgress?.(("running: " + label).slice(0, 200)); } catch {}
  };

  // session/load replays the previous turn as ordinary updates. state.reset() clears what they
  // set; only this guard keeps them out of progress.
  client.on("background-task", (update) => { if (promptInFlight) state.recordBackgroundTask(update); });
  const setupState = {
    observedOptions: /** @type {any[]|undefined} */ (undefined),
    setupRpcGeneration: 0,
    notificationGeneration: 0,
  };
  const beginSetupRpc = () => ++setupState.setupRpcGeneration;
  const applySetupReply = (opts, source = "rpc", rpcGen = setupState.setupRpcGeneration) => {
    if (!opts) return undefined;
    if (source === "notification") {
      setupState.notificationGeneration = setupState.setupRpcGeneration + 1;
      setupState.observedOptions = opts;
      client.configOptions = opts;
      return opts;
    }
    const prior = setupState.observedOptions;
    if (prior && setupState.notificationGeneration > rpcGen && setupObservationDiffers(prior, opts)) {
      client.configOptions = prior;
      return prior;
    }
    setupState.observedOptions = opts;
    client.configOptions = opts;
    return opts;
  };
  const absorbSetupOptions = (res, rpcGen) => applySetupReply(mergeConfigObservation(client, res), "rpc", rpcGen);
  const onSetupConfigUpdate = (u) => {
    if (promptInFlight || !sessionId) return;
    if (typeof u?.sessionId === "string" && u.sessionId !== sessionId) return;
    const up = u?.update || {};
    const incoming = Array.isArray(up.configOptions)
      ? up.configOptions
      : up.sessionUpdate === "config_option_update" && Array.isArray(up.options)
        ? up.options
        : undefined;
    if (incoming) applySetupReply(incoming, "notification");
  };
  client.on("update", onSetupConfigUpdate);
  const recordEdits = (up) => {
    // Array.isArray, not `|| []`: iterating a non-array throws in the readline callback, an
    // uncaught exception that takes down the whole server.
    for (const c of Array.isArray(up.content) ? up.content : []) {
      if (!c || typeof c !== "object" || Array.isArray(c) || typeof c.type !== "string"
        || (c.type === "diff" && (typeof c.path !== "string" || !c.path))) {
        const warning = "malformed tool content dropped: expected content blocks with string diff paths";
        if (!frameWarnings.includes(warning)) frameWarnings.push(warning);
        continue;
      }
      if (c.type === "diff") {
        state.recordEdit(up.toolCallId, c.path);
        try { onProgress?.("editing " + c.path); } catch {}
      }
    }
    // Grok Build sends a refused write's diff, then its failed status in a later update (measured).
    if (up.status === "failed") state.edits.delete(up.toolCallId);
  };
  client.on("update", (u) => {
    if (!promptInFlight) return;
    const up = u?.update || {};
    // A subagent's session reports on this connection under its own id (measured).
    if (typeof u?.sessionId === "string" && u.sessionId !== sessionId) return;
    if (up.sessionUpdate === "plan") {
      // A non-array would reach the sanitizer's forEach and throw after the work is done.
      if (up.entries !== undefined && !Array.isArray(up.entries)) {
        frameWarnings.push(
          `plan entries dropped: ACP requires an array, got ${up.entries === null ? "null" : typeof up.entries}`
        );
        state.recordPlan([]);
      } else if (mode === "agent") {
        // In plan and ask the entries are the steps of a plan, not work in progress.
        state.recordPlan(up.entries || []);
      }
    }
    // The agent's turn title ("File Creator"): a live label and timeout forensics. Kept out of the
    // result, where it has contradicted the answer ("No Image Detected" on an image turn).
    if (up.sessionUpdate === "session_info_update" && typeof up.title === "string" && up.title) {
      if (up.title !== state.sessionTitle) { try { onProgress?.(`turn titled: ${up.title}`.slice(0, 200)); } catch {} }
      state.sessionTitle = up.title;
    }
    if (up.sessionUpdate === "agent_thought_chunk" && up.content?.text) {
      state.thoughts.push(up.content.text);
    }
    if (up.sessionUpdate === "tool_call") {
      state.startTool(up.toolCallId, up.status);
      state.lastTool = { id: up.toolCallId, title: up.title || up.kind || "tool", path: up.locations?.[0]?.path };
      labelTool(true);
    }
    if (up.sessionUpdate === "agent_message_chunk" && up.content?.text) {
      const text = up.content.text;
      if (state.collectingResult()) state.appendResult(text);
      state.messages.push(text);
    }
    if (up.sessionUpdate === "tool_call_update") {
      state.updateToolStatus(up.toolCallId, up.status);
      // tool_call names only the kind ("Terminal", "Edit File"); the command or path comes on a
      // later update for the same id. Only the newest call is relabelled.
      const tool = state.lastTool;
      if (tool && up.toolCallId != null && up.toolCallId === tool.id) {
        const path = up.locations?.[0]?.path;
        if (typeof up.title === "string" && up.title.trim()) tool.title = up.title;
        if (typeof path === "string" && path) tool.path = path;
        labelTool(false);
      }
      recordEdits(up);
    }
  });

  let sessionId;
  let resumeMissed;
  // Otherwise a resume hint reads as continuing work this session never had.
  const resumeNote = () => (resumeMissed
    ? `the agent has no session ${resumeSessionId}, so a fresh session was opened without that earlier work.`
    : undefined);
  let effectiveEffort;
  let effectiveEffortDetails;
  let effectiveFast;
  let verifiedModel;
  let chosenModel = model ?? DEFAULT_MODEL;
  const inlineSettings = typeof inlineModelSettings === "boolean"
    ? inlineModelSettings
    : usesInlineModelSettings();
  const settingWarnings = [];
  const contextWarnings = [];
  // Set before the teardown in finally, which notes an unconfirmed stop on whichever is going out.
  /** @type {any} */
  let out;
  /** @type {{ cause: any, reason?: string, notes: string[] } | undefined} */
  let failure;
  try {
    const res = await supervisor.supervise(async () => {
      await client.start();
      await client.initialize();
      const sess = await openSession(client, resumeSessionId, workspaceDir);
      sessionId = sess.sessionId;
      resumeMissed = sess.resumeMissed === true;
      supervisor.setSessionId(sessionId);
      onSessionReady?.(sessionId, client);
      chosenModel = chooseModel(client, model, !!resumeSessionId && !resumeMissed);
      const targetModel = bareModelId(chosenModel);
      const ranOn = client.sessionModels?.currentModelId;
      if (model === undefined && resumeSessionId && !resumeMissed && typeof ranOn === "string" && ranOn && ranOn !== chosenModel) {
        settingWarnings.push(`session ${resumeSessionId} ran on ${ranOn}, which this account does not offer, so ${chosenModel} ran.`);
      }
      // A session serves the model it reports opening on, so a matching id is already selected.
      let selected = client.sessionModels?.currentModelId === chosenModel;
      // The selected model's options as last reported, for effectiveEffort.
      let observedOptions = selected ? client.configOptions : undefined;
      const adoptObserved = (opts, rpcGen) => {
        const applied = applySetupReply(opts, "rpc", rpcGen ?? beginSetupRpc());
        if (applied) observedOptions = applied;
        return applied;
      };
      // Effort goes through the option a model lists for it (Grok Build's guide); where it lists
      // none, effort is a setting in the model id like fast and context.
      const settings = [];
      let listedEffort;
      let fastTierFallback = false;
      const applyCursorFastTier = async () => {
        const fastRpc = beginSetupRpc();
        const fastRes = await applyFastSeparate(client, sessionId, fast);
        if (fastRes.options) adoptObserved(fastRes.options, fastRpc);
        fastTierFallback = fastRes.inlineFallback === true;
        if (!fastRes.inlineFallback) return;
        const inlineFastRpc = beginSetupRpc();
        if (fast === true) {
          const variant = advertisedFastTrueVariant(
            setupState.observedOptions ?? client.configOptions,
            chosenModel,
          );
          if (variant) {
            adoptObserved(await setModelId(client, sessionId, variant), inlineFastRpc);
          } else {
            const tier = await selectModelInline(
              client,
              sessionId,
              chosenModel,
              [{ name: "fast", value: "true", arg: "fast", asked: true }],
              selected,
            );
            if (tier.refused?.length) failRefusedSettings(tier.refused, settingWarnings);
            if (tier.options) adoptObserved(tier.options, inlineFastRpc);
          }
        } else {
          const tier = await selectModelInline(
            client,
            sessionId,
            chosenModel,
            [{ name: "fast", value: "false", arg: "fast", asked: false }],
            selected,
          );
          if (tier.refused?.length) failRefusedSettings(tier.refused, settingWarnings);
          if (tier.options) adoptObserved(tier.options, inlineFastRpc);
        }
      };
      if (!inlineSettings) {
        if (!selected) {
          const modelRpc = beginSetupRpc();
          adoptObserved(await setModelId(client, sessionId, chosenModel), modelRpc);
          selected = true;
        }
        await applyCursorFastTier();
        observedOptions = setupState.observedOptions ?? observedOptions;
      }
      if (effort !== undefined) {
        if (inlineSettings) {
          if (!selected) {
            const modelRpc = beginSetupRpc();
            adoptObserved(await setModelId(client, sessionId, chosenModel), modelRpc);
            selected = true;
          } else if (!observedOptions && Array.isArray(client.configOptions)) {
            observedOptions = client.configOptions;
          }
          if (Array.isArray(observedOptions) && observedOptions.some(isThoughtLevel)) {
            listedEffort = checkEffort(chosenModel, effort, observedOptions);
          } else if (SETTING_VALUE.test(effort)) {
            settings.push({ name: EFFORT_SETTING, value: effort, arg: "effort", asked: true });
          } else {
            throw makeError("invalid-effort", `Invalid effort ${JSON.stringify(effort)} for ${JSON.stringify(chosenModel)}: not a level name.`);
          }
        } else {
          observedOptions = setupState.observedOptions ?? client.configOptions ?? observedOptions;
          if (!selected) {
            const modelRpc = beginSetupRpc();
            adoptObserved(await setModelId(client, sessionId, chosenModel), modelRpc);
            selected = true;
            observedOptions = setupState.observedOptions ?? observedOptions;
          }
          listedEffort = checkEffort(chosenModel, effort, observedOptions);
        }
      }
      if (inlineSettings) {
        settings.push({ name: "fast", value: String(fast), arg: "fast", asked: fast === true });
      }
      if (context !== undefined) {
        if (SETTING_VALUE.test(context)) settings.push({ name: "context", value: context, arg: "context", asked: true });
        else settingWarnings.push(`context ${context} was not applied: not a size label or a token count`);
      }
      const inlineRpc = beginSetupRpc();
      const { applied, refused, sent, options } = inlineSettings
        ? await selectModelInline(client, sessionId, chosenModel, settings, selected)
        : { applied: [], refused: [], sent: false, options: observedOptions };
      if (inlineSettings) {
        if (refused.length) failRefusedSettings(refused, settingWarnings);
        if (sent) adoptObserved(options, inlineRpc);
        if (!selected && !sent) {
          const modelRpc = beginSetupRpc();
          adoptObserved(await setModelId(client, sessionId, chosenModel), modelRpc);
          selected = true;
        }
      } else if (!selected) {
        const modelRpc = beginSetupRpc();
        adoptObserved(await setModelId(client, sessionId, chosenModel), modelRpc);
        selected = true;
      }
      if (!inlineSettings && context !== undefined && SETTING_VALUE.test(context)) {
        const ctxRpc = beginSetupRpc();
        const ctx = await applyConfig(client, sessionId, "context", context);
        if (ctx.unsupported) {
          settingWarnings.push(`context ${context} was not applied: this agent does not expose a context option.`);
        } else {
          adoptObserved(absorbSetupOptions(ctx.res, ctxRpc));
        }
      }
      if (listedEffort) {
        const effortRpc = beginSetupRpc();
        const effortRes = await applyEffortConfig(client, sessionId, chosenModel, listedEffort);
        const effortOpts = absorbSetupOptions(effortRes, effortRpc);
        if (!effortOpts) {
          throw makeError(
            "effort-options-unavailable",
            `Cannot verify effort after ${JSON.stringify(listedEffort.value)}: the agent returned no config options.`,
          );
        }
        adoptObserved(effortOpts, effortRpc);
      }
      const modeRpc = beginSetupRpc();
      adoptObserved(absorbSetupOptions(await client.setMode(sessionId, modeIdFor(client, mode)), modeRpc));
      observedOptions = setupState.observedOptions ?? observedOptions;
      const observedModel = readObservedModel(client, observedOptions);
      if (!observedModel) {
        throw makeError(
          "unknown-model",
          "Cannot verify model: the agent did not report a selected model before the prompt.",
        );
      }
      if (fastTierFallback && observedOptions) verifyFastTier(observedOptions, fast);
      const prePromptExpected = {
        model: observedModel,
        requestedModel: model !== undefined ? model : targetModel,
        effort,
        fast,
        effortInline: applied.some((s) => s.name === EFFORT_SETTING),
      };
      let verified = assertVerifiedPrePrompt(client, observedOptions, prePromptExpected);
      // Everything a session/load replay may have written belongs to the previous turn.
      state.reset();
      supervisor.promptStarted();
      startHeartbeat();
      try {
        const blocks = await buildContextBlocks(contextFiles, workspace, client, contextWarnings);
        observedOptions = setupState.observedOptions ?? client.configOptions ?? observedOptions;
        verified = assertVerifiedPrePrompt(client, observedOptions, prePromptExpected);
        verifiedModel = verified.effectiveModel;
        effectiveFast = verified.effectiveFast;
        effectiveEffort = verified.effectiveEffort;
        effectiveEffortDetails = verified.effectiveEffortDetails
          ?? effectiveEffortProjection(
            observedOptions,
            effort,
            applied.some((s) => s.name === EFFORT_SETTING),
          ).map;
        // Raised with the prompt, so a frame sent while attachments were read is not folded in.
        promptInFlight = true;
        const turn = client.prompt(sessionId, [{ type: "text", text: promptText }, ...blocks]);
        // Every argument has been accepted by now, so a caller may stop waiting on the result.
        try { onPromptSent?.(sessionId, resumeNote()); } catch {}
        const promptRes = await turn;
        const replyModelId = typeof promptRes?._meta?.modelId === "string" ? promptRes._meta.modelId : "";
        if (replyModelId) {
          assertServingMatchesVerified(replyModelId, {
            effectiveModel: verified.effectiveModel,
            effectiveFast: verified.effectiveFast,
            effectiveEffort: verified.effectiveEffort,
          });
        }
        return promptRes;
      } finally {
        // The result is assembled across later awaits; a frame trailing the turn must not join it.
        promptInFlight = false;
      }
    });
    state.thoughts.end();
    state.messages.end();
    // A turn that ended on the agent's question hands back what it said before asking, if anything.
    const asked = state.questions.length > 0;
    // A handed-over plan leads; what the agent said after handing it over follows.
    let result = [state.planHandoff, asked ? state.questionLeadIn : state.text()].filter(Boolean).join("\n\n");
    const finalMessageAvailable = result.length > 0;
    let resultSource = finalMessageAvailable
      ? (state.sawToolCall ? "post-tool" : "tool-free-stream")
      : "none";
    const protocolWarnings = [];
    if (!finalMessageAvailable && !asked && state.discardedResult) {
      result = state.discardedResult;
      resultSource = "pre-tool-fallback";
      protocolWarnings.push(
        "the agent ran a tool after its last message and never spoke again, so no final message closed the turn."
        + " result carries the last message before that tool call — it may be a preamble rather than the answer."
      );
    } else if (!finalMessageAvailable && !asked) {
      protocolWarnings.push("the agent ended the turn without emitting any message; result is empty.");
    }
    let stopReason;
    if (res?.stopReason !== undefined) {
      if (typeof res.stopReason !== "string") {
        protocolWarnings.push("stopReason dropped: ACP requires a string stop reason");
      } else if (res.stopReason !== "end_turn") {
        // end_turn is the normal case; only a refusal, a cancel or an output cap is surfaced.
        stopReason = res.stopReason;
      }
    }
    out = {
      result,
      sessionId,
    };
    // Absent means nothing reported, not nothing changed: shell edits leave no diff event.
    const filesReported = normalizeAgentReportedFiles(state.touchedPaths(), workspace);
    if (filesReported.length) out.filesReportedByEditTools = filesReported;
    // resultSource appears only when it warns; resumed only when a resume took (a failed one has
    // its own warning).
    if (resultSource !== "post-tool" && resultSource !== "tool-free-stream" && !asked) out.resultSource = resultSource;
    if (!!resumeSessionId && sessionId === resumeSessionId) out.resumed = true;
  if (verifiedModel) out.effectiveModel = verifiedModel;
  if (effectiveFast !== undefined) out.effectiveFast = effectiveFast;
    const replyModelId = typeof res?._meta?.modelId === "string" ? res._meta.modelId : "";
    if (replyModelId && verifiedModel !== undefined) {
      protocolWarnings.push(...promptServingWarnings(replyModelId, {
        effectiveModel: verifiedModel,
        effectiveFast,
        effectiveEffort,
      }).filter((w) => /reports model/.test(w)));
      const reportedBare = bareModelId(replyModelId);
      if (reportedBare && reportedBare !== verifiedModel) out.effectiveModel = reportedBare;
    }
    if (effectiveEffort !== undefined) out.effectiveEffort = effectiveEffort;
    if (effectiveEffortDetails !== undefined) out.effectiveEffortDetails = effectiveEffortDetails;
    if (stopReason !== undefined) out.stopReason = stopReason;
    const usage = usageFrom(res);
    if (usage) out.usage = usage;
    if (state.questions.length) out.questions = [...state.questions];
    if (resumeMissed) protocolWarnings.push(resumeNote());
    // Stopping the agent at the end of the turn stops the background work it started (measured).
    const running = [...state.backgroundTasks.values()];
    if (running.length) {
      protocolWarnings.push(`${running.length} background task${running.length === 1 ? " was" : "s were"} still running when the turn ended and stopped with the agent: ${running.join("; ")}`);
    }
    protocolWarnings.push(...settingWarnings);
    protocolWarnings.push(...contextWarnings);
    protocolWarnings.push(...frameWarnings);
    // Only when the agent tracked todos: an empty list would read as "nothing done". The list
    // itself only while items remain; once all are done it restates the counts. Agent mode only:
    // a host resumes on unfinished todos, and plan and ask leave every step of a plan unfinished.
    const { todos, todoProgress } = sanitizeTodos();
    if (mode === "agent" && todoProgress.total > 0) {
      out.todoProgress = todoProgress;
      if (todoProgress.completed < todoProgress.total) out.todos = todos;
    }
    if (protocolWarnings.length) out.protocolWarnings = protocolWarnings;
    return out;
  } catch (err) {
    // A cancel before the prompt is the outcome the caller asked for: there was no turn to fail.
    if (err?.reason === "cancelled-in-setup" && sessionId) {
      out = { result: "", sessionId, resultSource: "none", stopReason: "cancelled" };
      if (resumeSessionId && sessionId === resumeSessionId) out.resumed = true;
      if (resumeMissed) out.protocolWarnings = [resumeNote()];
      return out;
    }
    // A JSON-RPC code means the agent answered with an error, not that the bridge broke: a rejected
    // argument (-32602) or a failure of its own (-32603).
    const fromAgent = !err?.reason && typeof err?.code === "number";
    const reason = err?.reason || (fromAgent ? "agent-error" : undefined);
    failure = { cause: err, reason, notes: [] };
    const { notes } = failure;
    if (fromAgent) notes.push(rpcNote(err));
    // A bare duration cannot distinguish a wedged agent from a slow command, so name what was
    // outstanding — it also lets a retry resume the work already done.
    const isTimeout = reason === "hard-cap";
    // A handshake timeout gets the forensics but not the long-command advice: no prompt was sent,
    // so no shell command explains the silence.
    const isStall = isTimeout || reason === "handshake-timeout";
    // Not on an abort: a cancelled request gets no response, and a cancelled task keeps its own
    // status message.
    if (isStall || reason === "agent-exit") {
      const age = fmtDuration(supervisor.msSinceActivity());
      notes.push(`\n\nLast ACP frame ${age} ago${state.lastToolLabel ? `; last tool call: ${state.lastToolLabel}` : ""}.`);
      if (state.sessionTitle) notes.push(` The agent titled this turn ${JSON.stringify(state.sessionTitle)}.`);
      const { todoProgress } = sanitizeTodos();
      if (mode === "agent" && todoProgress.total > 0) {
        const current = state.todoLabel();
        notes.push(` ${todoProgress.completed} of ${todoProgress.total} todos completed${current ? `; ${current}` : ""}.`);
      }
      const files = normalizeAgentReportedFiles(state.touchedPaths(), workspace);
      if (files.length) notes.push(` Files reported edited: ${files.join(", ")}.`);
    }
    if (resumeMissed) notes.push(` Note: ${resumeNote()}`);
    // Any failure after session/new leaves a resumable session, unknown-model and a rejected
    // config value included, not just the stalls.
    if (sessionId) notes.push(` Resume with resumeSessionId ${sessionId}.`);
    if (isTimeout) {
      notes.push(" A long-running command can emit nothing over ACP until it exits."
        + " Split the command or raise GROK_DELEGATE_HARD_CAP_MS (or CURSOR_DELEGATE_HARD_CAP_MS); a command left in the background stops when the turn ends.");
    }
    // Opt-in: raw frames add nothing actionable to the caller's context beyond the forensics
    // above; they help only someone debugging the bridge.
    const frames = transcriptFrames();
    if (frames > 0) {
      try {
        const transcript = client.getTranscript?.(frames);
        if (transcript) notes.push(`\n\n--- recent ACP transcript (last ${frames} frames) ---\n` + transcript);
      } catch {}
    }
  } finally {
    // The turn is decided: from here a cancel finds nothing running.
    try { onTurnEnd?.(); } catch {}
    clearInterval(heartbeat);
    signal?.removeEventListener("abort", onAbort);
    client.removeListener("update", onSetupConfigUpdate);
    try { supervisor.finish(); } catch {}
    // Awaited: a host may close stdin on the result, and on Windows the server's exit does not take
    // a running agent with it (server.smoke.test.js). A stop that cannot confirm the exit is noted.
    const exited = await client.stop();
    if (exited === false) {
      const pid = client.child?.pid;
      const note = `the bridge stopped the agent${pid ? ` (pid ${pid})` : ""} but could not confirm that it and its processes exited; they may still be running.`;
      if (failure) failure.notes.push(` Note: ${note}`);
      else if (out) (out.protocolWarnings ??= []).push(note);
    }
  }
  // After teardown, so the exit note it adds is in the message.
  const { cause, reason, notes } = /** @type {NonNullable<typeof failure>} */ (failure);
  throw makeError(reason, (cause?.message || String(cause)) + notes.join(""), { code: cause?.code, cause });
}

/**
 * Read-only model/effort/tier discovery for orchestrator admission. Never calls session/prompt.
 * @param {{
 *   readOnly?: boolean,
 *   clientFactory?: (opts: any) => any,
 *   deadlineMs?: number,
 *   handshakeMs?: number,
 * }} [opts]
 */
export async function discoverCapabilities({
  readOnly = true,
  clientFactory,
  deadlineMs = DEFAULT_DISCOVERY_MS,
  handshakeMs = delegateEnvMs("HANDSHAKE_MS", DEFAULT_HANDSHAKE_MS),
} = {}) {
  if (readOnly !== true) {
    throw makeError("invalid-spec", "Only read-only capability discovery is supported.");
  }
  const engine = discoveryEngineProfile();
  const probeMethod = `ACP session/new + model settings (${engine.label}, no prompt)`;
  const warnings = [];
  const probedAt = new Date().toISOString();
  const tmp = await mkdtemp(path.join(tmpdir(), "delegate-cap-probe-"));
  let client;
  let raced = false;
  let discoveryOpeningRestored = false;
  const emergencyRestoreMs = Math.min(2000, Math.max(250, Math.floor(deadlineMs / 4)));
  /** @type {import("./session-supervisor.js").SessionSupervisor | undefined} */
  let supervisor;
  const run = async () => {
    const make = clientFactory || ((opts) => new AcpClient(opts));
    client = make({
      workspace: tmp,
      ...(isCursorEngine() ? {} : { agentEnv: { GROK_SUBAGENTS: "0" } }),
    });
    const discoveryHandshakeMs = Math.min(handshakeMs, deadlineMs);
    supervisor = new SessionSupervisor(client, { handshakeMs: discoveryHandshakeMs, hardCapMs: deadlineMs + 5000 });
    try {
      return await supervisor.supervise(async () => {
        /** @type {string|undefined} */
        let sessId;
        /** @type {ReturnType<typeof snapshotSessionSettings> | undefined} */
        let sessionBaseline;
        /** @type {Record<string, { efforts: string[], fast: boolean[] }>} */
        const perModel = {};
        const verifiedIds = [];
        let settingsRestored = true;
        /** @type {Awaited<ReturnType<typeof snapshotModelSessionSettings>> | undefined} */
        let activeModelBaseline;
        const restoreSnapshot = async (snapshot, label) => {
          if (!snapshot?.model || !sessId) return true;
          const restore = await Promise.race([
            restoreSessionSettings(client, sessId, snapshot, engine),
            new Promise((resolve) => {
              setTimeout(() => resolve({ ok: false, reason: "restore timed out" }), emergencyRestoreMs);
            }),
          ]);
          if (!restore.ok) {
            settingsRestored = false;
            warnings.push(`discovery could not restore ${label}: ${restore.reason}`);
          }
          return restore.ok;
        };
        const discoveryWork = async () => {
          await client.start();
          guardDiscoveryClient(client);
          await client.initialize();
          const sess = await client.newSession(tmp);
          sessId = sess.sessionId;
          supervisor.promptStarted();
          sessionBaseline = snapshotSessionSettings(client);
          const offered = (client.sessionModels?.availableModels ?? [])
            .map((m) => m?.modelId)
            .filter((id) => typeof id === "string");
          for (const id of offered) perModel[id] = { efforts: [], fast: [] };
          for (const modelId of offered) {
            let modelBaseline;
            try {
              modelBaseline = await snapshotModelSessionSettings(client, sess.sessionId, modelId);
            } catch (err) {
              settingsRestored = false;
              warnings.push(`discovery could not snapshot settings for ${modelId}: ${err?.message || String(err)}`);
              continue;
            }
            activeModelBaseline = modelBaseline;
            const probe = await probeModelCapabilities(client, sess.sessionId, modelId, engine);
            warnings.push(...probe.warnings);
            perModel[modelId] = probe.perModel;
            if (probe.verified && probe.perModel.fast?.includes(false)) verifiedIds.push(modelId);
            if (!await restoreSnapshot(modelBaseline, `provider settings for ${modelId} after probe`)) {
              activeModelBaseline = undefined;
            }
          }
          if (await restoreSnapshot(sessionBaseline, "opening session settings")) {
            discoveryOpeningRestored = true;
            activeModelBaseline = undefined;
          }
          const verified = verifiedIds.length > 0 && settingsRestored;
          return {
            models: verified ? verifiedIds : [],
            perModel,
            verified,
            probeMethod,
            warnings,
            probedAt,
          };
        };
        let innerTimer;
        try {
          return await Promise.race([
            discoveryWork(),
            new Promise((_, reject) => {
              innerTimer = setTimeout(() => {
                raced = true;
                reject(makeError("handshake-timeout", "ACP capability discovery timed out."));
              }, deadlineMs);
            }),
          ]);
        } catch (err) {
          const snapshots = [activeModelBaseline, sessionBaseline].filter((s) => s?.model);
          for (const snap of snapshots) {
            await restoreSnapshot(snap, `provider settings for ${snap.model} after timeout`);
          }
          throw err;
        } finally {
          clearTimeout(innerTimer);
        }
      });
    } finally {
      supervisor.finish();
    }
  };
  /** @type {any} */
  let result;
  let cleanupOk = true;
  try {
    result = await run();
  } catch (err) {
    warnings.push(err?.message || String(err));
    const timedOut = raced || err?.reason === "handshake-timeout";
    if (timedOut && !warnings.some((w) => /timed out/i.test(w))) {
      warnings.push("ACP capability discovery timed out.");
    }
    result = {
      models: [],
      perModel: {},
      verified: false,
      probeMethod: timedOut ? "timeout" : "error",
      warnings,
      probedAt,
    };
  } finally {
    try { supervisor?.finish(); } catch {}
    if (!discoveryOpeningRestored && raced && result) {
      result.verified = false;
      result.models = [];
      warnings.push("discovery could not confirm opening session settings were restored before teardown.");
      result.warnings = [...warnings];
    }
    let exited = true;
    if (client) {
      try { exited = await client.stop(); } catch { exited = false; }
    }
    if (exited === false) {
      cleanupOk = false;
      warnings.push("capability discovery could not confirm the agent process exited.");
    }
    try {
      await rm(tmp, { recursive: true, force: true });
    } catch (err) {
      cleanupOk = false;
      warnings.push(`temporary probe directory could not be removed: ${err?.message || String(err)}`);
    }
    if (result?.verified === true && !cleanupOk) {
      result.verified = false;
      result.models = [];
      warnings.push("capability discovery could not confirm cleanup; treating probe as unverified.");
      result.warnings = [...warnings];
    }
  }
  return result;
}
