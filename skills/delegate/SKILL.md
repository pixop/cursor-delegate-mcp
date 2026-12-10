---
name: delegate
description: >
  Ask Grok for its view or hand it coding work through the grok-delegate-mcp delegate
  tool. Use when the user says ask Grok or Composer what it thinks, get a second opinion
  from Grok, delegate or hand off to Grok or Composer, plan with Grok, resume a Grok
  session, or diagnose Grok delegation. Do not shell out to grok.
license: MIT
---

# Delegate to Grok

Call the grok-delegate-mcp `delegate` tool; never run `grok` from the shell.

## Write the brief

`spec` carries the whole task, inline:

- **Goal**: the outcome, precisely.
- **Scope**: the files and directories in play. Point at files to read or follow rather than
  pasting code; attach images and documents outside the repo with `contextFiles`.
- **Decisions**: what the user already settled, in their exact words.
- **Done when**: verifiable acceptance criteria, and the tests to run while it works. For `ask` and
  `plan`, the form and length of the answer.
- End by asking Grok to report any criterion it could not meet and any assumption it made.

- **Trivial** (one-liner, rename, typo): do it yourself — delegation overhead exceeds the task.
- **Medium** (multi-file feature or refactor): one `delegate` call when the host supports long MCP
  requests or MCP Tasks; otherwise `delegate_start` and poll with `delegate_poll`.
- **Large or risky** (architecture, wide rewrites): `mode: "plan"` first; implement after approval.
- Never delegate a task you cannot write acceptance criteria for.
- Purely advisory questions → `mode: "ask"`; plan with no file writes → `mode: "plan"`.

`workspace` is the smallest existing directory that holds the task's files.

## Ask and compare

`mode: "ask"` answers a question or gives a second opinion; `result` is the answer. To compare
models, send the same brief in parallel calls, one `model` per call or another plugin's
`delegate` tool, then set the answers side by side with your own view. Check the claims that
matter before relaying them.

## Hand off the work

- `agent` implements.
- `plan`: `result` is the plan. Present it, wait for approval, then resume the session in
  `agent` mode with `resumeSessionId` and a `spec` such as "implement the approved plan" plus
  any changes.
- `questions` in a result means the agent stopped to ask before doing the work: resume with
  the same `mode` and the answers in `spec`.

Parallel runs that write need separate directories; otherwise run them one after another.

On hosts that support long tool calls, call `delegate`. On hosts with short request deadlines
that do not speak MCP Tasks, call `delegate_start` with the same arguments, then
`delegate_poll(jobId)` until it completes; do not restart the job merely because one poll still
says `running`.

## After the run

1. Read `git status` and the git diff after every run, whatever the mode, and run the tests
   yourself when files changed. `filesReportedByEditTools` misses files written by shell commands.
2. `todoProgress` with `completed < total` means unfinished work, and `todos` lists it: resume
   rather than report done. Its absence means nothing.
3. `effectiveModel` names the model that ran when it is not the one asked for, or not
   `grok-4.7` when `model` was omitted. `effectiveEffort` is the level in
   force; report it rather than calling it the default.
4. If a criterion fails on a sound approach, resume the same session with the specific
   failure. For a wrong approach, or after two failed resumes, start a new session with a
   rewritten brief. After a resume, an absent
   `resumed` means that run had no prior context: send the full brief on the returned
   `sessionId`.
5. Report what changed and which criteria pass.

A failure arrives as `delegate failed [reason]: …`. Fix `invalid-spec`, `invalid-workspace`,
`unknown-model` and `invalid-effort` rather than retrying; every other reason, and any unfamiliar
field, is explained in [reference.md](reference.md).

## Other MCP tools

- **`delegate_start` / `delegate_poll`** — background delegation for hosts whose individual MCP
  calls time out before Grok finishes. Poll returns the same normal delegate JSON result on
  completion.
- **`doctor`** — setup diagnostics when the user asks or delegation fails (`agent.found`, version,
  client capabilities; `deep: true` for handshake).
- **`cancel`** — best-effort cancel by `sessionId` (or a running task's id). If the agent ignores
  it and keeps going, call again with `force: true` to kill the process after a grace period.