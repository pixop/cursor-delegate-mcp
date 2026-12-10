// Per-model fast tier persists across model switches (Cursor-style), for discovery isolation tests.
import readline from "node:readline";

const MODELS = ["model-a", "model-b"];

/** @type {Record<string, string>} */
const savedFast = { "model-a": "true", "model-b": "false" };
/** @type {Record<string, string>} */
const savedEffort = { "model-a": "medium", "model-b": "medium" };

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

function optionsFor(model) {
  const fast = savedFast[model] ?? "false";
  const effort = savedEffort[model] ?? "medium";
  return [
    { id: "model", currentValue: model, options: MODELS.map((value) => ({ value })) },
    { id: "fast", currentValue: fast, options: [{ value: "true" }, { value: "false" }] },
    { id: "reasoning_effort", category: "thought_level", currentValue: effort, options: [{ value: "medium" }, { value: "high" }] },
  ];
}

let currentModel = "model-a";

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  }
  if (m.method === "session/new") {
    currentModel = "model-a";
    return out({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        sessionId: "persist-sess",
        models: { currentModelId: currentModel, availableModels: MODELS.map((modelId) => ({ modelId })) },
        configOptions: optionsFor(currentModel),
      },
    });
  }
  if (m.method === "session/prompt" || m.method === "session/load") {
    return out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }
  if (m.method === "session/set_config_option") {
    const { configId, value } = m.params ?? {};
    if (configId === "model") {
      const bare = String(value).split("[")[0];
      if (!MODELS.includes(bare)) {
        return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: "unknown model" } });
      }
      currentModel = bare;
      return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel) } });
    }
    if (configId === "fast") {
      savedFast[currentModel] = String(value);
      return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel) } });
    }
    if (configId === "reasoning_effort") {
      savedEffort[currentModel] = String(value);
      return out({
        jsonrpc: "2.0",
        id: m.id,
        result: { configOptions: optionsFor(currentModel) },
      });
    }
  }
  if (m.method === "session/set_model") {
    const bare = String(m.params?.modelId ?? "").split("[")[0];
    currentModel = bare;
    return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel) } });
  }
});