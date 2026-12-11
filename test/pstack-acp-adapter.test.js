import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  applyConfigObservation,
  runDelegate,
  discoverCapabilities,
  PSTACK_DELEGATE_VERSION,
  PSTACK_TARGET_MODEL_IDS,
  rejectThinkingDisabledForEffort,
} from "../src/pstack-acp-adapter.js";
import { readPackageVersion } from "../src/version.js";

const LIVE_DISCOVERY = process.env.PSTACK_LIVE_DISCOVERY === "1";
const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

test("pstack adapter is pinned to the deployed delegate package version", () => {
  assert.equal(readPackageVersion(), PSTACK_DELEGATE_VERSION);
});

function stubClient(sessionId = "sess") {
  const client = new EventEmitter();
  client.start = async () => {};
  client.initialize = async () => {};
  client.newSession = async () => ({ sessionId });
  client.setModel = async () => ({ configOptions: client.configOptions });
  client.setConfigOption = async () => ({ configOptions: client.configOptions });
  client.setMode = async () => {};
  client.prompt = async () => ({ stopReason: "end_turn" });
  client.getTranscript = () => "";
  client.stop = async () => {};
  return client;
}

const baseOpts = [
  { id: "model", currentValue: "composer-2.5", options: [{ value: "composer-2.5" }] },
  { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
];

test("applyConfigObservation does not fall back to client.configOptions when the reply omits configOptions", () => {
  const client = { configOptions: baseOpts, sessionModels: { currentModelId: "composer-2.5" } };
  const state = { lastOptions: baseOpts, selectedModel: "composer-2.5" };
  applyConfigObservation(client, state, {});
  assert.deepEqual(state.lastOptions, baseOpts);
  assert.equal(state.selectedModel, "composer-2.5");
  assert.throws(
    () => applyConfigObservation(client, state, {}, { expectModel: "composer-2.5" }),
    /ACP did not confirm model change/,
  );
});

test("applyConfigObservation reads model from configOptions and rejects conflicting models block", () => {
  const client = { sessionModels: {} };
  const state = {};
  applyConfigObservation(client, state, {
    configOptions: [
      { id: "mode", currentValue: "agent" },
      { id: "model", currentValue: "composer-2.5" },
      { id: "fast", currentValue: "false" },
    ],
  });
  assert.equal(state.selectedModel, "composer-2.5");
  assert.throws(
    () => applyConfigObservation(client, state, {
      configOptions: [{ id: "model", currentValue: "composer-2.5" }],
      models: { currentModelId: "gpt-6.2-sol" },
    }),
    /conflicting model identifiers/,
  );
});

test("rejectThinkingDisabledForEffort rejects thinking=false when reasoning was requested", () => {
  assert.throws(
    () => rejectThinkingDisabledForEffort([
      { id: "thinking", category: "thought_level", currentValue: "false" },
      { id: "reasoning_effort", category: "thought_level", currentValue: "high" },
    ], "high"),
    /thinking disabled/,
  );
});

test("guardAcpClient rejects a fast setter reply that omits configOptions instead of reusing stale state", async () => {
  const fastTrueOpts = [
    { id: "model", currentValue: "composer-2.5" },
    { id: "fast", currentValue: "true", options: [{ value: "true" }, { value: "false" }] },
  ];
  const client = stubClient("sess-fast-reply");
  client.newSession = async () => ({
    sessionId: "sess-fast-reply",
    configOptions: fastTrueOpts,
  });
  client.sessionModels = { currentModelId: "composer-2.5" };
  let prompted = false;
  client.setConfigOption = async (_sid, configId) => {
    if (configId === "fast") return {};
    return { configOptions: fastTrueOpts };
  };
  client.prompt = async () => {
    prompted = true;
    return { stopReason: "end_turn" };
  };
  await assert.rejects(
    () => runDelegate({
      spec: "task",
      model: "composer-2.5",
      workspace: process.cwd(),
      clientFactory: () => client,
    }),
    /ACP configuration was not observed|ACP did not verify standard tier/,
  );
  assert.equal(prompted, false);
});

test("runDelegate rejects fast:true before contacting the agent", async () => {
  await assert.rejects(
    () => runDelegate({ spec: "task", fast: true, workspace: process.cwd() }),
    /Fast model tiers are disabled/,
  );
});

test("discoverCapabilities rejects non-read-only probes", async () => {
  await assert.rejects(
    () => discoverCapabilities({ readOnly: false }),
    /Only read-only capability discovery/,
  );
});

test("discoverCapabilities stops issuing setters after a timeout", async () => {
  let setters = 0;
  const slowOpts = [
    { id: "model", currentValue: "composer-2.5" },
    { id: "fast", currentValue: "false" },
  ];
  const factory = () => {
    const client = stubClient("sess-timeout");
    client.newSession = async () => {
      client.sessionModels = {
        currentModelId: "composer-2.5",
        availableModels: PSTACK_TARGET_MODEL_IDS.map((modelId) => ({ modelId })),
      };
      return { sessionId: "sess-timeout", configOptions: slowOpts };
    };
    client.setConfigOption = async () => {
      setters += 1;
      await new Promise((r) => setTimeout(r, 120));
      return { configOptions: slowOpts };
    };
    return client;
  };
  await assert.rejects(
    () => discoverCapabilities({ deadlineMs: 40, clientFactory: factory }),
    /ACP discovery timeout/,
  );
  assert.ok(setters <= 2, `expected at most two setters after timeout, saw ${setters}`);
});

test("runDelegate rejects an effective model substitution reported by upstream", async () => {
  const factory = () => {
    const client = stubClient("sess-sub");
    client.newSession = async () => {
      client.sessionModels = {
        currentModelId: "composer-2.5",
        availableModels: [{ modelId: "composer-2.5" }],
      };
      return { sessionId: "sess-sub", configOptions: baseOpts };
    };
    client.setConfigOption = async (_sid, configId, value) => {
      let opts = baseOpts;
      if (configId === "model" && typeof value === "string") {
        opts = baseOpts.map((o) =>
          o.id === "model" ? { ...o, currentValue: value.split("[")[0] } : o,
        );
      } else if (configId === "fast") {
        opts = baseOpts.map((o) =>
          o.id === "fast" ? { ...o, currentValue: String(value) } : o,
        );
      }
      return { configOptions: opts };
    };
    client.prompt = async () => ({
      stopReason: "end_turn",
      _meta: { modelId: "gpt-6.2-sol" },
    });
    return client;
  };
  await assert.rejects(
    () => runDelegate({
      spec: "task",
      model: "composer-2.5",
      workspace: process.cwd(),
      clientFactory: factory,
    }),
    /ACP substituted a model/,
  );
});

test("runDelegate rejects when verified effort in ACP config does not match the request", async () => {
  const effortOpts = [
    ...baseOpts,
    {
      id: "reasoning_effort",
      category: "thought_level",
      currentValue: "medium",
      options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
    },
  ];
  const factory = () => {
    const client = stubClient("sess-effort");
    client.newSession = async () => {
      client.sessionModels = {
        currentModelId: "grok-4.7",
        availableModels: [{ modelId: "grok-4.7" }],
      };
      return { sessionId: "sess-effort", configOptions: effortOpts };
    };
    client.setConfigOption = async (_sid, configId, value) => {
      let opts = client.configOptions ?? effortOpts;
      if (configId === "model") {
        opts = opts.map((o) => (o.id === "model" ? { ...o, currentValue: "grok-4.7" } : o));
      } else if (configId === "fast") {
        opts = opts.map((o) => (o.id === "fast" ? { ...o, currentValue: String(value) } : o));
      } else if (configId === "reasoning_effort") {
        opts = opts.map((o) => (o.id === "reasoning_effort" ? { ...o, currentValue: "medium" } : o));
      } else {
        opts = opts.map((o) => (o.id === configId ? { ...o, currentValue: String(value) } : o));
      }
      client.configOptions = opts;
      client.sessionModels = { ...client.sessionModels, currentModelId: "grok-4.7" };
      return { configOptions: opts };
    };
    client.setModel = async () => ({ configOptions: client.configOptions, models: client.sessionModels });
    client.prompt = async () => ({ stopReason: "end_turn" });
    return client;
  };
  await assert.rejects(
    () => runDelegate({
      spec: "task",
      model: "grok-4.7",
      effort: "high",
      workspace: process.cwd(),
      clientFactory: factory,
    }),
    /ACP reported different effort|ACP did not confirm requested effort|ACP did not verify requested effort/,
  );
});

test("runDelegate blocks prompt when ACP readback reports a different model than requested", async () => {
  let prompted = false;
  const factory = () => {
    const client = stubClient("sess-guard");
    client.newSession = async () => {
      client.sessionModels = {
        currentModelId: "composer-2.5",
        availableModels: [{ modelId: "composer-2.5" }, { modelId: "gpt-6.2-sol" }],
      };
      return { sessionId: "sess-guard", configOptions: baseOpts };
    };
    client.setConfigOption = async (_sid, configId, value) => {
      if (configId === "model") {
        return {
          configOptions: [
            { id: "model", currentValue: "gpt-6.2-sol" },
            { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
          ],
        };
      }
      if (configId === "fast") {
        return {
          configOptions: [
            { id: "model", currentValue: "composer-2.5" },
            { id: "fast", currentValue: String(value) },
          ],
        };
      }
      return { configOptions: baseOpts };
    };
    client.prompt = async () => {
      prompted = true;
      return { stopReason: "end_turn" };
    };
    return client;
  };
  await assert.rejects(
    () => runDelegate({
      spec: "task",
      model: "composer-2.5",
      workspace: process.cwd(),
      clientFactory: factory,
    }),
    /ACP did not confirm model change|ACP selected unexpected model|ACP did not confirm model/,
  );
  assert.equal(prompted, false);
});

test("runDelegate succeeds when ACP config matches the requested model and effort", async () => {
  const effortOpts = [
    { id: "model", currentValue: "grok-4.7" },
    { id: "fast", currentValue: "false", options: [{ value: "true" }, { value: "false" }] },
    {
      id: "reasoning_effort",
      category: "thought_level",
      currentValue: "high",
      options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
    },
  ];
  const factory = () => {
    const client = stubClient("sess-ok");
    client.newSession = async () => {
      client.sessionModels = {
        currentModelId: "grok-4.7",
        availableModels: [{ modelId: "grok-4.7" }],
      };
      return { sessionId: "sess-ok", configOptions: effortOpts };
    };
    client.setConfigOption = async (_sid, configId, value) => {
      let opts = effortOpts;
      if (configId === "model") {
        opts = effortOpts.map((o) => (o.id === "model" ? { ...o, currentValue: "grok-4.7" } : o));
      } else if (configId === "fast") {
        opts = effortOpts.map((o) => (o.id === "fast" ? { ...o, currentValue: String(value) } : o));
      } else {
        opts = effortOpts.map((o) => (o.id === configId ? { ...o, currentValue: String(value) } : o));
      }
      return { configOptions: opts };
    };
    client.prompt = async () => ({ stopReason: "end_turn", _meta: { modelId: "grok-4.7" } });
    return client;
  };
  const out = await runDelegate({
    spec: "task",
    model: "grok-4.7",
    effort: "high",
    workspace: process.cwd(),
    clientFactory: factory,
  });
  assert.equal(out.effectiveEffort, "high");
  assert.equal(out.sessionId, "sess-ok");
});

test("discoverCapabilities rejects a model reply that names a different current model", async () => {
  const factory = () => {
    const client = stubClient("sess-disc");
    client.newSession = async () => {
      client.sessionModels = {
        currentModelId: "composer-2.5",
        availableModels: [{ modelId: "composer-2.5" }],
      };
      return { sessionId: "sess-disc", configOptions: baseOpts };
    };
    client.setConfigOption = async (_sid, configId) => {
      if (configId === "model") {
        return {
          configOptions: [
            { id: "model", currentValue: "gpt-6.2-sol" },
            { id: "fast", currentValue: "false" },
          ],
        };
      }
      return { configOptions: baseOpts };
    };
    return client;
  };
  const out = await discoverCapabilities({ clientFactory: factory, deadlineMs: 2000 });
  assert.equal(out.verified, false);
  assert.ok(out.warnings.some((w) => /did not confirm model composer-2.5/.test(w)));
});

test("discoverCapabilities live against cursor-agent without prompt", { skip: !LIVE_DISCOVERY && "set PSTACK_LIVE_DISCOVERY=1" }, () => {
  const script = `
    import { discoverCapabilities } from ${JSON.stringify(path.join(REPO_ROOT, "src", "pstack-acp-adapter.js"))};
    const out = await discoverCapabilities({ deadlineMs: 60000 });
    if (!out.probeMethod.includes("no prompt")) {
      throw new Error("probe must not send a prompt");
    }
    console.log(JSON.stringify({ verified: out.verified, models: out.models, warnings: out.warnings.length }));
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: REPO_ROOT,
    env: { ...process.env, DELEGATE_ENGINE: "cursor", PSTACK_LIVE_DISCOVERY: "1" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const summary = JSON.parse(result.stdout.trim().split("\n").pop());
  assert.ok(summary.models.length >= 0);
});