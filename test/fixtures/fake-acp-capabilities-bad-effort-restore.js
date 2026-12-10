// Echoes effort restore writes but keeps reporting the probed level in readbacks.
import readline from "node:readline";

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const MODELS = ["model-a", "model-b"];

/** @type {Record<string, string>} */
const savedEffort = { "model-a": "medium", "model-b": "medium" };

function optionsFor(model) {
  const effort = savedEffort[model] ?? "medium";
  return [
    { id: "model", currentValue: model, options: MODELS.map((value) => ({ value })) },
    { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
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
        sessionId: "bad-eff-sess",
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
      currentModel = String(value).split("[")[0];
      return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel) } });
    }
    if (configId === "reasoning_effort") {
      if (value === "high") savedEffort[currentModel] = "high";
      return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel) } });
    }
    if (configId === "fast") {
      return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel) } });
    }
  }
  if (m.method === "session/set_model") {
    currentModel = String(m.params?.modelId ?? "").split("[")[0];
    return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel) } });
  }
});