// Resolves the test file list here because no positional form of `node --test` works
// across the supported range: Node 20 cannot expand globs, Node 22 does not accept a
// directory, and neither cmd.exe nor PowerShell expands `test/*.test.js` for npm.
// Extra node flags (e.g. --experimental-test-coverage) pass straight through, and test
// files named after them (`npm test -- test/proc.test.js`) run in place of the full list.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import process from "node:process";

const args = process.argv.slice(2);
const named = args.some((arg) => arg.endsWith(".test.js"));
const testDir = fileURLToPath(new URL("../test/", import.meta.url));
const files = named
  ? []
  : readdirSync(testDir)
      .filter((name) => name.endsWith(".test.js"))
      .map((name) => testDir + name);

if (!named && files.length === 0) {
  console.error(`no *.test.js files found in ${testDir}`);
  process.exit(1);
}

// In-process tests assume the Grok plugin profile unless a case spawns its own subprocess.
const testEnv = { ...process.env };
if (!testEnv.DELEGATE_ENGINE) testEnv.DELEGATE_ENGINE = "grok";
// Never let tests (including subprocess smoke tests) touch live handoff state.
const testStateDir = mkdtempSync(join(tmpdir(), "pixop-test-state-"));
testEnv.XDG_STATE_HOME = testStateDir;
let exitCode = 1;
try {
  const { status, signal } = spawnSync(process.execPath, ["--test", ...args, ...files], { stdio: "inherit", env: testEnv });
  exitCode = signal ? 1 : status ?? 1;
} finally {
  rmSync(testStateDir, { recursive: true, force: true });
}
process.exit(exitCode);
