import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { AcpClient } from "../src/acp-client.js";
import { discoverCapabilities } from "../src/delegate.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-acp-capabilities.js", import.meta.url));

function fixtureFactory() {
  return (opts) => new AcpClient({
    ...opts,
    spawnSpec: { command: process.execPath, args: [FIXTURE], options: { shell: false } },
  });
}

test("discoverCapabilities never calls session/prompt and enumerates offered models", async () => {
  const prev = process.env.DELEGATE_ENGINE;
  process.env.DELEGATE_ENGINE = "cursor";
  try {
  const out = await discoverCapabilities({
    clientFactory: fixtureFactory(),
    deadlineMs: 15000,
    handshakeMs: 15000,
  });
  assert.equal(out.verified, true);
  assert.ok(out.models.includes("composer-2.5"));
  assert.ok(out.models.includes("gpt-6.2-astra"));
  assert.ok(out.models.includes("gpt-6.2-sol"));
  assert.deepEqual(out.perModel["composer-2.5"].efforts, []);
  assert.deepEqual(out.perModel["gpt-6.2-sol"].efforts, ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(out.perModel["gpt-6.2-astra"].fast, [false, true]);
  assert.ok(out.models.includes("beta-preview-model"));
  } finally {
    if (prev === undefined) delete process.env.DELEGATE_ENGINE;
    else process.env.DELEGATE_ENGINE = prev;
  }
});

test("discoverCapabilities rejects readOnly=false", async () => {
  await assert.rejects(
    () => discoverCapabilities({ readOnly: false }),
    (err) => err.reason === "invalid-spec",
  );
});

test("discoverCapabilities omits an effort level the provider echoes incorrectly", async () => {
  const strict = fileURLToPath(new URL("./fixtures/fake-acp-capabilities-no-high.js", import.meta.url));
  const out = await discoverCapabilities({
    clientFactory: (opts) => new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [strict], options: { shell: false } },
    }),
    deadlineMs: 15000,
    handshakeMs: 15000,
  });
  assert.equal(out.verified, true);
  assert.ok(out.models.includes("composer-2.5"));
  assert.ok(out.models.includes("gpt-6.2-astra"));
  assert.ok(!out.perModel["gpt-6.2-sol"].efforts.includes("high"));
  assert.ok(out.perModel["gpt-6.2-sol"].efforts.includes("low"));
  assert.ok(out.warnings.some((w) => /gpt-6.2-sol: effort high:/i.test(w)));
});

test("discoverCapabilities reports fast tiers independently per model", async () => {
  const prev = process.env.DELEGATE_ENGINE;
  process.env.DELEGATE_ENGINE = "cursor";
  try {
  const out = await discoverCapabilities({
    clientFactory: fixtureFactory(),
    deadlineMs: 15000,
    handshakeMs: 15000,
  });
  assert.deepEqual(out.perModel["grok-4.7"].fast, [false, true]);
  assert.deepEqual(out.perModel["composer-2.5"].fast, [false]);
  assert.deepEqual(out.perModel["beta-preview-model"].fast, [false, true]);
  } finally {
    if (prev === undefined) delete process.env.DELEGATE_ENGINE;
    else process.env.DELEGATE_ENGINE = prev;
  }
});

test("discoverCapabilities returns unverified on timeout", async () => {
  const hang = fileURLToPath(new URL("./fixtures/handshake-hang-capabilities.js", import.meta.url));
  const out = await discoverCapabilities({
    clientFactory: (opts) => new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [hang], options: { shell: false } },
    }),
    deadlineMs: 200,
    handshakeMs: 5000,
  });
  assert.equal(out.verified, false);
  assert.equal(out.probeMethod, "timeout");
  assert.ok(out.warnings.some((w) => /timed out/i.test(w)));
});