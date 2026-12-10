import { makeError } from "./errors.js";
import { isCursorEngine, isGrokEngine } from "./engine-profile.js";
import {
  allowedValues,
  effortSettings,
  isThoughtLevel,
  optionsFrom,
  resolveEffort,
} from "./model-options.js";

function bareModelFromOptions(options) {
  const v = (Array.isArray(options) ? options : []).find((o) => o?.id === "model")?.currentValue;
  return typeof v === "string" ? bareModelId(v) : "";
}

/** Level selectors only; boolean thinking toggles are ignored for contradiction checks. */
function effortLevelSignature(options) {
  const map = effortSettings(options);
  if (!map) return "";
  return Object.entries(map)
    .filter(([, value]) => value !== "true" && value !== "false")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, value]) => `${id}=${value}`)
    .join(",");
}

/** Whether two setup option snapshots disagree on model, effort level, or fast tier. */
export function setupObservationDiffers(prior, next) {
  if (!prior || !next) return false;
  const priorModel = bareModelFromOptions(prior);
  const nextModel = bareModelFromOptions(next);
  if (priorModel && nextModel && priorModel !== nextModel) return true;
  try {
    const prevFast = fastCurrentValue(prior);
    const nextFast = fastCurrentValue(next);
    if (prevFast !== undefined && nextFast !== undefined && prevFast !== nextFast) return true;
  } catch {
    return true;
  }
  return effortObservationSignature(prior) !== effortObservationSignature(next);
}

/** Standalone selectors plus inline effort from the model option value. */
function effortObservationSignature(options) {
  const levels = effortLevelSignature(options);
  const inline = inlineSettingFromOptions(options, EFFORT_SETTING);
  if (inline === undefined) return levels;
  const token = `inline:${EFFORT_SETTING}=${inline}`;
  if (!levels) return token;
  const map = effortSettings(options);
  const mapped = map?.[EFFORT_SETTING];
  if (mapped !== undefined && mapped !== inline) return `${levels}|${token}`;
  return levels || token;
}

export const EFFORT_SETTING = "reasoning_effort";
export const SETTING_VALUE = /^[\w.-]+$/;
export const DEFAULT_DISCOVERY_MS = 60000;

/** Grok Build carries tier and effort in the model id; Cursor sets fast as its own option. */
export function usesInlineModelSettings(engine = undefined) {
  if (engine === "grok") return true;
  if (engine === "cursor") return false;
  return isGrokEngine();
}

export function bareModelId(modelId) {
  if (typeof modelId !== "string") return "";
  return modelId.split("[")[0];
}

/**
 * Exact key=value pairs from a parameterized model id or model option value.
 * @param {string} modelCurrentValue
 */
export function parseInlineModelParams(modelCurrentValue) {
  if (typeof modelCurrentValue !== "string") return {};
  const bracket = /\[([^\]]+)\]/.exec(modelCurrentValue)?.[1];
  if (bracket === undefined) return {};
  /** @type {Record<string, string>} */
  const out = {};
  for (const pair of bracket.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const key = pair.slice(0, eq);
    const val = pair.slice(eq + 1);
    if (Object.prototype.hasOwnProperty.call(out, key) && out[key] !== val) {
      throw makeError(
        "invalid-fast-tier",
        `Contradictory inline settings for ${JSON.stringify(key)} in ${JSON.stringify(modelCurrentValue)}.`,
      );
    }
    out[key] = val;
  }
  return out;
}

/**
 * @param {any[]|undefined} options
 * @param {string} name
 */
export function inlineSettingFromOptions(options, name) {
  const paramId = (Array.isArray(options) ? options : []).find((o) => o?.id === "model")?.currentValue;
  if (typeof paramId !== "string") return undefined;
  return parseInlineModelParams(paramId)[name];
}

/**
 * @param {string|undefined} paramId
 * @param {string} effort
 */
export function inlineEffortMatches(paramId, effort) {
  if (typeof paramId !== "string") return false;
  return parseInlineModelParams(paramId)[EFFORT_SETTING] === effort;
}

export function fastCurrentValue(options) {
  const standalone = (Array.isArray(options) ? options : []).find((o) => o?.id === "fast");
  const fromOpt = typeof standalone?.currentValue === "string" ? standalone.currentValue : undefined;
  let fromInline;
  try {
    fromInline = inlineSettingFromOptions(options, "fast");
  } catch {
    throw makeError(
      "invalid-fast-tier",
      "Cannot verify fast tier: the model id reports contradictory fast settings.",
    );
  }
  if (fromOpt !== undefined && fromInline !== undefined && fromOpt !== fromInline) {
    throw makeError(
      "invalid-fast-tier",
      `Contradictory fast tier: option reports ${JSON.stringify(fromOpt)} but model id reports ${JSON.stringify(fromInline)}.`,
    );
  }
  const got = fromOpt ?? fromInline;
  if (got === "true" || got === "false") return got;
  return undefined;
}

export function hasFastOption(options) {
  return (Array.isArray(options) ? options : []).some((o) => o?.id === "fast");
}

/**
 * @param {any[]} options
 * @param {boolean} requestedFast
 */
export function verifyFastTier(options, requestedFast) {
  const want = String(requestedFast);
  const got = fastCurrentValue(options);
  if (got === want) return;
  throw makeError(
    "invalid-fast-tier",
    got === undefined
      ? `Cannot verify fast tier ${want}: the agent did not report a fast option value.`
      : `Cannot verify fast tier ${want}: the agent reports fast=${JSON.stringify(got)}.`,
  );
}

/**
 * @param {any[]} options
 * @param {string} model
 * @param {string|undefined} effort
 */
export function verifyRequestedEffort(options, model, effort) {
  if (effort === undefined) return undefined;
  const resolved = resolveEffort(options, effort);
  if (resolved.status === "unavailable") {
    throw makeError(
      "effort-options-unavailable",
      `Cannot validate effort ${JSON.stringify(effort)} for ${JSON.stringify(model)}:`
        + " the selected model did not report a usable effort option list.",
    );
  }
  if (resolved.status === "invalid") {
    throw makeError(
      "invalid-effort",
      `Invalid effort ${JSON.stringify(effort)} for ${JSON.stringify(model)}.`
        + ` Accepted: ${JSON.stringify(resolved.accepted)}.`,
    );
  }
  const current = options?.find((o) => o.id === resolved.id)?.currentValue;
  if (current !== effort) {
    throw makeError(
      "invalid-effort",
      `Cannot verify effort ${JSON.stringify(effort)} for ${JSON.stringify(model)}:`
        + ` the agent reports ${JSON.stringify(current)}.`,
    );
  }
  return resolved;
}

/**
 * @param {import("./acp-client.js").AcpClient} client
 * @param {any[]|undefined} options
 */
export function readObservedModel(client, options) {
  const modelOpt = (Array.isArray(options) ? options : client.configOptions)
    ?.find((o) => o?.id === "model");
  const fromOpt = typeof modelOpt?.currentValue === "string"
    ? bareModelId(modelOpt.currentValue)
    : "";
  const fromSession = typeof client.sessionModels?.currentModelId === "string"
    ? bareModelId(client.sessionModels.currentModelId)
    : "";
  return fromOpt || fromSession || "";
}

/**
 * @param {import("./acp-client.js").AcpClient} client
 * @param {any[]|undefined} options
 */
export function assertModelReadbackConsistent(client, options) {
  const modelOpt = (Array.isArray(options) ? options : client.configOptions)
    ?.find((o) => o?.id === "model");
  const fromOpt = typeof modelOpt?.currentValue === "string"
    ? bareModelId(modelOpt.currentValue)
    : "";
  const fromSession = typeof client.sessionModels?.currentModelId === "string"
    ? bareModelId(client.sessionModels.currentModelId)
    : "";
  if (fromOpt && fromSession && fromOpt !== fromSession) {
    throw makeError(
      "unknown-model",
      `Contradictory model readback: the model option reports ${JSON.stringify(fromOpt)}`
        + ` but session metadata reports ${JSON.stringify(fromSession)}.`,
    );
  }
  const sessionRaw = client.sessionModels?.currentModelId;
  if (typeof sessionRaw === "string" && sessionRaw.includes("[")) {
    const sessionParams = parseInlineModelParams(sessionRaw);
    const optRaw = typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : "";
    const optParams = optRaw.includes("[") ? parseInlineModelParams(optRaw) : {};
    if (sessionParams.fast !== undefined) {
      const want = sessionParams.fast === "true";
      try {
        const reported = fastCurrentValue(options);
        if (reported !== undefined && reported !== want) {
          throw makeError(
            "invalid-fast-tier",
            `Session metadata reports fast=${sessionParams.fast} but config options report fast=${String(reported)}.`,
          );
        }
        if (reported === undefined && want) {
          throw makeError(
            "invalid-fast-tier",
            `Session metadata reports fast=true but config options did not confirm standard tier.`,
          );
        }
      } catch (err) {
        if (err?.reason === "invalid-fast-tier") throw err;
        throw makeError(
          "invalid-fast-tier",
          "Session metadata and config options report contradictory fast tier settings.",
        );
      }
    }
    if (sessionParams[EFFORT_SETTING] !== undefined) {
      const inline = inlineSettingFromOptions(options, EFFORT_SETTING);
      const selector = (Array.isArray(options) ? options : []).find((o) => o?.id === EFFORT_SETTING)?.currentValue;
      const seen = inline ?? (typeof selector === "string" ? selector : undefined);
      if (seen !== undefined && seen !== sessionParams[EFFORT_SETTING]) {
        throw makeError(
          "invalid-effort",
          `Session metadata reports reasoning_effort=${JSON.stringify(sessionParams[EFFORT_SETTING])}`
            + ` but config options report ${JSON.stringify(seen)}.`,
        );
      }
    }
    if (optParams.fast !== undefined && sessionParams.fast !== undefined && optParams.fast !== sessionParams.fast) {
      throw makeError(
        "invalid-fast-tier",
        `Session metadata and model option report contradictory fast tier settings.`,
      );
    }
  }
}

/**
 * @param {any[]|undefined} options
 * @param {string|undefined} effort
 */
export function assertEffortReadbackConsistent(options, effort) {
  if (effort === undefined) return;
  const inline = inlineSettingFromOptions(options, EFFORT_SETTING);
  const map = effortSettings(options);
  if (inline !== undefined && inline !== effort) {
    throw makeError(
      "invalid-effort",
      `Cannot verify effort ${JSON.stringify(effort)}: inline model id reports ${JSON.stringify(inline)}.`,
    );
  }
  if (map) {
    const resolved = resolveEffort(options, effort);
    if (resolved.status === "matched") {
      if (map[resolved.id] !== effort) {
        throw makeError(
          "invalid-effort",
          `Cannot verify effort ${JSON.stringify(effort)}: observed ${JSON.stringify(map[resolved.id])}.`,
        );
      }
      for (const [id, value] of Object.entries(map)) {
        if (id === resolved.id || value === "true" || value === "false") continue;
        if (value !== effort) {
          throw makeError(
            "invalid-effort",
            `Cannot verify effort ${JSON.stringify(effort)}: contradictory effort controls report ${JSON.stringify(map)}.`,
          );
        }
      }
      return;
    }
    const levelValues = [...new Set(
      Object.values(map).filter((value) => value !== "true" && value !== "false"),
    )];
    if (levelValues.length > 1 || (levelValues.length === 1 && levelValues[0] !== effort)) {
      throw makeError(
        "invalid-effort",
        `Cannot verify effort ${JSON.stringify(effort)}: contradictory effort controls report ${JSON.stringify(map)}.`,
      );
    }
  }
}

function effortSnapshotFromOptions(options) {
  const efforts = { ...(effortSettings(options) ?? {}) };
  const inline = inlineSettingFromOptions(options, EFFORT_SETTING);
  if (inline !== undefined && efforts[EFFORT_SETTING] === undefined) {
    efforts[EFFORT_SETTING] = inline;
  }
  return Object.keys(efforts).length > 0 ? efforts : undefined;
}

function verifyRestoredEfforts(options, snapshot, engine) {
  if (!snapshot?.efforts) return;
  for (const [id, value] of Object.entries(snapshot.efforts)) {
    const map = effortSettings(options);
    const inline = inlineSettingFromOptions(options, EFFORT_SETTING);
    const live = map?.[id] ?? (id === EFFORT_SETTING ? inline : undefined);
    if (live !== value) {
      throw makeError(
        "invalid-effort",
        `Restored effort ${JSON.stringify(id)}=${JSON.stringify(value)} but observed ${JSON.stringify(live)}.`,
      );
    }
  }
  if (engine.inlineSettings && snapshot.efforts[EFFORT_SETTING]) {
    assertEffortReadbackConsistent(options, snapshot.efforts[EFFORT_SETTING]);
  }
}

/**
 * @param {any[]|undefined} options
 */
export function observedFastTier(options) {
  const got = fastCurrentValue(options);
  if (got === "true") return true;
  if (got === "false") return false;
  return undefined;
}

/**
 * @param {string} observed
 * @param {string|undefined} requestedModel
 */
export function assertModelMatchesRequest(observed, requestedModel) {
  if (requestedModel === undefined) return;
  const want = bareModelId(requestedModel);
  if (observed !== want) {
    throw makeError(
      "unknown-model",
      `ACP selected model ${JSON.stringify(observed)} instead of ${JSON.stringify(want)}.`,
    );
  }
}

/**
 * Scalar effort for orchestrator admission; keyed map kept for MCP callers.
 * @param {any[]|undefined} options
 * @param {string|undefined} requestedEffort
 * @param {boolean} effortAppliedInline
 */
export function effectiveEffortProjection(options, requestedEffort, effortAppliedInline) {
  const map = effortSettings(options);
  if (requestedEffort !== undefined) {
    const paramId = (Array.isArray(options) ? options : []).find((o) => o?.id === "model")?.currentValue;
    const inId = effortAppliedInline === true && inlineEffortMatches(paramId, requestedEffort);
    if (inId) {
      assertEffortReadbackConsistent(options, requestedEffort);
      const effortMap = map ?? { [EFFORT_SETTING]: requestedEffort };
      return { scalar: requestedEffort, map: effortMap };
    }
  }
  if (!map) {
    if (requestedEffort !== undefined) {
      throw makeError(
        "invalid-effort",
        `Cannot verify effort ${JSON.stringify(requestedEffort)}: the agent did not report a reasoning level.`,
      );
    }
    return { scalar: undefined, map: undefined };
  }
  if (requestedEffort !== undefined) {
    if (!Object.values(map).includes(requestedEffort)) {
      const picked = resolveEffort(options, requestedEffort);
      if (picked.status === "matched") {
        const live = map[picked.id];
        if (live !== requestedEffort) {
          throw makeError(
            "invalid-effort",
            `Cannot verify effort ${JSON.stringify(requestedEffort)}: observed ${JSON.stringify(live)}.`,
          );
        }
      } else {
        throw makeError(
          "invalid-effort",
          `Cannot verify effort ${JSON.stringify(requestedEffort)}: not present in the agent's reported options.`,
        );
      }
    }
    return { scalar: requestedEffort, map };
  }
  const scalars = [...new Set(Object.values(map))];
  if (scalars.length === 1) return { scalar: scalars[0], map };
  return { scalar: undefined, map };
}

/**
 * @param {import("./acp-client.js").AcpClient} client
 * @param {any[]|undefined} options
 * @param {{ model: string, requestedModel?: string, effort?: string, fast: boolean, effortInline?: boolean }} expected
 */
export function assertVerifiedPrePrompt(client, options, expected) {
  assertModelReadbackConsistent(client, options);
  const effectiveModel = readObservedModel(client, options);
  if (!effectiveModel) {
    throw makeError(
      "unknown-model",
      "Cannot verify model: the agent did not report a selected model before the prompt.",
    );
  }
  const wantModel = expected.requestedModel !== undefined
    ? expected.requestedModel
    : bareModelId(expected.model);
  assertModelMatchesRequest(effectiveModel, wantModel);
  verifyFastTier(options, expected.fast);
  const tier = observedFastTier(options);
  if (tier === undefined) {
    throw makeError(
      "invalid-fast-tier",
      `Cannot verify fast tier ${String(expected.fast)}: the agent did not report a fast option.`,
    );
  }
  if (expected.effort !== undefined) {
    assertEffortReadbackConsistent(options, expected.effort);
    const paramId = (Array.isArray(options) ? options : [])
      .find((o) => o?.id === "model")?.currentValue;
    const inId = expected.effortInline === true && inlineEffortMatches(paramId, expected.effort);
    if (!inId) verifyRequestedEffort(options, effectiveModel, expected.effort);
  }
  const { scalar, map } = effectiveEffortProjection(
    options,
    expected.effort,
    expected.effortInline === true,
  );
  return {
    effectiveModel,
    effectiveFast: tier,
    effectiveEffort: scalar,
    effectiveEffortDetails: map,
  };
}

export async function applyConfig(client, sessionId, configId, value) {
  try {
    const res = await client.setConfigOption(sessionId, configId, value);
    return { unsupported: false, res };
  } catch (err) {
    if (err?.code === -32601) return { unsupported: true };
    if (err?.code !== -32602 || !/unknown (?:model )?config option/i.test(err?.message || "")) throw err;
    return { unsupported: true };
  }
}

/** @param {any} client @param {any} res */
export function mergeConfigObservation(client, res) {
  const opts = optionsFrom(res);
  if (opts) client.configOptions = opts;
  if (res?.models) {
    client.sessionModels = res.models;
  } else if (opts) {
    const modelOpt = opts.find((o) => o?.id === "model");
    const bare = typeof modelOpt?.currentValue === "string" ? bareModelId(modelOpt.currentValue) : "";
    if (bare) {
      client.sessionModels = { ...(client.sessionModels ?? {}), currentModelId: bare };
    }
  }
  return opts;
}

export async function setModelId(client, sessionId, id) {
  try {
    const r = await applyConfig(client, sessionId, "model", id);
    if (!r.unsupported) {
      const opts = mergeConfigObservation(client, r.res);
      if (opts) return opts;
    }
  } catch (err) {
    if (err?.code !== -32601) throw err;
  }
  const res = await client.setModel(sessionId, id);
  const optsFromRes = optionsFrom(res);
  if (optsFromRes) {
    mergeConfigObservation(client, res);
  } else {
    if (res?.models) client.sessionModels = res.models;
    client.configOptions = undefined;
  }
  const want = bareModelId(id);
  const observed = readObservedModel(client, client.configOptions);
  if (observed !== want) {
    throw makeError(
      "unknown-model",
      `Cannot verify model ${JSON.stringify(id)}: the agent returned no config options after selection.`,
    );
  }
  if (!Array.isArray(client.configOptions) || client.configOptions.length === 0) {
    throw makeError(
      "unknown-model",
      `Cannot verify model ${JSON.stringify(id)}: the agent reported ${JSON.stringify(observed)} but returned no config options for that selection.`,
    );
  }
  return client.configOptions;
}

export async function applyEffortConfig(client, sessionId, model, resolved) {
  const r = await applyConfig(client, sessionId, resolved.id, resolved.value);
  if (r.unsupported) {
    throw makeError(
      "effort-options-unavailable",
      `Cannot apply effort ${JSON.stringify(resolved.value)} for ${JSON.stringify(model)}:`
        + ` the selected model advertised option ${JSON.stringify(resolved.id)} but rejected it.`,
    );
  }
  return r.res;
}

/**
 * @param {import("./acp-client.js").AcpClient} client
 * @param {string} sessionId
 * @param {boolean} fast
 */
export async function applyFastSeparate(client, sessionId, fast) {
  const r = await applyConfig(client, sessionId, "fast", String(fast));
  if (r.unsupported) {
    return { inlineFallback: true };
  }
  const options = mergeConfigObservation(client, r.res);
  if (!options) {
    throw makeError(
      "invalid-fast-tier",
      `Cannot verify fast tier ${String(fast)}: the agent returned no config options.`,
    );
  }
  verifyFastTier(options, fast);
  return { options };
}

async function confirmStandardTier(client, sessionId, modelId, engine, options) {
  if (engine.inlineSettings) {
    const select = await selectModelInline(
      client,
      sessionId,
      modelId,
      [{ name: "fast", value: "false", arg: "fast", asked: false }],
      true,
    );
    const next = select.options ?? options;
    if (select.refused?.length) {
      throw makeError("invalid-fast-tier", select.refused.join("; "));
    }
    return next;
  }
  const fastRes = await applyFastSeparate(client, sessionId, false);
  if (fastRes.inlineFallback) {
    const tier = await selectModelInline(
      client,
      sessionId,
      modelId,
      [{ name: "fast", value: "false", arg: "fast", asked: false }],
      true,
    );
    if (tier.refused?.length) {
      throw makeError("invalid-fast-tier", tier.refused.join("; "));
    }
    return tier.options ?? options;
  }
  return fastRes.options ?? options;
}

/**
 * @param {import("./acp-client.js").AcpClient} client
 * @param {any[]|undefined} options
 * @param {string} modelId
 */
function assertObservedModelIs(client, options, modelId) {
  assertModelReadbackConsistent(client, options);
  const observed = readObservedModel(client, options);
  assertModelMatchesRequest(observed, modelId);
}

/** @param {string} model @param {{ name: string, value: string }[]} settings @param {any[]|undefined} options */
function verifyInlineSettingsReadback(model, settings, options) {
  for (const s of settings) {
    if (s.name === EFFORT_SETTING) {
      const paramId = (Array.isArray(options) ? options : [])
        .find((o) => o?.id === "model")?.currentValue;
      if (!inlineEffortMatches(paramId, s.value)) {
        verifyRequestedEffort(options, bareModelId(model), s.value);
      }
      assertEffortReadbackConsistent(options, s.value);
    } else if (s.name === "fast") {
      verifyFastTier(options, s.value === "true");
    }
  }
}

export function advertisedFastTrueVariant(options, modelId) {
  const modelOpt = (Array.isArray(options) ? options : []).find((o) => o?.id === "model");
  return allowedValues(modelOpt).find((v) => bareModelId(v) === modelId && /(?:^|,|\[)fast=true/.test(v));
}

export function snapshotSessionSettings(client) {
  return {
    model: readObservedModel(client, client.configOptions),
    fast: fastCurrentValue(client.configOptions),
    efforts: effortSnapshotFromOptions(client.configOptions),
  };
}

/**
 * Selects a model and snapshots its live settings (for per-model restore after discovery probes).
 * @param {import("./acp-client.js").AcpClient} client
 * @param {string} sessionId
 * @param {string} modelId
 */
export async function snapshotModelSessionSettings(client, sessionId, modelId) {
  const options = await setModelId(client, sessionId, modelId);
  assertObservedModelIs(client, options, modelId);
  return {
    model: modelId,
    fast: fastCurrentValue(options),
    efforts: effortSnapshotFromOptions(options),
  };
}

/**
 * @param {import("./acp-client.js").AcpClient} client
 * @param {string} sessionId
 * @param {{ model?: string, fast?: string, efforts?: Record<string, string> }} snapshot
 * @param {{ inlineSettings: boolean }} engine
 */
export async function restoreSessionSettings(client, sessionId, snapshot, engine) {
  if (!snapshot?.model) return { ok: false, reason: "no baseline model" };
  let options = await setModelId(client, sessionId, snapshot.model);
  assertObservedModelIs(client, options, snapshot.model);
  if (snapshot.fast !== undefined) {
    const wantFast = snapshot.fast;
    if (engine.inlineSettings) {
      const tier = await selectModelInline(
        client,
        sessionId,
        snapshot.model,
        [{ name: "fast", value: wantFast, arg: "fast", asked: false }],
        true,
      );
      if (tier.refused?.length) return { ok: false, reason: tier.refused.join("; ") };
      options = tier.options ?? options;
      try {
        verifyFastTier(options, wantFast === "true");
      } catch (err) {
        return { ok: false, reason: err?.message || String(err) };
      }
    } else if (hasFastOption(options)) {
      const fastRes = await applyFastSeparate(client, sessionId, wantFast === "true");
      if (fastRes.inlineFallback) {
        const tier = await selectModelInline(
          client,
          sessionId,
          snapshot.model,
          [{ name: "fast", value: wantFast, arg: "fast", asked: false }],
          true,
        );
        if (tier.refused?.length) return { ok: false, reason: tier.refused.join("; ") };
        options = tier.options ?? options;
      } else {
        options = fastRes.options ?? options;
      }
      try {
        verifyFastTier(options, wantFast === "true");
      } catch (err) {
        return { ok: false, reason: err?.message || String(err) };
      }
    } else {
      const tier = await selectModelInline(
        client,
        sessionId,
        snapshot.model,
        [{ name: "fast", value: wantFast, arg: "fast", asked: false }],
        true,
      );
      if (tier.refused?.length) return { ok: false, reason: tier.refused.join("; ") };
      options = tier.options ?? options;
      try {
        verifyFastTier(options, wantFast === "true");
      } catch (err) {
        return { ok: false, reason: err?.message || String(err) };
      }
    }
  }
  if (snapshot.efforts) {
    const inlineEffort = snapshot.efforts[EFFORT_SETTING];
    const hasListed = Array.isArray(options) && options.some(isThoughtLevel);
    if (engine.inlineSettings && inlineEffort !== undefined && !hasListed) {
      const tier = await selectModelInline(
        client,
        sessionId,
        snapshot.model,
        [
          { name: EFFORT_SETTING, value: inlineEffort, arg: "effort", asked: false },
          ...(snapshot.fast !== undefined
            ? [{ name: "fast", value: snapshot.fast, arg: "fast", asked: false }]
            : []),
        ],
        true,
      );
      if (tier.refused?.length) return { ok: false, reason: tier.refused.join("; ") };
      options = tier.options ?? options;
    } else {
      for (const [id, value] of Object.entries(snapshot.efforts)) {
        const r = await applyConfig(client, sessionId, id, value);
        if (r.unsupported) return { ok: false, reason: `effort restore ${id} unsupported` };
        options = mergeConfigObservation(client, r.res) ?? options;
      }
    }
  }
  assertObservedModelIs(client, options, snapshot.model);
  try {
    verifyRestoredEfforts(options, snapshot, engine);
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
  if (snapshot.fast !== undefined) {
    const gotFast = fastCurrentValue(options);
    if (gotFast !== snapshot.fast) return { ok: false, reason: `fast restored ${gotFast} expected ${snapshot.fast}` };
  }
  return { ok: true, options };
}

/**
 * @param {import("./acp-client.js").AcpClient} client
 * @param {string} sessionId
 * @param {string} modelId
 * @param {{ inlineSettings: boolean }} engine
 */
export async function probeModelCapabilities(client, sessionId, modelId, engine) {
  const warnings = [];
  /** @type {{ efforts: string[], fast: boolean[] }} */
  const out = { efforts: [], fast: [] };
  try {
    let options = await setModelId(client, sessionId, modelId);
    assertObservedModelIs(client, options, modelId);
    options = await confirmStandardTier(client, sessionId, modelId, engine, options);
    verifyFastTier(options, false);
    assertObservedModelIs(client, options, modelId);

    let candidates = [...new Set((Array.isArray(options) ? options : [])
      .filter(isThoughtLevel)
      .flatMap(allowedValues))];
    if (engine.inlineSettings) {
      const modelOpt = (Array.isArray(options) ? options : []).find((o) => o?.id === "model");
      for (const variant of allowedValues(modelOpt)) {
        if (bareModelId(variant) !== modelId) continue;
        const bracket = /\[([^\]]+)\]/.exec(variant)?.[1] ?? "";
        for (const pair of bracket.split(",").filter(Boolean)) {
          const [name, val] = pair.split("=");
          if (name === EFFORT_SETTING && typeof val === "string") candidates.push(val);
        }
      }
      candidates = [...new Set(candidates)];
    }
    const hasListedEffort = Array.isArray(options) && options.some(isThoughtLevel);
    for (const level of candidates) {
      try {
        let after;
        if (engine.inlineSettings && !hasListedEffort) {
          const pick = await selectModelInline(
            client,
            sessionId,
            modelId,
            [
              { name: EFFORT_SETTING, value: level, arg: "effort", asked: true },
              { name: "fast", value: "false", arg: "fast", asked: false },
            ],
            true,
          );
          if (pick.refused?.length) throw makeError("invalid-effort", pick.refused.join("; "));
          after = pick.options;
        } else {
          const pick = resolveEffort(options, level);
          if (pick.status !== "matched") continue;
          const res = await applyEffortConfig(client, sessionId, modelId, pick);
          after = mergeConfigObservation(client, res);
        }
        if (!after) throw makeError("effort-options-unavailable", `no options after effort ${level}`);
        verifyFastTier(after, false);
        if (engine.inlineSettings && !hasListedEffort) {
          verifyInlineSettingsReadback(modelId, [
            { name: EFFORT_SETTING, value: level },
            { name: "fast", value: "false" },
          ], after);
        } else {
          verifyRequestedEffort(after, modelId, level);
          assertEffortReadbackConsistent(after, level);
        }
        assertObservedModelIs(client, after, modelId);
        out.efforts.push(level);
        options = after;
      } catch (err) {
        warnings.push(`${modelId}: effort ${level}: ${err?.message || String(err)}`);
      }
    }

    out.fast = [];
    try {
      verifyFastTier(options, false);
      out.fast.push(false);
    } catch (err) {
      warnings.push(`${modelId}: standard tier: ${err?.message || String(err)}`);
    }

    const fastVariant = advertisedFastTrueVariant(options, modelId);
    if (hasFastOption(options) || engine.inlineSettings || fastVariant) {
      try {
        let fastOpts;
        if (engine.inlineSettings && !hasFastOption(options) && fastVariant) {
          fastOpts = await setModelId(client, sessionId, fastVariant);
        } else if (engine.inlineSettings) {
          const tier = await selectModelInline(
            client,
            sessionId,
            modelId,
            [{ name: "fast", value: "true", arg: "fast", asked: true }],
            true,
          );
          if (tier.refused?.length) throw makeError("invalid-fast-tier", tier.refused.join("; "));
          fastOpts = tier.options ?? options;
        } else if (!hasFastOption(options)) {
          if (fastVariant) {
            fastOpts = await setModelId(client, sessionId, fastVariant);
          } else {
            const tier = await selectModelInline(
              client,
              sessionId,
              modelId,
              [{ name: "fast", value: "true", arg: "fast", asked: true }],
              true,
            );
            if (tier.refused?.length) throw makeError("invalid-fast-tier", tier.refused.join("; "));
            fastOpts = tier.options ?? options;
          }
        } else {
          fastOpts = (await applyFastSeparate(client, sessionId, true)).options;
        }
        if (!fastOpts) throw makeError("invalid-fast-tier", "fast=true left no config options");
        verifyFastTier(fastOpts, true);
        assertObservedModelIs(client, fastOpts, modelId);
        out.fast.push(true);
        options = await confirmStandardTier(client, sessionId, modelId, engine, fastOpts);
        verifyFastTier(options, false);
        if (!out.fast.includes(false)) out.fast.unshift(false);
      } catch (err) {
        warnings.push(`${modelId}: fast=true: ${err?.message || String(err)}`);
      }
    }

    const standardOk = out.fast.includes(false);
    const effortsOk = candidates.length === 0 || out.efforts.length > 0;
    return { verified: standardOk && effortsOk, perModel: out, warnings };
  } catch (err) {
    warnings.push(`${modelId}: ${err?.message || String(err)}`);
    return { verified: false, perModel: { efforts: [], fast: [] }, warnings };
  }
}

// Inline model id settings (Grok Build). Mirrors delegate selectModel for discovery + delegation.
export async function selectModelInline(client, sessionId, model, settings, selected) {
  const refused = [];
  let rest = settings;
  while (rest.length) {
    const id = `${model}[${rest.map((s) => `${s.name}=${s.value}`).join(",")}]`;
    try {
      const options = await setModelId(client, sessionId, id);
      verifyInlineSettingsReadback(model, rest, options);
      return { applied: rest, refused, sent: true, options };
    } catch (err) {
      if (err?.code !== -32602) throw err;
      const detail = String(err.message).replace(/^Invalid params:\s*/, "");
      const name = /setting '([^']+)'/.exec(detail)?.[1];
      const unread = name === undefined && !detail.includes(id);
      let options;
      if (unread) {
        try {
          options = await setModelId(client, sessionId, model);
        } catch (bare) {
          throw bare?.code === -32602 ? err : bare;
        }
      }
      const dropped = name !== undefined ? rest.filter((s) => s.name === name) : rest;
      if (!dropped.length) throw err;
      const effort = dropped.find((s) => s.name === EFFORT_SETTING);
      if (effort && name === undefined) {
        const why = unread
          ? `the agent refused ${id} and accepted ${model} alone`
          : "the model lists no effort option and the agent refused it in the model id";
        throw makeError(
          "effort-options-unavailable",
          `Cannot apply effort ${JSON.stringify(effort.value)} for ${JSON.stringify(model)}: ${why}: ${detail}`,
        );
      }
      if (effort) {
        throw makeError(
          "invalid-effort",
          `Effort ${JSON.stringify(effort.value)} is not on offer for ${JSON.stringify(model)}: ${detail}.`
            + " Omit effort or pass a value the account offers.",
        );
      }
      refused.push(...dropped.filter((s) => s.asked).map((s) => `${s.arg} ${s.value} was not applied: ${detail}`));
      const verifyUnread = unread ? [...dropped] : [];
      rest = rest.filter((s) => !dropped.includes(s));
      if (unread) {
        if (options) verifyInlineSettingsReadback(model, verifyUnread, options);
        return { applied: [], refused, sent: true, options };
      }
    }
  }
  if (selected) return { applied: [], refused, sent: false };
  const options = await setModelId(client, sessionId, model);
  if (settings.length) verifyInlineSettingsReadback(model, settings, options);
  return { applied: [], refused, sent: true, options };
}

/** Tracks forbidden methods during read-only discovery (call after client.start). */
export function guardDiscoveryClient(client) {
  const blocked = new Set(["session/prompt", "session/load"]);
  const peer = client.peer;
  if (peer) {
    const orig = peer.request.bind(peer);
    peer.request = async (method, params) => {
      if (blocked.has(method)) {
        throw makeError("discovery-forbidden", `read-only capability discovery must not call ${method}`);
      }
      return orig(method, params);
    };
  }
  if (client.router && peer) {
    client.router = async (id, method) => {
      if (method === "session/request_permission") {
        return peer.respond(id, { outcome: { outcome: "cancelled" } });
      }
      return peer.respondError(
        id,
        -32601,
        `read-only capability discovery blocked inbound ${method}`,
      );
    };
  }
  return client;
}

export function discoveryEngineProfile() {
  return {
    inlineSettings: usesInlineModelSettings(),
    label: isCursorEngine() ? "cursor" : "grok",
  };
}