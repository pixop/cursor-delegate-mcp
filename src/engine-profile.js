import process from "node:process";

/** @returns {"grok" | "cursor"} */
export function getEngine() {
  const v = process.env.DELEGATE_ENGINE?.trim().toLowerCase();
  if (v === "cursor" || v === "grok") return v;
  // Pixop tunnel and legacy installs invoke `node src/server.js` with no engine env.
  return "cursor";
}

export function isCursorEngine() {
  return getEngine() === "cursor";
}

export function isGrokEngine() {
  return getEngine() === "grok";
}

export const DEFAULT_MODEL = isCursorEngine() ? "composer-2.5" : "grok-4.7";

/** MCP server / ACP client identity for this process. */
export function bridgeMcpName() {
  return isCursorEngine() ? "cursor-delegate-mcp" : "grok-delegate-mcp";
}

export function bridgePluginName() {
  return bridgeMcpName();
}

export function agentInstallHint() {
  return isCursorEngine()
    ? "Install the Cursor CLI (cursor-agent on PATH)."
    : "Install Grok Build and run 'grok login'.";
}

/** GROK_DELEGATE_* with CURSOR_DELEGATE_* fallback for the same suffix. */
export function delegateEnvRaw(suffix) {
  const g = `GROK_DELEGATE_${suffix}`;
  const c = `CURSOR_DELEGATE_${suffix}`;
  return process.env[g] ?? process.env[c];
}

export function delegateEnvMs(suffix, fallback) {
  const raw = delegateEnvRaw(suffix);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Env vars doctor reports when set (canonical GROK_* names plus legacy CURSOR_*). */
export function delegateEnvReport(env = process.env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const name of ["ACP_AGENT_COMMAND", "ACP_AGENT_ARGS", "DELEGATE_ENGINE"]) {
    if (env[name] !== undefined) out[name] = env[name];
  }
  for (const suffix of ["TRANSCRIPT", "HANDSHAKE_MS", "HARD_CAP_MS"]) {
    const g = `GROK_DELEGATE_${suffix}`;
    const c = `CURSOR_DELEGATE_${suffix}`;
    if (env[g] !== undefined) out[g] = env[g];
    else if (env[c] !== undefined) out[c] = env[c];
  }
  return out;
}

/**
 * @param {string} version
 * @param {Array<{ src: string, mimeType: string, sizes: string[], theme: "light" | "dark" }>} icons
 */
export function mcpServerInfo(version, icons) {
  if (isCursorEngine()) {
    return {
      name: "cursor-delegate-mcp",
      title: "Cursor Delegate",
      description: "Delegate coding work to cursor-agent over ACP, with structured results and async polling for short-deadline hosts.",
      version,
      websiteUrl: "https://github.com/andreilungeanu/grok-delegate-mcp",
      icons,
    };
  }
  return {
    name: "grok-delegate-mcp",
    title: "Grok Delegate",
    description: "Bring the Grok Build CLI into your agent's council for second opinions, plans and edits.",
    version,
    websiteUrl: "https://github.com/andreilungeanu/grok-delegate-mcp",
    icons,
  };
}