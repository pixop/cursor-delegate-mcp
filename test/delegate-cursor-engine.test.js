import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("runDelegate Cursor model and fast paths run in an isolated subprocess", () => {
  const runner = fileURLToPath(new URL("./fixtures/delegate-cursor-cases.mjs", import.meta.url));
  const stateDir = mkdtempSync(join(tmpdir(), "pixop-cursor-test-"));
  try {
    const child = spawnSync(process.execPath, [runner], {
      env: { ...process.env, DELEGATE_ENGINE: "cursor", XDG_STATE_HOME: stateDir },
      encoding: "utf8",
    });
    assert.equal(child.status, 0, child.stderr || child.stdout || child.error?.message);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});