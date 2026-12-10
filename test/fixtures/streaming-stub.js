// Completes handshake; during prompt streams session/update every 50ms for 1.2s, then end_turn.
import readline from "node:readline";

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
let streamTimer;
let currentModel = "grok-4.7";
const stubOptions = () => ([
  { id: "model", currentValue: currentModel, options: [{ value: currentModel }] },
  { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
]);

function handshake(m) {
  if (m.method === "initialize") {
    return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  }
  if (m.method === "session/new") {
    return out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-stream", models: { currentModelId: currentModel }, configOptions: stubOptions() } });
  }
  if (m.method === "session/set_model") {
    currentModel = String(m.params?.modelId || currentModel).split("[")[0];
    return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: stubOptions(), models: { currentModelId: currentModel } } });
  }
  if (m.method === "session/set_config_option") {
    if (m.params?.configId === "model") currentModel = String(m.params.value).split("[")[0];
    return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: stubOptions() } });
  }
  if (m.method === "session/set_mode") return out({ jsonrpc: "2.0", id: m.id, result: {} });
  return false;
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (handshake(m)) return;
  if (m.method === "session/prompt") {
    const sid = m.params?.sessionId || "sess-stream";
    let n = 0;
    clearInterval(streamTimer);
    streamTimer = setInterval(() => {
      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: `tick-${++n}` },
      } } });
    }, 50);
    setTimeout(() => {
      clearInterval(streamTimer);
      out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }, 1200);
  }
});