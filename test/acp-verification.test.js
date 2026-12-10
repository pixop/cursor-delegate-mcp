import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  assertModelMatchesRequest,
  assertModelReadbackConsistent,
  assertEffortReadbackConsistent,
  assertVerifiedPrePrompt,
  applyFastSeparate,
  applyEffortConfig,
  effectiveEffortProjection,
  fastCurrentValue,
  guardDiscoveryClient,
  inlineEffortMatches,
  observedFastTier,
  parseInlineModelParams,
  probeModelCapabilities,
  readObservedModel,
  selectModelInline,
  setModelId,
  snapshotModelSessionSettings,
  snapshotSessionSettings,
  restoreSessionSettings,
  setupObservationDiffers,
  verifyFastTier,
  verifyRequestedEffort,
} from "../src/acp-verification.js";

test("verifyFastTier rejects unconfirmed fast=true", () => {
  assert.throws(
    () => verifyFastTier([{ id: "fast", currentValue: "false" }], true),
    (err) => err.reason === "invalid-fast-tier",
  );
  assert.throws(
    () => verifyFastTier([{ id: "model", currentValue: "m" }], true),
    (err) => err.reason === "invalid-fast-tier",
  );
});

test("assertModelMatchesRequest enforces an explicit model request", () => {
  assert.throws(
    () => assertModelMatchesRequest("other", "wanted"),
    (err) => err.reason === "unknown-model",
  );
});

test("applyFastSeparate returns inline fallback when fast=true is unsupported", async () => {
  const client = {
    configOptions: [{ id: "model", currentValue: "m" }],
    setConfigOption: async () => { throw Object.assign(new Error("nope"), { code: -32602, message: "unknown model config option: fast" }); },
  };
  const out = await applyFastSeparate(client, "s", true);
  assert.equal(out.inlineFallback, true);
});

test("assertVerifiedPrePrompt accepts inline effort echoed in the model id", () => {
  const client = { sessionModels: { currentModelId: "grok-4.7" } };
  const out = assertVerifiedPrePrompt(client, [{ id: "model", currentValue: "grok-4.7[reasoning_effort=medium,fast=false]" }], {
    model: "grok-4.7",
    effort: "medium",
    fast: false,
    effortInline: true,
  });
  assert.equal(out.effectiveEffort, "medium");
});

test("snapshotModelSessionSettings captures per-model fast before a probe mutates it", async () => {
  /** @type {Record<string, string>} */
  const saved = { a: "true", b: "false" };
  let current = "a";
  const optionsFor = (model) => [
    { id: "model", currentValue: model },
    { id: "fast", currentValue: saved[model], options: [{ value: "true" }, { value: "false" }] },
  ];
  const client = {
    sessionModels: { currentModelId: "a" },
    configOptions: optionsFor("a"),
    setConfigOption: async (_s, configId, value) => {
      if (configId === "model") {
        current = String(value).split("[")[0];
        client.configOptions = optionsFor(current);
        client.sessionModels = { currentModelId: current };
      } else if (configId === "fast") {
        saved[current] = String(value);
        client.configOptions = optionsFor(current);
      }
      return { configOptions: client.configOptions, models: client.sessionModels };
    },
    setModel: async (_s, id) => {
      current = String(id).split("[")[0];
      client.configOptions = optionsFor(current);
      return { configOptions: client.configOptions, models: client.sessionModels };
    },
  };
  const baselineA = await snapshotModelSessionSettings(client, "s", "a");
  assert.equal(baselineA.fast, "true");
  await client.setConfigOption("s", "fast", "false");
  const restore = await restoreSessionSettings(client, "s", baselineA, { inlineSettings: false });
  assert.equal(restore.ok, true);
  assert.equal(client.configOptions.find((o) => o.id === "fast")?.currentValue, "true");
});

test("guardDiscoveryClient blocks session/prompt after start wiring", async () => {
  const client = new EventEmitter();
  client.peer = {
    request: async (method) => {
      if (method === "initialize") return {};
      return {};
    },
    respond: () => {},
    respondError: () => {},
  };
  client.router = async () => {};
  guardDiscoveryClient(client);
  await assert.rejects(
    () => client.peer.request("session/prompt", {}),
    (err) => err.reason === "discovery-forbidden",
  );
});

test("guardDiscoveryClient cancels permission requests and rejects other inbound RPCs", async () => {
  const client = new EventEmitter();
  let responded;
  let respondedError;
  client.peer = {
    request: async () => ({}),
    respond: (id, payload) => { responded = { id, payload }; },
    respondError: (id, code, message) => { respondedError = { id, code, message }; },
  };
  client.router = async () => {};
  guardDiscoveryClient(client);
  await client.router(1, "session/request_permission");
  assert.deepEqual(responded?.payload, { outcome: { outcome: "cancelled" } });
  await client.router(2, "session/update");
  assert.equal(respondedError?.code, -32601);
  assert.match(String(respondedError?.message), /read-only capability discovery blocked inbound session\/update/);
});

test("verifyRequestedEffort enforces availability, acceptance, and live readback", () => {
  const opts = [
    { id: "model", currentValue: "m" },
    { id: "reasoning_effort", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
  ];
  assert.throws(
    () => verifyRequestedEffort([{ id: "model", currentValue: "m" }], "m", "high"),
    (err) => err.reason === "effort-options-unavailable",
  );
  assert.throws(
    () => verifyRequestedEffort(opts, "m", "max"),
    (err) => err.reason === "invalid-effort",
  );
  assert.throws(
    () => verifyRequestedEffort(
      opts.map((o) => (o.id === "reasoning_effort" ? { ...o, currentValue: "low" } : o)),
      "m",
      "high",
    ),
    (err) => err.reason === "invalid-effort",
  );
  assert.equal(verifyRequestedEffort(opts, "m", "high")?.value, "high");
});

test("observedFastTier requires an explicit fast option value", () => {
  assert.equal(observedFastTier([{ id: "fast", currentValue: "false" }]), false);
  assert.equal(observedFastTier([{ id: "model", currentValue: "m[fast=false]" }]), false);
  assert.equal(observedFastTier([{ id: "model", currentValue: "m" }]), undefined);
  assert.equal(observedFastTier([{ id: "fast", options: [{ value: "true" }] }]), undefined);
});

test("inline effort matching rejects substring false positives", () => {
  assert.equal(inlineEffortMatches("m[reasoning_effort=high]", "high"), true);
  assert.equal(inlineEffortMatches("m[reasoning_effort=higher]", "high"), false);
  assert.throws(
    () => assertVerifiedPrePrompt(
      { sessionModels: { currentModelId: "m" } },
      [
        { id: "model", currentValue: "m[reasoning_effort=higher,fast=false]" },
        { id: "reasoning_effort", category: "thought_level", currentValue: "higher", options: [{ value: "high" }, { value: "higher" }] },
      ],
      { model: "m", effort: "high", fast: false, effortInline: true },
    ),
    (err) => err.reason === "invalid-effort",
  );
});

test("fastCurrentValue rejects contradictory standalone and inline tiers", () => {
  assert.throws(
    () => verifyFastTier([{ id: "fast", currentValue: "false" }, { id: "model", currentValue: "m[fast=true]" }], false),
    (err) => err.reason === "invalid-fast-tier",
  );
});

test("parseInlineModelParams rejects duplicate conflicting keys", () => {
  assert.throws(
    () => parseInlineModelParams("m[fast=false,fast=true]"),
    (err) => err.reason === "invalid-fast-tier",
  );
});

test("readObservedModel prefers config option then session id", () => {
  const client = { sessionModels: { currentModelId: "sess-model" }, configOptions: [{ id: "model", currentValue: "opt-model" }] };
  assert.equal(readObservedModel(client, client.configOptions), "opt-model");
  assert.equal(readObservedModel({ sessionModels: { currentModelId: "bare[x=y]" } }, undefined), "bare");
});

test("assertModelReadbackConsistent rejects contradictory option and session models", () => {
  const client = { sessionModels: { currentModelId: "other" }, configOptions: [{ id: "model", currentValue: "wanted" }] };
  assert.throws(
    () => assertModelReadbackConsistent(client, client.configOptions),
    (err) => err.reason === "unknown-model",
  );
});

test("assertEffortReadbackConsistent rejects inline and selector disagreement", () => {
  assert.throws(
    () => assertEffortReadbackConsistent(
      [
        { id: "model", currentValue: "m[reasoning_effort=high]" },
        { id: "reasoning_effort", category: "thought_level", currentValue: "low", options: [{ value: "low" }, { value: "high" }] },
      ],
      "high",
    ),
    (err) => err.reason === "invalid-effort",
  );
});

test("setupObservationDiffers detects inline effort changes between notifications and RPC replies", () => {
  const prior = [{ id: "model", currentValue: "grok-4.7[reasoning_effort=low,fast=false]" }];
  const next = [
    { id: "model", currentValue: "grok-4.7[fast=false]" },
    { id: "reasoning_effort", category: "thought_level", currentValue: "high", options: [{ value: "high" }, { value: "low" }] },
  ];
  assert.equal(setupObservationDiffers(prior, next), true);
});

test("assertModelReadbackConsistent rejects contradictory session metadata fast tier", () => {
  const client = {
    sessionModels: { currentModelId: "composer-2.5[fast=true]" },
    configOptions: [
      { id: "model", currentValue: "composer-2.5" },
      { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
    ],
  };
  assert.throws(
    () => assertModelReadbackConsistent(client, client.configOptions),
    (err) => err.reason === "invalid-fast-tier",
  );
});

test("setModelId rejects session/set_model that reports only model metadata", async () => {
  const client = {
    sessionModels: { currentModelId: "other" },
    configOptions: [
      { id: "model", currentValue: "other" },
      { id: "fast", currentValue: "true", options: [{ value: "true" }, { value: "false" }] },
    ],
    setConfigOption: async () => { throw Object.assign(new Error("nope"), { code: -32601 }); },
    setModel: async (_s, id) => ({ models: { currentModelId: String(id).split("[")[0] } }),
  };
  await assert.rejects(
    () => setModelId(client, "s", "wanted"),
    (err) => err.reason === "unknown-model" && /no config options/.test(err.message),
  );
  assert.equal(client.configOptions, undefined);
});

test("setModelId accepts legacy session/set_model confirmation with config options", async () => {
  const client = {
    sessionModels: { currentModelId: "legacy" },
    configOptions: [{ id: "model", currentValue: "legacy" }],
    setConfigOption: async () => { throw Object.assign(new Error("nope"), { code: -32601 }); },
    setModel: async (_s, id) => ({
      models: { currentModelId: String(id).split("[")[0] },
      configOptions: [{ id: "model", currentValue: String(id).split("[")[0] }],
    }),
  };
  const opts = await setModelId(client, "s", "legacy");
  assert.equal(readObservedModel(client, opts), "legacy");
});

test("effectiveEffortProjection keeps keyed map when scalars disagree", () => {
  const options = [
    { id: "thinking", category: "thought_level", currentValue: "true", options: [{ value: "true" }, { value: "false" }] },
    { id: "reasoning_effort", category: "thought_level", currentValue: "low", options: [{ value: "low" }, { value: "high" }] },
  ];
  const out = effectiveEffortProjection(options, undefined, false);
  assert.equal(out.scalar, undefined);
  assert.deepEqual(out.map, { thinking: "true", reasoning_effort: "low" });
  const mismatched = options.map((o) => (o.id === "reasoning_effort" ? { ...o, currentValue: "low" } : o));
  assert.throws(
    () => effectiveEffortProjection(mismatched, "high", false),
    (err) => err.reason === "invalid-effort",
  );
});

test("assertVerifiedPrePrompt fails when model or fast tier cannot be read", () => {
  assert.throws(
    () => assertVerifiedPrePrompt({ sessionModels: {} }, [], { model: "m", fast: false }),
    (err) => err.reason === "unknown-model",
  );
  assert.throws(
    () => assertVerifiedPrePrompt(
      { sessionModels: { currentModelId: "m" } },
      [{ id: "model", currentValue: "m" }, { id: "fast", options: [{ value: "true" }, { value: "false" }] }],
      { model: "m", fast: false },
    ),
    (err) => err.reason === "invalid-fast-tier",
  );
});

test("applyFastSeparate allows standard tier via inline fallback when fast option is absent", async () => {
  const client = {
    configOptions: [{ id: "model", currentValue: "m" }],
    setConfigOption: async () => { throw Object.assign(new Error("nope"), { code: -32602, message: "unknown model config option: fast" }); },
  };
  const out = await applyFastSeparate(client, "s", false);
  assert.equal(out.inlineFallback, true);
});

test("setModelId and applyEffortConfig surface provider failures", async () => {
  const client = {
    configOptions: [{ id: "model", currentValue: "m" }],
    setConfigOption: async (_s, id) => {
      if (id === "model") return { configOptions: [{ id: "model", currentValue: "m2" }] };
      throw Object.assign(new Error("nope"), { code: -32602, message: "unknown model config option: reasoning_effort" });
    },
    setModel: async () => ({ configOptions: [{ id: "model", currentValue: "legacy" }] }),
  };
  const opts = await setModelId(client, "s", "m2");
  assert.equal(opts?.[0]?.currentValue, "m2");
  await assert.rejects(
    () => applyEffortConfig(client, "s", "m", { id: "reasoning_effort", value: "high" }),
    (err) => err.reason === "effort-options-unavailable",
  );
});

test("selectModelInline drops refused context but keeps mandatory effort failures", async () => {
  const calls = [];
  const client = {
    setConfigOption: async (_s, _id, value) => {
      calls.push(value);
      if (String(value).includes("context=wide")) {
        throw Object.assign(new Error("bad"), { code: -32602, message: "Invalid params: setting 'context' is unsupported" });
      }
      return { configOptions: [{ id: "model", currentValue: String(value).split("[")[0] }] };
    },
    setModel: async (_s, id) => ({ configOptions: [{ id: "model", currentValue: id }] }),
    configOptions: [],
  };
  const ctx = await selectModelInline(client, "s", "m", [
    { name: "context", value: "wide", arg: "context", asked: true },
  ], false);
  assert.equal(ctx.refused.length, 1);
});

test("probeModelCapabilities records top-level probe failure", async () => {
  const client = {
    setConfigOption: async () => { throw new Error("boom"); },
    setModel: async () => { throw new Error("boom"); },
    sessionModels: {},
    configOptions: [],
  };
  const out = await probeModelCapabilities(client, "s", "m", { inlineSettings: false });
  assert.equal(out.verified, false);
  assert.ok(out.warnings.some((w) => /m: boom/.test(w)));
});

function modelOptions(model, effort = "medium", fast = "false") {
  return [
    { id: "model", currentValue: model, options: [{ value: model }] },
    { id: "fast", currentValue: fast, options: [{ value: "true" }, { value: "false" }] },
    { id: "reasoning_effort", category: "thought_level", currentValue: effort, options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
  ];
}

test("probeModelCapabilities verifies efforts and fast tiers on the Cursor path", async () => {
  let opts = modelOptions("gpt-6.2-sol");
  const client = {
    sessionModels: { currentModelId: "gpt-6.2-sol" },
    configOptions: opts,
    setConfigOption: async (_s, configId, value) => {
      if (configId === "model") {
        opts = modelOptions(String(value).split("[")[0], opts.find((o) => o.id === "reasoning_effort")?.currentValue);
        client.sessionModels = { currentModelId: String(value).split("[")[0] };
      } else if (configId === "fast") {
        opts = opts.map((o) => (o.id === "fast" ? { ...o, currentValue: String(value) } : o));
      } else if (configId === "reasoning_effort") {
        opts = opts.map((o) => (o.id === "reasoning_effort" ? { ...o, currentValue: String(value) } : o));
      }
      client.configOptions = opts;
      return { configOptions: opts };
    },
    setModel: async (_s, id) => {
      opts = modelOptions(String(id).split("[")[0]);
      client.configOptions = opts;
      return { configOptions: opts };
    },
  };
  const out = await probeModelCapabilities(client, "s", "gpt-6.2-sol", { inlineSettings: false });
  assert.equal(out.verified, true);
  assert.deepEqual(out.perModel.efforts, ["low", "medium", "high"]);
  assert.deepEqual(out.perModel.fast, [false, true]);
});

test("probeModelCapabilities records fast=true failure without marking standard tier verified alone", async () => {
  let opts = modelOptions("m");
  const client = {
    sessionModels: { currentModelId: "m" },
    configOptions: opts,
    setConfigOption: async (_s, configId, value) => {
      if (configId === "fast" && value === "true") {
        throw Object.assign(new Error("nope"), { code: -32602, message: "Invalid params: setting 'fast' unsupported" });
      }
      if (configId === "fast") opts = opts.map((o) => (o.id === "fast" ? { ...o, currentValue: String(value) } : o));
      client.configOptions = opts;
      return { configOptions: opts };
    },
    setModel: async (_s, id) => {
      opts = modelOptions(String(id).split("[")[0]);
      client.configOptions = opts;
      return { configOptions: opts };
    },
  };
  const out = await probeModelCapabilities(client, "s", "m", { inlineSettings: false });
  assert.equal(out.verified, true);
  assert.deepEqual(out.perModel.fast, [false]);
  assert.ok(out.warnings.some((w) => /fast=true:/.test(w)));
});

test("selectModelInline invalid effort with a named setting is invalid-effort", async () => {
  const client = {
    setConfigOption: async () => {
      throw Object.assign(new Error("bad"), { code: -32602, message: "Invalid params: setting 'reasoning_effort' unsupported value 'high'" });
    },
    setModel: async () => ({ configOptions: [] }),
    configOptions: [],
  };
  await assert.rejects(
    () => selectModelInline(client, "s", "m", [{ name: "reasoning_effort", value: "high", arg: "effort", asked: true }], false),
    (err) => err.reason === "invalid-effort",
  );
});

test("restoreSessionSettings returns to the baseline model and fast tier", async () => {
  const opts = modelOptions("gpt-6.2-sol", "high", "false");
  const client = {
    sessionModels: { currentModelId: "gpt-6.2-sol" },
    configOptions: opts,
    setConfigOption: async (_s, configId, value) => {
      if (configId === "model") {
        const bare = String(value).split("[")[0];
        client.configOptions = modelOptions(bare);
        client.sessionModels = { currentModelId: bare };
      } else if (configId === "fast") {
        client.configOptions = client.configOptions.map((o) => (o.id === "fast" ? { ...o, currentValue: String(value) } : o));
      } else if (configId === "reasoning_effort") {
        client.configOptions = modelOptions("gpt-6.2-sol", String(value), client.configOptions.find((o) => o.id === "fast")?.currentValue ?? "false");
      }
      return { configOptions: client.configOptions, models: client.sessionModels };
    },
    setModel: async (_s, id) => {
      client.configOptions = modelOptions(String(id).split("[")[0]);
      return { configOptions: client.configOptions, models: client.sessionModels };
    },
  };
  const baseline = snapshotSessionSettings(client);
  client.configOptions = modelOptions("gpt-6.2-astra", "low", "true");
  const restored = await restoreSessionSettings(client, "s", baseline, { inlineSettings: false });
  assert.equal(restored.ok, true);
  assert.equal(snapshotSessionSettings(client).model, baseline.model);
  assert.equal(snapshotSessionSettings(client).fast, "false");
});

test("fastCurrentValue rejects contradictory inline fast settings", () => {
  assert.throws(
    () => fastCurrentValue([{ id: "model", currentValue: "m[fast=true,fast=false]" }]),
    (err) => err.reason === "invalid-fast-tier",
  );
});

test("assertEffortReadbackConsistent rejects inline effort that disagrees with the request", () => {
  assert.throws(
    () => assertEffortReadbackConsistent([{ id: "model", currentValue: "m[reasoning_effort=low]" }], "high"),
    (err) => err.reason === "invalid-effort",
  );
});

test("effectiveEffortProjection requires a reported map when effort was requested", () => {
  assert.throws(
    () => effectiveEffortProjection([{ id: "model", currentValue: "m" }], "high", false),
    (err) => err.reason === "invalid-effort",
  );
});

test("effectiveEffortProjection rejects a matched id whose live value disagrees", () => {
  const options = [
    { id: "model", currentValue: "m" },
    { id: "reasoning_effort", category: "thought_level", currentValue: "low", options: [{ value: "low" }, { value: "high" }] },
  ];
  assert.throws(
    () => effectiveEffortProjection(options, "high", false),
    (err) => err.reason === "invalid-effort",
  );
});

test("applyFastSeparate fails when the agent returns no config options", async () => {
  const client = {
    configOptions: [{ id: "model", currentValue: "m" }, { id: "fast", currentValue: "false" }],
    setConfigOption: async () => ({}),
  };
  await assert.rejects(
    () => applyFastSeparate(client, "s", false),
    (err) => err.reason === "invalid-fast-tier",
  );
});

test("setModelId rejects when the agent confirms a different model", async () => {
  const client = {
    sessionModels: { currentModelId: "other" },
    configOptions: [{ id: "model", currentValue: "other" }],
    setConfigOption: async () => { throw Object.assign(new Error("nope"), { code: -32601 }); },
    setModel: async () => ({ models: { currentModelId: "other" } }),
  };
  await assert.rejects(
    () => setModelId(client, "s", "wanted"),
    (err) => err.reason === "unknown-model",
  );
});

test("restoreSessionSettings rejects when effort readback disagrees with the baseline", async () => {
  const client = {
    sessionModels: { currentModelId: "m" },
    configOptions: modelOptions("m", "high"),
    setConfigOption: async (_s, configId, value) => {
      if (configId === "model") {
        client.configOptions = modelOptions(String(value).split("[")[0], "high");
        client.sessionModels = { currentModelId: String(value).split("[")[0] };
      } else if (configId === "fast") {
        client.configOptions = client.configOptions.map((o) => (o.id === "fast" ? { ...o, currentValue: String(value) } : o));
      } else if (configId === "reasoning_effort") {
        client.configOptions = modelOptions("m", "high");
      }
      return { configOptions: client.configOptions, models: client.sessionModels };
    },
    setModel: async (_s, id) => {
      client.configOptions = modelOptions(String(id).split("[")[0], "high");
      return { configOptions: client.configOptions, models: client.sessionModels };
    },
  };
  const baseline = { model: "m", fast: "false", efforts: { reasoning_effort: "medium" } };
  const restored = await restoreSessionSettings(client, "s", baseline, { inlineSettings: false });
  assert.equal(restored.ok, false);
  assert.match(restored.reason, /Restored effort/);
});

test("restoreSessionSettings restores inline effort when no thought-level option is listed", async () => {
  let current = "inline-m";
  const client = {
    sessionModels: { currentModelId: current },
    configOptions: [{ id: "model", currentValue: "inline-m[reasoning_effort=medium,fast=false]", options: [{ value: "inline-m" }, { value: "inline-m[reasoning_effort=high,fast=false]" }] }],
    setConfigOption: async (_s, _id, value) => {
      current = String(value).split("[")[0];
      const effort = /reasoning_effort=([^,\]]+)/.exec(String(value))?.[1] ?? "medium";
      const fast = /fast=([^,\]]+)/.exec(String(value))?.[1] ?? "false";
      const display = String(value).includes("[") ? String(value) : `inline-m[reasoning_effort=${effort},fast=${fast}]`;
      client.configOptions = [{ id: "model", currentValue: display, options: client.configOptions[0].options }];
      client.sessionModels = { currentModelId: current };
      return { configOptions: client.configOptions };
    },
    setModel: async (_s, id) => {
      client.configOptions = [{ id: "model", currentValue: String(id), options: client.configOptions[0].options }];
      return { configOptions: client.configOptions };
    },
  };
  const baseline = { model: "inline-m", fast: "false", efforts: { reasoning_effort: "medium" } };
  client.configOptions = [{ id: "model", currentValue: "inline-m[reasoning_effort=high,fast=false]", options: client.configOptions[0].options }];
  const restored = await restoreSessionSettings(client, "s", baseline, { inlineSettings: true });
  assert.equal(restored.ok, true);
  assert.ok(inlineEffortMatches(client.configOptions.find((o) => o.id === "model")?.currentValue, "medium"));
});

test("restoreSessionSettings fails when a baseline fast tier cannot be applied", async () => {
  const client = {
    sessionModels: { currentModelId: "m" },
    configOptions: [{ id: "model", currentValue: "m", options: [{ value: "m" }] }],
    setConfigOption: async (_s, configId, value) => {
      if (configId === "model") {
        const bare = String(value).split("[")[0];
        if (String(value).includes("[")) {
          throw Object.assign(new Error("nope"), { code: -32602, message: `Invalid params: setting 'fast' unsupported in ${value}` });
        }
        client.configOptions = [{ id: "model", currentValue: bare, options: [{ value: bare }] }];
        return { configOptions: client.configOptions };
      }
      throw Object.assign(new Error("nope"), { code: -32602, message: "unknown model config option: fast" });
    },
    setModel: async (_s, id) => {
      client.configOptions = [{ id: "model", currentValue: String(id).split("[")[0], options: [{ value: "m" }] }];
      return { configOptions: client.configOptions };
    },
  };
  const restored = await restoreSessionSettings(client, "s", { model: "m", fast: "false" }, { inlineSettings: false });
  assert.equal(restored.ok, false);
  assert.match(restored.reason, /fast/i);
});

test("probeModelCapabilities probes Cursor fast=true through inline fallback without a fast option", async () => {
  const variants = ["cursor-m", "cursor-m[fast=true]", "cursor-m[fast=false]"];
  let current = "cursor-m[fast=false]";
  const client = {
    sessionModels: { currentModelId: "cursor-m" },
    configOptions: [{ id: "model", currentValue: current, options: variants.map((value) => ({ value })) }],
    setConfigOption: async (_s, configId, value) => {
      if (configId === "fast") {
        throw Object.assign(new Error("nope"), { code: -32602, message: "unknown model config option: fast" });
      }
      if (configId === "model") {
        current = String(value);
        client.configOptions = [{ id: "model", currentValue: current, options: variants.map((v) => ({ value: v })) }];
        client.sessionModels = { currentModelId: String(value).split("[")[0] };
      }
      return { configOptions: client.configOptions };
    },
    setModel: async (_s, id) => {
      current = String(id);
      client.configOptions = [{ id: "model", currentValue: current, options: variants.map((v) => ({ value: v })) }];
      return { configOptions: client.configOptions };
    },
  };
  const out = await probeModelCapabilities(client, "s", "cursor-m", { inlineSettings: false });
  assert.equal(out.verified, true);
  assert.deepEqual(out.perModel.fast, [false, true]);
});

test("probeModelCapabilities rejects contradictory session and option model readbacks", async () => {
  const client = {
    sessionModels: { currentModelId: "composer-2.5" },
    configOptions: modelOptions("gpt-6.2-sol"),
    setConfigOption: async (_s, configId, value) => {
      if (configId === "model") {
        client.sessionModels = { currentModelId: "composer-2.5" };
        client.configOptions = modelOptions(String(value).split("[")[0]);
      }
      return { configOptions: client.configOptions, models: client.sessionModels };
    },
    setModel: async (_s, id) => {
      client.sessionModels = { currentModelId: "composer-2.5" };
      client.configOptions = modelOptions(String(id).split("[")[0]);
      return { configOptions: client.configOptions, models: client.sessionModels };
    },
  };
  const out = await probeModelCapabilities(client, "s", "gpt-6.2-sol", { inlineSettings: false });
  assert.equal(out.verified, false);
  assert.ok(out.warnings.some((w) => /Contradictory model readback/.test(w)));
});

test("assertEffortReadbackConsistent allows a thinking toggle alongside the requested level", () => {
  const options = [
    { id: "model", currentValue: "m" },
    { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
    { id: "thinking", category: "thought_level", currentValue: "true", options: [{ value: "true" }, { value: "false" }] },
    { id: "reasoning_effort", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
  ];
  assert.doesNotThrow(() => assertEffortReadbackConsistent(options, "high"));
  const out = assertVerifiedPrePrompt(
    { sessionModels: { currentModelId: "m" }, configOptions: options },
    options,
    { model: "m", effort: "high", fast: false },
  );
  assert.equal(out.effectiveEffort, "high");
});

test("assertVerifiedPrePrompt rejects contradictory selector and inline effort", () => {
  const client = {
    sessionModels: { currentModelId: "m" },
    configOptions: [
      { id: "model", currentValue: "m[reasoning_effort=medium,fast=false]" },
      { id: "reasoning_effort", category: "thought_level", currentValue: "high", options: [{ value: "high" }, { value: "medium" }] },
    ],
  };
  assert.throws(
    () => assertVerifiedPrePrompt(client, client.configOptions, {
      model: "m",
      effort: "high",
      fast: false,
    }),
    (err) => err.reason === "invalid-effort",
  );
});

test("probeModelCapabilities probes inline fast=true via parameterized model ids", async () => {
  const variants = ["grok-m", "grok-m[fast=true]", "grok-m[fast=false,reasoning_effort=high]"];
  let current = "grok-m[fast=false,reasoning_effort=high]";
  const client = {
    sessionModels: { currentModelId: "grok-m" },
    configOptions: [{ id: "model", currentValue: current, options: variants.map((value) => ({ value })) }],
    setConfigOption: async (_s, _id, value) => {
      current = String(value);
      client.configOptions = [{ id: "model", currentValue: current, options: variants.map((v) => ({ value: v })) }];
      client.sessionModels = { currentModelId: String(value).split("[")[0] };
      return { configOptions: client.configOptions };
    },
    setModel: async (_s, id) => {
      current = String(id);
      client.configOptions = [{ id: "model", currentValue: current, options: variants.map((v) => ({ value: v })) }];
      return { configOptions: client.configOptions };
    },
  };
  const out = await probeModelCapabilities(client, "s", "grok-m", { inlineSettings: true });
  assert.equal(out.verified, true);
  assert.deepEqual(out.perModel.fast, [false, true]);
});

test("snapshotSessionSettings captures inline effort from the model id", () => {
  const client = {
    sessionModels: { currentModelId: "m" },
    configOptions: [{ id: "model", currentValue: "m[reasoning_effort=high,fast=false]" }],
  };
  const snap = snapshotSessionSettings(client);
  assert.deepEqual(snap.efforts, { reasoning_effort: "high" });
});