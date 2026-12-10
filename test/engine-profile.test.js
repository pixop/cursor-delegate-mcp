import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function runSnippet(code, { set = {}, unset = [] } = {}) {
  const env = { ...process.env, ...set };
  for (const key of unset) delete env[key];
  return execFileSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: root,
    env,
    encoding: "utf8",
  }).trim();
}

test("cursor engine defaults to cursor-agent acp even when grok is on PATH", () => {
  const out = runSnippet(`
    import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
    import { tmpdir } from "node:os";
    import path from "node:path";
    const { resolveAcpSpawn } = await import("./src/spawn.js");
    delete process.env.ACP_AGENT_COMMAND;
    delete process.env.ACP_AGENT_ARGS;
    const dir = mkdtempSync(path.join(tmpdir(), "grok-on-path-"));
    try {
      writeFileSync(path.join(dir, process.platform === "win32" ? "grok.cmd" : "grok"), "", { mode: 0o755 });
      const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") || "PATH";
      process.env[pathKey] = dir + path.delimiter + (process.env[pathKey] || "");
      console.log(JSON.stringify(resolveAcpSpawn()));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  `, { set: { DELEGATE_ENGINE: "cursor" }, unset: ["ACP_AGENT_COMMAND", "ACP_AGENT_ARGS"] });
  const spec = JSON.parse(out);
  assert.equal(spec.command, "cursor-agent");
  assert.deepEqual(spec.args, ["acp"]);
});

test("node src/server.js with no engine env defaults to cursor / composer-2.5", () => {
  const out = runSnippet(`
    const { getEngine, DEFAULT_MODEL, bridgeMcpName } = await import("./src/engine-profile.js");
    console.log(JSON.stringify({ engine: getEngine(), model: DEFAULT_MODEL, name: bridgeMcpName() }));
  `, { unset: ["DELEGATE_ENGINE"] });
  assert.deepEqual(JSON.parse(out), {
    engine: "cursor",
    model: "composer-2.5",
    name: "cursor-delegate-mcp",
  });
});

test("grok-delegate-mcp bin profile keeps grok-4.7 and grok MCP identity", () => {
  const out = runSnippet(`
    const { getEngine, DEFAULT_MODEL, bridgeMcpName } = await import("./src/engine-profile.js");
    console.log(JSON.stringify({ engine: getEngine(), model: DEFAULT_MODEL, name: bridgeMcpName() }));
  `, { set: { DELEGATE_ENGINE: "grok" } });
  assert.deepEqual(JSON.parse(out), {
    engine: "grok",
    model: "grok-4.7",
    name: "grok-delegate-mcp",
  });
});

test("src/server.js --version runs when DELEGATE_ENGINE is unset (cursor-default entry)", () => {
  const env = { ...process.env };
  delete env.DELEGATE_ENGINE;
  const version = execFileSync(
    process.execPath,
    [path.join(root, "src", "server.js"), "--version"],
    { cwd: root, env, encoding: "utf8" },
  ).trim();
  const pkg = execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    'import { readFileSync } from "node:fs"; console.log(JSON.parse(readFileSync("./package.json","utf8")).version);',
  ], { cwd: root, encoding: "utf8" }).trim();
  assert.equal(version, pkg);
});

test("CURSOR_DELEGATE_HANDSHAKE_MS is read when GROK_DELEGATE_HANDSHAKE_MS is unset", () => {
  const ms = runSnippet(`
    const { delegateEnvMs } = await import("./src/engine-profile.js");
    console.log(delegateEnvMs("HANDSHAKE_MS", 60000));
  `, {
    set: { DELEGATE_ENGINE: "cursor", CURSOR_DELEGATE_HANDSHAKE_MS: "120000" },
    unset: ["GROK_DELEGATE_HANDSHAKE_MS"],
  });
  assert.equal(ms, "120000");
});