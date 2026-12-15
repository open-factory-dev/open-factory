import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  SPI_VERSION,
  TaskSchema,
  type ArtifactRef,
  type ExternalPluginConfig,
  type SandboxDriver,
  type Task,
  type WorkerDriver,
} from "@open-factory/spec";

const execFileAsync = promisify(execFile);
import {
  BuiltinGateEvaluator,
  ControlPlaneStore,
  GateBroker,
  LedgerSigner,
  LocalArtifactRouter,
  S3ArtifactRouter,
  WorkflowEngine,
  buildOtlpTracePayload,
  exportOtlpTraceHttp,
  isRemoteGitUrl,
  loadExternalPlugins,
  type ArtifactRouter,
  type ControlPlanePlugins,
  type EngineEvent,
  type RunRecord,
  type SubFactoryResolver,
} from "@open-factory/core";
import { OpaWasmGateEvaluator } from "@open-factory/gate-opa-wasm";
import {
  buildOciPackFromFile,
  compileToCanonicalIR,
  generateLockfile,
  loadFactoryFile,
  loadGatesFromDir,
  loadPluginManifest,
  loadTaskFile,
  mergeGates,
  pullOciPack,
  pullOciPlugin,
  pushOciPack,
  pushOciPlugin,
  readLockfile,
  resolveFactoryWithInheritance,
  stringifyYaml,
  validateWorkflowGraph,
  verifyLockfile,
  verifyPackCosignSignature,
  writeLockfile,
  writeOciPackLayout,
} from "@open-factory/pack";
import { GithubCommentHumanChannel } from "@open-factory/channel-github-comment";
import { GithubPrPublisherDriver } from "@open-factory/publisher-github-pr";
import { NotifyPublisherDriver } from "@open-factory/publisher-notify";
import { DockerSandboxDriver, LocalProcessSandboxDriver } from "@open-factory/sandbox-docker";
import { FirecrackerSandboxDriver } from "@open-factory/sandbox-firecracker";
import { TestcontainersVerifierDriver } from "@open-factory/verifier-testcontainers";
import { SlackApprovalWorkerDriver, SlackHumanChannel } from "@open-factory/worker-slack-approval";
import { checkMissingEnvFromExample, loadDotEnv } from "./env.js";
import {
  PromptCancelledError,
  askText,
  askVertical,
  glyph,
  railIntro,
  ui,
} from "./prompts.js";
import {
  runAddCommand,
  runDoctorCommand,
  runInitCommand,
  sanitizeManifestForYaml,
} from "./scaffold.js";
import { startTeamServer } from "./serve.js";
import { startWatchDaemon } from "./watch.js";

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const command = argv[0] ?? "help";
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else if (token.startsWith("-") && token.length === 2) {
      const aliasMap: Record<string, string> = {
        f: "file",
        t: "task",
        g: "gates",
        o: "out",
      };
      const key = aliasMap[token.slice(1)] ?? token.slice(1);
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }

  return { command, positionals, flags };
}

/**
 * Built-in zero-cost human approval external Worker (`worker: "manual-approval"`).
 * Immediately parks the Workflow in `AWAITING_HUMAN` with a persisted resume token
 * so the operator can inspect artifacts and resume via `factory resume`.
 */
export class ManualApprovalWorkerDriver implements WorkerDriver {
  readonly handshake = {
    spiVersion: SPI_VERSION,
    name: "manual-approval",
    capabilities: ["worker.async-human"],
  };

  async execute(req: Parameters<WorkerDriver["execute"]>[0]) {
    return {
      outcome: "AWAITING_HUMAN" as const,
      outputs: [],
      trace: { workerId: "manual-approval", exitCode: 0 },
      usage: { durationMs: 0, metering: "worker-reported" as const },
      resumeToken: `approve_${randomBytes(16).toString("hex")}`,
      summary: { prompt: req.prompt ?? "Manual approval required" },
    };
  }
}

function createDefaultPlugins(
  stateDir: string,
  workspaceRoot: string,
  opts: { requireDockerVerifier?: boolean } = {},
): ControlPlanePlugins {
  const verifier = new TestcontainersVerifierDriver({
    requireDocker: opts.requireDockerVerifier ?? true,
  });
  const manualApprover = new ManualApprovalWorkerDriver();
  const slackApprover = new SlackApprovalWorkerDriver();
  const dockerDriver = new DockerSandboxDriver();
  const firecrackerDriver = new FirecrackerSandboxDriver();
  return {
    sandboxes: new Map<string, SandboxDriver>([
      ["docker", dockerDriver],
      ["local", new LocalProcessSandboxDriver(workspaceRoot)],
      ["firecracker", firecrackerDriver],
    ]),
    // Only built-in Control-Plane-verified sandbox runtimes are trusted for SLSA L1/L2 (closes N6)
    trustedIsolatedDrivers: new Set<SandboxDriver>([dockerDriver, firecrackerDriver]),
    workers: new Map<string, WorkerDriver>([
      ["manual-approval", manualApprover],
      ["slack-approval", slackApprover],
    ]),
    channels: new Map<string, import("@open-factory/spec").HumanChannel>([
      ["github-comment", new GithubCommentHumanChannel()],
      ["slack-approval", new SlackHumanChannel()],
    ]),
    verifiers: new Map([
      ["testcontainers", verifier],
      ["default", verifier],
    ]),
    publishers: new Map<string, import("@open-factory/spec").PublisherDriver>([
      ["github-pr", new GithubPrPublisherDriver(path.join(stateDir, "publications"))],
      ["notify", new NotifyPublisherDriver({ publicationsDir: path.join(stateDir, "publications") })],
    ]),
  };
}

/**
 * Loads org-controlled Policy Gates from outside the untrusted repo (`--org-gates` or `FACTORY_ORG_GATES`).
 * Supports either a local org directory or an `oci://` / `oci+http://` OCI Factory Pack (with optional Cosign verification).
 */
async function loadOrgGates(
  orgGatesRef: string | undefined,
  stateDir: string,
  authToken?: string,
  flags: Record<string, string | boolean> = {},
): Promise<import("@open-factory/spec").GateManifest[]> {
  if (!orgGatesRef) return [];
  if (orgGatesRef.startsWith("oci://") || orgGatesRef.startsWith("oci+http://")) {
    const factoryPath = await resolveOciOrLocalFactoryPath(
      orgGatesRef,
      process.cwd(),
      stateDir,
      authToken,
      flags,
    );
    return loadGatesFromDir(path.join(path.dirname(factoryPath), "gates"));
  }
  const absDir = path.resolve(process.cwd(), orgGatesRef);
  const loaded = await loadGatesFromDir(absDir);
  if (loaded.length === 0) {
    throw new Error(`--org-gates "${orgGatesRef}" yielded 0 policy gate files`);
  }
  return loaded;
}

async function resolveOciOrLocalFactoryPath(
  refOrPath: string,
  baseDir: string,
  stateDir: string,
  authToken?: string,
  flags: Record<string, string | boolean> = {},
): Promise<string> {
  if (refOrPath.startsWith("oci://") || refOrPath.startsWith("oci+http://")) {
    if (flags["verify-cosign"]) {
      const verification = await verifyPackCosignSignature(refOrPath, {
        publicKeyPath: typeof flags["cosign-key"] === "string" ? flags["cosign-key"] : undefined,
        certificateIdentityRegexp:
          typeof flags["cert-identity-regexp"] === "string"
            ? flags["cert-identity-regexp"]
            : undefined,
        certificateOidcIssuer:
          typeof flags["cert-oidc-issuer"] === "string" ? flags["cert-oidc-issuer"] : undefined,
      });
      if (!verification.verified) {
        throw new Error(`Cosign verification failed for ${refOrPath}: ${verification.output}`);
      }
    }
    const key = createHash("sha256").update(refOrPath).digest("hex").slice(0, 16);
    const destDir = path.join(stateDir, "packs", key);
    const pulled = await pullOciPack(refOrPath, destDir, authToken);
    return pulled.factoryPath;
  }
  return path.resolve(baseDir, refOrPath);
}

function createSubFactoryResolver(
  stateDir: string,
  authToken?: string,
  flags: Record<string, string | boolean> = {},
): SubFactoryResolver {
  return async (usesRef: string, parentWorkspaceRoot: string) => {
    const childFactoryPath = await resolveOciOrLocalFactoryPath(
      usesRef,
      parentWorkspaceRoot,
      stateDir,
      authToken,
      flags,
    );
    const childBaseDir = path.dirname(childFactoryPath);
    const { factory, gates } = await resolveFactoryWithInheritance(childFactoryPath, {
      cacheDir: path.join(stateDir, "packs"),
      authToken,
    });
    const lock = await generateLockfile(factory, { baseDir: childBaseDir });
    const ir = compileToCanonicalIR(factory, gates, lock);
    return { ir, workspaceRoot: childBaseDir };
  };
}

function createArtifactRouter(
  stateDir: string,
  flags: Record<string, string | boolean>,
): ArtifactRouter {
  const bucket =
    typeof flags["s3-bucket"] === "string"
      ? flags["s3-bucket"]
      : process.env.FACTORY_CAS_S3_BUCKET;
  if (!bucket) {
    return new LocalArtifactRouter(stateDir);
  }
  const region =
    typeof flags["s3-region"] === "string"
      ? flags["s3-region"]
      : (process.env.AWS_REGION ?? process.env.FACTORY_CAS_S3_REGION ?? "us-east-1");
  const endpoint =
    typeof flags["s3-endpoint"] === "string"
      ? flags["s3-endpoint"]
      : (process.env.FACTORY_CAS_S3_ENDPOINT ?? `https://s3.${region}.amazonaws.com`);
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID ?? "";
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY ?? "";
  return new S3ArtifactRouter({
    bucket,
    region,
    endpoint,
    accessKeyId,
    secretAccessKey,
    prefix: process.env.FACTORY_CAS_S3_PREFIX,
    cacheDir: stateDir,
  });
}

type LoadedExternalPlugins = Awaited<ReturnType<typeof loadExternalPlugins>>;

function createPluginResolver(stateDir: string, authToken?: string) {
  return async (cfg: ExternalPluginConfig, workspaceRoot: string) => {
    const uses = cfg.uses;
    if (!uses) {
      throw new Error(`Plugin "${cfg.name}" missing 'uses' reference`);
    }

    let pluginDir: string;
    if (uses.startsWith("oci://") || uses.startsWith("oci+http://")) {
      const cacheKey = createHash("sha256").update(uses).digest("hex").slice(0, 16);
      pluginDir = path.join(stateDir, "plugins", cacheKey);
      await pullOciPlugin(uses, pluginDir, authToken);
    } else {
      pluginDir = path.resolve(workspaceRoot, uses);
    }

    const manifestPath = path.join(pluginDir, "plugin.yaml");
    const manifest = await loadPluginManifest(manifestPath);
    const missingEnv = manifest.spec.requiredEnv.filter(
      (k) => !process.env[k] && !(cfg.env && cfg.env[k]),
    );
    if (missingEnv.length > 0) {
      console.warn(
        `${ui.yellow("!")} Plugin "${cfg.name}" requires env var(s): ${missingEnv.join(", ")} (set in .env or shell)`,
      );
    }
    return {
      command: manifest.spec.entrypoint,
      cwd: pluginDir,
    };
  };
}

async function attachExternalPlugins(
  plugins: ControlPlanePlugins,
  gateBroker: GateBroker,
  pluginConfigs: ExternalPluginConfig[] | undefined,
  workspaceRoot: string,
  stateDir?: string,
  authToken?: string,
): Promise<LoadedExternalPlugins | undefined> {
  if (!pluginConfigs || pluginConfigs.length === 0) return undefined;
  const resolver = stateDir ? createPluginResolver(stateDir, authToken) : undefined;
  const ext = await loadExternalPlugins(pluginConfigs, workspaceRoot, resolver);
  for (const [k, v] of ext.sandboxes) plugins.sandboxes.set(k, v);
  for (const [k, v] of ext.workers) plugins.workers.set(k, v);
  for (const [k, v] of ext.verifiers) plugins.verifiers.set(k, v);
  for (const [k, v] of ext.publishers) plugins.publishers.set(k, v);
  if (ext.channels.size > 0) {
    if (!plugins.channels) plugins.channels = new Map();
    for (const [k, v] of ext.channels) plugins.channels.set(k, v);
  }
  for (const ev of ext.gates) gateBroker.registerEvaluator(ev);
  return ext;
}

function resolveRepoArg(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  const trimmed = raw.trim();
  return isRemoteGitUrl(trimmed) ? trimmed : path.resolve(process.cwd(), trimmed);
}

async function printAwaitingHumanGuide(params: {
  run: RunRecord;
  artifacts: Record<string, ArtifactRef>;
  cas: ArtifactRouter;
  stateDir: string;
}): Promise<void> {
  const { run, artifacts, cas, stateDir } = params;
  if (!run.resumeToken) return;

  const pausedStep = run.ir.factory.config.workflow.steps.find((s) => s.id === run.currentStepId);
  const promptText = pausedStep && pausedStep.kind === "approve" ? pausedStep.prompt : undefined;
  const loopTo = pausedStep && pausedStep.kind === "approve" ? pausedStep.onReject?.loopTo : undefined;

  // Collect unique reviewable artifacts (prioritizing inputs of the paused approve step, skipping task/repo)
  const seenDigests = new Set<string>();
  const reviewArtifacts: ArtifactRef[] = [];
  const preferredKeys =
    pausedStep && pausedStep.kind === "approve"
      ? pausedStep.inputs.filter((k) => k !== "task" && k !== "repo")
      : [];
  const orderedRefs: ArtifactRef[] = [
    ...preferredKeys.map((k) => artifacts[k]).filter((r): r is ArtifactRef => Boolean(r)),
    ...Object.entries(artifacts)
      .filter(([k]) => k !== "task" && k !== "repo")
      .map(([, r]) => r),
  ];

  for (const ref of orderedRefs) {
    if (seenDigests.has(ref.digest)) continue;
    if (ref.name === "task.json" || ref.name === "repo.bundle") continue;
    seenDigests.add(ref.digest);
    reviewArtifacts.push(ref);
  }

  const cliPrefix = process.env.npm_lifecycle_event ? "npm run factory --" : "factory";
  const defaultStateDir = path.resolve(process.cwd(), ".factory");
  const stateArg =
    path.resolve(stateDir) !== defaultStateDir
      ? ` --state-dir ${path.relative(process.cwd(), stateDir) || stateDir}`
      : "";
  const baseResume = `${cliPrefix} resume ${run.id} --token ${run.resumeToken}${stateArg}`;

  console.log("");
  console.log(
    `${glyph.railTop}  ${ui.bold(`Paused for approval · step "${run.currentStepId ?? "approve"}"`)}`,
  );
  if (promptText) {
    console.log(`${glyph.rail}  ${ui.dim("Prompt:")} ${promptText}`);
  }

  for (const ref of reviewArtifacts) {
    const localPath = cas.resolveLocalPath(ref);
    const relPath = path.relative(process.cwd(), localPath) || localPath;
    console.log(`${glyph.rail}`);
    console.log(`${glyph.rail}  ${ui.bold(`Review ${ref.name}`)}  ${ui.dim(relPath)}`);

    if (existsSync(localPath)) {
      try {
        const raw = await readFile(localPath, "utf8");
        const lines = raw.trimEnd().split(/\r?\n/);
        const maxPreview = 24;
        const previewLines = lines.slice(0, maxPreview);
        console.log(`${glyph.rail}  ${ui.dim("─".repeat(56))}`);
        for (const l of previewLines) {
          console.log(`${glyph.rail}  ${l}`);
        }
        if (lines.length > maxPreview) {
          console.log(
            `${glyph.rail}  ${ui.dim(`… (${lines.length - maxPreview} more lines — open ${relPath})`)}`,
          );
        }
        console.log(`${glyph.rail}  ${ui.dim("─".repeat(56))}`);
      } catch {
        // binary or unreadable artifact; path above is enough
      }
    }
  }

  console.log(`${glyph.rail}`);
  console.log(`${glyph.rail}  ${ui.bold("What to do next:")}`);
  console.log(`${glyph.rail}    ${ui.cyan("Interactive")} ${ui.cyan(`${cliPrefix} resume${stateArg}`)}`);
  console.log(`${glyph.rail}    ${ui.green("Approve")}     ${ui.cyan(`${baseResume} --approve`)}`);
  console.log(
    `${glyph.rail}    ${ui.green("Answer")}      ${ui.cyan(`${baseResume} --approve --answer "<your answers>"`)}`,
  );
  if (loopTo) {
    console.log(
      `${glyph.rail}    ${ui.yellow("Revise")}      ${ui.cyan(`${baseResume} --revise "<feedback>"`)}  ${ui.dim(`(loops back to "${loopTo}")`)}`,
    );
  }
  console.log(`${glyph.rail}    ${ui.red("Reject")}      ${ui.cyan(`${baseResume} --reject`)}`);
  console.log(`${glyph.railEnd}`);
}

function printEvent(ev: EngineEvent): void {
  if (ev.type === "step:log") {
    const cleaned = ev.message.replace(/^\[(stdout|stderr)\]\s*/, "");
    const isErr = ev.message.startsWith("[stderr]");
    const stepTag = ev.stepId ? `${ev.stepId}` : "step";
    const color = Boolean(process.stdout.isTTY && !process.env.NO_COLOR);
    const rail = color ? "\x1b[2m│\x1b[0m" : "│";
    const tag = color ? `\x1b[2m[${stepTag}]\x1b[0m` : `[${stepTag}]`;
    const body = isErr && color ? `\x1b[31m${cleaned}\x1b[0m` : cleaned;
    console.log(`  ${rail} ${tag} ${body}`);
    return;
  }
  const prefix = ev.stepId ? `[${ev.runId} | ${ev.stepId}]` : `[${ev.runId}]`;
  console.log(`${prefix} ${ev.message}`);
}

function printUsage(): void {
  console.log(`open-factory — OSS Software Factory Control Plane CLI

Usage:
  factory init     [dir] [--preset spec-to-pr|bugfix|code-review] [--sandbox docker|local|firecracker] [--trigger manual|github-issue-labeled|url-watch|git-watch|file-watch|webhook|cron] [--yes]
  factory add      <trigger|step|approve|verifier|factory|gate|hook> [name] [-f factory.yaml] [--yes]
  factory watch    -f <factory.yaml> [--repo <dir|url>] [--org-gates <dir|oci://...>] [--require-gates] [--channel <name>] [--port 8787] [--prevent-sleep] [--proxy] [--unsafe-local] [--state-dir .factory]
  factory serve    -f <factory.yaml> [--repo <dir|url>] [--org-gates <dir|oci://...>] [--require-gates] [--host 127.0.0.1] [--port 8080] [--api-token <bearer>] [--otlp-endpoint <url>] [--unsafe-local] [--state-dir .factory]
  factory doctor   Check local runtimes, coding agent CLIs, Docker, gh, Slack, and S3 env
  factory validate -f <factory.yaml> [--gates <dir>]
  factory lock     -f <factory.yaml> [-o <factory.lock>]
  factory run      [oci://...] [-f <factory.yaml>] (-t <task.json> | --prompt "<text>" | --issue <num>) [--repo <dir|url>] [--gh-repo <owner/repo>] [--org-gates <dir|oci://...>] [--require-gates] [--gates <dir>] [--channel <name>] [--proxy] [--otlp-endpoint <url>] [--verify-cosign] [--s3-bucket <name>] [--lock <factory.lock>] [--frozen-lockfile] [--unsafe-local] [--state-dir .factory]
  factory resume   [runId] [--token <resumeToken>] [--approve | --revise "<feedback>" | --reject] [--answer "<text>" | --response <file>] [--channel <name>] [--proxy] [--unsafe-local] [--state-dir .factory]
  factory replay   <runId> --from <stepId> [--workspace <dir>] [--proxy] [--unsafe-local] [--state-dir .factory]
  factory inspect  <runId> [--export-sigstore <dir>] [--export-otlp <file.json>] [--state-dir .factory]
  factory runs     [--state-dir .factory]
  factory pack     build -f <factory.yaml> -o <outDir> [--version 0.1.0]
  factory pack     push  -f <factory.yaml> --to <oci://...> [--token <bearer>]
  factory pack     pull  <oci://...> [-o <destDir>] [--token <bearer>] [--verify-cosign] [--cosign-key <pub>]
  factory plugin   push  <pluginDir> --to <oci://...> [--token <bearer>]
  factory plugin   pull  <oci://...> [-o <destDir>] [--token <bearer>]
  factory plugin   add   <oci://...|./pluginDir> [-f <factory.yaml>] [--token <bearer>]
`);
}

export async function resolveTaskFromFlags(
  flags: Record<string, string | boolean>,
  repoPath?: string,
): Promise<Task> {
  if (typeof flags.task === "string") {
    return loadTaskFile(path.resolve(process.cwd(), flags.task));
  }

  if (typeof flags.prompt === "string") {
    const promptText = flags.prompt.trim();
    const title =
      typeof flags.title === "string"
        ? flags.title
        : promptText.split(/\r?\n/)[0]!.slice(0, 80);
    const type = typeof flags.type === "string" ? flags.type : "ad-hoc";
    return TaskSchema.parse({
      id: `task_${randomUUID().slice(0, 10)}`,
      type,
      title,
      description: promptText,
      payload: {},
      createdAt: new Date().toISOString(),
    });
  }

  if (typeof flags.issue === "string") {
    const issueNum = flags.issue.replace(/^#/, "");
    const ghArgs = ["issue", "view", issueNum, "--json", "number,title,body,url,labels"];
    const ghRepoFromUrl =
      repoPath && isRemoteGitUrl(repoPath)
        ? repoPath.match(/github\.com[:/]([^/]+\/[^/.]+)(?:\.git)?\/?$/i)?.[1]
        : undefined;
    if (typeof flags["gh-repo"] === "string") {
      ghArgs.push("--repo", flags["gh-repo"]);
    } else if (ghRepoFromUrl) {
      ghArgs.push("--repo", ghRepoFromUrl);
    }
    const { stdout } = await execFileAsync("gh", ghArgs, {
      cwd: repoPath && !isRemoteGitUrl(repoPath) ? repoPath : process.cwd(),
    });
    const issue = JSON.parse(stdout) as {
      number: number;
      title: string;
      body?: string;
      url?: string;
      labels?: Array<{ name: string }>;
    };
    return TaskSchema.parse({
      id: `gh-issue-${issue.number}`,
      type: "github-issue",
      title: issue.title,
      description: issue.body ?? "",
      payload: {
        issueNumber: issue.number,
        issueUrl: issue.url,
        labels: (issue.labels ?? []).map((l) => l.name),
      },
      createdAt: new Date().toISOString(),
    });
  }

  throw new Error("Provide one of --task (-t <file>), --prompt \"<text>\", or --issue <number>.");
}

export async function runCli(argv: string[]): Promise<number> {
  const { command, positionals, flags } = parseArgs(argv);

  if (command === "help" || command === "--help" || command === "-h") {
    printUsage();
    return 0;
  }

  if (command === "init") {
    return runInitCommand(positionals, flags);
  }

  if (command === "add") {
    return runAddCommand(positionals, flags);
  }

  if (command === "doctor") {
    return runDoctorCommand();
  }

  const stateDir = path.resolve(
    process.cwd(),
    typeof flags["state-dir"] === "string" ? flags["state-dir"] : ".factory",
  );
  const authToken =
    typeof flags.token === "string"
      ? flags.token
      : process.env.FACTORY_OCI_TOKEN ?? process.env.GITHUB_TOKEN;

  if (command === "serve") {
    const file = typeof flags.file === "string" ? flags.file : "factory.yaml";
    const factoryPath = await resolveOciOrLocalFactoryPath(file, process.cwd(), stateDir, authToken, flags);
    const baseDir = path.dirname(factoryPath);
    await loadDotEnv(baseDir);
    const repoPath = resolveRepoArg(flags.repo);
    const gatesDir =
      typeof flags.gates === "string" ? path.resolve(process.cwd(), flags.gates) : undefined;
    const orgGatesRef =
      typeof flags["org-gates"] === "string" ? flags["org-gates"] : process.env.FACTORY_ORG_GATES;

    const { factory, gates: repoGates } = await resolveFactoryWithInheritance(factoryPath, {
      gatesDir,
      cacheDir: path.join(stateDir, "packs"),
      authToken,
    });
    const orgGates = await loadOrgGates(orgGatesRef, stateDir, authToken, flags);
    const gates = mergeGates(orgGates, repoGates);
    const requireGates = Boolean(flags["require-gates"] || process.env.FACTORY_REQUIRE_GATES === "1");
    const lockPath = path.join(baseDir, "factory.lock");
    const lock = existsSync(lockPath)
      ? await readLockfile(lockPath)
      : await generateLockfile(factory, { baseDir });
    const ir = compileToCanonicalIR(factory, gates, lock);

    const allowUnsafeLocal = Boolean(flags["unsafe-local"]);
    const plugins = createDefaultPlugins(stateDir, baseDir, {
      requireDockerVerifier: !allowUnsafeLocal,
    });
    const gateBroker = new GateBroker([
      new BuiltinGateEvaluator(),
      new OpaWasmGateEvaluator(baseDir),
    ]);
    const extRegistry = await attachExternalPlugins(
      plugins,
      gateBroker,
      ir.factory.config.plugins,
      baseDir,
      stateDir,
      authToken,
    );
    const engine = new WorkflowEngine({
      stateDir,
      workspaceRoot: baseDir,
      cas: createArtifactRouter(stateDir, flags),
      gateBroker,
      plugins,
      subFactoryResolver: createSubFactoryResolver(stateDir, authToken, flags),
    });

    const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
    const port = typeof flags.port === "string" ? Number.parseInt(flags.port, 10) : 8080;
    const apiToken =
      typeof flags["api-token"] === "string" ? flags["api-token"] : process.env.FACTORY_API_TOKEN;
    const otlpEndpoint =
      typeof flags["otlp-endpoint"] === "string"
        ? flags["otlp-endpoint"]
        : process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

    const srv = await startTeamServer({
      ir,
      engine,
      defaultRepoPath: repoPath,
      host,
      port,
      apiToken,
      otlpEndpoint,
      allowUnsafeLocal,
      requireIsolatedRuntime: true,
      requireGates,
    });

    console.log(`\n◆ Open Factory Control Plane Server running at ${srv.url}`);
    console.log(`  Factory:  ${ir.factory.metadata.name}`);
    console.log(`  Auth:     ${apiToken ? "Bearer token enabled" : "local mode (no token)"}`);
    console.log(`  Press Ctrl+C to stop.\n`);

    await new Promise<void>((resolve) => {
      const onSig = () => {
        process.off("SIGINT", onSig);
        process.off("SIGTERM", onSig);
        resolve();
      };
      process.on("SIGINT", onSig);
      process.on("SIGTERM", onSig);
    });

    await srv.stop();
    await extRegistry?.closeAll().catch(() => undefined);
    engine.store.close();
    return 0;
  }

  if (command === "watch") {
    const file = typeof flags.file === "string" ? flags.file : "factory.yaml";
    const factoryPath = path.resolve(process.cwd(), file);
    const baseDir = path.dirname(factoryPath);
    await loadDotEnv(baseDir);
    const repoPath = resolveRepoArg(flags.repo);
    const gatesDir =
      typeof flags.gates === "string" ? path.resolve(process.cwd(), flags.gates) : undefined;
    const orgGatesRef =
      typeof flags["org-gates"] === "string" ? flags["org-gates"] : process.env.FACTORY_ORG_GATES;

    const { factory, gates: repoGates } = await resolveFactoryWithInheritance(factoryPath, {
      gatesDir,
      cacheDir: path.join(stateDir, "packs"),
      authToken,
    });
    const orgGates = await loadOrgGates(orgGatesRef, stateDir, authToken, flags);
    const gates = mergeGates(orgGates, repoGates);
    const requireGates = Boolean(flags["require-gates"] || process.env.FACTORY_REQUIRE_GATES === "1");
    const lockPath = path.join(baseDir, "factory.lock");
    const lock = existsSync(lockPath)
      ? await readLockfile(lockPath)
      : await generateLockfile(factory, { baseDir });
    const ir = compileToCanonicalIR(factory, gates, lock);

    const allowUnsafeLocal = Boolean(flags["unsafe-local"]);
    const plugins = createDefaultPlugins(stateDir, baseDir, {
      requireDockerVerifier: !allowUnsafeLocal,
    });
    const gateBroker = new GateBroker([
      new BuiltinGateEvaluator(),
      new OpaWasmGateEvaluator(baseDir),
    ]);
    const extRegistry = await attachExternalPlugins(
      plugins,
      gateBroker,
      ir.factory.config.plugins,
      baseDir,
      stateDir,
      authToken,
    );
    const engine = new WorkflowEngine({
      stateDir,
      workspaceRoot: baseDir,
      cas: createArtifactRouter(stateDir, flags),
      gateBroker,
      plugins,
      subFactoryResolver: createSubFactoryResolver(stateDir, authToken, flags),
    });

    const port = typeof flags.port === "string" ? Number.parseInt(flags.port, 10) : undefined;
    const daemon = await startWatchDaemon({
      ir,
      engine,
      repoPath,
      stateDir,
      channelOverride: typeof flags.channel === "string" ? flags.channel : undefined,
      enableProxy: Boolean(flags.proxy),
      allowUnsafeLocal,
      requireIsolatedRuntime: true,
      requireGates,
      port,
      preventSleep: Boolean(flags["prevent-sleep"]),
    });

    console.log(`[watch] Watching "${ir.factory.metadata.name}". Press Ctrl+C to stop.`);
    await new Promise<void>((resolve) => {
      const onSig = () => {
        process.off("SIGINT", onSig);
        process.off("SIGTERM", onSig);
        resolve();
      };
      process.on("SIGINT", onSig);
      process.on("SIGTERM", onSig);
    });

    await daemon.stop();
    await extRegistry?.closeAll().catch(() => undefined);
    engine.store.close();
    return 0;
  }

  if (command === "plugin") {
    const sub = positionals[0];
    if (sub === "push") {
      const dirArg = positionals[1] ?? ".";
      const toRef = typeof flags.to === "string" ? flags.to : positionals[2];
      if (!toRef) {
        console.error("Usage: factory plugin push <pluginDir> --to <oci://...>");
        return 1;
      }
      const res = await pushOciPlugin(path.resolve(process.cwd(), dirArg), toRef, authToken);
      console.log(`Pushed OCI Plugin to ${res.ref}`);
      console.log(`  Digest: ${res.digest}`);
      console.log(`  Layers: ${res.layerCount}`);
      return 0;
    }

    if (sub === "pull") {
      const ref = positionals[1];
      if (!ref) {
        console.error("Usage: factory plugin pull <oci://...> [-o <destDir>]");
        return 1;
      }
      const destDir = path.resolve(
        process.cwd(),
        typeof flags.out === "string" ? flags.out : path.join(stateDir, "pulled-plugin"),
      );
      const res = await pullOciPlugin(ref, destDir, authToken);
      const manifest = await loadPluginManifest(res.pluginManifestPath);
      console.log(`Pulled OCI Plugin "${manifest.metadata.name}" (${res.digest})`);
      console.log(`  Kind:   ${manifest.spec.kind}`);
      console.log(`  Files:  ${res.extractedFiles.join(", ")}`);
      if (manifest.spec.requiredEnv.length > 0) {
        console.log(`  Env:    ${manifest.spec.requiredEnv.join(", ")}`);
      }
      return 0;
    }

    if (sub === "add") {
      const ref = positionals[1];
      if (!ref) {
        console.error("Usage: factory plugin add <oci://...|./pluginDir> [-f <factory.yaml>]");
        return 1;
      }
      const file = typeof flags.file === "string" ? flags.file : "factory.yaml";
      const factoryPath = path.resolve(process.cwd(), file);
      const baseDir = path.dirname(factoryPath);
      const factory = await loadFactoryFile(factoryPath);

      let pluginDir: string;
      if (ref.startsWith("oci://") || ref.startsWith("oci+http://")) {
        const cacheKey = createHash("sha256").update(ref).digest("hex").slice(0, 16);
        pluginDir = path.join(stateDir, "plugins", cacheKey);
        await pullOciPlugin(ref, pluginDir, authToken);
      } else {
        pluginDir = path.resolve(baseDir, ref);
      }

      const manifest = await loadPluginManifest(path.join(pluginDir, "plugin.yaml"));
      const existing = factory.config.plugins ?? [];
      const nextPlugins = [
        ...existing.filter((p) => p.name !== manifest.metadata.name),
        {
          kind: manifest.spec.kind,
          name: manifest.metadata.name,
          transport: manifest.spec.transport,
          uses: ref,
        },
      ];
      factory.config.plugins = nextPlugins;

      await writeFile(factoryPath, stringifyYaml(sanitizeManifestForYaml(factory)), "utf8");
      const lock = await generateLockfile(factory, { baseDir });
      await writeLockfile(path.join(baseDir, "factory.lock"), lock);

      console.log(
        `${glyph.ok} Added plugin "${manifest.metadata.name}" (${manifest.spec.kind}) -> ${path.relative(process.cwd(), factoryPath) || "factory.yaml"}`,
      );
      if (manifest.spec.requiredEnv.length > 0) {
        console.log(`  Required env: ${manifest.spec.requiredEnv.join(", ")}`);
      }
      return 0;
    }

    console.error(`Unknown plugin subcommand: "${String(sub)}" (expected push, pull, or add)`);
    return 1;
  }

  if (command === "pack") {
    const sub = positionals[0];
    if (sub === "build") {
      const file = typeof flags.file === "string" ? flags.file : "factory.yaml";
      const outDir = typeof flags.out === "string" ? flags.out : ".factory/pack-out";
      const version = typeof flags.version === "string" ? flags.version : "0.1.0";
      const pack = await buildOciPackFromFile(path.resolve(process.cwd(), file), version);
      const absOut = path.resolve(process.cwd(), outDir);
      await writeOciPackLayout(pack, absOut);
      console.log(`Built OCI Factory Pack (${pack.manifestDigest})`);
      console.log(`  Layers: ${pack.manifest.layers.length}`);
      console.log(`  Output: ${absOut}`);
      return 0;
    }

    if (sub === "push") {
      const file = typeof flags.file === "string" ? flags.file : "factory.yaml";
      const toRef = typeof flags.to === "string" ? flags.to : positionals[1];
      if (!toRef) {
        console.error("Usage: factory pack push -f <factory.yaml> --to <oci://...>");
        return 1;
      }
      const res = await pushOciPack(path.resolve(process.cwd(), file), toRef, authToken);
      console.log(`Pushed OCI Factory Pack to ${res.ref}`);
      console.log(`  Digest: ${res.digest}`);
      console.log(`  Layers: ${res.layerCount}`);
      return 0;
    }

    if (sub === "pull") {
      const ref = positionals[1];
      if (!ref) {
        console.error("Usage: factory pack pull <oci://...> [-o <destDir>] [--verify-cosign]");
        return 1;
      }
      if (flags["verify-cosign"]) {
        const verification = await verifyPackCosignSignature(ref, {
          publicKeyPath: typeof flags["cosign-key"] === "string" ? flags["cosign-key"] : undefined,
          certificateIdentityRegexp:
            typeof flags["cert-identity-regexp"] === "string"
              ? flags["cert-identity-regexp"]
              : undefined,
          certificateOidcIssuer:
            typeof flags["cert-oidc-issuer"] === "string"
              ? flags["cert-oidc-issuer"]
              : undefined,
        });
        if (!verification.verified) {
          console.error(`Cosign verification failed for ${ref}: ${verification.output}`);
          return 1;
        }
        console.log(`Cosign signature verified for ${ref}`);
      }
      const destDir = path.resolve(
        process.cwd(),
        typeof flags.out === "string" ? flags.out : path.join(stateDir, "pulled-pack"),
      );
      const res = await pullOciPack(ref, destDir, authToken);
      console.log(`Pulled OCI Factory Pack (${res.digest})`);
      console.log(`  Files:   ${res.extractedFiles.join(", ")}`);
      console.log(`  Factory: ${res.factoryPath}`);
      return 0;
    }

    console.error(`Unknown pack subcommand: "${String(sub)}" (expected build, push, or pull)`);
    return 1;
  }

  if (command === "validate") {
    const file = typeof flags.file === "string" ? flags.file : "factory.yaml";
    const factoryPath = path.resolve(process.cwd(), file);
    const gatesDir =
      typeof flags.gates === "string" ? path.resolve(process.cwd(), flags.gates) : undefined;

    const { factory, gates, inheritanceChain } = await resolveFactoryWithInheritance(factoryPath, {
      gatesDir,
      cacheDir: path.join(stateDir, "packs"),
      authToken,
    });

    const graphErrors = validateWorkflowGraph(factory);
    if (graphErrors.length > 0) {
      console.error("Validation failed:");
      for (const e of graphErrors) console.error(`  - ${e}`);
      return 1;
    }

    const ir = compileToCanonicalIR(factory, gates);
    console.log(`Valid Factory: ${ir.factory.metadata.name}`);
    if (inheritanceChain.length > 1) {
      console.log(`  Extends:    ${inheritanceChain.map((p) => path.basename(path.dirname(p))).join(" -> ")}`);
    }
    console.log(`  Steps:      ${ir.factory.config.workflow.steps.map((s) => `${s.id}(${s.kind})`).join(" -> ")}`);
    console.log(`  Sandboxes:  ${Object.keys(ir.factory.config.sandboxes).join(", ") || "none"}`);
    console.log(`  Gates:      ${ir.gates.map((g) => g.metadata.name).join(", ") || "none"}`);
    console.log(`  Publishers: ${ir.factory.config.publishers.map((p) => p.name).join(", ") || "none"}`);
    const extPlugins = ir.factory.config.plugins ?? [];
    if (extPlugins.length > 0) {
      console.log(`  Plugins:    ${extPlugins.map((p) => `${p.kind}:${p.name}`).join(", ")}`);
    }
    const hooksCfg = ir.factory.config.hooks;
    if (hooksCfg) {
      const activeHooks = Object.entries(hooksCfg)
        .filter(([, list]) => Array.isArray(list) && list.length > 0)
        .map(([ev, list]) => `${ev}(${list.length})`);
      if (activeHooks.length > 0) {
        console.log(`  Hooks:      ${activeHooks.join(", ")}`);
      }
    }
    return 0;
  }

  if (command === "lock") {
    const file = typeof flags.file === "string" ? flags.file : "factory.yaml";
    const factoryPath = path.resolve(process.cwd(), file);
    const baseDir = path.dirname(factoryPath);
    const { factory } = await resolveFactoryWithInheritance(factoryPath, {
      cacheDir: path.join(stateDir, "packs"),
      authToken,
    });
    const lock = await generateLockfile(factory, { baseDir });
    const outPath = path.resolve(
      process.cwd(),
      typeof flags.out === "string" ? flags.out : path.join(baseDir, "factory.lock"),
    );
    await writeLockfile(outPath, lock);
    console.log(`Wrote ${Object.keys(lock.entries).length} pinned digest(s) to ${outPath}`);
    return 0;
  }

  if (command === "run") {
    const ociPositional =
      positionals[0] &&
      (positionals[0].startsWith("oci://") || positionals[0].startsWith("oci+http://"))
        ? positionals[0]
        : undefined;
    const rawFile = ociPositional ?? (typeof flags.file === "string" ? flags.file : "factory.yaml");
    const repoPath = resolveRepoArg(flags.repo);

    let task: Task;
    try {
      task = await resolveTaskFromFlags(flags, repoPath);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }

    const factoryPath = await resolveOciOrLocalFactoryPath(
      rawFile,
      process.cwd(),
      stateDir,
      authToken,
      flags,
    );
    const baseDir = path.dirname(factoryPath);
    await loadDotEnv(baseDir);
    if (ociPositional) {
      const envCheck = await checkMissingEnvFromExample(baseDir);
      if (envCheck.missing.length > 0) {
        console.warn(
          `${ui.yellow("!")} Pulled OCI pack declares env var(s) in .env.example that are not set: ${envCheck.missing.join(", ")}`,
        );
      }
    }
    const gatesDir =
      typeof flags.gates === "string" ? path.resolve(process.cwd(), flags.gates) : undefined;
    const orgGatesRef =
      typeof flags["org-gates"] === "string" ? flags["org-gates"] : process.env.FACTORY_ORG_GATES;

    const { factory, gates: repoGates } = await resolveFactoryWithInheritance(factoryPath, {
      gatesDir,
      cacheDir: path.join(stateDir, "packs"),
      authToken,
    });
    const orgGates = await loadOrgGates(orgGatesRef, stateDir, authToken, flags);
    const gates = mergeGates(orgGates, repoGates);
    const requireGates = Boolean(flags["require-gates"] || process.env.FACTORY_REQUIRE_GATES === "1");

    const lockPath =
      typeof flags.lock === "string"
        ? path.resolve(process.cwd(), flags.lock)
        : path.join(baseDir, "factory.lock");

    let lock = existsSync(lockPath) ? await readLockfile(lockPath) : undefined;
    if (flags["frozen-lockfile"]) {
      if (!lock) {
        console.error(`--frozen-lockfile specified, but lockfile not found at ${lockPath}`);
        return 1;
      }
      const check = await verifyLockfile(factory, lock, { baseDir });
      if (!check.ok) {
        console.error("Lockfile verification failed:");
        for (const err of check.errors) console.error(`  - ${err}`);
        return 1;
      }
    } else if (!lock) {
      lock = await generateLockfile(factory, { baseDir });
    }

    const allowUnsafeLocal = Boolean(flags["unsafe-local"]);
    if (allowUnsafeLocal) {
      console.warn(
        `${ui.yellow("!")} --unsafe-local enabled: local sandboxes/verifiers run directly on the host (SLSA L0, untrusted).`,
      );
    }

    const ir = compileToCanonicalIR(factory, gates, lock);
    const plugins = createDefaultPlugins(stateDir, baseDir, {
      requireDockerVerifier: !allowUnsafeLocal,
    });
    const gateBroker = new GateBroker([
      new BuiltinGateEvaluator(),
      new OpaWasmGateEvaluator(baseDir),
    ]);
    const extRegistry = await attachExternalPlugins(
      plugins,
      gateBroker,
      ir.factory.config.plugins,
      baseDir,
      stateDir,
      authToken,
    );
    const engine = new WorkflowEngine({
      stateDir,
      workspaceRoot: baseDir,
      cas: createArtifactRouter(stateDir, flags),
      gateBroker,
      plugins,
      subFactoryResolver: createSubFactoryResolver(stateDir, authToken, flags),
    });

    try {
      const enableProxy = Boolean(flags.proxy);
      const channelOverride = typeof flags.channel === "string" ? flags.channel : undefined;
      const summary = await engine.run(ir, task, {
        onEvent: printEvent,
        repoPath,
        repoId: typeof flags["gh-repo"] === "string" ? flags["gh-repo"] : undefined,
        enableProxy,
        channelOverride,
        allowUnsafeLocal,
        requireIsolatedRuntime: true,
        requireGates,
      });
      const meteredByProxy = enableProxy || Boolean(ir.factory.config.workflow.budget?.enforceProxyMetering);
      console.log(`\nRun ${summary.run.id}: ${summary.run.status}`);
      console.log(`  Signed Attestations: ${summary.attestationCount}`);
      console.log(`  Gate Verdict:        ${summary.gateVerdict}`);
      console.log(
        `  Cost (USD):          $${summary.run.totalCostUsd.toFixed(4)} (${meteredByProxy ? "control-plane-proxy" : "advisory"})`,
      );
      if (summary.run.status === "AWAITING_HUMAN" && summary.run.resumeToken) {
        await printAwaitingHumanGuide({
          run: summary.run,
          artifacts: summary.artifacts,
          cas: engine.cas,
          stateDir,
        });
      }
      for (const pub of summary.publications) {
        console.log(`  Published (${pub.publisherName}): ${pub.url ?? pub.publishId}`);
      }
      if (summary.run.errorMessage) {
        console.error(`  Error: ${summary.run.errorMessage}`);
      }
      const otlpEndpoint =
        typeof flags["otlp-endpoint"] === "string"
          ? flags["otlp-endpoint"]
          : process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      if (otlpEndpoint) {
        const steps = engine.store.getStepExecutions(summary.run.id);
        const gates = engine.store.getGateDecisions(summary.run.id);
        const atts = engine.store.getAttestations(summary.run.id);
        const ledger = engine.ledger.buildSummaryView(summary.run.id, atts);
        await exportOtlpTraceHttp({
          endpoint: otlpEndpoint,
          payload: buildOtlpTracePayload({ run: summary.run, steps, gates, ledger }),
        }).catch(() => undefined);
      }
      return summary.run.status === "SUCCEEDED" || summary.run.status === "AWAITING_HUMAN" ? 0 : 1;
    } finally {
      await extRegistry?.closeAll().catch(() => undefined);
      engine.store.close();
    }
  }

  if (command === "resume") {
    const workspaceRoot =
      typeof flags.workspace === "string"
        ? path.resolve(process.cwd(), flags.workspace)
        : process.cwd();
    await loadDotEnv(workspaceRoot);

    const allowUnsafeLocal = Boolean(flags["unsafe-local"]);
    const plugins = createDefaultPlugins(stateDir, workspaceRoot, {
      requireDockerVerifier: !allowUnsafeLocal,
    });
    const gateBroker = new GateBroker([
      new BuiltinGateEvaluator(),
      new OpaWasmGateEvaluator(workspaceRoot),
    ]);
    const engine = new WorkflowEngine({
      stateDir,
      workspaceRoot,
      cas: createArtifactRouter(stateDir, flags),
      gateBroker,
      plugins,
      subFactoryResolver: createSubFactoryResolver(stateDir, authToken, flags),
    });

    let extRegistry: LoadedExternalPlugins | undefined;
    try {
      let runId = positionals[0];
      let token = typeof flags.token === "string" ? flags.token : undefined;
      let approved = flags.reject ? false : true;
      let wantsRevise = Boolean(flags.revise);
      let reviseFeedback =
        typeof flags.revise === "string"
          ? flags.revise
          : flags.revise === true
            ? (typeof flags.answer === "string" ? flags.answer : "Human requested revisions")
            : undefined;

      let responsePayload: Record<string, unknown> | string | undefined;
      if (typeof flags.response === "string") {
        const raw = await readFile(path.resolve(process.cwd(), flags.response), "utf8");
        try {
          responsePayload = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          responsePayload = raw;
        }
      } else if (typeof flags.answer === "string") {
        responsePayload = flags.answer;
      }

      const hasExplicitDecision = Boolean(
        flags.approve || flags.reject || flags.revise || flags.answer || flags.response,
      );

      // Interactive / auto-discover flow when runId, token, or decision is omitted
      let existingRun = runId ? engine.store.getRun(runId) : undefined;
      if (!runId) {
        const pausedRuns = engine.store
          .listRuns(50)
          .filter((r) => r.status === "AWAITING_HUMAN" && r.resumeToken);
        if (pausedRuns.length === 0) {
          console.log("No paused runs awaiting human approval.");
          return 0;
        }
        if (pausedRuns.length === 1 || !process.stdin.isTTY) {
          existingRun = pausedRuns[0]!;
          runId = existingRun.id;
        } else {
          railIntro("open-factory", `resume paused run (${pausedRuns.length} waiting)`);
          runId = await askVertical(
            "Select a paused run to review",
            pausedRuns.map((r) => ({
              value: r.id,
              label: r.id,
              hint: `${r.factoryName} · step "${r.currentStepId ?? "approve"}" · ${r.task.title}`,
            })),
          );
          existingRun = pausedRuns.find((r) => r.id === runId);
        }
      }

      if (!existingRun) {
        console.error(`Run "${runId}" not found.`);
        return 1;
      }

      if (!token && existingRun.resumeToken) {
        token = existingRun.resumeToken;
      }
      if (!token) {
        console.error(`Run "${runId}" is not awaiting human approval (status=${existingRun.status}).`);
        return 1;
      }

      if (!hasExplicitDecision && process.stdin.isTTY) {
        // Reconstruct outputs to show preview before asking for decision
        const priorArtifacts: Record<string, ArtifactRef> = {};
        for (const s of engine.store.getStepExecutions(existingRun.id)) {
          for (const [k, ref] of Object.entries(s.outputs)) {
            priorArtifacts[`${s.stepId}.${k}`] = ref;
            priorArtifacts[k] = ref;
          }
        }
        await printAwaitingHumanGuide({
          run: existingRun,
          artifacts: priorArtifacts,
          cas: engine.cas,
          stateDir,
        });

        const pausedStep = existingRun.ir.factory.config.workflow.steps.find(
          (s) => s.id === existingRun!.currentStepId,
        );
        const loopTo = pausedStep && pausedStep.kind === "approve" ? pausedStep.onReject?.loopTo : undefined;

        const decision = await askVertical<"approve" | "answer" | "revise" | "reject">(
          `Decision for "${existingRun.currentStepId ?? "approve"}"`,
          [
            { value: "approve", label: "approve", hint: "continue to the next step" },
            { value: "answer", label: "approve + answer", hint: "attach clarifying answers as answers.txt" },
            ...(loopTo
              ? [
                  {
                    value: "revise" as const,
                    label: "revise",
                    hint: `loop back to "${loopTo}" with revision feedback`,
                  },
                ]
              : []),
            { value: "reject", label: "reject", hint: "stop the run" },
          ],
        );

        if (decision === "approve") {
          approved = true;
        } else if (decision === "answer") {
          approved = true;
          responsePayload = await askText("Clarifying answers", "");
        } else if (decision === "revise") {
          approved = false;
          wantsRevise = true;
          reviseFeedback = await askText(`Revision feedback for "${loopTo}"`, "");
        } else {
          approved = false;
        }
      }

      if (existingRun.ir.factory.config.plugins?.length) {
        extRegistry = await attachExternalPlugins(
          plugins,
          gateBroker,
          existingRun.ir.factory.config.plugins,
          workspaceRoot,
          stateDir,
          authToken,
        );
      }

      const channelOverride = typeof flags.channel === "string" ? flags.channel : undefined;
      const summary = await engine.resume(runId, token, approved, {
        onEvent: printEvent,
        enableProxy: Boolean(flags.proxy),
        channelOverride,
        responsePayload,
        revise: wantsRevise,
        feedback: reviseFeedback,
        allowUnsafeLocal,
        requireIsolatedRuntime: true,
      });
      console.log(`\nResumed Run ${summary.run.id}: ${summary.run.status}`);
      console.log(`  Gate Verdict:        ${summary.gateVerdict}`);
      if (summary.run.status === "AWAITING_HUMAN" && summary.run.resumeToken) {
        await printAwaitingHumanGuide({
          run: summary.run,
          artifacts: summary.artifacts,
          cas: engine.cas,
          stateDir,
        });
      }
      for (const pub of summary.publications) {
        console.log(`  Published (${pub.publisherName}): ${pub.url ?? pub.publishId}`);
      }
      const otlpEndpoint =
        typeof flags["otlp-endpoint"] === "string"
          ? flags["otlp-endpoint"]
          : process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      if (otlpEndpoint) {
        const steps = engine.store.getStepExecutions(summary.run.id);
        const gates = engine.store.getGateDecisions(summary.run.id);
        const atts = engine.store.getAttestations(summary.run.id);
        const ledger = engine.ledger.buildSummaryView(summary.run.id, atts);
        await exportOtlpTraceHttp({
          endpoint: otlpEndpoint,
          payload: buildOtlpTracePayload({ run: summary.run, steps, gates, ledger }),
        }).catch(() => undefined);
      }
      return summary.run.status === "SUCCEEDED" || summary.run.status === "AWAITING_HUMAN" ? 0 : 1;
    } catch (err) {
      if (err instanceof PromptCancelledError) {
        console.log(`${glyph.railEnd}  ${ui.dim("cancelled")}\n`);
        return 130;
      }
      throw err;
    } finally {
      await extRegistry?.closeAll().catch(() => undefined);
      engine.store.close();
    }
  }

  if (command === "replay") {
    const sourceRunId = positionals[0];
    const fromStep = typeof flags.from === "string" ? flags.from : undefined;
    if (!sourceRunId || !fromStep) {
      console.error("Usage: factory replay <runId> --from <stepId>");
      return 1;
    }

    const workspaceRoot =
      typeof flags.workspace === "string"
        ? path.resolve(process.cwd(), flags.workspace)
        : process.cwd();
    await loadDotEnv(workspaceRoot);

    const allowUnsafeLocal = Boolean(flags["unsafe-local"]);
    const plugins = createDefaultPlugins(stateDir, workspaceRoot, {
      requireDockerVerifier: !allowUnsafeLocal,
    });
    const gateBroker = new GateBroker([
      new BuiltinGateEvaluator(),
      new OpaWasmGateEvaluator(workspaceRoot),
    ]);
    const engine = new WorkflowEngine({
      stateDir,
      workspaceRoot,
      cas: createArtifactRouter(stateDir, flags),
      gateBroker,
      plugins,
      subFactoryResolver: createSubFactoryResolver(stateDir, authToken, flags),
    });

    let extRegistry: LoadedExternalPlugins | undefined;
    try {
      const existingRun = engine.store.getRun(sourceRunId);
      if (existingRun?.ir.factory.config.plugins?.length) {
        extRegistry = await attachExternalPlugins(
          plugins,
          gateBroker,
          existingRun.ir.factory.config.plugins,
          workspaceRoot,
          stateDir,
          authToken,
        );
      }
      const summary = await engine.replay(sourceRunId, fromStep, {
        onEvent: printEvent,
        enableProxy: Boolean(flags.proxy),
        allowUnsafeLocal,
        requireIsolatedRuntime: true,
      });
      console.log(`\nReplay Run ${summary.run.id}: ${summary.run.status}`);
      console.log(`  Replayed From:       ${sourceRunId} @ ${fromStep}`);
      console.log(`  Signed Attestations: ${summary.attestationCount}`);
      console.log(`  Gate Verdict:        ${summary.gateVerdict}`);
      return summary.run.status === "SUCCEEDED" ? 0 : 1;
    } finally {
      await extRegistry?.closeAll().catch(() => undefined);
      engine.store.close();
    }
  }

  if (command === "inspect") {
    const runId = positionals[0];
    if (!runId) {
      console.error("Usage: factory inspect <runId>");
      return 1;
    }
    const store = new ControlPlaneStore(path.join(stateDir, "control-plane.db"));
    const signer = LedgerSigner.loadOrCreate(path.join(stateDir, "keys"));
    try {
      const run = store.getRun(runId);
      if (!run) {
        console.error(`Run "${runId}" not found.`);
        return 1;
      }
      const steps = store.getStepExecutions(runId);
      const attestations = store.getAttestations(runId);
      const ledgerView = signer.buildSummaryView(runId, attestations);
      const gates = store.getGateDecisions(runId);
      const pubs = store.getPublications(runId);

      console.log(`Run:      ${run.id} (${run.status})`);
      console.log(`Factory:  ${run.factoryName}`);
      console.log(`Task:     ${run.task.id} — ${run.task.title}`);
      if (run.parentRunId) {
        console.log(`Replayed: from ${run.parentRunId} @ ${run.replayedFromStep}`);
      }
      if (run.resumeToken) {
        console.log(`Resume:   --token ${run.resumeToken}`);
      }
      console.log(`Cost USD: $${run.totalCostUsd.toFixed(4)} (advisory)`);
      const cas = createArtifactRouter(stateDir, flags);
      const collectedArtifacts: Record<string, ArtifactRef> = {};
      console.log(`\nSteps (${steps.length}):`);
      for (const s of steps) {
        const uniqueOuts = new Map<string, ArtifactRef>();
        for (const [k, ref] of Object.entries(s.outputs)) {
          collectedArtifacts[`${s.stepId}.${k}`] = ref;
          collectedArtifacts[k] = ref;
          if (!uniqueOuts.has(ref.digest)) uniqueOuts.set(ref.digest, ref);
        }
        console.log(
          `  - ${s.stepId} [${s.stepKind}] iter=${s.iteration} status=${s.status} outputs=${uniqueOuts.size}`,
        );
        for (const ref of uniqueOuts.values()) {
          const localPath = cas.resolveLocalPath(ref);
          const relPath = path.relative(process.cwd(), localPath) || localPath;
          console.log(`      ${ref.name} -> ${relPath}`);
        }
      }
      console.log(
        `\nLedger: SLSA L${ledgerView.slsaBuildLevel} | ${ledgerView.verifiedSignerCount}/${attestations.length} verified Ed25519 attestations`,
      );
      for (const a of attestations) {
        const valid = signer.verifyAttestation(a) ? "VALID" : "INVALID";
        console.log(`  - ${a.id} [${valid}] ${a.stepId} -> ${a.statement.predicateType}`);
      }
      if (gates.length > 0) {
        console.log(`\nGate Decisions (${gates.length}):`);
        for (const g of gates) {
          console.log(`  - ${g.publisherName}/${g.gateName}: ${g.decision.verdict}`);
        }
      }
      if (pubs.length > 0) {
        console.log(`\nPublications (${pubs.length}):`);
        for (const p of pubs) {
          console.log(`  - ${p.publisherName}: ${p.result.url ?? p.result.publishId}`);
        }
      }
      if (run.status === "AWAITING_HUMAN" && run.resumeToken) {
        await printAwaitingHumanGuide({
          run,
          artifacts: collectedArtifacts,
          cas,
          stateDir,
        });
      }
      if (typeof flags["export-sigstore"] === "string") {
        const exportDir = path.resolve(process.cwd(), flags["export-sigstore"]);
        await mkdir(exportDir, { recursive: true });
        for (const a of attestations) {
          const bundle = signer.exportSigstoreBundle(a);
          const outFile = path.join(exportDir, `${a.id}.sigstore.json`);
          await writeFile(outFile, JSON.stringify(bundle, null, 2), "utf8");
        }
        console.log(`\nExported ${attestations.length} Sigstore v0.3 DSSE bundle(s) to ${exportDir}`);
      }
      if (typeof flags["export-otlp"] === "string") {
        const outPath = path.resolve(process.cwd(), flags["export-otlp"]);
        await mkdir(path.dirname(outPath), { recursive: true });
        const payload = buildOtlpTracePayload({ run, steps, gates, ledger: ledgerView });
        await writeFile(outPath, JSON.stringify(payload, null, 2), "utf8");
        console.log(`\nExported OpenTelemetry OTLP trace JSON to ${outPath}`);
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (command === "runs") {
    const store = new ControlPlaneStore(path.join(stateDir, "control-plane.db"));
    try {
      const runs = store.listRuns(20);
      if (runs.length === 0) {
        console.log("No runs recorded.");
        return 0;
      }
      for (const r of runs) {
        console.log(
          `${r.id}  ${r.status.padEnd(15)}  ${r.factoryName}  ${r.task.title}  ($${r.totalCostUsd.toFixed(2)})`,
        );
      }
      return 0;
    } finally {
      store.close();
    }
  }

  console.error(`Unknown command: ${command}`);
  printUsage();
  return 1;
}
