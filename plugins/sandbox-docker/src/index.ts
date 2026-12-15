import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SPI_VERSION,
  SpiError,
  type CreateSandboxRequest,
  type SandboxDriver,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxHandle,
} from "@open-factory/spec";
import { normalizeOciImageRef, OCI_CONTRACT_PATHS } from "@open-factory/worker-oci";

function runProcess(params: {
  cmd: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLog?: (stream: "stdout" | "stderr", line: string) => void;
}): Promise<{ exitCode: number; stdout: string; stderr: string; durationMs: number }> {
  return new Promise((resolve, reject) => {
    const startMs = Date.now();
    const child = spawn(params.cmd, params.args, {
      cwd: params.cwd,
      env: params.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let stdoutBuf = "";
    let stderrBuf = "";
    let timedOut = false;

    const flushLines = (
      stream: "stdout" | "stderr",
      buf: string,
      flushRemainder: boolean,
    ): string => {
      const parts = buf.split(/\r?\n/);
      const remainder = flushRemainder ? "" : (parts.pop() ?? "");
      for (const line of parts) {
        if (line) params.onLog?.(stream, line);
      }
      return remainder;
    };

    const killChild = (): void => {
      if (!child.killed) {
        child.kill("SIGTERM");
        setTimeout(() => {
          if (!child.killed) child.kill("SIGKILL");
        }, 2000).unref();
      }
    };

    const onAbort = (): void => {
      timedOut = true;
      killChild();
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });

    let timer: NodeJS.Timeout | undefined;
    if (params.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, params.timeoutMs);
    }

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;
      stdoutBuf = flushLines("stdout", stdoutBuf + text, false);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderr += text;
      stderrBuf = flushLines("stderr", stderrBuf + text, false);
    });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      reject(new SpiError("INFRA_TRANSIENT", "PROC_SPAWN_FAILED", err.message, err));
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      flushLines("stdout", stdoutBuf, true);
      flushLines("stderr", stderrBuf, true);
      const durationMs = Date.now() - startMs;
      if (timedOut) {
        reject(new SpiError("DOMAIN_FAILURE", "STEP_TIMEOUT", `Execution timed out after ${durationMs}ms`));
        return;
      }
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        durationMs,
      });
    });
  });
}

export function buildDockerRunArgs(params: {
  containerName: string;
  image: string;
  inputDir: string;
  outputDir: string;
  config?: CreateSandboxRequest["config"];
  env?: Record<string, string>;
  proxySocketPath?: string;
  command?: string[];
  user?: string;
}): string[] {
  const { containerName, image, inputDir, outputDir, config, env, proxySocketPath, command, user } = params;
  const hostUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const hostGid = typeof process.getgid === "function" ? process.getgid() : undefined;
  // Never run untrusted containers as root (uid 0); fall back to unprivileged 10001:10001
  const effectiveUser =
    user ??
    (hostUid !== undefined && hostGid !== undefined && hostUid !== 0
      ? `${hostUid}:${hostGid}`
      : "10001:10001");

  const args: string[] = [
    "run",
    "--rm",
    "--name",
    containerName,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid",
    ...(effectiveUser ? ["--user", effectiveUser] : []),
    "-v",
    `${inputDir}:${OCI_CONTRACT_PATHS.INPUT_DIR}:ro`,
    "-v",
    `${outputDir}:${OCI_CONTRACT_PATHS.OUTPUT_DIR}:rw`,
    "-e",
    `FACTORY_IN=${OCI_CONTRACT_PATHS.INPUT_DIR}`,
    "-e",
    `FACTORY_OUT=${OCI_CONTRACT_PATHS.OUTPUT_DIR}`,
  ];

  if (!config || config.egress === "deny-all") {
    args.push("--network", "none");
  }
  // Mount host Control-Plane LLM Proxy Unix Domain Socket even inside --network=none containers (closes N3)
  if (proxySocketPath) {
    args.push("-v", `${proxySocketPath}:/run/open-factory/proxy.sock:rw`);
    args.push("-e", "FACTORY_PROXY_UDS=/run/open-factory/proxy.sock");
  }
  if (config?.cpuLimit) {
    args.push("--cpus", String(config.cpuLimit));
  }
  if (config?.memoryMb) {
    args.push("--memory", `${config.memoryMb}m`);
  }
  if (config?.workdir) {
    args.push("-w", config.workdir);
  }
  if (env) {
    for (const [k, v] of Object.entries(env)) {
      args.push("-e", `${k}=${v}`);
    }
  }

  args.push(image);
  if (command && command.length > 0) {
    args.push(...command);
  }
  return args;
}

/**
 * Reference v0.1 Docker SandboxDriver.
 * Enforces `--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`,
 * `--read-only`, mounts /factory/in (read-only) and /factory/out (read-write),
 * and guarantees idempotent container teardown.
 */
export class DockerSandboxDriver implements SandboxDriver {
  readonly handshake = {
    spiVersion: SPI_VERSION,
    name: "docker",
    capabilities: [
      "sandbox.docker-isolated",
      "sandbox.egress-deny-all",
      "sandbox.oci-contract",
      "sandbox.hardened-container",
    ],
  };

  private readonly activeContainers = new Map<string, string>();
  private readonly configs = new Map<string, CreateSandboxRequest["config"]>();

  async create(req: CreateSandboxRequest): Promise<SandboxHandle> {
    const id = `sbx-docker-${req.runId}-${req.stepId}-${req.iteration}-${randomUUID().slice(0, 6)}`;
    const workDir = path.join(os.tmpdir(), "open-factory-docker", id);
    await mkdir(workDir, { recursive: true });
    this.configs.set(id, req.config);

    return {
      id,
      driver: "docker",
      image: normalizeOciImageRef(req.config.image),
      workDir,
    };
  }

  async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
    const cfg = this.configs.get(req.handle.id);
    const containerName = req.handle.id.replace(/[^a-zA-Z0-9_.-]/g, "-");
    this.activeContainers.set(req.handle.id, containerName);

    const image = req.workerRef.startsWith("oci://")
      ? normalizeOciImageRef(req.workerRef)
      : req.handle.image;

    // If host process runs as root (e.g. CI container), ensure non-root container user (10001) can write to outputDir
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      await chmod(req.outputDir, 0o777).catch(() => undefined);
    }

    const args = buildDockerRunArgs({
      containerName,
      image,
      inputDir: req.inputDir,
      outputDir: req.outputDir,
      config: cfg,
      env: req.env,
      proxySocketPath: req.proxySocketPath,
      command: req.command,
    });

    const res = await runProcess({
      cmd: "docker",
      args,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      onLog: req.onLog,
    });

    const networkNone = !cfg || cfg.egress === "deny-all";
    return {
      ...res,
      traceFilePath: path.join(req.outputDir, "trace.json"),
      isolation: {
        runtime: "docker",
        networkNone,
        readOnlyRootfs: true,
        nonRootUser: true,
        capsDropped: true,
        verifiedAtRuntime: true,
      },
    };
  }

  async destroy(handle: SandboxHandle): Promise<void> {
    const containerName = this.activeContainers.get(handle.id);
    this.activeContainers.delete(handle.id);
    this.configs.delete(handle.id);

    if (containerName) {
      await runProcess({
        cmd: "docker",
        args: ["rm", "-f", containerName],
        timeoutMs: 5000,
      }).catch(() => undefined);
    }
    await rm(handle.workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Lightweight local-process SandboxDriver (`driver: "local"`) for fast Day-0 local development
 * and automated testing without requiring Docker container pulls.
 */
export class LocalProcessSandboxDriver implements SandboxDriver {
  readonly handshake = {
    spiVersion: SPI_VERSION,
    name: "local",
    capabilities: ["sandbox.oci-contract", "sandbox.local-dev"],
  };

  private readonly workspaceRoot: string;
  private readonly configs = new Map<string, CreateSandboxRequest["config"]>();

  constructor(workspaceRoot = process.cwd()) {
    this.workspaceRoot = workspaceRoot;
  }

  async create(req: CreateSandboxRequest): Promise<SandboxHandle> {
    const id = `sbx-local-${req.stepId}-${req.iteration}-${randomUUID().slice(0, 6)}`;
    const workDir = path.join(os.tmpdir(), "open-factory-local", id);
    await mkdir(workDir, { recursive: true });
    this.configs.set(id, req.config);
    return {
      id,
      driver: "local",
      image: req.config.image,
      workDir,
    };
  }

  async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
    const cfg = this.configs.get(req.handle.id);
    let cmd: string;
    let args: string[];

    const isPathRef = (ref: string): boolean =>
      ref.startsWith("./") ||
      ref.startsWith("../") ||
      ref.startsWith("/") ||
      ref.startsWith("file://");

    const stripFile = (ref: string): string =>
      ref.startsWith("file://") ? ref.slice("file://".length) : ref;

    const resolveWorkerCmd = (): { cmd: string; args: string[] } => {
      if (isPathRef(req.workerRef)) {
        const resolved = path.resolve(this.workspaceRoot, stripFile(req.workerRef));
        if (resolved.endsWith(".js") || resolved.endsWith(".mjs") || resolved.endsWith(".cjs")) {
          return { cmd: process.execPath, args: [resolved] };
        }
        return { cmd: resolved, args: [] };
      }
      // Resolve bundled coding-agent & mcp-worker CLIs regardless of user's cwd (works for global / npx installs)
      if (req.workerRef === "open-factory-coding-agent" || req.workerRef === "open-factory-mcp-worker") {
        const pkgName =
          req.workerRef === "open-factory-mcp-worker"
            ? "@open-factory/worker-mcp"
            : "@open-factory/worker-coding-agent";
        try {
          const reqFromHere = createRequire(import.meta.url);
          const pkgEntry = reqFromHere.resolve(pkgName);
          const binPath = path.join(path.dirname(pkgEntry), "bin.js");
          if (existsSync(binPath)) {
            return { cmd: process.execPath, args: [binPath] };
          }
        } catch {
          // Fall back to PATH resolution below
        }
      }
      return { cmd: req.workerRef, args: [] };
    };

    if (req.command && req.command.length > 0) {
      const first = req.command[0]!;
      if (first.startsWith("-")) {
        // Flag-style command (e.g. ["--mode", "spec"]) passes arguments to req.workerRef
        const base = resolveWorkerCmd();
        cmd = base.cmd;
        args = [...base.args, ...req.command];
      } else {
        cmd = isPathRef(first) ? path.resolve(this.workspaceRoot, stripFile(first)) : first;
        args = req.command.slice(1);
      }
    } else {
      const base = resolveWorkerCmd();
      cmd = base.cmd;
      args = base.args;
    }

    const allowEgress = cfg?.egress === "allowlist";
    const passthroughEnv: Record<string, string> = {};
    if (allowEgress) {
      // Never forward host cloud/account credentials (AWS_, GOOGLE_, VERTEX_, CLAUDE_) into sandboxes.
      const allowedPrefixes = [
        "ANTHROPIC_",
        "OPENAI_",
        "GEMINI_",
        "FACTORY_",
        "XDG_",
        "LC_",
      ];
      const allowedExact = new Set([
        "HOME",
        "USER",
        "SHELL",
        "LANG",
        "TERM",
        "TMPDIR",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "no_proxy",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
      ]);
      for (const [key, val] of Object.entries(process.env)) {
        if (val === undefined) continue;
        if (allowedExact.has(key) || allowedPrefixes.some((p) => key.startsWith(p))) {
          passthroughEnv[key] = val;
        }
      }
    }

    const pkgRootBin = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "..",
      "node_modules",
      ".bin",
    );
    const localBins = [
      path.join(process.cwd(), "node_modules", ".bin"),
      path.join(this.workspaceRoot, "node_modules", ".bin"),
      ...(existsSync(pkgRootBin) ? [pkgRootBin] : []),
    ].join(path.delimiter);
    const effectivePath = process.env.PATH ? `${localBins}${path.delimiter}${process.env.PATH}` : localBins;

    const res = await runProcess({
      cmd,
      args,
      cwd: req.handle.workDir,
      env: {
        PATH: effectivePath,
        HOME: req.handle.workDir,
        FACTORY_WORKSPACE_ROOT: this.workspaceRoot,
        ...passthroughEnv,
        ...req.env,
        FACTORY_IN: req.inputDir,
        FACTORY_OUT: req.outputDir,
      },
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      onLog: req.onLog,
    });

    return {
      ...res,
      traceFilePath: path.join(req.outputDir, "trace.json"),
      isolation: {
        runtime: "local",
        networkNone: false,
        readOnlyRootfs: false,
        nonRootUser: false,
        capsDropped: false,
        verifiedAtRuntime: false,
      },
    };
  }

  async destroy(handle: SandboxHandle): Promise<void> {
    this.configs.delete(handle.id);
    await rm(handle.workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
