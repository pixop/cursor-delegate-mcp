// A fake ACP server that emits one schema-illegal frame: tool_call_update with `content` as an
// object where ACP requires an array. The bridge must ignore it and finish the turn — iterating
// it raised "object is not iterable" inside the readline callback, which is an uncaught
// exception, so the whole MCP server died on one bad frame from the agent.
import readline from "node:readline";

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  }
  let currentModel = "grok-4.7";
  const stubOptions = () => ([
    { id: "model", currentValue: currentModel, options: [{ value: currentModel }, { value: "composer-2.5" }] },
    { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
  ]);
  if (m.method === "session/new") {
    return out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-bad", models: { currentModelId: currentModel }, configOptions: stubOptions() } });
  }
  if (m.method === "session/set_model") {
    currentModel = String(m.params?.modelId || currentModel).split("[")[0];
    return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: stubOptions(), models: { currentModelId: currentModel } } });
  }
  if (m.method === "session/set_config_option" || m.method === "session/set_mode") {
    if (m.method === "session/set_config_option" && m.params?.configId === "model") {
      currentModel = String(m.params.value).split("[")[0];
    }
    return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: stubOptions(), models: { currentModelId: currentModel } } });
  }
  if (m.method === "session/prompt") {
    const sid = m.params?.sessionId || "sess-bad";
    if (process.argv[2] === "non-object") {
      for (const value of [null, [], 42, true, "launcher banner"]) out(value);
    }
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
      sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit File", kind: "edit", status: "pending",
    } } });
    // The bad frame: an object, not an array of content blocks.
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
      sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed",
      content: process.argv[2] === "blocks"
        ? [null, false, 1, "bad", {}, { type: "diff", path: {} }, { type: "diff", path: "" },
          { type: "diff", path: "valid.txt" }]
        : { type: "diff", path: "hello.txt" },
    } } });
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" },
    } } });
    return out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  }
  if (m.method === "session/cancel") return out({ jsonrpc: "2.0", id: m.id, result: {} });
});
