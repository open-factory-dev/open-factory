import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { promisify } from "node:util";
import {
  SPI_VERSION,
  type EvalResult,
  type ProvisionVerifierRequest,
  type VerificationModel,
  type VerifierDriver,
  type VerifierHandle,
  type VerifyRequest,
} from "@open-factory/spec";

const execFileAsync = promisify(execFile);
const MAX_FEEDBACK_CHARS = 800;

export type HoldoutFeedbackMode = "none" | "count" | "names";

export interface BlackboxScenario {
  name: string;
  /** Arguments passed to the exported function for `runner: "node-esm"`. */
  args?: unknown[];
  /** Raw stdin payload for `runner: "command"`. */
  stdin?: string;
  /** Expected JSON return value (checked strictly by Control Plane Grader outside candidate process/container). */
  expect?: unknown;
  /** Expected error class name (e.g. `"RangeError"`) when candidate throws. */
  expectThrows?: string;
  /** Expected trimmed stdout string for `runner: "command"`. */
  expectStdout?: string;
  /** Expected process exit code for `runner: "command"` (defaults to 0). */
  expectExitCode?: number;
}

export interface HoldoutSuiteManifest {
  /**
   * Grading mode:
   * - `"blackbox-scenarios"` (recommended): Control Plane Grader never imports candidate code,
   *   never copies holdout files into the candidate container, and never mounts a writable results dir.
   *   Each scenario runs in a fresh isolated container/process over a narrow stdin/stdout JSON boundary.
   * - `"whitebox-command"`: Legacy in-process test runner (`command: [...]`).
   */
  mode?: "blackbox-scenarios" | "whitebox-command";
  /** Runner for `mode: "blackbox-scenarios"` (`"node-esm"` or `"command"`). */
  runner?: "node-esm" | "command";
  /** Relative path to candidate ESM module (for `runner: "node-esm"`). */
  module?: string;
  /** Exported function name to invoke (for `runner: "node-esm"`). */
  export?: string;
  /** Hidden black-box scenarios evaluated strictly in the Control Plane Grader. */
  scenarios?: BlackboxScenario[];
  command?: string[];
  setupCommand?: string[];
  /** Allow network access ONLY during `setupCommand` (e.g., to install packages). Defaults to `false` (`--network none`). */
  allowSetupNetwork?: boolean;
  copyTo?: string;
  includeFiles?: string[];
  /**
   * Required exact number of holdout tests that must execute and pass.
   * Defeats exit-code spoofing (e.g. candidate calling `process.exit(0)` on import).
   */
  expectedTests?: number;
  /**
   * Controls what failure information is returned to the coding agent across retries.
   * Defaults to `"count"` (never leaks hidden test assertion values or paths).
   */
  feedbackMode?: HoldoutFeedbackMode;
  /** Optional Docker image for isolated container grading (default: `node:22-alpine` for node commands). */
  sandboxImage?: string;
}

export interface ParsedTestResults {
  total: number;
  passed: number;
  failed: number;
  failedNames: string[];
  source: "junit" | "node-summary" | "pytest" | "go-test" | "cargo" | "none";
}

/**
 * Parses JUnit XML emitted by `node --test --test-reporter=junit`, pytest `--junitxml`, etc.
 */
export function parseJunitXml(xml: string): ParsedTestResults {
  if (!xml || !xml.includes("<testcase")) {
    return { total: 0, passed: 0, failed: 0, failedNames: [], source: "none" };
  }

  let total = 0;
  let failed = 0;
  const failedNames: string[] = [];

  // Match self-closing <testcase .../> or paired <testcase ...>...</testcase>
  const testcaseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  let m: RegExpExecArray | null;
  while ((m = testcaseRe.exec(xml)) !== null) {
    const attrs = m[1] ?? "";
    const body = m[2] ?? "";
    const nameMatch = /\bname="([^"]*)"/.exec(attrs);
    const name = nameMatch?.[1] ?? `test-${total + 1}`;
    const isSkipped = /<skipped\b/.test(body);
    if (isSkipped) continue;
    total += 1;
    if (/<failure\b|<error\b/.test(body)) {
      failed += 1;
      failedNames.push(name);
    }
  }

  return {
    total,
    passed: Math.max(0, total - failed),
    failed,
    failedNames,
    source: total > 0 ? "junit" : "none",
  };
}

/**
 * Fallback parser for non-JUnit runners (pytest / go test / cargo test).
 * Defaults to `total: 0` (fail-closed) when no structured test counts are found.
 */
export function parseRunnerOutput(output: string): ParsedTestResults {
  // pytest summary: "2 failed, 3 passed in 0.12s" or "4 passed in 0.10s"
  const pytestPassed = /(\d+)\s+passed\b/i.exec(output);
  const pytestFailed = /(\d+)\s+failed\b/i.exec(output);
  const pytestErrors = /(\d+)\s+error(?:s)?\b/i.exec(output);
  if (pytestPassed || pytestFailed) {
    const p = pytestPassed ? Number(pytestPassed[1]) : 0;
    const f = (pytestFailed ? Number(pytestFailed[1]) : 0) + (pytestErrors ? Number(pytestErrors[1]) : 0);
    const failedNames: string[] = [];
    for (const line of output.split(/\r?\n/)) {
      const fm = /^FAILED\s+\S+::([^\s]+)/.exec(line.trim());
      if (fm?.[1]) failedNames.push(fm[1]);
    }
    return { total: p + f, passed: p, failed: f, failedNames, source: "pytest" };
  }

  // cargo test summary: "test result: ok. 4 passed; 0 failed;"
  const cargoMatch = /test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;/i.exec(output);
  if (cargoMatch) {
    const p = Number(cargoMatch[1]);
    const f = Number(cargoMatch[2]);
    return { total: p + f, passed: p, failed: f, failedNames: [], source: "cargo" };
  }

  // go test verbose: "--- PASS: TestFoo" / "--- FAIL: TestBar"
  const goPass = [...output.matchAll(/^---\s+PASS:\s+(\S+)/gm)].length;
  const goFails = [...output.matchAll(/^---\s+FAIL:\s+(\S+)/gm)].map((x) => x[1]!);
  if (goPass + goFails.length > 0) {
    return {
      total: goPass + goFails.length,
      passed: goPass,
      failed: goFails.length,
      failedNames: goFails,
      source: "go-test",
    };
  }

  return { total: 0, passed: 0, failed: 0, failedNames: [], source: "none" };
}

/**
 * Formats zero-leak feedback for retries strictly according to `feedbackMode`.
 * NEVER returns raw assertion values (`expected:`, `actual:`), stack traces, or paths.
 */
export function formatHoldoutFeedback(params: {
  mode: HoldoutFeedbackMode;
  passed: boolean;
  results: ParsedTestResults;
  expectedTests?: number;
  shortCircuited?: boolean;
}): string {
  const { mode, passed, results, expectedTests, shortCircuited } = params;
  const totalDisplay = expectedTests ?? results.total;

  if (passed) {
    return `All ${results.passed}/${totalDisplay} out-of-band holdout checks passed.`;
  }

  if (mode === "none") {
    return "Hidden holdout verification failed.";
  }

  if (shortCircuited || results.total === 0) {
    return expectedTests
      ? `Hidden holdout verification failed: expected ${expectedTests} checks to execute, but ${results.total} completed.`
      : "Hidden holdout verification failed: test runner did not produce valid structured test results.";
  }

  if (expectedTests !== undefined && results.total !== expectedTests) {
    return `Hidden holdout verification failed: ${results.passed}/${expectedTests} checks passed (${results.total} executed, expected ${expectedTests}).`;
  }

  const base = `${results.failed} of ${totalDisplay} hidden holdout check(s) failed.`;
  if (mode === "names" && results.failedNames.length > 0) {
    const cleanNames = results.failedNames
      .slice(0, 12)
      .map((n) => n.replace(/[\r\n]+/g, " ").slice(0, 80));
    return `${base} Failing check(s): ${cleanNames.join(", ")}`;
  }

  return base;
}

/**
 * Strips absolute holdout suite paths, assertion expected/actual values, and verbose output
 * for legacy script verifiers.
 */
export function sanitizeHoldoutFeedback(raw: string, holdoutPath: string): string {
  const escaped = holdoutPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const redacted = raw
    .replace(new RegExp(escaped, "g"), "<holdout-suite>")
    .replace(/\/[^\s:]+\/(holdout|secret|grading|open-factory-verifier)[^\s:]*/gi, "<redacted-path>")
    .replace(/^\s*(expected|actual)\s*:.*$/gim, "  $1: <redacted>")
    .trim();

  if (redacted.length <= MAX_FEEDBACK_CHARS) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_FEEDBACK_CHARS)}... [truncated]`;
}

/**
 * Builds hardened Docker `run` args for grading untrusted candidate code out-of-band:
 * - `--network none` (zero egress)
 * - `--cap-drop ALL` + `--security-opt no-new-privileges`
 * - `--read-only` rootfs + small `/tmp` tmpfs
 * - Explicit non-root `--user 10001:10001` (never uid 0)
 * - Candidate workspace mounted read-only (`/workspace:ro`)
 * - ZERO writable host mounts (no `/results` mount that candidate code could discover via `/proc` and forge!)
 */
export function buildVerifierDockerArgs(params: {
  containerName: string;
  image: string;
  repoDir: string;
  command: string[];
  stdin?: boolean;
  user?: string;
}): string[] {
  return [
    "run",
    "--rm",
    ...(params.stdin ? ["-i"] : []),
    "--name",
    params.containerName,
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,size=64m",
    "--user",
    params.user ?? "10001:10001",
    "-v",
    `${params.repoDir}:/workspace:ro`,
    "-w",
    "/workspace",
    "-e",
    "HOME=/tmp",
    params.image,
    ...params.command,
  ];
}

/**
 * Builds hardened Docker `run` args for `setupCommand` (dependency installation before grading):
 * - Runs as non-root `--user 10001:10001`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--read-only` rootfs
 * - Defaults to `--network none` unless `allowNetwork: true` is explicitly set in `holdout.json`
 * - Mounts candidate repo checkout at `/workspace:rw` ONLY during setup; grading then remounts `/workspace:ro`
 */
export function buildVerifierSetupDockerArgs(params: {
  containerName: string;
  image: string;
  repoDir: string;
  command: string[];
  allowNetwork?: boolean;
  user?: string;
}): string[] {
  return [
    "run",
    "--rm",
    "--name",
    params.containerName,
    ...(params.allowNetwork ? [] : ["--network", "none"]),
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,size=256m",
    "--user",
    params.user ?? "10001:10001",
    "-v",
    `${params.repoDir}:/workspace:rw`,
    "-w",
    "/workspace",
    "-e",
    "HOME=/tmp",
    params.image,
    ...params.command,
  ];
}

function execHoldout(params: {
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdinText?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(params.cmd, params.args, {
      cwd: params.cwd,
      env: params.env,
      stdio: [params.stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });

    if (params.stdinText !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(params.stdinText, "utf8");
    }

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

    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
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

function defaultSandboxImageForCommand(cmd: string): string | undefined {
  if (cmd === "node" || cmd === "npm" || cmd === "npx") return "node:22-alpine";
  if (cmd === "pytest" || cmd === "python" || cmd === "python3") return "python:3.12-slim";
  if (cmd === "go") return "golang:1.23-alpine";
  if (cmd === "cargo") return "rust:1.83-slim";
  return undefined;
}

export interface VerifierDriverOptions {
  /** Require hardened Docker container grading; fail closed unless `allowHostExecution` is true. */
  requireDocker?: boolean;
  /** Default Docker image used when `holdout.json` omits `sandboxImage`. */
  defaultDockerImage?: string;
}

/**
 * Out-of-band Holdout VerifierDriver (registered under `holdout` and legacy alias `testcontainers`).
 *
 * Security guarantees (P0 hardened):
 *  1. Grades untrusted candidate code inside a hardened Docker container (`--network=none`,
 *     `--read-only`, `--cap-drop=ALL`, `--user 10001:10001`) unless `allowHostExecution` is
 *     explicitly opted in for untrusted local dev.
 *  2. Evaluates pass/fail strictly from structured test results (JUnit XML on a nonce path for
 *     `node --test`, or runner summaries with `total > 0` and exact `expectedTests` check) —
 *     never passes on exit code 0 alone.
 *  3. Enforces `feedbackMode` (`count` by default, `names`, or `none`) so hidden holdout assertion
 *     values never leak back to the coding agent.
 */
export class TestcontainersVerifierDriver implements VerifierDriver {
  readonly handshake = {
    spiVersion: SPI_VERSION,
    name: "testcontainers",
    capabilities: [
      "verifier.out-of-band",
      "verifier.git-patch-holdout",
      "verifier.docker-isolated",
      "verifier.structured-results",
      "verifier.sanitized-feedback",
    ],
  };

  private readonly requireDocker: boolean;
  private readonly defaultDockerImage?: string;

  constructor(opts: VerifierDriverOptions = {}) {
    // Safe-by-default library behavior (N5): require isolated Docker container grading unless explicitly opted out
    this.requireDocker = opts.requireDocker ?? true;
    this.defaultDockerImage = opts.defaultDockerImage;
  }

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

    // Mode 2: Direct holdout script or OCI container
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
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--read-only",
            "--user",
            "10001:10001",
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
              (parsed.passed ? "All holdout checks passed." : "Hidden holdout checks failed."),
            req.holdoutSuite,
          );
          return {
            passed: parsed.passed,
            passRate,
            metrics: parsed.metrics ?? {},
            isolated: isOci,
            reportOutputs: [
              {
                name: "eval-report.json",
                content: Buffer.from(
                  JSON.stringify(
                    { passed: parsed.passed, passRate, isolated: isOci, metrics: parsed.metrics ?? {} },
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
        // fail closed below if structured JSON wasn't returned
      }
    }

    // Fail closed: Mode 2 scripts must emit structured JSON `{ passed: boolean, ... }`
    return {
      passed: false,
      passRate: 0,
      metrics: { exitCode: res.exitCode, structuredResult: 0 },
      isolated: isOci,
      sanitizedFeedback: "Holdout verifier did not emit a structured evaluation result.",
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
    const isBlackbox =
      manifest.mode === "blackbox-scenarios" ||
      (Array.isArray(manifest.scenarios) && manifest.scenarios.length > 0);
    if (!isBlackbox && (!manifest.command || manifest.command.length === 0)) {
      throw new Error(
        `Holdout manifest "${manifestPath}" must specify either scenarios (blackbox-scenarios) or a non-empty command array`,
      );
    }

    const feedbackMode: HoldoutFeedbackMode = manifest.feedbackMode ?? "count";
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
        } catch {
          return {
            passed: false,
            passRate: 0,
            isolated: false,
            verificationModel: isBlackbox ? "blackbox-local" : "whitebox-local",
            metrics: { patchApplied: 0, testsTotal: 0, testsPassed: 0, testsFailed: 0 },
            sanitizedFeedback: "Candidate changes.patch failed to apply cleanly onto base repository.",
          };
        }
      }
    }

    // Optional dependency setup command (runs inside hardened Docker container whenever Docker grading is active — never on host unless allowHostExecution!)
    if (manifest.setupCommand && manifest.setupCommand.length > 0) {
      const [setupCmd, ...setupArgs] = manifest.setupCommand;
      const setupUseDocker =
        !req.allowHostExecution &&
        (this.requireDocker || Boolean(req.sandboxImage) || Boolean(manifest.sandboxImage));
      const setupDockerImage =
        req.sandboxImage ??
        manifest.sandboxImage ??
        this.defaultDockerImage ??
        defaultSandboxImageForCommand(setupCmd!) ??
        defaultSandboxImageForCommand(manifest.command?.[0] ?? "node");

      let setupRes: { exitCode: number; stdout: string; stderr: string };
      if (setupUseDocker) {
        if (!setupDockerImage) {
          throw new Error(
            `Docker holdout setupCommand requires sandboxImage in holdout.json (or pass --unsafe-local for untrusted local dev)`,
          );
        }
        if (typeof process.getuid === "function" && process.getuid() === 0) {
          await chmod(verifyRepoDir, 0o777).catch(() => undefined);
        }
        const setupDockerArgs = buildVerifierSetupDockerArgs({
          containerName: `of-setup-${req.handle.id.replace(/[^a-zA-Z0-9_.-]/g, "-")}`,
          image: setupDockerImage,
          repoDir: verifyRepoDir,
          command: [setupCmd!, ...setupArgs],
          allowNetwork: manifest.allowSetupNetwork === true,
        });
        setupRes = await execHoldout({
          cmd: "docker",
          args: setupDockerArgs,
          cwd: req.handle.workDir,
          env: { PATH: process.env.PATH ?? "" },
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });
      } else {
        setupRes = await execHoldout({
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
      }

      if (setupRes.exitCode !== 0) {
        return {
          passed: false,
          passRate: 0,
          isolated: setupUseDocker,
          verificationModel: isBlackbox
            ? setupUseDocker
              ? "blackbox-isolated"
              : "blackbox-local"
            : setupUseDocker
              ? "whitebox-isolated"
              : "whitebox-local",
          metrics: { setupExitCode: setupRes.exitCode, testsTotal: 0, testsPassed: 0, testsFailed: 0 },
          sanitizedFeedback: `Verifier setupCommand failed with exit code ${setupRes.exitCode}.`,
        };
      }
    }

    // ── Mode 1A: Black-Box Scenario Grading (closes N1 & N2) ─────────────────────
    // Control Plane Grader NEVER imports candidate code, NEVER copies holdout files
    // into the candidate container, and mounts ZERO writable host directories.
    if (isBlackbox) {
      return this.verifyBlackboxScenarios(req, manifest, verifyRepoDir, feedbackMode);
    }

    // ── Mode 1B: Legacy White-Box Command Runner ─────────────────────────────────
    // Copy unseen holdout tests into the isolated checkout (never exposed to coding Sandbox)
    const targetSubdir = path.join(verifyRepoDir, manifest.copyTo ?? ".holdout-tests");
    await mkdir(targetSubdir, { recursive: true });
    await cp(holdoutDir, targetSubdir, {
      recursive: true,
      filter: (src) => path.basename(src) !== "holdout.json",
    });

    const [baseCmd, ...baseArgs] = manifest.command!;
    const useDocker =
      !req.allowHostExecution &&
      (this.requireDocker || Boolean(req.sandboxImage) || Boolean(manifest.sandboxImage));
    const dockerImage =
      req.sandboxImage ??
      manifest.sandboxImage ??
      this.defaultDockerImage ??
      defaultSandboxImageForCommand(baseCmd!);

    if (useDocker && !dockerImage) {
      throw new Error(
        `Docker holdout verification requires sandboxImage in holdout.json (or pass --unsafe-local for untrusted local dev)`,
      );
    }

    // Stream JUnit XML directly to stdout (NO /results mount and NO report path in /proc/self/cmdline!)
    const isNodeBinary = /^node(\.exe)?$/i.test(path.basename(baseCmd!));
    const isNodeTest =
      isNodeBinary &&
      baseArgs.includes("--test") &&
      !baseArgs.some((a) => a.startsWith("--test-reporter"));

    const effectiveCommand = isNodeTest
      ? [baseCmd!, "--test-reporter=junit", ...baseArgs]
      : [baseCmd!, ...baseArgs];

    let res: { exitCode: number; stdout: string; stderr: string };
    if (useDocker && dockerImage) {
      const dockerArgs = buildVerifierDockerArgs({
        containerName: `of-ver-${req.handle.id.replace(/[^a-zA-Z0-9_.-]/g, "-")}`,
        image: dockerImage,
        repoDir: verifyRepoDir,
        command: effectiveCommand,
      });
      res = await execHoldout({
        cmd: "docker",
        args: dockerArgs,
        cwd: req.handle.workDir,
        env: { PATH: process.env.PATH ?? "" },
        timeoutMs: req.timeoutMs,
        signal: req.signal,
      });
    } else {
      res = await execHoldout({
        cmd: effectiveCommand[0]!,
        args: effectiveCommand.slice(1),
        cwd: verifyRepoDir,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: req.handle.workDir,
        },
        timeoutMs: req.timeoutMs,
        signal: req.signal,
      });
    }

    // Parse structured results strictly in Control Plane (fail closed if 0 tests executed)
    const results: ParsedTestResults = isNodeTest
      ? parseJunitXml(res.stdout)
      : parseRunnerOutput(`${res.stdout}\n${res.stderr}`);

    const expectedTests = manifest.expectedTests;
    const countMatches =
      results.total > 0 &&
      (expectedTests === undefined || results.total === expectedTests);
    const passed =
      res.exitCode === 0 &&
      countMatches &&
      results.failed === 0 &&
      results.passed === results.total;
    const denominator = expectedTests ?? results.total;
    const passRate = denominator > 0 ? results.passed / denominator : 0;
    const verificationModel: VerificationModel = useDocker ? "whitebox-isolated" : "whitebox-local";

    const metrics: Record<string, number> = {
      exitCode: res.exitCode,
      testsTotal: results.total,
      testsPassed: results.passed,
      testsFailed: results.failed,
      isolatedSandbox: useDocker ? 1 : 0,
      blackboxGrader: 0,
      ...(expectedTests !== undefined ? { expectedTests } : {}),
    };

    const sanitizedFeedback = formatHoldoutFeedback({
      mode: feedbackMode,
      passed,
      results,
      expectedTests,
      shortCircuited: res.exitCode === 0 && results.total === 0,
    });

    return {
      passed,
      passRate,
      metrics,
      isolated: useDocker,
      verificationModel,
      reportOutputs: [
        {
          name: "eval-report.json",
          content: Buffer.from(
            JSON.stringify(
              { passed, passRate, isolated: useDocker, verificationModel, metrics },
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

  /**
   * Black-Box Scenario Grader (closes N1 & N2):
   * - Runs each hidden scenario in a fresh, isolated candidate process/container.
   * - Candidate NEVER sees holdout files, expected answers, test names, or any writable results mount.
   * - Control Plane Grader parses pure JSON stdout and checks assertions in its own untouched OS process.
   */
  private async verifyBlackboxScenarios(
    req: VerifyRequest,
    manifest: HoldoutSuiteManifest,
    verifyRepoDir: string,
    feedbackMode: HoldoutFeedbackMode,
  ): Promise<EvalResult> {
    const scenarios = manifest.scenarios ?? [];
    if (scenarios.length === 0) {
      throw new Error("Black-box holdout manifest must contain at least one scenario");
    }

    const runner = manifest.runner ?? (manifest.module ? "node-esm" : "command");
    const useDocker =
      !req.allowHostExecution &&
      (this.requireDocker || Boolean(req.sandboxImage) || Boolean(manifest.sandboxImage));
    const baseCmd = runner === "node-esm" ? "node" : (manifest.command?.[0] ?? "node");
    const dockerImage =
      req.sandboxImage ??
      manifest.sandboxImage ??
      this.defaultDockerImage ??
      defaultSandboxImageForCommand(baseCmd);

    if (useDocker && !dockerImage) {
      throw new Error(
        `Docker black-box verification requires sandboxImage in holdout.json (or pass --unsafe-local for untrusted local dev)`,
      );
    }

    // Inline zero-assertion candidate invoker for runner: "node-esm".
    // Reads ONLY raw `{ args }` JSON on stdin; writes ONLY `{ ok, value | errorName }` JSON to stdout.
    // All assertions execute outside this process/container in the Control Plane Grader.
    const nodeInvokerCode = [
      'import { readFileSync } from "node:fs";',
      'import { pathToFileURL } from "node:url";',
      'import path from "node:path";',
      'const modPath = process.argv[1];',
      'const exportName = process.argv[2];',
      'const rawIn = readFileSync(0, "utf8");',
      'const { args } = JSON.parse(rawIn);',
      'const origWrite = process.stdout.write.bind(process.stdout);',
      'const mod = await import(pathToFileURL(path.resolve(process.cwd(), modPath)).href);',
      'const fn = exportName === "default" ? mod.default : mod[exportName];',
      'if (typeof fn !== "function") {',
      '  origWrite(JSON.stringify({ __of_bb: true, ok: false, errorName: "MissingExport" }) + "\\n");',
      '  process.exit(0);',
      '}',
      'try {',
      '  const value = await fn(...(Array.isArray(args) ? args : []));',
      '  origWrite(JSON.stringify({ __of_bb: true, ok: true, value }) + "\\n");',
      '} catch (err) {',
      '  const name = err && typeof err === "object" && "name" in err ? String(err.name) : "Error";',
      '  origWrite(JSON.stringify({ __of_bb: true, ok: false, errorName: name }) + "\\n");',
      '}',
    ].join("\n");

    let passedCount = 0;
    const failedNames: string[] = [];

    for (let i = 0; i < scenarios.length; i++) {
      const sc = scenarios[i]!;
      const stdinText =
        runner === "node-esm"
          ? JSON.stringify({ args: sc.args ?? [] })
          : (sc.stdin ?? "");

      const candidateCmd =
        runner === "node-esm"
          ? [
              useDocker ? "node" : process.execPath,
              "--input-type=module",
              "-e",
              nodeInvokerCode,
              manifest.module ?? "./index.mjs",
              manifest.export ?? "default",
            ]
          : (manifest.command ?? []);

      let res: { exitCode: number; stdout: string; stderr: string };
      if (useDocker && dockerImage) {
        const dockerArgs = buildVerifierDockerArgs({
          containerName: `of-bb-${req.handle.id.replace(/[^a-zA-Z0-9_.-]/g, "-")}-${i}`,
          image: dockerImage,
          repoDir: verifyRepoDir,
          command: candidateCmd,
          stdin: true,
        });
        res = await execHoldout({
          cmd: "docker",
          args: dockerArgs,
          cwd: req.handle.workDir,
          env: { PATH: process.env.PATH ?? "" },
          stdinText,
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });
      } else {
        res = await execHoldout({
          cmd: candidateCmd[0]!,
          args: candidateCmd.slice(1),
          cwd: verifyRepoDir,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: req.handle.workDir,
          },
          stdinText,
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });
      }

      let scenarioPassed = false;
      if (runner === "node-esm") {
        // Parse strictly the last valid black-box envelope line emitted on stdout
        const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
        let envelope: { __of_bb?: boolean; ok?: boolean; value?: unknown; errorName?: string } | undefined;
        for (let l = lines.length - 1; l >= 0; l--) {
          try {
            const parsed = JSON.parse(lines[l]!) as Record<string, unknown>;
            if (parsed && parsed.__of_bb === true) {
              envelope = parsed as { __of_bb: boolean; ok?: boolean; value?: unknown; errorName?: string };
              break;
            }
          } catch {
            // ignore noise
          }
        }

        if (res.exitCode === 0 && envelope) {
          if (sc.expectThrows !== undefined) {
            scenarioPassed = envelope.ok === false && envelope.errorName === sc.expectThrows;
          } else {
            scenarioPassed =
              envelope.ok === true && isDeepStrictEqual(envelope.value, sc.expect);
          }
        }
      } else {
        const expectedExit = sc.expectExitCode ?? 0;
        if (res.exitCode === expectedExit) {
          if (sc.expect !== undefined) {
            try {
              const parsed = JSON.parse(res.stdout.trim());
              scenarioPassed = isDeepStrictEqual(parsed, sc.expect);
            } catch {
              scenarioPassed = false;
            }
          } else if (sc.expectStdout !== undefined) {
            scenarioPassed = res.stdout.trim() === sc.expectStdout.trim();
          } else {
            scenarioPassed = true;
          }
        }
      }

      if (scenarioPassed) {
        passedCount += 1;
      } else {
        failedNames.push(sc.name);
      }
    }

    const total = scenarios.length;
    const failed = total - passedCount;
    const expectedTests = manifest.expectedTests ?? total;
    const passed = total === expectedTests && failed === 0 && passedCount === total;
    const passRate = expectedTests > 0 ? passedCount / expectedTests : 0;
    const verificationModel: VerificationModel = useDocker ? "blackbox-isolated" : "blackbox-local";

    const results: ParsedTestResults = {
      total,
      passed: passedCount,
      failed,
      failedNames,
      source: "junit",
    };

    const metrics: Record<string, number> = {
      testsTotal: total,
      testsPassed: passedCount,
      testsFailed: failed,
      expectedTests,
      isolatedSandbox: useDocker ? 1 : 0,
      blackboxGrader: 1,
    };

    const sanitizedFeedback = formatHoldoutFeedback({
      mode: feedbackMode,
      passed,
      results,
      expectedTests,
    });

    return {
      passed,
      passRate,
      metrics,
      isolated: useDocker,
      verificationModel,
      reportOutputs: [
        {
          name: "eval-report.json",
          content: Buffer.from(
            JSON.stringify(
              { passed, passRate, isolated: useDocker, verificationModel, metrics },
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

  async teardown(handle: VerifierHandle): Promise<void> {
    await rm(handle.workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
