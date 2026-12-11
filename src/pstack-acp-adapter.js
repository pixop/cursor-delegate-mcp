// Pixop pstack bridge: strict ACP model, effort, and standard-tier verification on top of the
// stock delegate. Discovery probes session settings only — no prompt is sent.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AcpClient } from "./acp-client.js";
import { runDelegate as upstreamRunDelegate } from "./delegate.js";
import { allowedValues, isThoughtLevel, resolveEffort } from "./model-options.js";
import { readPackageVersion } from "./version.js";

/** Deployment pin: pstack expects this npm package version. */
export const PSTACK_DELEGATE_VERSION = "4.1.0";

export const PSTACK_TARGET_MODEL_IDS = [
  "composer-2.5",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "grok-4.7",
  "claude-opus-5-5",
];

export const DEFAULT_DISCOVERY_MS = 60_000;

const loadedVersion = readPackageVersion();
if (loadedVersion !== PSTACK_DELEGATE_VERSION) {
  throw new Error(
    `Unsupported cursor-delegate-mcp version for pstack adapter: ${loadedVersion} (expected ${PSTACK_DELEGATE_VERSION})`,
  );
}

function bareModelId(modelId) {
  return typeof modelId === "string" ? modelId.split("[")[0] : "";
}

/** @typedef {{ selectedModel?: string, lastOptions?: any[] }} PstackObservation */

/**
 * Merge an ACP setup reply into guarded observation state. Never falls back to client.configOptions
 * when the reply omits configOptions — stale client fields are not updated from the request args.
 * @param {any} client
 * @param {PstackObservation} state
 * @param {any} result
 * @param {{ expectModel?: string }} [opts] bare model id that must be confirmed when set
 */
export function applyConfigObservation(client, state, result, opts = {}) {
  const options = Array.isArray(result?.configOptions) ? result.configOptions : undefined;
  const models = result?.models;
  let modelFromReply;
  let sawModel = false;

  if (options) {
    state.lastOptions = options;
    const modelValue = options.find((o) => o?.id === "model")?.currentValue;
    if (typeof modelValue === "string" && modelValue) {
      modelFromReply = bareModelId(modelValue);
      sawModel = true;
    }
  }

  if (models && typeof models === "object") {
    if (typeof models.currentModelId === "string" && models.currentModelId) {
      const fromModels = bareModelId(models.currentModelId);
      if (sawModel && fromModels !== modelFromReply) {
        throw new Error("ACP reported conflicting model identifiers");
      }
      modelFromReply = fromModels;
      sawModel = true;
    }
    client.sessionModels = { ...(client.sessionModels ?? {}), ...models };
  }

  if (sawModel) state.selectedModel = modelFromReply;

  if (opts.expectModel !== undefined) {
    if (!sawModel) throw new Error("ACP did not confirm model change");
    if (state.selectedModel !== opts.expectModel) {
      throw new Error("ACP did not confirm model change");
    }
  }

  return state;
}

export function requireVerifiedModel(configOptions, expectedBare) {
  const modelValue = (Array.isArray(configOptions) ? configOptions : []).find((o) => o?.id === "model")?.currentValue;
  if (typeof modelValue !== "string" || !modelValue) {
    throw new Error("ACP did not report model in configOptions");
  }
  if (bareModelId(modelValue) !== expectedBare) {
    throw new Error(`ACP did not confirm model ${expectedBare}`);
  }
}

export function requireStandardFastTier(configOptions) {
  const fast = (Array.isArray(configOptions) ? configOptions : []).find((o) => o?.id === "fast");
  if (fast?.currentValue !== "false") {
    throw new Error("ACP did not verify standard tier (fast=false)");
  }
}

export function requireVerifiedEffort(configOptions, effort) {
  if (!effort) return;
  const pick = resolveEffort(configOptions, effort);
  const current = (Array.isArray(configOptions) ? configOptions : []).find((o) => o?.id === pick.id)?.currentValue;
  if (pick.status !== "matched" || current !== effort) {
    throw new Error(`ACP did not verify requested effort ${effort}`);
  }
}

/** Boolean thinking/reasoning toggles must not read false when a reasoning level was requested. */
export function rejectThinkingDisabledForEffort(configOptions, effort) {
  if (!effort) return;
  for (const o of Array.isArray(configOptions) ? configOptions : []) {
    if (!isThoughtLevel(o)) continue;
    const id = typeof o?.id === "string" ? o.id.toLowerCase() : "";
    if ((id === "thinking" || id === "reasoning") && o.currentValue === "false") {
      throw new Error("ACP reports thinking disabled while reasoning was requested");
    }
  }
}

export function verifyPstackSessionConfig(state, expectedModel, expectedEffort, { requireEffort = true } = {}) {
  if (!state.lastOptions) {
    throw new Error("ACP configuration was not observed from a reply");
  }
  if (state.selectedModel !== expectedModel) {
    throw new Error("ACP selected unexpected model");
  }
  requireVerifiedModel(state.lastOptions, expectedModel);
  requireStandardFastTier(state.lastOptions);
  if (requireEffort && expectedEffort) {
    requireVerifiedEffort(state.lastOptions, expectedEffort);
    rejectThinkingDisabledForEffort(state.lastOptions, expectedEffort);
  }
}

function isEffortConfigId(configId, options) {
  return (Array.isArray(options) ? options : []).some((o) => o?.id === configId && isThoughtLevel(o));
}

/**
 * Observe ACP config replies on a client and fail closed before prompt if model, fast tier, or
 * effort diverge from what pstack requested.
 * @param {any} client
 * @param {string} expectedModel bare model id
 * @param {string|undefined} expectedEffort
 */
export function guardAcpClient(client, expectedModel, expectedEffort) {
  /** @type {PstackObservation} */
  const state = {};

  const afterModelOrFastChange = () => {
    verifyPstackSessionConfig(state, expectedModel, expectedEffort, { requireEffort: false });
  };

  const wrapSessionOpen = (method) => {
    const orig = client[method]?.bind(client);
    if (typeof orig !== "function") return;
    client[method] = async (...args) => {
      const result = await orig(...args);
      applyConfigObservation(client, state, result);
      return result;
    };
  };

  wrapSessionOpen("newSession");
  wrapSessionOpen("loadSession");

  const origSetConfig = client.setConfigOption?.bind(client);
  if (origSetConfig) {
    client.setConfigOption = async (...args) => {
      const result = await origSetConfig(...args);
      const configId = args[1];
      const expectModel = configId === "model" ? bareModelId(String(args[2])) : undefined;
      applyConfigObservation(client, state, result, { expectModel });
      if (configId === "model" || configId === "fast") {
        afterModelOrFastChange();
      } else if (isEffortConfigId(configId, state.lastOptions)) {
        verifyPstackSessionConfig(state, expectedModel, expectedEffort);
      }
      return result;
    };
  }

  const origSetModel = client.setModel?.bind(client);
  if (origSetModel) {
    client.setModel = async (...args) => {
      const result = await origSetModel(...args);
      applyConfigObservation(client, state, result, { expectModel: bareModelId(String(args[1])) });
      afterModelOrFastChange();
      return result;
    };
  }

  const origPrompt = client.prompt?.bind(client);
  client.prompt = async (sessionId, blocks) => {
    if (state.lastOptions?.find((o) => o?.id === "fast")?.currentValue !== "false") {
      const forced = await client.setConfigOption(sessionId, "fast", "false");
      applyConfigObservation(client, state, forced);
    }
    verifyPstackSessionConfig(state, expectedModel, expectedEffort);
    return origPrompt(sessionId, blocks);
  };

  return client;
}

function normalizeReportedEffort(out, requestedEffort) {
  if (!requestedEffort) return;
  const reported = out.effectiveEffort;
  if (typeof reported === "object" && reported !== null) {
    if (!Object.values(reported).includes(requestedEffort)) {
      throw new Error("ACP reported different effort");
    }
    out.effectiveEffort = requestedEffort;
  } else if (reported !== requestedEffort) {
    throw new Error("ACP did not confirm requested effort");
  }
}

/** Run a delegated turn with pstack model, effort, and standard-tier guarantees. */
export async function runDelegate(opts = {}) {
  if (opts.fast === true) {
    throw new Error("Fast model tiers are disabled for pstack");
  }
  const model = opts.model ?? "composer-2.5";
  const userFactory = opts.clientFactory;
  const out = await upstreamRunDelegate({
    ...opts,
    model,
    fast: false,
    clientFactory: (factoryOpts) => {
      const client = userFactory ? userFactory(factoryOpts) : new AcpClient(factoryOpts);
      return guardAcpClient(client, model, opts.effort);
    },
  });
  if (out.effectiveModel && bareModelId(out.effectiveModel) !== model) {
    throw new Error("ACP substituted a model");
  }
  normalizeReportedEffort(out, opts.effort);
  return out;
}

async function probeOneModel(client, sessionId, modelId, cancelled) {
  if (cancelled()) throw new Error("ACP discovery cancelled");
  let response = await client.setConfigOption(sessionId, "model", modelId);
  if (cancelled()) throw new Error("ACP discovery cancelled");
  let opts = response?.configOptions;
  if (!opts) throw new Error("ACP did not return configOptions after model selection");
  requireVerifiedModel(opts, modelId);
  if (opts.find((o) => o?.id === "fast")?.currentValue !== "false") {
    response = await client.setConfigOption(sessionId, "fast", "false");
    if (cancelled()) throw new Error("ACP discovery cancelled");
    opts = response?.configOptions;
    if (!opts) throw new Error("ACP did not return configOptions after fast tier change");
  }
  requireStandardFastTier(opts);
  requireVerifiedModel(opts, modelId);
  const efforts = [...new Set(opts.filter(isThoughtLevel).flatMap(allowedValues))];
  if (modelId !== "composer-2.5") {
    const pick = resolveEffort(opts, "high");
    if (pick.status !== "matched") throw new Error("high effort not advertised");
    response = await client.setConfigOption(sessionId, pick.id, "high");
    if (cancelled()) throw new Error("ACP discovery cancelled");
    opts = response?.configOptions;
    if (!opts) throw new Error("ACP did not return configOptions after effort change");
    requireStandardFastTier(opts);
    requireVerifiedModel(opts, modelId);
    requireVerifiedEffort(opts, "high");
    rejectThinkingDisabledForEffort(opts, "high");
  }
  return { efforts, fast: [false] };
}

/**
 * Read-only probe of target models via ACP session settings (no prompt).
 * @param {{readOnly?: boolean, deadlineMs?: number, clientFactory?: (opts: any) => any}} [options]
 */
export async function discoverCapabilities({
  readOnly = true,
  deadlineMs = DEFAULT_DISCOVERY_MS,
  clientFactory,
} = {}) {
  if (readOnly !== true) {
    throw new Error("Only read-only capability discovery is supported");
  }
  const cwd = await mkdtemp(path.join(tmpdir(), "pstack-acp-probe-"));
  const make = clientFactory ?? ((opts) => new AcpClient(opts));
  const client = make({ workspace: cwd });
  let timer;
  let cancelled = false;
  const isCancelled = () => cancelled;
  const warnings = [];
  try {
    return await Promise.race([
      (async () => {
        await client.start();
        if (isCancelled()) throw new Error("ACP discovery cancelled");
        await client.initialize();
        if (isCancelled()) throw new Error("ACP discovery cancelled");
        const session = await client.newSession(cwd);
        if (isCancelled()) throw new Error("ACP discovery cancelled");
        const offered = (client.sessionModels?.availableModels ?? [])
          .map((m) => m?.modelId)
          .filter((id) => typeof id === "string" && id);
        const perModel = Object.fromEntries(offered.map((id) => [id, {}]));
        for (const modelId of PSTACK_TARGET_MODEL_IDS) {
          if (isCancelled()) break;
          if (!offered.includes(modelId)) continue;
          try {
            perModel[modelId] = await probeOneModel(client, session.sessionId, modelId, isCancelled);
          } catch (err) {
            if (isCancelled()) break;
            warnings.push(`${modelId}: ${err?.message || String(err)}`);
            perModel[modelId] = { efforts: [] };
          }
        }
        const verifiedModels = offered.filter(
          (id) => PSTACK_TARGET_MODEL_IDS.includes(id) && perModel[id]?.fast?.includes(false),
        );
        return {
          models: verifiedModels,
          perModel,
          verified: verifiedModels.includes("composer-2.5"),
          probeMethod: "ACP session/new + model settings (no prompt)",
          warnings,
          probedAt: new Date().toISOString(),
        };
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          cancelled = true;
          client.stop().catch(() => {});
          reject(new Error("ACP discovery timeout"));
        }, deadlineMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    cancelled = true;
    await client.stop();
    await rm(cwd, { recursive: true, force: true });
  }
}