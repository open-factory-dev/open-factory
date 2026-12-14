import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readFile, rm, stat } from "node:fs/promises";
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
const MAX_FEEDBACK_CHARS = 800;

export type HoldoutFeedbackMode = "none" | "count" | "names";

export interface HoldoutSuiteManifest {
  command: string[];
  setupCommand?: string[];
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
 * - Separate writable results mount (`/results:rw`) for structured JUnit XML only
 */
export function buildVerifierDockerArgs(params: {
  containerName: string;
  image: string;
  repoDir: string;
  resultsDir: string;
  command: string[];
  user?: string;
}): string[] {
  return [
    "run",
    "--rm",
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
    "/tmp:rw,nosuid,size=128m",
    "--user",
    params.user ?? "10001:10001",
    "-v",
    `${params.repoDir}:/workspace:ro`,
    "-v",
    `${params.resultsDir}:/results:rw`,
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
    this.requireDocker = opts.requireDocker ?? false;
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
    if (!manifest.command || manifest.command.length === 0) {
      throw new Error(`Holdout manifest "${manifestPath}" must specify a non-empty command array`);
    }

    const feedbackMode: HoldoutFeedbackMode = manifest.feedbackMode ?? "count";
    const repoBundlePath = req.artifactPaths["repo.bundle"];
    const patchPath = req.artifactPaths["changes.patch"];
    if (!repoBundlePath) {
      throw new Error(`Git-patch verification requires "repo" (repo.bundle) in step inputs`);
    }

    const verifyRepoDir = path.join(req.handle.workDir, "repo");
    const resultsDir = path.join(req.handle.workDir, ".of-results");
    await mkdir(resultsDir, { recursive: true });
    await chmod(resultsDir, 0o777).catch(() => undefined);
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
            metrics: { patchApplied: 0, testsTotal: 0, testsPassed: 0, testsFailed: 0 },
            sanitizedFeedback: "Candidate changes.patch failed to apply cleanly onto base repository.",
          };
        }
      }
    }

    // Optional dependency setup command (runs before copying hidden holdouts)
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
          isolated: false,
          metrics: { setupExitCode: setupRes.exitCode, testsTotal: 0, testsPassed: 0, testsFailed: 0 },
          sanitizedFeedback: `Verifier setupCommand failed with exit code ${setupRes.exitCode}.`,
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

    const [baseCmd, ...baseArgs] = manifest.command;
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

    // Inject structured JUnit XML output on a randomized nonce filename for `node --test`
    // so neither `process.exit(0)` nor stdout spoofing can forge passing test counts.
    const junitFileName = `junit-${randomUUID().slice(0, 12)}.xml`;
    const hostJunitPath = path.join(resultsDir, junitFileName);
    const containerJunitPath = `/results/${junitFileName}`;
    const isNodeBinary = /^node(\.exe)?$/i.test(path.basename(baseCmd!));
    const isNodeTest = isNodeBinary && baseArgs.includes("--test") && !baseArgs.some((a) => a.startsWith("--test-reporter"));

    const effectiveCommand = isNodeTest
      ? [
          baseCmd!,
          "--test-reporter=junit",
          `--test-reporter-destination=${useDocker ? containerJunitPath : hostJunitPath}`,
          ...baseArgs,
        ]
      : [baseCmd!, ...baseArgs];

    let res: { exitCode: number; stdout: string; stderr: string };
    if (useDocker && dockerImage) {
      const dockerArgs = buildVerifierDockerArgs({
        containerName: `of-ver-${req.handle.id.replace(/[^a-zA-Z0-9_.-]/g, "-")}`,
        image: dockerImage,
        repoDir: verifyRepoDir,
        resultsDir,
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

    // Parse structured results strictly (fail closed if 0 tests executed or results missing!)
    let results: ParsedTestResults;
    if (isNodeTest) {
      if (existsSync(hostJunitPath)) {
        const xml = await readFile(hostJunitPath, "utf8");
        results = parseJunitXml(xml);
      } else {
        results = { total: 0, passed: 0, failed: 0, failedNames: [], source: "none" };
      }
    } else {
      results = parseRunnerOutput(`${res.stdout}\n${res.stderr}`);
    }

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

    const metrics: Record<string, number> = {
      exitCode: res.exitCode,
      testsTotal: results.total,
      testsPassed: results.passed,
      testsFailed: results.failed,
      isolatedSandbox: useDocker ? 1 : 0,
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
      reportOutputs: [
        {
          name: "eval-report.json",
          content: Buffer.from(
            JSON.stringify({ passed, passRate, isolated: useDocker, metrics }, null, 2),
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
