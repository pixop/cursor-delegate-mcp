import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { makeError } from "./errors.js";

export function splitArgs(raw) {
  const args = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const m of String(raw || "").matchAll(re)) {
    args.push(m[1] ?? m[2] ?? m[3]);
  }
  return args;
}

// On Windows cursor-agent writes every hook command as PowerShell, but runs it in Git Bash when
// it finds MSYSTEM, or a SHELL naming Git Bash, in its environment. A host running in Git Bash
// (Claude Code on Windows) passes both down, bash rejects the PowerShell line, and the agent
// reports every hooked tool call as blocked. Dropped, the agent falls back to PowerShell, the
// shell it uses when started outside Git Bash.
const WIN32_DROPPED_ENV = new Set(["MSYSTEM", "SHELL"]);

function agentEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !WIN32_DROPPED_ENV.has(key.toUpperCase())));
}

// shell:true on win32 is what lets a .cmd/.ps1 launcher resolve at all, and it means the
// command and args are parsed by cmd.exe. Safe only because both come from the environment,
// which is already as trusted as this process: anything that can set them can run code here
// anyway. Routing host- or caller-supplied values into either variable would turn this into a
// command-injection path, so don't.
export function resolveAcpSpawn() {
  const command = process.env.ACP_AGENT_COMMAND || "cursor-agent";
  const args = process.env.ACP_AGENT_ARGS
    ? splitArgs(process.env.ACP_AGENT_ARGS)
    : ["acp"];
  const win32 = process.platform === "win32";
  return { command, args, options: { shell: win32, ...(win32 ? { env: agentEnv() } : {}) } };
}

function stripOuterQuotes(command) {
  return String(command || "").replace(/^["']|["']$/g, "");
}

function outerQuoted(command) {
  const s = String(command || "");
  return (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"));
}

function bareLauncherName(command) {
  const trimmed = stripOuterQuotes(command);
  if (!trimmed || /[\\/]/.test(trimmed) || /^[a-zA-Z]:/.test(trimmed)) return null;
  return trimmed;
}

function defaultWhere(name, cwd, env) {
  return spawnSync("where.exe", [name], {
    encoding: "utf8",
    shell: false,
    cwd,
    env,
    windowsHide: true,
  });
}

// cmd.exe quoting for shell:true spawn (validated in unit tests via injectable probes; not
// exercised on real Windows in CI).
function quoteForCmdIfNeeded(commandPath) {
  const inner = stripOuterQuotes(commandPath);
  if (!/\s/.test(inner)) return inner;
  return `"${inner.replace(/"/g, '""')}"`;
}

// With shell:true, cmd.exe resolves a bare launcher name against the spawn cwd before PATH.
// Workspace cwd is required for custom-agent discovery, so resolve PATH from the bridge cwd.
// Optional hooks (platform/cwd/where) exist for deterministic unit tests only.
export function commandForWorkspaceSpawn(command, options, hooks) {
  const platform = hooks?.platform ?? process.platform;
  if (platform !== "win32") return command;

  const shell = options?.shell === true;
  const bridgeCwd = hooks?.cwd ?? process.cwd();
  const env = options?.env ?? process.env;
  const runWhere = hooks?.where ?? defaultWhere;

  const name = bareLauncherName(command);
  if (name) {
    if (!shell) return command;
    const probe = runWhere(name, bridgeCwd, env);
    const line = probe.stdout?.trim().split(/\r?\n/).find(Boolean);
    if (probe.status !== 0 || !line) {
      throw makeError(
        "agent-not-found",
        `Agent launcher ${JSON.stringify(name)} not found on PATH (looked up from bridge cwd ${JSON.stringify(bridgeCwd)}). Install Cursor CLI and run 'cursor-agent login'.`
      );
    }
    return quoteForCmdIfNeeded(line);
  }

  const trimmed = stripOuterQuotes(command);
  if (!trimmed) return command;
  const win32Abs = path.win32.isAbsolute(trimmed);
  if (outerQuoted(command) && win32Abs) return command;
  const resolved = win32Abs ? trimmed : path.win32.resolve(bridgeCwd, trimmed);
  if (!shell) return resolved;
  return quoteForCmdIfNeeded(resolved);
}