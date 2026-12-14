import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  applyPatchAndPushInTempClone,
  buildGhPrCreateArgs,
  extractGithubRepoSlug,
} from "./index.js";

const execFileAsync = promisify(execFile);

test("buildGhPrCreateArgs builds a clean gh pr create invocation", () => {
  const args = buildGhPrCreateArgs({
    repo: "open-factory-dev/payments-service",
    base: "main",
    head: "factory/run_123",
    title: "[factory] Fix CVE-2026-1042",
    bodyFile: "/tmp/pr-body.md",
  });

  assert.deepEqual(args, [
    "pr",
    "create",
    "--repo",
    "open-factory-dev/payments-service",
    "--base",
    "main",
    "--head",
    "factory/run_123",
    "--title",
    "[factory] Fix CVE-2026-1042",
    "--body-file",
    "/tmp/pr-body.md",
  ]);
});

test("applyPatchAndPushInTempClone pushes branch to origin without touching dirty local working tree", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "open-factory-worktree-test-"));
  const bareOrigin = path.join(tmp, "origin.git");
  const localRepo = path.join(tmp, "work-repo");
  const patchFile = path.join(tmp, "changes.patch");
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };

  try {
    await execFileAsync("git", ["init", "--bare", bareOrigin], { env: gitEnv });
    await execFileAsync("git", ["clone", bareOrigin, localRepo], { env: gitEnv });
    await execFileAsync("git", ["checkout", "-b", "main"], { cwd: localRepo, env: gitEnv });
    await writeFile(path.join(localRepo, "app.txt"), "hello v1\n", "utf8");
    await execFileAsync("git", ["add", "app.txt"], { cwd: localRepo, env: gitEnv });
    await execFileAsync("git", ["commit", "-m", "initial"], { cwd: localRepo, env: gitEnv });
    await execFileAsync("git", ["push", "-u", "origin", "main"], { cwd: localRepo, env: gitEnv });

    // Create a dirty local branch + uncommitted edit in the user's repo
    await execFileAsync("git", ["checkout", "-b", "feature/wip"], { cwd: localRepo, env: gitEnv });
    await writeFile(path.join(localRepo, "wip-notes.txt"), "uncommitted local work\n", "utf8");

    // Prepare a valid unified diff patch against app.txt
    await writeFile(
      patchFile,
      `diff --git a/app.txt b/app.txt
--- a/app.txt
+++ b/app.txt
@@ -1 +1 @@
-hello v1
+hello v2 fixed
`,
      "utf8",
    );

    const res = await applyPatchAndPushInTempClone({
      localRepoPath: localRepo,
      patchPath: patchFile,
      branchName: "factory/run_safe_1",
      commitMessage: "[factory] Apply safe patch",
    });

    assert.equal(res.branchName, "factory/run_safe_1");

    // User's local repo must still be on feature/wip with uncommitted wip-notes.txt untouched!
    const { stdout: currentBranch } = await execFileAsync(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd: localRepo },
    );
    assert.equal(currentBranch.trim(), "feature/wip");
    assert.equal(await readFile(path.join(localRepo, "app.txt"), "utf8"), "hello v1\n");
    assert.equal(
      await readFile(path.join(localRepo, "wip-notes.txt"), "utf8"),
      "uncommitted local work\n",
    );

    // Origin must now have branch factory/run_safe_1 with the patched file!
    const { stdout: remoteContent } = await execFileAsync(
      "git",
      ["show", "refs/heads/factory/run_safe_1:app.txt"],
      { cwd: bareOrigin },
    );
    assert.equal(remoteContent, "hello v2 fixed\n");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("extractGithubRepoSlug parses HTTPS, SSH, and plain owner/repo refs", () => {
  assert.equal(
    extractGithubRepoSlug("https://github.com/open-factory-dev/open-factory"),
    "open-factory-dev/open-factory",
  );
  assert.equal(
    extractGithubRepoSlug("https://github.com/open-factory-dev/open-factory.git"),
    "open-factory-dev/open-factory",
  );
  assert.equal(
    extractGithubRepoSlug("git@github.com:open-factory-dev/open-factory.git"),
    "open-factory-dev/open-factory",
  );
  assert.equal(
    extractGithubRepoSlug("open-factory-dev/open-factory"),
    "open-factory-dev/open-factory",
  );
  assert.equal(extractGithubRepoSlug("/local/path/to/repo"), undefined);
});
