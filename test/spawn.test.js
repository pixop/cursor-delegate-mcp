import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { commandForWorkspaceSpawn, splitArgs, resolveAcpSpawn } from "../src/spawn.js";

test("splitArgs splits plain whitespace-separated tokens", () => {
  assert.deepEqual(splitArgs("acp --verbose"), ["acp", "--verbose"]);
  assert.deepEqual(splitArgs("  acp   --verbose  "), ["acp", "--verbose"]);
});

test("splitArgs keeps double-quoted arguments with spaces intact", () => {
  assert.deepEqual(splitArgs('acp --config "C:\\Program Files\\agent\\acp.json"'), [
    "acp",
    "--config",
    "C:\\Program Files\\agent\\acp.json",
  ]);
});

test("splitArgs keeps single-quoted arguments intact", () => {
  assert.deepEqual(splitArgs("run 'a b c' end"), ["run", "a b c", "end"]);
});

test("splitArgs handles empty and undefined input", () => {
  assert.deepEqual(splitArgs(""), []);
  assert.deepEqual(splitArgs(undefined), []);
});

test("resolveAcpSpawn defaults to cursor-agent acp when env vars are unset", () => {
  const prevCmd = process.env.ACP_AGENT_COMMAND;
  const prevArgs = process.env.ACP_AGENT_ARGS;
  delete process.env.ACP_AGENT_COMMAND;
  delete process.env.ACP_AGENT_ARGS;
  try {
    const spec = resolveAcpSpawn();
    assert.equal(spec.command, "cursor-agent");
    assert.deepEqual(spec.args, ["acp"]);
  } finally {
    if (prevCmd !== undefined) process.env.ACP_AGENT_COMMAND = prevCmd;
    if (prevArgs !== undefined) process.env.ACP_AGENT_ARGS = prevArgs;
  }
});

test("resolveAcpSpawn honors ACP_AGENT_ARGS with quoted segments", () => {
  const prevArgs = process.env.ACP_AGENT_ARGS;
  process.env.ACP_AGENT_ARGS = 'acp --workdir "dir with spaces"';
  try {
    const spec = resolveAcpSpawn();
    assert.deepEqual(spec.args, ["acp", "--workdir", "dir with spaces"]);
  } finally {
    if (prevArgs !== undefined) process.env.ACP_AGENT_ARGS = prevArgs;
    else delete process.env.ACP_AGENT_ARGS;
  }
});

// Real spawn with the resolved options: the child reports the environment it actually got.
test("commandForWorkspaceSpawn is a no-op off Windows", () => {
  assert.equal(commandForWorkspaceSpawn("cursor-agent", { shell: true }, { platform: "linux" }), "cursor-agent");
});

test("commandForWorkspaceSpawn shell:false does not probe a bare launcher on Windows", () => {
  let probed = false;
  const out = commandForWorkspaceSpawn("cursor-agent", { shell: false }, {
    platform: "win32",
    cwd: "/bridge",
    where: () => {
      probed = true;
      return { status: 0, stdout: "C:\\agent.cmd\n" };
    },
  });
  assert.equal(out, "cursor-agent");
  assert.equal(probed, false);
});

test("commandForWorkspaceSpawn shell:true resolves bare launcher via where.exe from bridge cwd", () => {
  let seen;
  const out = commandForWorkspaceSpawn("cursor-agent", { shell: true }, {
    platform: "win32",
    cwd: "D:\\bridge",
    where: (name, cwd) => {
      seen = { name, cwd };
      return { status: 0, stdout: "C:\\Tools\\cursor-agent.cmd\r\n" };
    },
  });
  assert.deepEqual(seen, { name: "cursor-agent", cwd: "D:\\bridge" });
  assert.equal(out, "C:\\Tools\\cursor-agent.cmd");
});

test("commandForWorkspaceSpawn quotes a resolved path with spaces for shell:true", () => {
  const out = commandForWorkspaceSpawn("cursor-agent", { shell: true }, {
    platform: "win32",
    cwd: "/bridge",
    where: () => ({ status: 0, stdout: "C:\\Program Files\\Cursor\\cursor-agent.cmd\n" }),
  });
  assert.equal(out, '"C:\\Program Files\\Cursor\\cursor-agent.cmd"');
});

test("commandForWorkspaceSpawn fails closed when where.exe finds nothing", () => {
  assert.throws(
    () => commandForWorkspaceSpawn("cursor-agent", { shell: true }, {
      platform: "win32",
      cwd: "/bridge",
      where: () => ({ status: 1, stdout: "", stderr: "INFO: Could not find files" }),
    }),
    (err) => {
      assert.equal(err.reason, "agent-not-found");
      assert.match(err.message, /not found on PATH/);
      return true;
    }
  );
});

test("commandForWorkspaceSpawn resolves a relative explicit path from bridge cwd (shell:false)", () => {
  const out = commandForWorkspaceSpawn(".\\bin\\agent.cmd", { shell: false }, {
    platform: "win32",
    cwd: "D:\\bridge",
  });
  assert.equal(out, path.win32.resolve("D:\\bridge", ".\\bin\\agent.cmd"));
});

test("commandForWorkspaceSpawn preserves a quoted absolute command on shell:true", () => {
  const cmd = '"C:\\Program Files\\agent.cmd"';
  assert.equal(commandForWorkspaceSpawn(cmd, { shell: true }, { platform: "win32", cwd: "D:\\ws" }), cmd);
});

test("resolveAcpSpawn drops MSYSTEM and SHELL from the agent's environment on win32", { skip: process.platform !== "win32" }, async () => {
  const { spawnSync } = await import("node:child_process");
  const prev = { MSYSTEM: process.env.MSYSTEM, SHELL: process.env.SHELL };
  process.env.MSYSTEM = "MINGW64";
  process.env.SHELL = "C:/Program Files/Git/usr/bin/bash.exe";
  try {
    const { options } = resolveAcpSpawn();
    const script = "console.log(JSON.stringify([process.env.MSYSTEM ?? null, process.env.SHELL ?? null, process.env.PATH ? 'path' : null]))";
    const out = spawnSync(process.execPath, ["-e", script], { ...options, shell: false, encoding: "utf8" });
    assert.deepEqual(JSON.parse(out.stdout), [null, null, "path"]);
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
