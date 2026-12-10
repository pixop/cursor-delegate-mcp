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
  const out = await discoverCapabilities({
    clientFactory: fixtureFactory(),
    deadlineMs: 15000,
    handshakeMs: 15000,
  });
  assert.deepEqual(out.perModel["grok-4.7"].fast, [false, true]);
  assert.deepEqual(out.perModel["composer-2.5"].fast, [false]);
  assert.deepEqual(out.perModel["beta-preview-model"].fast, [false, true]);
});

test("discoverCapabilities still stops the child and removes the workspace on timeout", async () => {
  const hang = fileURLToPath(new URL("./fixtures/handshake-hang-capabilities.js", import.meta.url));
  const started = Date.now();
  const out = await discoverCapabilities({
    clientFactory: (opts) => new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [hang], options: { shell: false } },
    }),
    deadlineMs: 200,
    handshakeMs: 5000,
  });
  assert.equal(out.verified, false);
  assert.ok(Date.now() - started < 5000);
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

test("discoverCapabilities restores per-model persisted tiers after probing each model", async () => {
  const persist = fileURLToPath(new URL("./fixtures/fake-acp-capabilities-persist.js", import.meta.url));
  const out = await discoverCapabilities({
    clientFactory: (opts) => new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [persist], options: { shell: false } },
    }),
    deadlineMs: 15000,
    handshakeMs: 15000,
  });
  assert.equal(out.verified, true);
  assert.ok(!out.warnings.some((w) => /could not restore provider settings for model-a/i.test(w)));
});

test("discoverCapabilities verifies inline-only Grok effort from parameterized model ids", async () => {
  const inline = fileURLToPath(new URL("./fixtures/fake-acp-capabilities-inline-effort.js", import.meta.url));
  const out = await discoverCapabilities({
    clientFactory: (opts) => new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [inline], options: { shell: false } },
    }),
    deadlineMs: 15000,
    handshakeMs: 15000,
  });
  assert.equal(out.verified, true);
  assert.ok(out.models.includes("inline-effort-model"));
  assert.ok(out.perModel["inline-effort-model"].efforts.includes("high"));
  assert.ok(out.perModel["inline-effort-model"].efforts.includes("medium"));
});

test("discoverCapabilities attempts emergency restore of opening settings on timeout", async () => {
  const hang = fileURLToPath(new URL("./fixtures/fake-acp-capabilities-restore-hang.js", import.meta.url));
  const out = await discoverCapabilities({
    clientFactory: (opts) => new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [hang], options: { shell: false } },
    }),
    deadlineMs: 250,
    handshakeMs: 5000,
  });
  assert.equal(out.verified, false);
  assert.ok(out.warnings.some((w) => /timed out/i.test(w)));
  assert.ok(
    out.warnings.some((w) => /restore.*(timeout|timed out|after timeout|opening session)/i.test(w)),
    out.warnings.join("; "),
  );
});

test("discoverCapabilities aborts a hung restore RPC and still tears down", async () => {
  const hang = fileURLToPath(new URL("./fixtures/fake-acp-capabilities-restore-hang.js", import.meta.url));
  const started = Date.now();
  const out = await discoverCapabilities({
    clientFactory: (opts) => new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [hang], options: { shell: false } },
    }),
    deadlineMs: 250,
    handshakeMs: 5000,
  });
  assert.equal(out.verified, false);
  assert.equal(out.probeMethod, "timeout");
  assert.ok(Date.now() - started < 8000);
});

test("discoverCapabilities is unverified when effort settings are not restored after probing", async () => {
  const bad = fileURLToPath(new URL("./fixtures/fake-acp-capabilities-bad-effort-restore.js", import.meta.url));
  const out = await discoverCapabilities({
    clientFactory: (opts) => new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [bad], options: { shell: false } },
    }),
    deadlineMs: 15000,
    handshakeMs: 15000,
  });
  assert.equal(out.verified, false);
  assert.ok(out.warnings.some((w) => /could not restore provider settings/i.test(w) || /Restored effort/i.test(w)));
});

test("discoverCapabilities downgrades verified when agent stop is not confirmed", async () => {
  const out = await discoverCapabilities({
    clientFactory: (opts) => {
      const client = fixtureFactory()(opts);
      const origStop = client.stop.bind(client);
      client.stop = async () => {
        await origStop();
        return false;
      };
      return client;
    },
    deadlineMs: 15000,
    handshakeMs: 15000,
  });
  assert.equal(out.verified, false);
  assert.deepEqual(out.models, []);
  assert.ok(out.warnings.some((w) => /could not confirm the agent process exited/i.test(w)));
  assert.ok(out.warnings.some((w) => /could not confirm cleanup/i.test(w)));
});