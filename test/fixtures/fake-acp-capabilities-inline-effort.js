// Grok-style inline effort only: no thought_level selector, effort confirmed via parameterized model id.
import readline from "node:readline";

const MODEL = "inline-effort-model";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

function sessionOptions(display = MODEL) {
  return [
    {
      id: "model",
      currentValue: display,
      options: [
        { value: MODEL },
        { value: `${MODEL}[fast=false,reasoning_effort=high]` },
        { value: `${MODEL}[fast=false,reasoning_effort=medium]` },
      ],
    },
  ];
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  }
  if (m.method === "session/new") {
    return out({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        sessionId: "inline-sess",
        models: { currentModelId: MODEL, availableModels: [{ modelId: MODEL }] },
        configOptions: sessionOptions(),
      },
    });
  }
  if (m.method === "session/prompt" || m.method === "session/load") {
    return out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }
  if (m.method === "session/set_config_option" || m.method === "session/set_model") {
    const raw = String(m.params?.value ?? m.params?.modelId ?? "");
    const bare = raw.split("[")[0];
    if (bare !== MODEL) {
      return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: "unknown model" } });
    }
  return out({
    jsonrpc: "2.0",
    id: m.id,
    result: {
      configOptions: sessionOptions(raw.includes("[") ? raw : MODEL),
      models: { currentModelId: MODEL },
    },
  });
  }
});