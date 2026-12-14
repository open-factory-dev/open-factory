import { execFile } from "node:child_process";
import { cp, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ArtifactRef } from "@open-factory/spec";
import type { ArtifactRouter } from "./cas.js";
import type { LocalArtifactRouter } from "./cas.js";

const execFileAsync = promisify(execFile);

/**
 * Detects remote Git repository URLs (`https://`, `http://`, `ssh://`, `git://`, `file://`,
 * or SCP-style `git@host:org/repo.git`).
 */
export function isRemoteGitUrl(repoRef: string): boolean {
  return (
    /^(https?|ssh|git|file):\/\//i.test(repoRef) ||
    /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:.+/.test(repoRef)
  );
}

async function isGitRepo(dirPath: string): Promise<boolean> {
  try {
    await stat(path.join(dirPath, ".git"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Snapshots a local Git repository, plain directory, or remote Git URL (`https://`, `git@...`, `file://`)
 * into an immutable, offline-clonable `git bundle` stored in Content-Addressed Storage (CAS).
 */
export async function snapshotRepoToCas(
  repoPath: string,
  cas: ArtifactRouter,
): Promise<ArtifactRef> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "open-factory-repo-snap-"));
  const bundlePath = path.join(tmpDir, "repo.bundle");

  try {
    if (isRemoteGitUrl(repoPath)) {
      const remoteDir = path.join(tmpDir, "remote");
      await execFileAsync(
        "git",
        ["clone", "--single-branch", "--no-tags", repoPath, remoteDir],
        {
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        },
      );
      await execFileAsync("git", ["bundle", "create", bundlePath, "HEAD"], {
        cwd: remoteDir,
      });
    } else {
      const absRepo = path.resolve(repoPath);
      try {
        await stat(absRepo);
      } catch {
        throw new Error(
          `Repository path not found: ${absRepo} (pass a local directory or a Git URL like https://github.com/org/repo)`,
        );
      }

      if (await isGitRepo(absRepo)) {
        await execFileAsync("git", ["bundle", "create", bundlePath, "HEAD"], {
          cwd: absRepo,
        });
      } else {
        // Plain directory (no .git): copy into temp dir, create a deterministic single-commit git repo, and bundle it
        const stagedDir = path.join(tmpDir, "staged");
        await cp(absRepo, stagedDir, {
          recursive: true,
          filter: (src) => !src.includes("node_modules") && !src.includes(".factory"),
        });
        const gitEnv = {
          ...process.env,
          GIT_AUTHOR_NAME: "open-factory-snapshot",
          GIT_AUTHOR_EMAIL: "snapshot@open-factory.local",
          GIT_COMMITTER_NAME: "open-factory-snapshot",
          GIT_COMMITTER_EMAIL: "snapshot@open-factory.local",
          GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
          GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
        };
        await execFileAsync("git", ["init", "-b", "main"], { cwd: stagedDir, env: gitEnv });
        await execFileAsync("git", ["add", "-A"], { cwd: stagedDir, env: gitEnv });
        await execFileAsync("git", ["commit", "-m", "open-factory base snapshot"], {
          cwd: stagedDir,
          env: gitEnv,
        });
        await execFileAsync("git", ["bundle", "create", bundlePath, "HEAD"], {
          cwd: stagedDir,
          env: gitEnv,
        });
      }
    }

    return await cas.putFile("repo.bundle", bundlePath, "application/vnd.git-bundle");
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
