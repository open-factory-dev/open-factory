import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import {
  SPI_VERSION,
  SpiError,
  type ArtifactRef,
  type CreateSandboxRequest,
  type EvalResult,
  type EvaluateGateRequest,
  type ExternalPluginConfig,
  type GateDecision,
  type GateEvaluator,
  type HumanApprovalPrompt,
  type HumanChannel,
  type PluginHandshake,
  type ProvisionVerifierRequest,
  type PublisherDriver,
  type PublishRequest,
  type PublishResult,
  type SandboxDriver,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxHandle,
  type SpiErrorKind,
  type VerifierDriver,
  type VerifierHandle,
  type VerifyRequest,
  type WorkerDriver,
  type WorkerExecuteRequest,
  type WorkerResult,
} from "@open-factory/spec";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: { kind?: SpiErrorKind; code?: string } };
}

/**
 * Newline-delimited JSON-RPC 2.0 client over stdio for language-agnostic external SPI plugins
 * (Go, Rust, Python, Node, Bash, etc.).
 */
export class StdioJsonRpcClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buffer = "";
  private closed = false;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  constructor(command: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
    const [cmd, ...args] = command;
    if (!cmd) throw new Error("Plugin command cannot be empty");
    this.child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        this.handleLine(line);
      }
    });

    this.child.on("error", (err) => {
      this.rejectAll(new SpiError("INFRA_TRANSIENT", "PLUGIN_SPAWN_ERROR", err.message, err));
    });

    this.child.on("exit", (code) => {
      this.closed = true;
      if (this.pending.size > 0) {
        this.rejectAll(
          new SpiError(
            "INFRA_TRANSIENT",
            "PLUGIN_EXITED",
            `External plugin process exited unexpectedly (code=${String(code)})`,
          ),
        );
      }
    });
  }

  private handleLine(line: string): void {
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return;
    }
    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);

    if (msg.error) {
      const kind: SpiErrorKind = msg.error.data?.kind ?? "DOMAIN_FAILURE";
      const code = msg.error.data?.code ?? `RPC_${msg.error.code}`;
      waiter.reject(new SpiError(kind, code, msg.error.message));
    } else {
      waiter.resolve(msg.result);
    }
  }

  private rejectAll(err: Error): void {
    for (const waiter of this.pending.values()) {
      waiter.reject(err);
    }
    this.pending.clear();
  }

  call<T>(method: string, params: unknown = {}, timeoutMs = 60_000): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new SpiError("INFRA_TRANSIENT", "PLUGIN_CLOSED", "Plugin process is already closed"),
      );
    }
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(
            new SpiError("INFRA_TRANSIENT", "PLUGIN_RPC_TIMEOUT", `RPC "${method}" timed out`),
          );
        }
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.child.stdin.write(payload);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    this.child.kill("SIGTERM");
  }
}

export interface LoadedExternalPlugins {
  sandboxes: Map<string, SandboxDriver>;
  workers: Map<string, WorkerDriver>;
  verifiers: Map<string, VerifierDriver>;
  gates: GateEvaluator[];
  publishers: Map<string, PublisherDriver>;
  channels: Map<string, HumanChannel>;
  closeAll: () => Promise<void>;
}

export type ExternalPluginResolver = (
  cfg: ExternalPluginConfig,
  workspaceRoot: string,
) => Promise<{ command: string[]; cwd?: string; env?: Record<string, string> }>;

/**
 * Spawns and handshakes all out-of-process JSON-RPC SPI plugins declared under `config.plugins`.
 * Supports direct `command: [...]` plugins as well as OCI / local `uses:` plugins via `resolvePlugin`.
 */
export async function loadExternalPlugins(
  configs: ExternalPluginConfig[],
  workspaceRoot = process.cwd(),
  resolvePlugin?: ExternalPluginResolver,
): Promise<LoadedExternalPlugins> {
  const sandboxes = new Map<string, SandboxDriver>();
  const workers = new Map<string, WorkerDriver>();
  const verifiers = new Map<string, VerifierDriver>();
  const gates: GateEvaluator[] = [];
  const publishers = new Map<string, PublisherDriver>();
  const channels = new Map<string, HumanChannel>();
  const clients: StdioJsonRpcClient[] = [];

  try {
    for (const cfg of configs) {
      let command: string[];
      let pluginCwd = workspaceRoot;
      let extraEnv: Record<string, string> | undefined;

      if (cfg.uses && !cfg.command) {
        if (!resolvePlugin) {
          throw new SpiError(
            "FATAL_CONTRACT",
            "PLUGIN_RESOLVER_MISSING",
            `Plugin "${cfg.name}" declares uses="${cfg.uses}", but no plugin resolver is configured`,
          );
        }
        const resolved = await resolvePlugin(cfg, workspaceRoot);
        command = resolved.command;
        if (resolved.cwd) pluginCwd = resolved.cwd;
        extraEnv = resolved.env;
      } else if (cfg.command && cfg.command.length > 0) {
        command = cfg.command;
      } else {
        throw new SpiError(
          "FATAL_CONTRACT",
          "PLUGIN_COMMAND_MISSING",
          `Plugin "${cfg.name}" must specify either 'command' or 'uses'`,
        );
      }

      const resolvedCmd = command.map((part, idx) =>
        idx === 0 && (part.startsWith("./") || part.startsWith("../"))
          ? path.resolve(pluginCwd, part)
          : part,
      );
      const client = new StdioJsonRpcClient(resolvedCmd, {
        cwd: pluginCwd,
        env: { ...extraEnv, ...cfg.env },
      });
      clients.push(client);

      const handshake = await client.call<PluginHandshake>("spi.handshake", {
        expectedSpiVersion: SPI_VERSION,
      });
      if (handshake.spiVersion !== SPI_VERSION) {
        throw new SpiError(
          "FATAL_CONTRACT",
          "SPI_VERSION_MISMATCH",
          `Plugin "${cfg.name}" reported spiVersion "${handshake.spiVersion}", expected "${SPI_VERSION}"`,
        );
      }

      if (cfg.kind === "sandbox") {
        sandboxes.set(cfg.name, {
          handshake,
          create: (req: CreateSandboxRequest) =>
            client.call<SandboxHandle>("sandbox.create", {
              runId: req.runId,
              stepId: req.stepId,
              iteration: req.iteration,
              config: req.config,
            }),
          exec: (req: SandboxExecRequest) =>
            client.call<SandboxExecResult>("sandbox.exec", {
              handle: req.handle,
              workerRef: req.workerRef,
              command: req.command,
              inputDir: req.inputDir,
              outputDir: req.outputDir,
              env: req.env,
              timeoutMs: req.timeoutMs,
            }),
          ...(handshake.capabilities.includes("sandbox.snapshot")
            ? {
                snapshot: (handle: SandboxHandle) =>
                  client.call<ArtifactRef>("sandbox.snapshot", { handle }),
              }
            : {}),
          destroy: async (handle: SandboxHandle) => {
            await client.call("sandbox.destroy", { handle });
          },
        });
      } else if (cfg.kind === "worker") {
        workers.set(cfg.name, {
          handshake,
          execute: (req: WorkerExecuteRequest) =>
            client.call<WorkerResult>("worker.execute", {
              runId: req.runId,
              stepId: req.stepId,
              workerRef: req.workerRef,
              prompt: req.prompt,
              inputs: req.inputs,
              context: req.context,
            }),
        });
      } else if (cfg.kind === "verifier") {
        verifiers.set(cfg.name, {
          handshake,
          provision: (req: ProvisionVerifierRequest) =>
            client.call<VerifierHandle>("verifier.provision", {
              runId: req.runId,
              stepId: req.stepId,
              iteration: req.iteration,
              verifierName: req.verifierName,
              holdoutSuite: req.holdoutSuite,
            }),
          verify: (req: VerifyRequest) =>
            client.call<EvalResult>("verifier.verify", {
              handle: req.handle,
              holdoutSuite: req.holdoutSuite,
              candidateArtifacts: req.candidateArtifacts,
              artifactPaths: req.artifactPaths,
              timeoutMs: req.timeoutMs,
            }),
          teardown: async (handle: VerifierHandle) => {
            await client.call("verifier.teardown", { handle });
          },
        });
      } else if (cfg.kind === "gate") {
        gates.push({
          handshake: { ...handshake, name: cfg.name },
          evaluate: (req: EvaluateGateRequest) =>
            client.call<GateDecision>("gate.evaluate", req),
        });
      } else if (cfg.kind === "publisher") {
        publishers.set(cfg.name, {
          handshake,
          publish: (req: PublishRequest) => client.call<PublishResult>("publisher.publish", req),
          ...(handshake.capabilities.includes("publisher.rollback")
            ? {
                rollback: async (publishId: string) => {
                  await client.call("publisher.rollback", { publishId });
                },
              }
            : {}),
        });
      } else if (cfg.kind === "channel") {
        channels.set(cfg.name, {
          handshake,
          present: (req: HumanApprovalPrompt) =>
            client.call<{ externalId?: string } | void>("channel.present", req),
        });
      }
    }
  } catch (err) {
    await Promise.all(clients.map((c) => c.close()));
    throw err;
  }

  return {
    sandboxes,
    workers,
    verifiers,
    gates,
    publishers,
    channels,
    closeAll: async () => {
      await Promise.all(clients.map((c) => c.close()));
    },
  };
}
