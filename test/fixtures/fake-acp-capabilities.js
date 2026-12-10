// Scripted ACP server for capability discovery: offers orchestrator profile models.
import readline from "node:readline";

const MODELS = [
  "composer-2.5",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "grok-4.7",
  "claude-opus-5-5",
  "beta-preview-model",
];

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
  const opts = [
    { id: "model", currentValue: model, options: MODELS.map((value) => ({ value })) },
    { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
  ];
  if (model !== "composer-2.5") {
    opts.push(effortOption(["low", "medium", "high", "xhigh"], effortCurrent));
  }
  if (model === "grok-4.7") {
    opts.find((o) => o.id === "fast").options = [{ value: "true" }, { value: "false" }];
  }
  return opts;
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
  if (m.method === "session/load") {
    return out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }
  if (m.method === "session/prompt") {
    return out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }
  if (m.method === "session/set_config_option") {
    const { configId, value } = m.params ?? {};
    if (configId === "model") {
      const raw = String(value);
      const bare = raw.split("[")[0];
      const bracket = /\[([^\]]+)\]/.exec(raw)?.[1] ?? "";
      /** @type {string|undefined} */
      let bracketFast;
      /** @type {string|undefined} */
      let bracketEffort;
      for (const pair of bracket.split(",").filter(Boolean)) {
        const [name, val] = pair.split("=");
        if (name === "reasoning_effort" && typeof val === "string") {
          bracketEffort = val;
        }
        if (name === "fast") {
          if (val !== "true" && val !== "false") {
            return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: `setting 'fast' has no value '${val}'` } });
          }
          if (bare === "composer-2.5" && val === "true") {
            return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: "setting 'fast' has no value 'true'" } });
          }
          bracketFast = val;
        }
      }
      if (!MODELS.includes(bare)) {
        return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: "unknown model" } });
      }
      currentModel = bare;
      if (bracketEffort !== undefined) currentEffort = bracketEffort;
      else if (bare === "composer-2.5") currentEffort = "medium";
      let opts = optionsFor(bare, currentEffort);
      if (bracketFast !== undefined) {
        opts = opts.map((o) => (o.id === "fast" ? { ...o, currentValue: bracketFast } : o));
      }
      return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: opts } });
    }
    if (configId === "fast") {
      if (currentModel === "composer-2.5" && String(value) === "true") {
        return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: "unknown model config option: fast" } });
      }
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
      currentEffort = String(value);
      return out({
        jsonrpc: "2.0",
        id: m.id,
        result: { configOptions: optionsFor(currentModel, currentEffort) },
      });
    }
    return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: `unknown config option: ${configId}` } });
  }
  if (m.method === "session/set_mode") return out({ jsonrpc: "2.0", id: m.id, result: {} });
  if (m.method === "session/cancel") return out({ jsonrpc: "2.0", id: m.id, result: {} });
});