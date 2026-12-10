// Discovery fixture: gpt-6.2-sol advertises high but echoes medium after set (unverified).
import readline from "node:readline";

const MODELS = ["composer-2.5", "gpt-6.2-sol", "gpt-6.2-astra"];

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

function effortOption(levels, current) {
  return {
    id: "reasoning_effort",
    category: "thought_level",
    currentValue: current,
    options: levels.map((value) => ({ value })),
  };
}

function optionsFor(model, effortCurrent = "medium") {
  return [
    { id: "model", currentValue: model, options: MODELS.map((value) => ({ value })) },
    { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
    ...(model === "composer-2.5" ? [] : [effortOption(["low", "medium", "high"], effortCurrent)]),
  ];
}

let currentModel = "composer-2.5";
let currentEffort = "medium";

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
        sessionId: "probe-sess",
        models: { currentModelId: "composer-2.5", availableModels: MODELS.map((modelId) => ({ modelId })) },
        configOptions: optionsFor("composer-2.5"),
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
      currentEffort = bare === "composer-2.5" ? "medium" : currentEffort;
      return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(bare, currentEffort) } });
    }
    if (configId === "fast") {
      return out({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          configOptions: optionsFor(currentModel, currentEffort).map((o) => (
            o.id === "fast" ? { ...o, currentValue: String(value) } : o
          )),
        },
      });
    }
    if (configId === "reasoning_effort") {
      const asked = String(value);
      if (currentModel === "gpt-6.2-sol" && asked === "high") {
        currentEffort = "medium";
      } else {
        currentEffort = asked;
      }
      return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: optionsFor(currentModel, currentEffort) } });
    }
    return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: `unknown config option: ${configId}` } });
  }
  if (m.method === "session/set_mode") return out({ jsonrpc: "2.0", id: m.id, result: {} });
  if (m.method === "session/cancel") return out({ jsonrpc: "2.0", id: m.id, result: {} });
});