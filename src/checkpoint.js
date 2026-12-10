import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFile } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const SCHEMA_VERSION = 1;
export const CHECKPOINT_INTERVAL_MS = 15 * 60 * 1000;
export const PROGRESS_DISK_THROTTLE_MS = 90 * 1000;

export const LIMITS = {
  progress: 500,
  gitStatusShort: 2500,
  gitDiffStat: 4000,
  handoffSummary: 2500,
  handoffNextSteps: 2500,
};

const CHECKPOINT_BASENAME = "checkpoint.json";

/** @returns {string} */
export function defaultCheckpointRoot() {
  const base = process.env.XDG_STATE_HOME
    || path.join(process.env.HOME || "/tmp", ".local", "state");
  return path.join(base, "pixop-cursor-delegate", "checkpoints");
}

/**
 * Resolve caller workspace to a canonical directory path (no traversal via symlinks).
 * @param {string} workspace
 * @returns {string}
 */
export function resolveWorkspacePath(workspace) {
  if (typeof workspace !== "string" || workspace.trim() === "") {
    throw new Error("workspace must not be blank");
  }
  const stat = statSync(workspace);
  if (!stat.isDirectory()) throw new Error("workspace is not a directory");
  return realpathSync(workspace);
}

/** @param {string} workspaceRealpath */
export function workspaceKey(workspaceRealpath) {
  return createHash("sha256").update(workspaceRealpath).digest("hex");
}

/** @param {string} root @param {string} workspaceRealpath */
export function checkpointPathForWorkspace(root, workspaceRealpath) {
  const key = workspaceKey(workspaceRealpath);
  return path.join(root, key, CHECKPOINT_BASENAME);
}

/** @param {string} dir */
function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/**
 * @param {string} filePath
 * @param {object} record
 */
export function writeCheckpointAtomic(filePath, record) {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmp = path.join(dir, `.${CHECKPOINT_BASENAME}.${randomUUID()}.tmp`);
  const json = `${JSON.stringify(record)}\n`;
  writeFileSync(tmp, json, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, filePath);
  chmodSync(filePath, 0o600);
}

/** @param {string} filePath */
export function readCheckpointFile(filePath) {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

/** @param {string} s @param {number} max */
export function boundString(s, max) {
  if (s == null) return undefined;
  const t = String(s);
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

/**
 * @param {string} workspaceRealpath
 * @param {{ execFile?: typeof execFileAsync }} [deps]
 */
export async function collectGitSummary(workspaceRealpath, { execFile: run = execFileAsync } = {}) {
  const opts = { cwd: workspaceRealpath, maxBuffer: 512 * 1024 };
  try {
    const [branchRes, headRes, statusRes, diffRes] = await Promise.all([
      run("git", ["rev-parse", "--abbrev-ref", "HEAD"], opts),
      run("git", ["rev-parse", "HEAD"], opts),
      run("git", ["status", "--short"], opts),
      run("git", ["diff", "--stat"], opts),
    ]);
    return {
      branch: branchRes.stdout.trim(),
      head: headRes.stdout.trim(),
      statusShort: boundString(statusRes.stdout.trim(), LIMITS.gitStatusShort),
      diffStat: boundString(diffRes.stdout.trim(), LIMITS.gitDiffStat),
    };
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   root?: string,
 *   serverEpoch?: string,
 *   now?: () => number,
 *   setInterval?: typeof setInterval,
 *   clearInterval?: typeof clearInterval,
 *   collectGit?: typeof collectGitSummary,
 *   isJobLive?: (jobId: string) => boolean,
 * }} [opts]
 */
export function createCheckpointStore(opts = {}) {
  const root = opts.root ?? defaultCheckpointRoot();
  const serverEpoch = opts.serverEpoch ?? randomUUID();
  const now = opts.now ?? (() => Date.now());
  const setIntervalFn = opts.setInterval ?? setInterval;
  const clearIntervalFn = opts.clearInterval ?? clearInterval;
  const collectGit = opts.collectGit ?? collectGitSummary;
  /** @type {(jobId: string) => boolean} */
  const isJobLive = opts.isJobLive ?? (() => false);

  /** @type {Map<string, {
   *   jobId: string,
   *   workspaceRealpath: string,
   *   startedAt: string,
   *   sessionId?: string,
   *   progress?: string,
   *   mode: string,
   *   model: string,
   *   resumeSessionId?: string,
   *   timer?: ReturnType<typeof setInterval>,
   *   lastProgressDiskAt: number,
   *   settled: boolean,
   *   finalStatus?: string,
   *   handoff?: { conciseSummary?: string, nextSteps?: string, notedAt?: string, jobId?: string },
   * }>} */
  const active = new Map();

  const fileFor = (workspaceRealpath) => checkpointPathForWorkspace(root, workspaceRealpath);

  const baseRecord = (job) => ({
    schemaVersion: SCHEMA_VERSION,
    serverEpoch,
    workspace: job.workspaceRealpath,
    jobId: job.jobId,
    startedAt: job.startedAt,
    updatedAt: new Date(now()).toISOString(),
    jobStatus: job.settled ? job.finalStatus : "running",
    sessionId: job.sessionId,
    progress: boundString(job.progress, LIMITS.progress),
    delegate: {
      mode: job.mode,
      model: job.model,
      resumeSessionId: job.resumeSessionId,
    },
    handoff: job.handoff,
  });

  const persist = async (job, { includeGit }) => {
    if (job.settled) return;
    const filePath = fileFor(job.workspaceRealpath);
    let existingHandoff = job.handoff;
    try {
      const prev = readCheckpointFile(filePath);
      if (prev?.handoff && !existingHandoff) existingHandoff = prev.handoff;
    } catch {}
    job.handoff = existingHandoff;

    /** @type {Record<string, any>} */
    const record = {
      ...baseRecord(job),
      jobStatus: job.settled ? job.finalStatus : "running",
    };
    if (includeGit) {
      try {
        record.git = await collectGit(job.workspaceRealpath);
      } catch {}
    } else if (existsSync(filePath)) {
      try {
        const prev = readCheckpointFile(filePath);
        if (prev?.git) record.git = prev.git;
      } catch {}
    }
    try {
      writeCheckpointAtomic(filePath, record);
      job.lastProgressDiskAt = now();
    } catch {
      // disk errors are non-fatal
    }
  };

  const clearTimer = (job) => {
    if (job.timer != null) {
      clearIntervalFn(job.timer);
      job.timer = undefined;
    }
  };

  const settle = async (jobId, finalStatus, extra = {}) => {
    const job = active.get(jobId);
    if (!job || job.settled) return;
    job.settled = true;
    job.finalStatus = finalStatus;
    clearTimer(job);
    if (extra.sessionId) job.sessionId = extra.sessionId;
    if (extra.progress) job.progress = extra.progress;
    const filePath = fileFor(job.workspaceRealpath);
    /** @type {Record<string, any>} */
    const record = {
      ...baseRecord(job),
      jobStatus: finalStatus,
      ...extra.result ? { resultSummary: extra.result } : {},
    };
    try {
      record.git = await collectGit(job.workspaceRealpath);
    } catch {}
    try {
      writeCheckpointAtomic(filePath, record);
    } catch {}
    active.delete(jobId);
  };

  const markInterruptedOnStartup = () => {
    try {
      ensurePrivateDir(root);
      for (const name of readdirSync(root)) {
        const filePath = path.join(root, name, CHECKPOINT_BASENAME);
        if (!existsSync(filePath)) continue;
        let record;
        try {
          record = readCheckpointFile(filePath);
        } catch {
          continue;
        }
        if (record?.jobStatus !== "running") continue;
        record.jobStatus = "interrupted";
        record.interruptedAt = new Date(now()).toISOString();
        record.interruptReason = "mcp-server-restart";
        try {
          writeCheckpointAtomic(filePath, record);
        } catch {}
      }
    } catch {}
  };

  markInterruptedOnStartup();

  return {
    root,
    serverEpoch,
    markInterruptedOnStartup,
    onJobStart({ jobId, workspace, mode, model, resumeSessionId }) {
      const workspaceRealpath = resolveWorkspacePath(workspace);
      const startedAt = new Date(now()).toISOString();
      const job = {
        jobId,
        workspaceRealpath,
        startedAt,
        mode: mode || "agent",
        model,
        resumeSessionId,
        lastProgressDiskAt: 0,
        settled: false,
      };
      active.set(jobId, job);
      void persist(job, { includeGit: false });
      job.timer = setIntervalFn(() => {
        void persist(job, { includeGit: true });
      }, CHECKPOINT_INTERVAL_MS);
      // A checkpoint timer must not keep a finished CLI/test process alive.
      job.timer?.unref?.();
    },
    onSessionReady(jobId, sessionId) {
      const job = active.get(jobId);
      if (!job || job.settled) return;
      job.sessionId = sessionId;
      void persist(job, { includeGit: true });
    },
    onJobProgress(jobId, message) {
      const job = active.get(jobId);
      if (!job || job.settled) return;
      job.progress = message;
      if (now() - job.lastProgressDiskAt >= PROGRESS_DISK_THROTTLE_MS) {
        void persist(job, { includeGit: false });
      }
    },
    onJobCompleted(jobId, { sessionId, result }) {
      return settle(jobId, "completed", {
        sessionId,
        progress: "completed",
        result: result ? {
          stopReason: result.stopReason,
          filesReportedByEditTools: result.filesReportedByEditTools,
        } : undefined,
      });
    },
    onJobFailed(jobId, { sessionId, error }) {
      return settle(jobId, "failed", {
        sessionId,
        progress: boundString(error, LIMITS.progress),
      });
    },
    readForWorkspace(workspace) {
      const workspaceRealpath = resolveWorkspacePath(workspace);
      const filePath = fileFor(workspaceRealpath);
      const record = readCheckpointFile(filePath);
      if (!record) {
        return {
          status: "not-found",
          workspace: workspaceRealpath,
        };
      }
      let jobStatus = record.jobStatus;
      let live = false;
      if (jobStatus === "running") {
        live = isJobLive(record.jobId);
        if (!live) {
          if (record.serverEpoch !== serverEpoch) {
            jobStatus = "interrupted";
          } else if (!active.has(record.jobId)) {
            jobStatus = "interrupted";
          }
        }
      }
      return {
        status: "ok",
        workspace: workspaceRealpath,
        checkpoint: { ...record, jobStatus },
        mcpJobLive: live,
        delegatePollHint: live
          ? "delegate_poll with jobId while status is running"
          : jobStatus === "interrupted"
            ? "job was not live after restart; use resumeSessionId only if Cursor session still exists, else fresh delegate_start"
            : undefined,
      };
    },
    writeHandoff(workspace, { conciseSummary, nextSteps, jobId }) {
      const workspaceRealpath = resolveWorkspacePath(workspace);
      const filePath = fileFor(workspaceRealpath);
      let record = readCheckpointFile(filePath);
      if (!record) {
        record = {
          schemaVersion: SCHEMA_VERSION,
          serverEpoch,
          workspace: workspaceRealpath,
          updatedAt: new Date(now()).toISOString(),
          jobStatus: "idle",
        };
      }
      if (jobId && record.jobId && record.jobId !== jobId) {
        return { status: "job-mismatch", expectedJobId: record.jobId };
      }
      record.handoff = {
        conciseSummary: boundString(conciseSummary, LIMITS.handoffSummary),
        nextSteps: boundString(nextSteps, LIMITS.handoffNextSteps),
        notedAt: new Date(now()).toISOString(),
        jobId: jobId || record.jobId,
      };
      record.updatedAt = record.handoff.notedAt;
      try {
        writeCheckpointAtomic(filePath, record);
      } catch {
        return { status: "write-failed" };
      }
      const job = jobId ? active.get(jobId) : undefined;
      if (job) job.handoff = record.handoff;
      return { status: "ok", workspace: workspaceRealpath, handoff: record.handoff };
    },
    /** @param {Map<string, { jobId: string, status: string, sessionId?: string, progress?: string }>} asyncJobs */
    listDelegateJobs(asyncJobs) {
      const jobs = [...asyncJobs.values()].map((job) => ({
        jobId: job.jobId,
        status: job.status,
        sessionId: job.sessionId,
        progress: job.progress,
      }));
      return {
        status: "ok",
        jobs,
        note: "Process-local only; after MCP restart this list is empty — use checkpoint_read(workspace) for durable state.",
      };
    },
    _active: active,
  };
}
