import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  SPI_VERSION,
  TaskSchema,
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
  WorkflowEngine,
  type ControlPlanePlugins,
  type EngineEvent,
} from "@open-factory/core";
import { OpaWasmGateEvaluator } from "@open-factory/gate-opa-wasm";
import {
  buildOciPackFromFile,
  compileToCanonicalIR,
  generateLockfile,
  loadTaskFile,
  pullOciPack,
  pushOciPack,
  readLockfile,
  resolveFactoryWithInheritance,
  validateWorkflowGraph,
  verifyLockfile,
  writeLockfile,
  writeOciPackLayout,
} from "@open-factory/pack";
import { GithubPrPublisherDriver } from "@open-factory/publisher-github-pr";
import { DockerSandboxDriver, LocalProcessSandboxDriver } from "@open-factory/sandbox-docker";
import { TestcontainersVerifierDriver } from "@open-factory/verifier-testcontainers";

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
      resumeToken: `approve_${randomUUID().slice(0, 10)}`,
      summary: { prompt: req.prompt ?? "Manual approval required" },
    };
  }
}

function createDefaultPlugins(stateDir: string, workspaceRoot: string): ControlPlanePlugins {
  const verifier = new TestcontainersVerifierDriver();
  const manualApprover = new ManualApprovalWorkerDriver();
  return {
    sandboxes: new Map<string, SandboxDriver>([
      ["docker", new DockerSandboxDriver()],
      ["local", new LocalProcessSandboxDriver(workspaceRoot)],
    ]),
    workers: new Map<string, WorkerDriver>([["manual-approval", manualApprover]]),
    verifiers: new Map([
      ["testcontainers", verifier],
      ["default", verifier],
    ]),
    publishers: new Map([
      ["github-pr", new GithubPrPublisherDriver(path.join(stateDir, "publications"))],
    ]),
  };
}

function printEvent(ev: EngineEvent): void {
  const prefix = ev.stepId ? `[${ev.runId} | ${ev.stepId}]` : `[${ev.runId}]`;
  console.log(`${prefix} ${ev.message}`);
}

function printUsage(): void {
  console.log(`open-factory (v0.1) — OSS Software Factory Framework CLI

Usage:
  factory validate -f <factory.yaml> [--gates <dir>]
  factory lock     -f <factory.yaml> [-o <factory.lock>]
  factory run      -f <factory.yaml> (-t <task.json> | --prompt "<text>" | --issue <num>) [--repo <dir>] [--gates <dir>] [--lock <factory.lock>] [--frozen-lockfile] [--state-dir .factory]
  factory resume   <runId> --token <resumeToken> [--approve | --reject] [--state-dir .factory]
  factory replay   <runId> --from <stepId> [--workspace <dir>] [--state-dir .factory]
  factory inspect  <runId> [--state-dir .factory]
  factory runs     [--state-dir .factory]
  factory pack     build -f <factory.yaml> -o <outDir> [--version 0.1.0]
  factory pack     push  -f <factory.yaml> --to <oci://...> [--token <bearer>]
  factory pack     pull  <oci://...> [-o <destDir>] [--token <bearer>]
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
    if (typeof flags["gh-repo"] === "string") {
      ghArgs.push("--repo", flags["gh-repo"]);
    }
    const { stdout } = await execFileAsync("gh", ghArgs, {
      cwd: repoPath ?? process.cwd(),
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

  const stateDir = path.resolve(
    process.cwd(),
    typeof flags["state-dir"] === "string" ? flags["state-dir"] : ".factory",
  );
  const authToken =
    typeof flags.token === "string"
      ? flags.token
      : process.env.FACTORY_OCI_TOKEN ?? process.env.GITHUB_TOKEN;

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
        console.error("Usage: factory pack pull <oci://...> [-o <destDir>]");
        return 1;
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
    const file = typeof flags.file === "string" ? flags.file : "factory.yaml";
    const repoPath =
      typeof flags.repo === "string" ? path.resolve(process.cwd(), flags.repo) : undefined;

    let task: Task;
    try {
      task = await resolveTaskFromFlags(flags, repoPath);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }

    const factoryPath = path.resolve(process.cwd(), file);
    const baseDir = path.dirname(factoryPath);
    const gatesDir =
      typeof flags.gates === "string" ? path.resolve(process.cwd(), flags.gates) : undefined;

    const { factory, gates } = await resolveFactoryWithInheritance(factoryPath, {
      gatesDir,
      cacheDir: path.join(stateDir, "packs"),
      authToken,
    });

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

    const ir = compileToCanonicalIR(factory, gates, lock);
    const engine = new WorkflowEngine({
      stateDir,
      workspaceRoot: baseDir,
      gateBroker: new GateBroker([
        new BuiltinGateEvaluator(),
        new OpaWasmGateEvaluator(baseDir),
      ]),
      plugins: createDefaultPlugins(stateDir, baseDir),
    });

    try {
      const summary = await engine.run(ir, task, { onEvent: printEvent, repoPath });
      console.log(`\nRun ${summary.run.id}: ${summary.run.status}`);
      console.log(`  Signed Attestations: ${summary.attestationCount}`);
      console.log(`  Gate Verdict:        ${summary.gateVerdict}`);
      console.log(`  Advisory Cost (USD): $${summary.run.totalCostUsd.toFixed(4)}`);
      if (summary.run.status === "AWAITING_HUMAN" && summary.run.resumeToken) {
        console.log(
          `  Resume Command:      factory resume ${summary.run.id} --token ${summary.run.resumeToken} --approve`,
        );
      }
      for (const pub of summary.publications) {
        console.log(`  Published (${pub.publisherName}): ${pub.url ?? pub.publishId}`);
      }
      if (summary.run.errorMessage) {
        console.error(`  Error: ${summary.run.errorMessage}`);
      }
      return summary.run.status === "SUCCEEDED" || summary.run.status === "AWAITING_HUMAN" ? 0 : 1;
    } finally {
      engine.store.close();
    }
  }

  if (command === "resume") {
    const runId = positionals[0];
    const token = typeof flags.token === "string" ? flags.token : undefined;
    if (!runId || !token) {
      console.error("Usage: factory resume <runId> --token <resumeToken> [--approve | --reject]");
      return 1;
    }
    const approved = flags.reject ? false : true;
    const workspaceRoot =
      typeof flags.workspace === "string"
        ? path.resolve(process.cwd(), flags.workspace)
        : process.cwd();

    const engine = new WorkflowEngine({
      stateDir,
      workspaceRoot,
      gateBroker: new GateBroker([
        new BuiltinGateEvaluator(),
        new OpaWasmGateEvaluator(workspaceRoot),
      ]),
      plugins: createDefaultPlugins(stateDir, workspaceRoot),
    });

    try {
      const summary = await engine.resume(runId, token, approved, { onEvent: printEvent });
      console.log(`\nResumed Run ${summary.run.id}: ${summary.run.status}`);
      console.log(`  Gate Verdict:        ${summary.gateVerdict}`);
      for (const pub of summary.publications) {
        console.log(`  Published (${pub.publisherName}): ${pub.url ?? pub.publishId}`);
      }
      return summary.run.status === "SUCCEEDED" ? 0 : 1;
    } finally {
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

    const engine = new WorkflowEngine({
      stateDir,
      workspaceRoot,
      gateBroker: new GateBroker([
        new BuiltinGateEvaluator(),
        new OpaWasmGateEvaluator(workspaceRoot),
      ]),
      plugins: createDefaultPlugins(stateDir, workspaceRoot),
    });

    try {
      const summary = await engine.replay(sourceRunId, fromStep, { onEvent: printEvent });
      console.log(`\nReplay Run ${summary.run.id}: ${summary.run.status}`);
      console.log(`  Replayed From:       ${sourceRunId} @ ${fromStep}`);
      console.log(`  Signed Attestations: ${summary.attestationCount}`);
      console.log(`  Gate Verdict:        ${summary.gateVerdict}`);
      return summary.run.status === "SUCCEEDED" ? 0 : 1;
    } finally {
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
      console.log(`\nSteps (${steps.length}):`);
      for (const s of steps) {
        console.log(
          `  - ${s.stepId} [${s.stepKind}] iter=${s.iteration} status=${s.status} outputs=${Object.keys(s.outputs).length}`,
        );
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
