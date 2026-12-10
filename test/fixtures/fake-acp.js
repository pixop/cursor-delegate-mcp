// A fake ACP server: reads newline JSON-RPC on stdin, replies on stdout. Prompt streams a
// diff-edit pair + message + end_turn; plan mode sends two plan updates, then _x.ai/exit_plan_mode.
import readline from "node:readline";

const EXIT_PLAN_REQ_ID = 9001;
let currentMode = "agent";
let currentModel = "composer-2.5";
let pendingPrompt = null;

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

function optionsFor(model, fast = "false") {
  return [
    { id: "model", currentValue: model, options: [{ value: model }] },
    { id: "fast", currentValue: fast, options: [{ value: "true" }, { value: "false" }] },
  ];
}

function applyModelValue(raw) {
  const bare = String(raw).split("[")[0];
  let fast = "false";
  const bracket = /\[([^\]]+)\]/.exec(String(raw))?.[1] ?? "";
  for (const pair of bracket.split(",").filter(Boolean)) {
    const [name, val] = pair.split("=");
    if (name === "fast" && (val === "true" || val === "false")) fast = val;
    else if (name && name !== "fast") return { error: `model '${bare}' has no setting '${name}'` };
  }
  currentModel = bare;
  return { model: bare, fast };
}

function finishAgentPrompt(m) {
  const sid = m.params?.sessionId || "sess-1";
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "tool_call", toolCallId: "tool_fake-1", title: "Edit File", kind: "edit", status: "pending", rawInput: {},
  } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "tool_call_update", toolCallId: "tool_fake-1", status: "in_progress",
  } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "tool_call_update", toolCallId: "tool_fake-1", status: "completed",
    content: [{ type: "diff", path: "hello.txt", oldText: "-- /dev/null\n", newText: "++ b/hello.txt\ntest" }],
  } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
  out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
}

function startPlanPrompt(m) {
  const sid = m.params?.sessionId || "sess-1";
  pendingPrompt = m;
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "plan",
    entries: [{ content: "stale step", priority: "low", status: "pending" }],
  } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "plan",
    entries: [{ content: "Create CHANGELOG.md", priority: "medium", status: "pending" }],
  } } });
  out({ jsonrpc: "2.0", id: EXIT_PLAN_REQ_ID, method: "_x.ai/exit_plan_mode", params: {
    sessionId: sid,
    planContent: "# Plan\n\n1. Create CHANGELOG.md",
  } });
}

function finishPlanPrompt(m) {
  const sid = m.params?.sessionId || "sess-1";
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "plan ready" },
  } } });
  out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.id === EXIT_PLAN_REQ_ID && (m.result !== undefined || m.error !== undefined) && pendingPrompt) {
    const pm = pendingPrompt;
    pendingPrompt = null;
    finishPlanPrompt(pm);
    return;
  }
  if (m.method === "initialize") {
    const param = !!m.params?.clientCapabilities?._meta?.parameterizedModelPicker;
    return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, _meta: { parameterizedModelPicker: param } } });
  }
  if (m.method === "session/new") return out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-1", models: { currentModelId: "composer-2.5" }, configOptions: optionsFor("composer-2.5") } });
  if (m.method === "session/load") {
    const sessionId = m.params?.sessionId;
    if (!sessionId || sessionId === "unknown") {
      const label = sessionId || "";
      return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: { message: `Session "${label}" not found` } } });
    }
    return out({ jsonrpc: "2.0", id: m.id, result: {
      modes: [{ id: "agent" }, { id: "plan" }, { id: "ask" }],
      models: { currentModelId: "composer-2.5" },
      configOptions: optionsFor("composer-2.5"),
    } });
  }
  const selecting = m.method === "session/set_model" ? m.params?.modelId : m.method === "session/set_config_option" && m.params?.configId === "model" ? m.params?.value : undefined;
  if (selecting) {
    const applied = applyModelValue(selecting);
    if (applied.error) return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: applied.error } });
  }
  if (m.method === "session/set_model") {
    return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel) } });
  }
  if (m.method === "session/set_config_option") {
    if (m.params?.configId === "fast") {
      return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel, String(m.params.value)) } });
    }
    if (m.params?.configId === "model") {
      const applied = applyModelValue(m.params.value);
      if (applied.error) return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: applied.error } });
      return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(applied.model, applied.fast) } });
    }
    if (m.params?.configId) {
      return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel) } });
    }
    return out({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error" } });
  }
  if (m.method === "session/set_mode") {
    currentMode = m.params?.modeId || "agent";
    return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel) } });
  }
  if (m.method === "session/prompt") {
    if (!Array.isArray(m.params?.prompt)) {
      return out({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error" } });
    }
    if (currentMode === "plan") return startPlanPrompt(m);
    return finishAgentPrompt(m);
  }
  if (m.method === "session/cancel") return out({ jsonrpc: "2.0", id: m.id, result: {} });
});