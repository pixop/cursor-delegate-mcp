import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  assertModelMatchesRequest,
  assertVerifiedPrePrompt,
  applyFastSeparate,
  guardDiscoveryClient,
  verifyFastTier,
} from "../src/acp-verification.js";

test("verifyFastTier rejects unconfirmed fast=true", () => {
  assert.throws(
    () => verifyFastTier([{ id: "fast", currentValue: "false" }], true),
    (err) => err.reason === "invalid-fast-tier",
  );
});

test("assertModelMatchesRequest enforces an explicit model request", () => {
  assert.throws(
    () => assertModelMatchesRequest("other", "wanted"),
    (err) => err.reason === "unknown-model",
  );
});

test("applyFastSeparate rejects fast=true when the option is missing", async () => {
  const client = {
    configOptions: [{ id: "model", currentValue: "m" }],
    setConfigOption: async () => { throw Object.assign(new Error("nope"), { code: -32602, message: "unknown model config option: fast" }); },
  };
  await assert.rejects(
    () => applyFastSeparate(client, "s", true),
    (err) => err.reason === "invalid-fast-tier",
  );
});

test("assertVerifiedPrePrompt skips option readback when effort was applied inline", () => {
  const client = { sessionModels: { currentModelId: "grok-4.7" } };
  const out = assertVerifiedPrePrompt(client, [{ id: "model", currentValue: "grok-4.7" }, { id: "fast", currentValue: "false" }], {
    model: "grok-4.7",
    effort: "medium",
    fast: false,
    effortInline: true,
  });
  assert.equal(out.effectiveEffort, "medium");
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