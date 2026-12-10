import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  CHECKPOINT_INTERVAL_MS,
  checkpointPathForWorkspace,
  collectGitSummary,
  createCheckpointStore,
  resolveWorkspacePath,
  writeCheckpointAtomic,
  workspaceKey,
} from "../src/checkpoint.js";
import { buildServer } from "../src/server.js";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { DEFAULT_MODEL } from "../src/delegate.js";

const payload = (res) => JSON.parse(res.content[0].text);

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "pixop-ckpt-"));
}

test("writeCheckpointAtomic writes valid JSON and uses private POSIX modes where supported", () => {
  const root = tempRoot();
  const ws = resolveWorkspacePath(process.cwd());
  const filePath = checkpointPathForWorkspace(root, ws);
  writeCheckpointAtomic(filePath, { schemaVersion: 1, jobStatus: "idle" });
  const dir = join(root, workspaceKey(ws));
  assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")), { schemaVersion: 1, jobStatus: "idle" });
  // Windows uses inherited filesystem ACLs rather than POSIX permission bits.
  if (process.platform !== "win32") {
    assert.equal((statSync(dir).mode & 0o777), 0o700);
    assert.equal((statSync(filePath).mode & 0o777), 0o600);
  }
  rmSync(root, { recursive: true, force: true });
});

test("checkpoint store does not persist spec on delegate_start", async () => {
  const root = tempRoot();
  const asyncJobs = new Map();
  const store = createCheckpointStore({
    root,
    isJobLive: (id) => asyncJobs.get(id)?.status === "running",
  });
  const ws = process.cwd();
  const jobId = "job_test_spec";
  asyncJobs.set(jobId, { jobId, status: "running" });
  store.onJobStart({
    jobId,
    workspace: ws,
    mode: "agent",
    model: DEFAULT_MODEL,
    resumeSessionId: "sess-prev",
  });
  const filePath = checkpointPathForWorkspace(root, resolveWorkspacePath(ws));
  const raw = readFileSync(filePath, "utf8");
  assert.ok(!raw.includes("SECRET_SPEC_LINE"));
  const record = JSON.parse(raw);
  assert.equal(record.jobId, jobId);
  assert.equal(record.delegate.resumeSessionId, "sess-prev");
  assert.equal(record.delegate.mode, "agent");
  assert.equal(record.spec, undefined);
  await store.onJobFailed(jobId, { error: "test cleanup" });
  rmSync(root, { recursive: true, force: true });
});

test("running checkpoints become interrupted after simulated MCP restart", () => {
  const root = tempRoot();
  const ws = resolveWorkspacePath(process.cwd());
  const filePath = checkpointPathForWorkspace(root, ws);
  writeCheckpointAtomic(filePath, {
    schemaVersion: 1,
    jobStatus: "running",
    jobId: "job_old",
    workspace: ws,
    updatedAt: new Date().toISOString(),
  });
  createCheckpointStore({ root, isJobLive: () => false });
  const record = JSON.parse(readFileSync(filePath, "utf8"));
  assert.equal(record.jobStatus, "interrupted");
  assert.equal(record.interruptReason, "mcp-server-restart");
  rmSync(root, { recursive: true, force: true });
});

test("checkpoint timers are cleared when a job completes", async () => {
  const root = tempRoot();
  let intervalCount = 0;
  const timers = new Map();
  const store = createCheckpointStore({
    root,
    isJobLive: () => false,
    setInterval: (fn, ms) => {
      assert.equal(ms, CHECKPOINT_INTERVAL_MS);
      intervalCount++;
      const id = intervalCount;
      timers.set(id, fn);
      return id;
    },
    clearInterval: (id) => { timers.delete(id); },
  });
  store.onJobStart({
    jobId: "job_done",
    workspace: process.cwd(),
    mode: "agent",
    model: DEFAULT_MODEL,
  });
  assert.equal(timers.size, 1);
  await store.onJobCompleted("job_done", { sessionId: "s1", result: { stopReason: "end_turn" } });
  assert.equal(timers.size, 0);
  const filePath = checkpointPathForWorkspace(root, resolveWorkspacePath(process.cwd()));
  const record = JSON.parse(readFileSync(filePath, "utf8"));
  assert.equal(record.jobStatus, "completed");
  rmSync(root, { recursive: true, force: true });
});

test("failed jobs persist failed status on disk", async () => {
  const root = tempRoot();
  const store = createCheckpointStore({ root, isJobLive: () => false });
  store.onJobStart({
    jobId: "job_fail",
    workspace: process.cwd(),
    mode: "agent",
    model: DEFAULT_MODEL,
  });
  await store.onJobFailed("job_fail", { sessionId: "s2", error: "boom" });
  const filePath = checkpointPathForWorkspace(root, resolveWorkspacePath(process.cwd()));
  const record = JSON.parse(readFileSync(filePath, "utf8"));
  assert.equal(record.jobStatus, "failed");
  rmSync(root, { recursive: true, force: true });
});

test("checkpoint_read reports live job when delegate poll would succeed", async () => {
  const root = tempRoot();
  const runDelegate = async ({ onSessionReady }) => {
    onSessionReady("sess-live", { cancel: async () => {}, stop: () => true });
    await new Promise((r) => setTimeout(r, 500));
    return { result: "ok", sessionId: "sess-live", stopReason: "end_turn", filesReportedByEditTools: [] };
  };
  const server = buildServer({ runDelegate, checkpointRoot: root });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const started = payload(await client.callTool({
      name: "delegate_start",
      arguments: { workspace: process.cwd(), spec: "SECRET_SPEC_LINE must not appear", model: DEFAULT_MODEL },
    }));
    const read = payload(await client.callTool({
      name: "checkpoint_read",
      arguments: { workspace: process.cwd() },
    }));
    assert.equal(read.status, "ok");
    assert.equal(read.mcpJobLive, true);
    assert.equal(read.checkpoint.jobId, started.jobId);
    assert.equal(read.checkpoint.jobStatus, "running");
    assert.ok(!JSON.stringify(read).includes("SECRET_SPEC_LINE"));
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("collectGitSummary returns bounded fields in a git repo", async () => {
  const summary = await collectGitSummary(process.cwd());
  if (summary) {
    assert.ok(summary.branch);
    assert.ok(summary.head);
  }
});

test("checkpoint_note merges handoff without growing unbounded", () => {
  const root = tempRoot();
  const store = createCheckpointStore({ root, isJobLive: () => false });
  const big = "x".repeat(5000);
  const out = store.writeHandoff(process.cwd(), {
    conciseSummary: big,
    nextSteps: "next",
  });
  assert.equal(out.status, "ok");
  const read = store.readForWorkspace(process.cwd());
  assert.ok(read.checkpoint.handoff.conciseSummary.length < 3000);
  rmSync(root, { recursive: true, force: true });
});
