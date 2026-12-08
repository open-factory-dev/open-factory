import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  SPI_VERSION,
  type EvalResult,
  type ProvisionVerifierRequest,
  type VerifierDriver,
  type VerifierHandle,
  type VerifyRequest,
} from "@open-factory/spec";

const execFileAsync = promisify(execFile);
const MAX_FEEDBACK_CHARS = 1200;

export interface HoldoutSuiteManifest {
  command: string[];
  setupCommand?: string[];
  copyTo?: string;
  includeFiles?: string[];
}

/**
 * Strips absolute holdout suite paths and trims verbose output so hidden holdout
 * test internals cannot leak back into a coding Worker's context across retries.
 */
export function sanitizeHoldoutFeedback(raw: string, holdoutPath: string): string {
  const escaped = holdoutPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const redacted = raw
    .replace(new RegExp(escaped, "g"), "<holdout-suite>")
    .replace(/\/[^\s:]+\/(holdout|secret|grading|open-factory-verifier)[^\s:]*/gi, "<redacted-path>")
    .trim();

  if (redacted.length <= MAX_FEEDBACK_CHARS) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_FEEDBACK_CHARS)}... [truncated]`;
}

function execHoldout(params: {
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(params.cmd, params.args, {
      cwd: params.cwd,
      env: params.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    const killChild = (): void => {
      if (!child.killed) child.kill("SIGTERM");
    };
    const onAbort = (): void => killChild();
    params.signal?.addEventListener("abort", onAbort, { once: true });

    let timer: NodeJS.Timeout | undefined;
    if (params.timeoutMs) {
      timer = setTimeout(killChild, params.timeoutMs);
    }

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

function parseNodeTestSummary(output: string): {
  total?: number;
  passed?: number;
  failed?: number;
} {
  const testsMatch = /[#ℹ]\s*tests\s+(\d+)/i.exec(output);
  const passMatch = /[#ℹ]\s*pass\s+(\d+)/i.exec(output);
  const failMatch = /[#ℹ]\s*fail\s+(\d+)/i.exec(output);
  if (!testsMatch) return {};
  return {
    total: Number(testsMatch[1]),
    passed: passMatch ? Number(passMatch[1]) : 0,
    failed: failMatch ? Number(failMatch[1]) : 0,
  };
}

/**
 * Reference out-of-band VerifierDriver.
 * Supports two modes:
 *  1. Git Patch + Holdout Suite Directory (`holdout.json` + unseen test files applied onto a fresh clone of `repo.bundle`).
 *  2. Direct holdout script or OCI container (`FACTORY_CANDIDATE_MAP`).
 */
export class TestcontainersVerifierDriver implements VerifierDriver {
  readonly handshake = {
    spiVersion: SPI_VERSION,
    name: "testcontainers",
    capabilities: [
      "verifier.out-of-band",
      "verifier.git-patch-holdout",
      "verifier.sanitized-feedback",
    ],
  };

  async provision(req: ProvisionVerifierRequest): Promise<VerifierHandle> {
    const id = `ver-${req.stepId}-${req.iteration}-${randomUUID().slice(0, 6)}`;
    const workDir = path.join(os.tmpdir(), "open-factory-verifier", id);
    await mkdir(workDir, { recursive: true });
    return {
      id,
      driver: "testcontainers",
      workDir,
    };
  }

  async verify(req: VerifyRequest): Promise<EvalResult> {
    const isOci = req.holdoutSuite.startsWith("oci://");
    const localHoldoutPath = req.holdoutSuite.startsWith("file://")
      ? req.holdoutSuite.slice("file://".length)
      : req.holdoutSuite;

    // Mode 1: Holdout suite directory with holdout.json + git repo.bundle + changes.patch
    if (!isOci && existsSync(localHoldoutPath)) {
      const info = await stat(localHoldoutPath);
      if (info.isDirectory()) {
        return this.verifyGitPatchHoldout(req, localHoldoutPath);
      }
    }

    // Mode 2: Holdout script or OCI container
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      FACTORY_CANDIDATE_MAP: JSON.stringify(req.artifactPaths),
      FACTORY_VERIFIER_WORKDIR: req.handle.workDir,
    };

    const res = isOci
      ? await execHoldout({
          cmd: "docker",
          args: [
            "run",
            "--rm",
            "--network",
            "none",
            "-e",
            `FACTORY_CANDIDATE_MAP=${JSON.stringify(req.artifactPaths)}`,
            req.holdoutSuite.slice("oci://".length),
          ],
          cwd: req.handle.workDir,
          env,
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        })
      : await execHoldout({
          cmd: process.execPath,
          args: [localHoldoutPath],
          cwd: req.handle.workDir,
          env,
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });

    const trimmed = res.stdout.trim();
    const lines = trimmed.split(/\r?\n/).filter(Boolean);
    const lastLine = lines[lines.length - 1];

    if (lastLine) {
      try {
        const parsed = JSON.parse(lastLine) as {
          passed?: boolean;
          passRate?: number;
          metrics?: Record<string, number>;
          feedback?: string;
        };
        if (typeof parsed.passed === "boolean") {
          const passRate =
            typeof parsed.passRate === "number" ? parsed.passRate : parsed.passed ? 1.0 : 0.0;
          const sanitizedFeedback = sanitizeHoldoutFeedback(
            parsed.feedback ??
              (parsed.passed ? "All holdout checks passed." : res.stderr || "Holdout checks failed."),
            req.holdoutSuite,
          );
          return {
            passed: parsed.passed,
            passRate,
            metrics: parsed.metrics ?? {},
            reportOutputs: [
              {
                name: "eval-report.json",
                content: Buffer.from(
                  JSON.stringify(
                    { passed: parsed.passed, passRate, metrics: parsed.metrics ?? {} },
                    null,
                    2,
                  ),
                  "utf8",
                ),
                mediaType: "application/json",
              },
            ],
            sanitizedFeedback,
          };
        }
      } catch {
        // fall back to exit code
      }
    }

    const passed = res.exitCode === 0;
    const rawFeedback = passed
      ? "Holdout suite exited 0."
      : res.stderr || res.stdout || `Holdout suite exited with code ${res.exitCode}`;

    return {
      passed,
      passRate: passed ? 1.0 : 0.0,
      metrics: { exitCode: res.exitCode },
      sanitizedFeedback: sanitizeHoldoutFeedback(rawFeedback, req.holdoutSuite),
    };
  }

  private async verifyGitPatchHoldout(
    req: VerifyRequest,
    holdoutDir: string,
  ): Promise<EvalResult> {
    const manifestPath = path.join(holdoutDir, "holdout.json");
    if (!existsSync(manifestPath)) {
      throw new Error(`Holdout directory "${holdoutDir}" is missing holdout.json`);
    }
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as HoldoutSuiteManifest;
    if (!manifest.command || manifest.command.length === 0) {
      throw new Error(`Holdout manifest "${manifestPath}" must specify a non-empty command array`);
    }

    const repoBundlePath = req.artifactPaths["repo.bundle"];
    const patchPath = req.artifactPaths["changes.patch"];
    if (!repoBundlePath) {
      throw new Error(`Git-patch verification requires "repo" (repo.bundle) in step inputs`);
    }

    const verifyRepoDir = path.join(req.handle.workDir, "repo");
    await execFileAsync("git", ["clone", repoBundlePath, verifyRepoDir]);

    if (patchPath) {
      const patchText = await readFile(patchPath, "utf8");
      if (patchText.trim().length > 0) {
        try {
          await execFileAsync("git", ["apply", "--whitespace=nowarn", patchPath], {
            cwd: verifyRepoDir,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            passed: false,
            passRate: 0,
            metrics: { patchApplied: 0 },
            sanitizedFeedback: sanitizeHoldoutFeedback(
              `Candidate changes.patch failed to apply cleanly: ${msg}`,
              holdoutDir,
            ),
          };
        }
      }
    }

    // Optional dependency setup command (e.g. ["npm", "ci", "--ignore-scripts"] or ["uv", "sync"])
    if (manifest.setupCommand && manifest.setupCommand.length > 0) {
      const [setupCmd, ...setupArgs] = manifest.setupCommand;
      const setupRes = await execHoldout({
        cmd: setupCmd!,
        args: setupArgs,
        cwd: verifyRepoDir,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: req.handle.workDir,
        },
        timeoutMs: req.timeoutMs,
        signal: req.signal,
      });
      if (setupRes.exitCode !== 0) {
        return {
          passed: false,
          passRate: 0,
          metrics: { setupExitCode: setupRes.exitCode },
          sanitizedFeedback: sanitizeHoldoutFeedback(
            `Verifier setupCommand failed (exit ${setupRes.exitCode}): ${setupRes.stderr || setupRes.stdout}`,
            holdoutDir,
          ),
        };
      }
    }

    // Copy unseen holdout tests into the isolated checkout (never exposed to coding Sandbox)
    const targetSubdir = path.join(verifyRepoDir, manifest.copyTo ?? ".holdout-tests");
    await mkdir(targetSubdir, { recursive: true });
    await cp(holdoutDir, targetSubdir, {
      recursive: true,
      filter: (src) => path.basename(src) !== "holdout.json",
    });

    const [cmd, ...args] = manifest.command;
    const res = await execHoldout({
      cmd: cmd!,
      args,
      cwd: verifyRepoDir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: req.handle.workDir,
      },
      timeoutMs: req.timeoutMs,
      signal: req.signal,
    });

    const combined = `${res.stdout}\n${res.stderr}`;
    const summary = parseNodeTestSummary(combined);
    const passed = res.exitCode === 0;
    const total = summary.total ?? 1;
    const passCount = summary.passed ?? (passed ? 1 : 0);
    const passRate = total > 0 ? passCount / total : passed ? 1.0 : 0.0;

    const metrics: Record<string, number> = {
      exitCode: res.exitCode,
      testsTotal: total,
      testsPassed: passCount,
      testsFailed: summary.failed ?? (passed ? 0 : 1),
    };

    const sanitizedFeedback = passed
      ? `All ${passCount}/${total} out-of-band holdout tests passed.`
      : sanitizeHoldoutFeedback(combined, holdoutDir);

    return {
      passed,
      passRate,
      metrics,
      reportOutputs: [
        {
          name: "eval-report.json",
          content: Buffer.from(JSON.stringify({ passed, passRate, metrics }, null, 2), "utf8"),
          mediaType: "application/json",
        },
      ],
      sanitizedFeedback,
    };
  }

  async teardown(handle: VerifierHandle): Promise<void> {
    await rm(handle.workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
