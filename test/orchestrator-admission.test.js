import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AcpClient } from "../src/acp-client.js";
import { discoverCapabilities } from "../src/delegate.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-acp-capabilities.js", import.meta.url));
const ORCH_ROOT = process.env.PSTACK_ORCHESTRATOR_ROOT
  || path.join(process.env.HOME || "", "source", "pixop-pstack-orchestrator-v2-0.3.0");

test("v0.3.0 balanced profile admits models verified by native discoverCapabilities", { skip: !existsSync(path.join(ORCH_ROOT, "src/domain/model-validation.js")) }, async () => {
  const { validateRoleBinding } = await import(
    pathToFileURL(path.join(ORCH_ROOT, "src/domain/model-validation.js")).href
  );
  const { normalizeCapabilities } = await import(
    pathToFileURL(path.join(ORCH_ROOT, "src/domain/model-capabilities.js")).href
  );

  const raw = await discoverCapabilities({
    clientFactory: (opts) => new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [FIXTURE], options: { shell: false } },
    }),
    deadlineMs: 15000,
    handshakeMs: 15000,
  });
  const caps = normalizeCapabilities(raw, "discoverCapabilities");
  assert.equal(caps.verified, true);

  const architect = validateRoleBinding({ model: "gpt-6.2-astra", effort: "high", fast: false }, caps);
  assert.equal(architect.model, "gpt-6.2-astra");
  assert.equal(architect.fast, false);

  const implementer = validateRoleBinding({ model: "composer-2.5", fast: false }, caps);
  assert.equal(implementer.model, "composer-2.5");
  assert.equal(implementer.effort, undefined);

  const reviewer = validateRoleBinding({ model: "gpt-6.2-sol", effort: "high", fast: false }, caps);
  assert.equal(reviewer.effort, "high");
});

test("v0.3.0 rejects balanced reviewer when high effort is not verified", { skip: !existsSync(path.join(ORCH_ROOT, "src/domain/model-validation.js")) }, async () => {
  const { validateRoleBinding } = await import(
    pathToFileURL(path.join(ORCH_ROOT, "src/domain/model-validation.js")).href
  );
  const { normalizeCapabilities } = await import(
    pathToFileURL(path.join(ORCH_ROOT, "src/domain/model-capabilities.js")).href
  );
  const strict = fileURLToPath(new URL("./fixtures/fake-acp-capabilities-no-high.js", import.meta.url));
  const raw = await discoverCapabilities({
    clientFactory: (opts) => new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [strict], options: { shell: false } },
    }),
    deadlineMs: 15000,
    handshakeMs: 15000,
  });
  const caps = normalizeCapabilities(raw, "discoverCapabilities");
  assert.throws(
    () => validateRoleBinding({ model: "gpt-6.2-sol", effort: "high", fast: false }, caps),
    (err) => err.code === "invalid-effort",
  );
});