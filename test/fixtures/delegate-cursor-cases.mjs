import assert from "node:assert/strict";
import process from "node:process";
import { EventEmitter } from "node:events";
import { runDelegate } from "../../src/delegate.js";

function rpcError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function stubClient(sessionId) {
  const client = new EventEmitter();
  client.sessionModels = {};
  client.configOptions = [];
  client.start = async () => {};
  client.initialize = async () => {};
  client.setMode = async () => ({ configOptions: client.configOptions });
  client.setModel = async () => ({ configOptions: client.configOptions });
  client.getTranscript = () => "";
  client.stop = async () => true;
  client.newSession = async () => ({ sessionId });
  client.prompt = async () => ({ stopReason: "end_turn" });
  return client;
}

async function cursorSeparateFast() {
  const seen = [];
  const factory = () => {
    const client = stubClient("sess-cursor-fast");
    const baseOpts = (model) => [
      { id: "model", currentValue: model, options: [{ value: "composer-2.5" }, { value: "claude-sonnet-5" }] },
      { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
    ];
    client.newSession = async () => {
      client.sessionModels = { currentModelId: "composer-2.5", availableModels: [{ modelId: "composer-2.5" }, { modelId: "claude-sonnet-5" }] };
      client.configOptions = baseOpts("composer-2.5");
      return { sessionId: "sess-cursor-fast" };
    };
    client.setConfigOption = async (_sid, configId, value) => {
      seen.push([configId, value]);
      if (configId === "model") {
        const bare = String(value).split("[")[0];
        client.sessionModels = { ...client.sessionModels, currentModelId: bare };
        client.configOptions = baseOpts(bare);
      } else if (configId === "fast") {
        client.configOptions = baseOpts(client.sessionModels.currentModelId).map((o) => (
          o.id === "fast" ? { ...o, currentValue: String(value) } : o
        ));
      }
      return { configOptions: client.configOptions };
    };
    return client;
  };
  await runDelegate({
    spec: "task", model: "claude-sonnet-5", workspace: process.cwd(), clientFactory: factory,
  });
  assert.deepEqual(seen, [["model", "claude-sonnet-5"], ["fast", "false"]]);
}

async function cursorInlineFastFallback() {
  const seen = [];
  const factory = () => {
    const client = stubClient("sess-cursor-inline-fallback");
    const baseOpts = (model) => [
      { id: "model", currentValue: model },
      { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
    ];
    client.newSession = async () => {
      client.sessionModels = { currentModelId: "composer-2.5", availableModels: [{ modelId: "composer-2.5" }] };
      client.configOptions = baseOpts("composer-2.5");
      return { sessionId: "sess-cursor-inline-fallback" };
    };
    client.setConfigOption = async (_sid, configId, value) => {
      seen.push([configId, value]);
      if (configId === "fast") {
        throw rpcError(-32602, "Invalid params: unknown model config option: fast");
      }
      const bare = String(value).split("[")[0];
      client.sessionModels = { ...client.sessionModels, currentModelId: bare };
      if (/fast=false/.test(String(value))) {
        client.configOptions = baseOpts(bare).map((o) => (o.id === "fast" ? { ...o, currentValue: "false" } : o));
      } else {
        client.configOptions = baseOpts(bare);
      }
      return { configOptions: client.configOptions };
    };
    return client;
  };
  const out = await runDelegate({
    spec: "task", model: "composer-2.5", workspace: process.cwd(), clientFactory: factory,
  });
  assert.equal(out.effectiveFast, false);
  assert.ok(seen.some(([id, val]) => id === "model" && val === "composer-2.5[fast=false]"));
}

await cursorSeparateFast();
await cursorInlineFastFallback();