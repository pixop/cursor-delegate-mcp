// Completes handshake; hangs on prompt until killed. Logs cancel receipt on stderr.
import readline from "node:readline";

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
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
    return out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-escalate", models: { currentModelId: currentModel }, configOptions: stubOptions() } });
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

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
process.stdin.on("end", () => process.exit(0));

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (handshake(m)) return;
  if (m.method === "session/cancel") {
    process.stderr.write("got-cancel\n");
    return;
  }
});
