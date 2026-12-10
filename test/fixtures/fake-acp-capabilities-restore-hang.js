// Hangs on a late restore RPC so discovery must abort and still tear down.
import readline from "node:readline";

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

function optionsFor(model, effortCurrent = "medium") {
  const opts = [
    { id: "model", currentValue: model, options: [{ value: "composer-2.5" }, { value: "gpt-6.2-sol" }] },
    { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
  ];
  if (model === "gpt-6.2-sol") {
    opts.push({
      id: "reasoning_effort",
      category: "thought_level",
      currentValue: effortCurrent,
      options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
    });
  }
  return opts;
}

let currentModel = "composer-2.5";
let setConfigCalls = 0;

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  }
  if (m.method === "session/new") {
    currentModel = "composer-2.5";
    return out({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        sessionId: "hang-sess",
        models: {
          currentModelId: currentModel,
          availableModels: [{ modelId: "composer-2.5" }, { modelId: "gpt-6.2-sol" }],
        },
        configOptions: optionsFor(currentModel),
      },
    });
  }
  if (m.method === "session/prompt" || m.method === "session/load") {
    return out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }
  if (m.method === "session/set_config_option") {
    setConfigCalls++;
    if (setConfigCalls > 14) return;
    const { configId, value } = m.params ?? {};
    if (configId === "model") currentModel = String(value).split("[")[0];
    if (configId === "reasoning_effort") {
      return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel, String(value)) } });
    }
    return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel) } });
  }
  if (m.method === "session/set_model") {
    currentModel = String(m.params?.modelId ?? "").split("[")[0];
    return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel) } });
  }
});