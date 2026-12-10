# Pixop ChatGPT development checkpoints (V1)

Private fork feature for **cursor-delegate-mcp** on the Pixop deep-learning host. Complements process-local `delegate_start` / `delegate_poll` with **durable checkpoints** outside any git worktree so ChatGPT turns can hand off around **12–15 minutes** without large copy/paste. The MCP server **cannot** end or start ChatGPT turns; orchestration must still return voluntarily.

## Storage

| Item | Location |
|------|----------|
| Root | `$XDG_STATE_HOME/pixop-cursor-delegate/checkpoints/` (default `~/.local/state/...`) |
| Per workspace | `<root>/<sha256(realpath(workspace))>/checkpoint.json` |
| Permissions | POSIX: directory `0700`, file `0600`; Windows: inherited filesystem ACLs (use a private user state directory) |
| Writes | atomic (temp file + rename) |

**Not stored:** full task `spec`, private thoughts, environment variables, raw `git diff`, or credentials. Checkpoints may still contain branch/head, short `git status`, and capped `git diff --stat`.

## Automatic snapshots (host)

On each `delegate_start` the server:

1. Creates a checkpoint with `jobId`, workspace, `startedAt`, `status: running`.
2. Sets `sessionId` when the ACP session is ready (includes a git snapshot).
3. Refreshes progress on disk (throttled, no git on every progress line).
4. Writes a full snapshot **at least every 15 minutes** while the job runs (progress + git).
5. Finalizes on **completed** or **failed** and clears the interval timer.

Disk/git errors are **non-fatal**; the Cursor agent is never stopped for checkpoint I/O.

After **MCP restart**, any checkpoint still marked `running` is rewritten to **`interrupted`** (`mcp-server-restart`). `delegate_poll` remains `not-found` for old job IDs; use `checkpoint_read` plus optional `resumeSessionId`.

## MCP tools

| Tool | Role |
|------|------|
| `checkpoint_read` | Load latest durable state; exposes `mcpJobLive` when the in-process job is still running. |
| `checkpoint_note` | ChatGPT saves `conciseSummary` + `nextSteps` (optional `jobId` guard). |
| `delegate_list` | In-memory jobs only; empty after restart. |

### ChatGPT playbook

1. Use **`delegate_start` + `delegate_poll`** only (stay under ~120s per MCP call).
2. Poll every **60–90s** while a job is running; do not start a second job while one is `running`.
3. Keep each orchestration slice **≤ ~15 minutes**; around **12–15m** call `checkpoint_note`, then **end the turn** with a short handoff in prose.
4. **New turn:** `checkpoint_read(workspace)` first → if `mcpJobLive`, `delegate_poll(jobId)`; if `interrupted`, try `delegate_start` with `resumeSessionId` only when resumption is safe, else a fresh spec. **Never blindly retry** side-effecting commands.
5. Review the real **git diff** after delegation; checkpoint git fields are hints only.

## Host / git operations

- Checkpoints live only under the deploying user's XDG state; back up or wipe that tree when decommissioning a host.
- No git-tracked checkpoint files; nothing to add to `.gitignore` in project repos.
- Deploy updated `cursor-delegate-mcp` from validated `main`, restart **`pixop-cursor-tunnel.service`** only after review (not part of routine dev).
- Re-register MCP tools in ChatGPT after deployment so `checkpoint_read` / `checkpoint_note` appear in tool discovery.

## Limits (V1)

| Field | Cap (chars) |
|-------|-------------|
| `progress` | 500 |
| `git.statusShort` | 2500 |
| `git.diffStat` | 4000 |
| handoff summary / next steps | 2500 each |

One checkpoint file per workspace hash (latest job overwrites); prevents unbounded snapshot growth.
