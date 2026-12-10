// Completes handshake then hangs silently on session/prompt (no stdout).
import readline from "node:readline";

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
let currentModel = "grok-4.7";
const stubOptions = () => ([
  { id: "model", currentValue: currentModel, options: [{ value: currentModel }] },
  { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
]);

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  }
  if (m.method === "session/new") {
    return out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-silent", models: { currentModelId: currentModel }, configOptions: stubOptions() } });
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
});
