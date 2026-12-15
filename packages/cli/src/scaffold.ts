import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  API_VERSION,
  type FactoryManifest,
  type GateManifest,
  type HookAction,
  type HooksConfig,
  type PublisherConfig,
  type SandboxConfig,
  type TriggerConfig,
  type WorkStep,
  type WorkflowStep,
} from "@open-factory/spec";
import {
  generateLockfile,
  loadFactoryFile,
  stringifyYaml,
  validateWorkflowGraph,
  writeLockfile,
} from "@open-factory/pack";
import {
  detectLocalContext,
  sendTestSlackPing,
  upsertDotEnv,
  writeDotEnvExample,
} from "./env.js";
import {
  PromptCancelledError,
  askConfirm,
  askInline,
  askMulti,
  askText,
  askVertical,
  glyph,
  railIntro,
  railLine,
  railOutro,
  railStepDone,
  railStepStart,
  ui,
} from "./prompts.js";

const execFileAsync = promisify(execFile);

export type SandboxDriverChoice = "local" | "docker" | "firecracker";
export type CodingAgentChoice = "claude" | "codex" | "gemini";
export type TestRunnerChoice = "node" | "pytest" | "go" | "cargo";
export type PresetChoice = "spec-to-pr" | "bugfix" | "code-review" | "plan-to-pr" | "minimal";
export type TriggerKindChoice =
  | "manual"
  | "github-issue-labeled"
  | "url-watch"
  | "git-watch"
  | "file-watch"
  | "webhook"
  | "cron";

function slugify(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "my-factory"
  );
}

function uniqueStepId(base: string, steps: WorkflowStep[]): string {
  if (!steps.some((s) => s.id === base)) return base;
  let n = 2;
  while (steps.some((s) => s.id === `${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

function formatTriggerLabel(triggers: TriggerConfig[]): string {
  if (triggers.length === 0) return "manual";
  return triggers
    .map((t) => {
      if (t.type === "github-issue-labeled") {
        const lbl = typeof t.match?.label === "string" ? t.match.label : "ai-ready";
        return `github-issue:${lbl}`;
      }
      if (t.type === "url-watch") {
        const u = typeof t.match?.url === "string" ? t.match.url : "url";
        return `url-watch:${u.replace(/^https?:\/\//, "").slice(0, 28)}`;
      }
      if (t.type === "git-watch") {
        const b = typeof t.match?.branch === "string" ? t.match.branch : "main";
        return `git-watch:${b}`;
      }
      if (t.type === "file-watch") {
        const p = typeof t.match?.path === "string" ? t.match.path : "./specs";
        return `file-watch:${p}`;
      }
      if (t.type === "webhook") {
        const route = typeof t.match?.path === "string" ? t.match.path : "/trigger";
        return `webhook:${route}`;
      }
      if (t.type === "cron") {
        const sched = typeof t.match?.schedule === "string" ? t.match.schedule : "30m";
        return `cron:${sched}`;
      }
      return "manual";
    })
    .join(" + ");
}

export function formatPipeline(steps: WorkflowStep[], triggers: TriggerConfig[] = []): string {
  const parts: string[] = [`${glyph.radioOff} start ${ui.dim(`(${formatTriggerLabel(triggers)})`)}`];
  if (steps.length === 0) {
    parts.push(ui.dim("(no steps yet)"));
    return parts.join(` ${glyph.arrow} `);
  }
  for (const step of steps) {
    if (step.kind === "work") {
      parts.push(`${ui.dim("[work]")} ${ui.bold(step.id)}`);
    } else if (step.kind === "approve") {
      const loop = step.onReject ? ui.yellow(` ↺ ${step.onReject.loopTo}`) : "";
      parts.push(`${ui.dim("(approve)")} ${ui.cyan(step.id)}${loop}`);
    } else if (step.kind === "verify") {
      const loop = step.onFailure ? ui.yellow(` ↺ ${step.onFailure.loopTo}`) : "";
      parts.push(`${ui.dim("[verify]")} ${ui.bold(step.id)}${loop}`);
    } else if (step.kind === "factory") {
      parts.push(`${ui.dim("{factory}")} ${ui.bold(step.id)}`);
    }
  }
  return parts.join(` ${glyph.arrow} `);
}

function autoInputsForStep(
  kind: "spec" | "plan" | "implement" | "review" | "container" | "approve" | "verify" | "factory",
  steps: WorkflowStep[],
): string[] {
  const inputs: string[] = [];
  if (
    kind === "spec" ||
    kind === "plan" ||
    kind === "implement" ||
    kind === "review" ||
    kind === "container" ||
    kind === "factory"
  ) {
    inputs.push("task", "repo");
    for (const s of steps) {
      if (s.kind === "work" || s.kind === "factory") {
        for (const o of s.outputs) inputs.push(`${s.id}.${o}`);
      } else if (s.kind === "approve") {
        inputs.push(`${s.id}.answers`);
      }
    }
    return Array.from(new Set(inputs));
  }

  if (kind === "approve") {
    inputs.push("task");
    const lastProducer = [...steps]
      .reverse()
      .find((s) => (s.kind === "work" || s.kind === "factory") && s.outputs.length > 0);
    if (lastProducer && (lastProducer.kind === "work" || lastProducer.kind === "factory")) {
      inputs.push(`${lastProducer.id}.${lastProducer.outputs[0]}`);
    }
    return inputs;
  }

  // verify
  inputs.push("repo");
  const lastImpl =
    [...steps]
      .reverse()
      .find((s): s is WorkStep => s.kind === "work" && s.outputs.includes("changes")) ??
    [...steps].reverse().find((s) => s.kind === "work" || s.kind === "factory");
  if (lastImpl && (lastImpl.kind === "work" || lastImpl.kind === "factory") && lastImpl.outputs[0]) {
    inputs.push(`${lastImpl.id}.${lastImpl.outputs[0]}`);
  }
  return inputs;
}

export function holdoutTemplates(runner: TestRunnerChoice): {
  manifest: {
    mode: "blackbox-scenarios";
    runner: "command";
    command: string[];
    expectedTests: number;
    feedbackMode: "count";
    sandboxImage: string;
    scenarios: Array<{ name: string; stdin: string; expectStdout: string; expectExitCode: number }>;
  };
  testFile: { name: string; content: string };
} {
  if (runner === "pytest") {
    return {
      manifest: {
        mode: "blackbox-scenarios",
        runner: "command",
        command: ["python3", "-c", "import sys; print(sys.stdin.read().strip())"],
        expectedTests: 1,
        feedbackMode: "count",
        sandboxImage: "python:3.12-slim",
        scenarios: [
          {
            name: "hidden black-box acceptance scenario",
            stdin: "ok",
            expectStdout: "ok",
            expectExitCode: 0,
          },
        ],
      },
      testFile: {
        name: "README.md",
        content: `# Black-Box Holdout Scenarios\n\nEdit \`holdout.json\` to invoke your candidate CLI or module via stdin/stdout JSON.\nHoldout files are never copied into the candidate container; assertions run strictly in the Control Plane.\n`,
      },
    };
  }
  if (runner === "go") {
    return {
      manifest: {
        mode: "blackbox-scenarios",
        runner: "command",
        command: ["sh", "-c", "cat"],
        expectedTests: 1,
        feedbackMode: "count",
        sandboxImage: "golang:1.23-alpine",
        scenarios: [
          {
            name: "hidden black-box acceptance scenario",
            stdin: "ok",
            expectStdout: "ok",
            expectExitCode: 0,
          },
        ],
      },
      testFile: {
        name: "README.md",
        content: `# Black-Box Holdout Scenarios\n\nEdit \`holdout.json\` to invoke your candidate binary via stdin/stdout JSON.\nHoldout files are never copied into the candidate container; assertions run strictly in the Control Plane.\n`,
      },
    };
  }
  if (runner === "cargo") {
    return {
      manifest: {
        mode: "blackbox-scenarios",
        runner: "command",
        command: ["sh", "-c", "cat"],
        expectedTests: 1,
        feedbackMode: "count",
        sandboxImage: "rust:1.83-slim",
        scenarios: [
          {
            name: "hidden black-box acceptance scenario",
            stdin: "ok",
            expectStdout: "ok",
            expectExitCode: 0,
          },
        ],
      },
      testFile: {
        name: "README.md",
        content: `# Black-Box Holdout Scenarios\n\nEdit \`holdout.json\` to invoke your candidate binary via stdin/stdout JSON.\nHoldout files are never copied into the candidate container; assertions run strictly in the Control Plane.\n`,
      },
    };
  }
  return {
    manifest: {
      mode: "blackbox-scenarios",
      runner: "command",
      command: ["node", "-e", "process.stdin.resume(); let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>process.stdout.write(d.trim()));"],
      expectedTests: 1,
      feedbackMode: "count",
      sandboxImage: "node:22-alpine",
      scenarios: [
        {
          name: "hidden black-box acceptance scenario",
          stdin: "ok",
          expectStdout: "ok",
          expectExitCode: 0,
        },
      ],
    },
    testFile: {
      name: "README.md",
      content: `# Black-Box Holdout Scenarios\n\nEdit \`holdout.json\` to invoke your candidate CLI (\`runner: "command"\`) or ESM export (\`runner: "node-esm"\`).\nHoldout files are never copied into the candidate container; assertions run strictly in the Control Plane.\n`,
    },
  };
}

export function makeSandboxConfig(driver: SandboxDriverChoice, agent: CodingAgentChoice): SandboxConfig {
  if (driver === "docker") {
    return {
      driver: "docker",
      image: "node:22-slim",
      egress: "deny-all",
      env: { FACTORY_AGENT: agent },
    };
  }
  if (driver === "firecracker") {
    return {
      driver: "firecracker",
      image: "/var/lib/open-factory/rootfs.ext4",
      egress: "deny-all",
      env: { FACTORY_AGENT: agent },
    };
  }
  return {
    driver: "local",
    image: "local:node",
    egress: "allowlist",
    env: { FACTORY_AGENT: agent },
  };
}

export function defaultReleaseGate(
  name: string,
  engine: "builtin" | "opa-wasm",
  hasVerify: boolean,
  requireSlsaL3 = false,
): GateManifest {
  if (engine === "opa-wasm") {
    return {
      apiVersion: API_VERSION,
      kind: "Gate",
      metadata: { name, labels: {} },
      spec: {
        selector: { matchPublisher: "github-pr" },
        engine: "opa-wasm",
        wasmPath: "./policy.wasm",
        requiredPredicates: [
          "https://slsa.dev/provenance/v1",
          ...(hasVerify ? ["https://factory.oss/eval-summary/v1"] : []),
        ],
        rules: [],
      },
    };
  }

  return {
    apiVersion: API_VERSION,
    kind: "Gate",
    metadata: { name, labels: {} },
    spec: {
      selector: { matchPublisher: "github-pr" },
      engine: "builtin",
      requiredPredicates: [
        "https://slsa.dev/provenance/v1",
        ...(hasVerify ? ["https://factory.oss/eval-summary/v1"] : []),
      ],
      rules: [
        {
          id: "verified-ledger",
          field: "ledger.verifiedSignerCount",
          op: ">=",
          value: 1,
          message: "At least one cryptographically signed Control Plane attestation is required",
          onFail: "DENY",
        },
        ...(requireSlsaL3
          ? [
              {
                id: "slsa-level-2",
                field: "ledger.slsaBuildLevel",
                op: ">=" as const,
                value: 2,
                message: "Isolated hermetic sandbox execution (SLSA Build Level >= 2) is required",
                onFail: "DENY" as const,
              },
            ]
          : []),
        ...(hasVerify
          ? [
              {
                id: "holdout-pass",
                field: "ledger.summaries.eval.passRate",
                op: ">=" as const,
                value: 1,
                message: "Out-of-band holdout verifier must achieve 100% pass rate",
                onFail: "DENY" as const,
              },
            ]
          : []),
      ],
    },
  };
}

function emptyHooksConfig(): HooksConfig {
  return {
    beforeRun: [],
    afterRun: [],
    beforeStep: [],
    afterStep: [],
    onRetry: [],
    onAwaitingHuman: [],
    onGateDeny: [],
    onFailure: [],
  };
}

function pruneEmptyHooks(hooks: HooksConfig | undefined): HooksConfig | undefined {
  if (!hooks) return undefined;
  const hasAny = Object.values(hooks).some((arr) => arr.length > 0);
  return hasAny ? hooks : undefined;
}

export async function createHoldoutFiles(
  baseDir: string,
  holdoutRelDir: string,
  runner: TestRunnerChoice,
): Promise<string[]> {
  const absDir = path.join(baseDir, holdoutRelDir);
  await mkdir(absDir, { recursive: true });
  const tpl = holdoutTemplates(runner);
  await writeFile(
    path.join(absDir, "holdout.json"),
    JSON.stringify(tpl.manifest, null, 2) + "\n",
    "utf8",
  );
  await writeFile(path.join(absDir, tpl.testFile.name), tpl.testFile.content, "utf8");
  return [path.join(holdoutRelDir, "holdout.json"), path.join(holdoutRelDir, tpl.testFile.name)];
}

export function sanitizeManifestForYaml(manifest: FactoryManifest): Record<string, unknown> {
  const cfg = manifest.config;
  const hooks = pruneEmptyHooks(cfg.hooks);
  const compactHooks: Record<string, HookAction[]> = {};
  if (hooks) {
    for (const [k, v] of Object.entries(hooks)) {
      if (v.length > 0) compactHooks[k] = v;
    }
  }

  return {
    apiVersion: manifest.apiVersion,
    kind: manifest.kind,
    metadata: manifest.metadata,
    config: {
      ...(cfg.extends ? { extends: cfg.extends } : {}),
      ...(cfg.plugins && cfg.plugins.length > 0 ? { plugins: cfg.plugins } : {}),
      ...(Object.keys(compactHooks).length > 0 ? { hooks: compactHooks } : {}),
      sandboxes: cfg.sandboxes,
      workflow: cfg.workflow,
      ...(cfg.triggers.length > 0 ? { triggers: cfg.triggers } : {}),
      publishers: cfg.publishers,
    },
  };
}

export function buildPresetSteps(preset: PresetChoice, approver = "manual-approval"): WorkflowStep[] {
  if (preset === "spec-to-pr") {
    return [
      {
        id: "spec",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        prompt: "Inspect the task and repo read-only. Write a concise Markdown spec with goals, edge cases, and open clarifying questions.",
        inputs: ["task", "repo"],
        outputs: ["spec"],
      },
      {
        id: "clarify",
        kind: "approve",
        worker: approver,
        prompt: "Review spec.md and approve with answers or request revisions",
        inputs: ["task", "spec.spec"],
        onReject: { loopTo: "spec", maxIterations: 3 },
      },
      {
        id: "plan",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        prompt: "Inspect the repo, spec, and human answers read-only. Write a file-by-file implementation plan.",
        inputs: ["task", "repo", "spec.spec", "clarify.answers"],
        outputs: ["plan"],
      },
      {
        id: "implement",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        prompt: "Implement the approved spec and plan cleanly in the repo and run existing tests.",
        inputs: ["task", "repo", "spec.spec", "clarify.answers", "plan.plan"],
        outputs: ["changes"],
      },
      {
        id: "grade-holdout",
        kind: "verify",
        verifier: "testcontainers",
        holdoutSuite: "./holdout",
        inputs: ["repo", "implement.changes"],
        outputs: [],
        onFailure: { loopTo: "implement", maxIterations: 3 },
      },
    ];
  }

  if (preset === "plan-to-pr") {
    return [
      {
        id: "plan",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        prompt: "Inspect the task and repo read-only. Write a concise file-by-file implementation plan.",
        inputs: ["task", "repo"],
        outputs: ["plan"],
      },
      {
        id: "approve-plan",
        kind: "approve",
        worker: approver,
        prompt: "Review plan.md and approve or request revisions",
        inputs: ["task", "plan.plan"],
        onReject: { loopTo: "plan", maxIterations: 3 },
      },
      {
        id: "implement",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        prompt: "Implement the approved plan cleanly in the repo and run existing tests.",
        inputs: ["task", "repo", "plan.plan", "approve-plan.answers"],
        outputs: ["changes"],
      },
      {
        id: "grade-holdout",
        kind: "verify",
        verifier: "testcontainers",
        holdoutSuite: "./holdout",
        inputs: ["repo", "implement.changes"],
        outputs: [],
        onFailure: { loopTo: "implement", maxIterations: 3 },
      },
    ];
  }

  if (preset === "code-review") {
    return [
      {
        id: "review",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        prompt: "Audit the repository read-only for bugs, security risks, and missing test coverage.",
        inputs: ["task", "repo"],
        outputs: ["review"],
      },
    ];
  }

  if (preset === "minimal") {
    return [
      {
        id: "spec",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        prompt: "Inspect the task and repo read-only. Write a concise Markdown specification.",
        inputs: ["task", "repo"],
        outputs: ["spec"],
      },
    ];
  }

  return [
    {
      id: "implement",
      kind: "work",
      sandbox: "default",
      worker: "open-factory-coding-agent",
      prompt: "Fix the issue cleanly in the repo and verify with existing unit tests.",
      inputs: ["task", "repo"],
      outputs: ["changes"],
    },
    {
      id: "grade-holdout",
      kind: "verify",
      verifier: "testcontainers",
      holdoutSuite: "./holdout",
      inputs: ["repo", "implement.changes"],
      outputs: [],
      onFailure: { loopTo: "implement", maxIterations: 3 },
    },
  ];
}

async function promptForTrigger(
  nonInteractive: boolean,
  triggerFlag?: TriggerKindChoice,
  flags: Record<string, string | boolean> = {},
  detectedGithubRepo?: string,
): Promise<TriggerConfig> {
  const kind: TriggerKindChoice =
    triggerFlag ??
    (nonInteractive
      ? "manual"
      : await askVertical<TriggerKindChoice>("How should this factory start?", [
          {
            value: "manual",
            label: "manual",
            hint: "run on-demand via `factory run --prompt / --issue`",
          },
          {
            value: "github-issue-labeled",
            label: "github-issue",
            hint: "watch GitHub issues with a label via `factory watch`",
          },
          {
            value: "url-watch",
            label: "url-watch",
            hint: "poll any link, doc, RSS, or JSON API for changes (0 LLM cost)",
          },
          {
            value: "git-watch",
            label: "git-watch",
            hint: "trigger when a new commit lands on a watched git branch",
          },
          {
            value: "file-watch",
            label: "file-watch",
            hint: "watch a local spec file or folder for edits",
          },
          {
            value: "webhook",
            label: "webhook",
            hint: "receive HTTP POST events (Confluence, Jira, Slack)",
          },
          {
            value: "cron",
            label: "cron",
            hint: "run automatically on a recurring interval",
          },
        ]));

  if (kind === "url-watch") {
    const url =
      typeof flags.url === "string"
        ? flags.url
        : nonInteractive
          ? "https://example.com/spec"
          : await askText("URL to watch for changes", "https://example.com/spec");
    const interval =
      typeof flags.interval === "string"
        ? flags.interval
        : nonInteractive
          ? "5m"
          : await askText("Poll interval (e.g. 30s, 5m, 1h)", "5m");
    const authEnv =
      typeof flags["auth-env"] === "string"
        ? flags["auth-env"]
        : nonInteractive
          ? ""
          : await askText("Optional Bearer token env var name (leave blank for public URL)", "");
    return {
      type: "url-watch",
      match: {
        url,
        interval,
        ...(authEnv ? { authEnv } : {}),
      },
    };
  }

  if (kind === "git-watch") {
    const repo =
      typeof flags.repo === "string"
        ? flags.repo
        : nonInteractive
          ? (detectedGithubRepo ? `https://github.com/${detectedGithubRepo}` : "")
          : await askText(
              "Git repo URL or path",
              detectedGithubRepo ? `https://github.com/${detectedGithubRepo}` : ".",
            );
    const branch =
      typeof flags.branch === "string"
        ? flags.branch
        : nonInteractive
          ? "main"
          : await askText("Branch to watch", "main");
    const interval =
      typeof flags.interval === "string"
        ? flags.interval
        : nonInteractive
          ? "2m"
          : await askText("Poll interval (e.g. 30s, 2m, 10m)", "2m");
    return {
      type: "git-watch",
      match: {
        ...(repo ? { repo } : {}),
        branch,
        interval,
      },
    };
  }

  if (kind === "file-watch") {
    const watchPath =
      typeof flags.path === "string"
        ? flags.path
        : nonInteractive
          ? "./specs"
          : await askText("Local file or folder to watch", "./specs");
    const interval =
      typeof flags.interval === "string"
        ? flags.interval
        : nonInteractive
          ? "5s"
          : await askText("Poll interval (e.g. 5s, 30s)", "5s");
    return {
      type: "file-watch",
      match: { path: watchPath, interval },
    };
  }

  if (kind === "github-issue-labeled") {
    const label =
      typeof flags.label === "string"
        ? flags.label
        : nonInteractive
          ? "ai-ready"
          : await askText("GitHub label", "ai-ready");
    const repo =
      typeof flags["gh-repo"] === "string"
        ? flags["gh-repo"]
        : nonInteractive
          ? (detectedGithubRepo ?? "")
          : await askText("GitHub repo (org/name)", detectedGithubRepo ?? "");
    return {
      type: "github-issue-labeled",
      match: { label, ...(repo ? { repo } : {}) },
    };
  }

  if (kind === "webhook") {
    const route =
      typeof flags.path === "string"
        ? flags.path
        : nonInteractive
          ? "/trigger"
          : await askText("Webhook path", "/trigger");
    return { type: "webhook", match: { path: route } };
  }

  if (kind === "cron") {
    const schedule =
      typeof flags.schedule === "string"
        ? flags.schedule
        : nonInteractive
          ? "30m"
          : await askText("Schedule interval (e.g. 15m, 1h, 24h)", "30m");
    return { type: "cron", match: { schedule } };
  }

  return { type: "manual" };
}

/**
 * `factory init [dir]` — Clean, geometric, step-by-step factory scaffolder (zero emojis).
 * Guides the user through all 5 steps: Basics -> Start -> Runtime -> Workflow Steps -> Gate & End.
 */
export async function runInitCommand(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const nonInteractive = Boolean(flags.yes || flags.y);
  const targetArg = positionals[0];
  const TOTAL = 5;

  try {
    const detected = await detectLocalContext(process.cwd());
    const suggestedName = slugify(
      typeof flags.name === "string"
        ? flags.name
        : targetArg
          ? path.basename(targetArg)
          : detected.githubRepo
            ? `${detected.githubRepo.split("/")[1]}-factory`
            : "my-factory",
    );

    railIntro(
      "open-factory",
      `create a new factory · detected ${detected.agent}${detected.githubRepo ? ` · ${detected.githubRepo}` : ""}`,
    );

    // ── Step 1 of 5: Basics ──────────────────────────────────────────────
    railStepStart(1, TOTAL, "Basics");
    const factoryName = nonInteractive
      ? suggestedName
      : slugify(await askText("Factory name", suggestedName));
    const defaultDir = targetArg ?? `./${factoryName}`;
    const outDirArg = nonInteractive ? defaultDir : await askText("Directory", defaultDir);
    const outDir = path.resolve(process.cwd(), outDirArg);
    const relOut = path.relative(process.cwd(), outDir) || ".";
    railStepDone(1, TOTAL, "Basics", `${factoryName} (${relOut}/)`);

    // ── Step 2 of 5: Start (Trigger) ─────────────────────────────────────
    railStepStart(2, TOTAL, "Start (Trigger)");
    const triggerFlag =
      typeof flags.trigger === "string" ? (flags.trigger as TriggerKindChoice) : undefined;
    const primaryTrigger = await promptForTrigger(
      nonInteractive,
      triggerFlag,
      flags,
      detected.githubRepo,
    );
    const triggers: TriggerConfig[] = [primaryTrigger];
    railStepDone(2, TOTAL, "Start", formatTriggerLabel(triggers));

    // ── Step 3 of 5: Runtime & Budget ────────────────────────────────────
    railStepStart(3, TOTAL, "Runtime");
    const agentFlag =
      typeof flags.agent === "string" ? (flags.agent as CodingAgentChoice) : undefined;
    const agent: CodingAgentChoice = nonInteractive
      ? (agentFlag ?? detected.agent)
      : (agentFlag ??
        (await askVertical<CodingAgentChoice>(
          "Coding agent",
          [
            { value: "claude", label: "claude", hint: "Claude Code CLI (`claude -p`)" },
            { value: "codex", label: "codex", hint: "OpenAI Codex CLI (`codex exec`)" },
            { value: "gemini", label: "gemini", hint: "Google Gemini CLI (`gemini -p`)" },
          ],
          detected.agent === "codex" ? 1 : detected.agent === "gemini" ? 2 : 0,
        )));

    const sandboxFlag =
      typeof flags.sandbox === "string" ? (flags.sandbox as SandboxDriverChoice) : undefined;
    const sandboxDriver: SandboxDriverChoice = nonInteractive
      ? (sandboxFlag ?? "docker")
      : (sandboxFlag ??
        (await askVertical<SandboxDriverChoice>("Sandbox isolation", [
          { value: "docker", label: "docker", hint: "isolated --network=none container (SLSA L2; recommended)" },
          { value: "local", label: "local", hint: "untrusted host process (requires --unsafe-local, SLSA L0)" },
          { value: "firecracker", label: "firecracker", hint: "experimental Linux KVM microVM (needs guest exec runner)" },
        ])));

    const hasApiKeyForAgent =
      (agent === "claude" && Boolean(process.env.ANTHROPIC_API_KEY)) ||
      (agent === "codex" && Boolean(process.env.OPENAI_API_KEY)) ||
      (agent === "gemini" && Boolean(process.env.GEMINI_API_KEY));

    let maxCostUsd =
      typeof flags["max-cost"] === "string" ? Number.parseFloat(flags["max-cost"]) || 5.0 : 5.0;
    let enforceProxy =
      flags["no-proxy"] === true
        ? false
        : typeof flags["max-cost"] === "string"
          ? true
          : hasApiKeyForAgent;
    if (!nonInteractive && typeof flags["max-cost"] !== "string") {
      const cap = await askVertical<"5" | "10" | "25" | "advisory">(
        "Spend cap",
        [
          { value: "5", label: "$5 proxy", hint: "hard 429 cutoff via API key in host/.env" },
          { value: "10", label: "$10 proxy", hint: "hard 429 cutoff via API key in host/.env" },
          { value: "25", label: "$25 proxy", hint: "hard 429 cutoff via API key in host/.env" },
          {
            value: "advisory",
            label: "advisory",
            hint: "works with CLI OAuth login (claude.ai / codex login); no API key required",
          },
        ],
        hasApiKeyForAgent ? 0 : 3,
      );
      if (cap === "advisory") {
        enforceProxy = false;
      } else {
        enforceProxy = true;
        maxCostUsd = Number.parseFloat(cap);
      }
    }
    railStepDone(
      3,
      TOTAL,
      "Runtime",
      `${agent} · ${sandboxDriver} · ${enforceProxy ? `$${maxCostUsd} proxy cap` : "advisory"}`,
    );

    // ── Step 4 of 5: Workflow Steps (step by step) ───────────────────────
    railStepStart(4, TOTAL, "Workflow Steps", "kinds: work · approve · verify · factory");

    const presetFlag = typeof flags.preset === "string" ? (flags.preset as PresetChoice) : undefined;
    const approverFlag =
      flags.approver === "slack-approval" || flags.approver === "slack"
        ? "slack-approval"
        : "manual-approval";

    let steps: WorkflowStep[] = [];
    let holdoutRunner: TestRunnerChoice = detected.testRunner;

    if (nonInteractive || presetFlag) {
      steps = buildPresetSteps(presetFlag ?? "spec-to-pr", approverFlag);
      railLine(`Pipeline   ${formatPipeline(steps, triggers)}`);
    } else {
      let building = true;
      while (building) {
        railLine(`Pipeline   ${formatPipeline(steps, triggers)}`);
        const choices: Array<{ value: string; label: string; hint: string }> = [
          {
            value: "work",
            label: "work",
            hint: "AI agent (spec / plan / implement / review) or OCI container",
          },
          {
            value: "approve",
            label: "approve",
            hint: "human checkpoint (Slack or CLI) with optional revise loopback",
          },
          {
            value: "verify",
            label: "verify",
            hint: "out-of-band hidden holdout tests with bounded retry loop",
          },
          {
            value: "factory",
            label: "factory",
            hint: "invoke another published oci:// or local factory as a node",
          },
        ];

        if (steps.length > 0) {
          choices.push(
            { value: "undo", label: "undo", hint: `remove last step ("${steps[steps.length - 1]!.id}")` },
            { value: "done", label: "done", hint: `finish workflow (${steps.length} step${steps.length === 1 ? "" : "s"})` },
          );
        }

        const pick = await askVertical(
          steps.length === 0 ? "Add your first step" : `Add step #${steps.length + 1} (or finish)`,
          choices,
          0,
        );

        if (pick === "done") {
          building = false;
          break;
        }
        if (pick === "undo") {
          const removed = steps.pop();
          if (removed) railLine(`${ui.dim(`removed "${removed.id}"`)}`);
          continue;
        }

        if (pick === "work") {
          const runner = await askInline<"agent" | "container">("Runner", [
            { value: "agent", label: "ai agent", hint: `${agent} with a plain-English prompt` },
            { value: "container", label: "oci image", hint: "run any oci:// container (/factory/in → /factory/out)" },
          ]);

          if (runner === "container") {
            const id = slugify(await askText("Step ID", uniqueStepId("tool", steps)));
            const image = await askText("OCI image ref", "oci://ghcr.io/my-org/tool:v1");
            const outRaw = await askText("Output artifact(s)", "report");
            const outputs = outRaw.split(",").map((s) => s.trim()).filter(Boolean);
            steps.push({
              id,
              kind: "work",
              sandbox: "default",
              worker: image,
              inputs: autoInputsForStep("container", steps),
              outputs: outputs.length > 0 ? outputs : ["report"],
            });
            railLine(`${glyph.ok} Added work "${id}" (${image})`);
          } else {
            const suggestedId =
              steps.length === 0
                ? "spec"
                : steps.some((s) => s.id === "implement")
                  ? uniqueStepId("review", steps)
                  : "implement";
            const id = slugify(await askText("Step ID", suggestedId));
            const defaultEdit = id === "implement" || id.startsWith("code") || id.startsWith("fix");
            const access = await askInline<"read-only" | "edit-repo">(
              "Access",
              [
                { value: "read-only", label: "read-only", hint: `cannot edit files · writes ${id}.md` },
                { value: "edit-repo", label: "edit repo", hint: "edits workspace files · writes changes.patch" },
              ],
              defaultEdit ? 1 : 0,
            );
            const isReadOnly = access === "read-only";
            const defaultPrompt = isReadOnly
              ? `Inspect the task and upstream inputs read-only and produce a clear ${id}.md.`
              : "Implement the task cleanly in the repository and run existing tests.";
            const prompt = await askText("Prompt", defaultPrompt);
            const outName = isReadOnly ? id : "changes";
            steps.push({
              id,
              kind: "work",
              sandbox: "default",
              worker: "open-factory-coding-agent",
              prompt,
              inputs: autoInputsForStep(isReadOnly ? "spec" : "implement", steps),
              outputs: [outName],
            });
            railLine(`${glyph.ok} Added work "${id}" (${access} → ${isReadOnly ? `${outName}.md` : "changes.patch"})`);
          }
        } else if (pick === "approve") {
          const channel = await askInline<"manual-approval" | "github-comment" | "slack-approval">(
            "Channel",
            [
              { value: "manual-approval", label: "cli", hint: "interactive `factory resume` (zero setup)" },
              { value: "github-comment", label: "github-comment", hint: "review & reply /approve on GitHub issue/PR" },
              { value: "slack-approval", label: "slack", hint: "Slack Block Kit card + Socket Mode buttons/replies" },
            ],
          );
          const id = slugify(await askText("Step ID", uniqueStepId("clarify", steps)));
          const prompt = await askText(
            "Prompt",
            "Review upstream output and approve with answers or request revisions",
          );
          let onReject: { loopTo: string; maxIterations: number } | undefined;
          const upstreamProducers = steps.filter((s) => s.kind === "work" || s.kind === "factory");
          if (upstreamProducers.length > 0) {
            const loopTarget = await askInline(
              "Revise loop",
              [
                ...upstreamProducers.map((s) => ({
                  value: s.id,
                  label: `↺ ${s.id}`,
                  hint: `loop back to "${s.id}" when reviewer chooses --revise`,
                })),
                { value: "__none__", label: "none", hint: "rejection stops the run" },
              ],
              upstreamProducers.length - 1,
            );
            if (loopTarget !== "__none__") {
              onReject = { loopTo: loopTarget, maxIterations: 3 };
            }
          }
          steps.push({
            id,
            kind: "approve",
            worker: channel,
            prompt,
            inputs: autoInputsForStep("approve", steps),
            ...(onReject ? { onReject } : {}),
          });
          railLine(
            `${glyph.ok} Added approve "${id}" (${channel}${onReject ? `, loopback → ${onReject.loopTo}` : ""})`,
          );
        } else if (pick === "verify") {
          holdoutRunner = await askInline<TestRunnerChoice>(
            "Test runner",
            [
              { value: "node", label: "node --test" },
              { value: "pytest", label: "pytest" },
              { value: "go", label: "go test" },
              { value: "cargo", label: "cargo test" },
            ],
            holdoutRunner === "pytest" ? 1 : holdoutRunner === "go" ? 2 : holdoutRunner === "cargo" ? 3 : 0,
          );
          const id = slugify(await askText("Step ID", uniqueStepId("grade-holdout", steps)));
          const verifyCount = steps.filter((s) => s.kind === "verify").length;
          const holdoutRel = verifyCount === 0 ? "./holdout" : `./holdout-${id}`;

          let onFailure: { loopTo: string; maxIterations: number } | undefined;
          const upstreamWork = steps.filter((s) => s.kind === "work" || s.kind === "factory");
          if (upstreamWork.length > 0) {
            const loopTarget = await askInline(
              "Retry loop",
              [
                ...upstreamWork.map((s) => ({
                  value: s.id,
                  label: `↺ ${s.id}`,
                  hint: `retry "${s.id}" with sanitized failure feedback (max 3)`,
                })),
                { value: "__none__", label: "none", hint: "fail immediately without retry" },
              ],
              upstreamWork.length - 1,
            );
            if (loopTarget !== "__none__") {
              onFailure = { loopTo: loopTarget, maxIterations: 3 };
            }
          }
          steps.push({
            id,
            kind: "verify",
            verifier: "testcontainers",
            holdoutSuite: holdoutRel,
            inputs: autoInputsForStep("verify", steps),
            outputs: [],
            ...(onFailure ? { onFailure } : {}),
          });
          railLine(
            `${glyph.ok} Added verify "${id}" (${holdoutRunner}${onFailure ? `, loopback → ${onFailure.loopTo}` : ""})`,
          );
        } else if (pick === "factory") {
          const id = slugify(await askText("Step ID", uniqueStepId("sub-factory", steps)));
          const uses = await askText("Factory ref (oci://... or ./path/factory.yaml)", "oci://ghcr.io/my-org/sub-factory:v1");
          const outRaw = await askText("Exported output(s)", "output");
          const outputs = outRaw.split(",").map((s) => s.trim()).filter(Boolean);
          steps.push({
            id,
            kind: "factory",
            uses,
            inputs: autoInputsForStep("factory", steps),
            outputs: outputs.length > 0 ? outputs : ["output"],
          });
          railLine(`${glyph.ok} Added factory "${id}" (${uses})`);
        }
      }
    }
    railStepDone(4, TOTAL, "Workflow Steps", `${steps.length} step${steps.length === 1 ? "" : "s"}`);

    // ── Step 5 of 5: Gate & End ──────────────────────────────────────────
    railStepStart(5, TOTAL, "Gate & End");
    const gateEngine: "builtin" | "opa-wasm" | "none" = nonInteractive
      ? "builtin"
      : await askVertical<"builtin" | "opa-wasm" | "none">("Policy Gate", [
          { value: "builtin", label: "builtin (YAML)", hint: "declarative rules over signed Ledger" },
          { value: "opa-wasm", label: "opa-wasm", hint: "WebAssembly OPA Rego policy" },
          { value: "none", label: "none", hint: "no exit gate" },
        ]);

    const endSelections = nonInteractive
      ? (["github-pr-dry"] as Array<"github-pr-dry" | "github-pr-live" | "notify">)
      : await askMulti<"github-pr-dry" | "github-pr-live" | "notify">("End actions (publishers)", [
          { value: "github-pr-dry", label: "github-pr (dry-run)", hint: "local diff + signed audit bundle", selected: true },
          { value: "github-pr-live", label: "github-pr (live)", hint: "push branch & open PR via gh CLI", selected: false },
          { value: "notify", label: "notify", hint: "post completion summary to Slack or webhook", selected: false },
        ]);

    const publishers: PublisherConfig[] = [];
    const gateName = "release-gate";
    const reqGates = gateEngine !== "none" ? [gateName] : [];

    if (endSelections.includes("github-pr-live")) {
      const ghRepo = await askText("GitHub repo (org/name)", detected.githubRepo ?? "my-org/my-repo");
      publishers.push({
        name: "github-pr",
        driver: "github-pr",
        requireGates: reqGates,
        options: { repo: ghRepo, base: "main", dryRun: false },
      });
    } else if (endSelections.includes("github-pr-dry")) {
      publishers.push({
        name: "github-pr",
        driver: "github-pr",
        requireGates: reqGates,
        options: { dryRun: true },
      });
    }

    if (endSelections.includes("notify")) {
      publishers.push({
        name: "notify",
        driver: "notify",
        requireGates: reqGates,
        options: {},
      });
    }

    // Progressive Slack credential setup only when Slack approval or notify was chosen
    const usesSlack =
      steps.some((s) => s.kind === "approve" && s.worker === "slack-approval") ||
      endSelections.includes("notify");
    const envToSave: Record<string, string> = {};
    let slackTested = false;

    if (usesSlack && !nonInteractive) {
      const slackSetup = await askInline<"webhook" | "later">("Slack URL", [
        { value: "webhook", label: "paste now", hint: "saved safely to .env (gitignored)" },
        { value: "later", label: "later in .env", hint: "uses dry-run until configured" },
      ]);
      if (slackSetup === "webhook") {
        const url = await askText("SLACK_WEBHOOK_URL", "");
        if (url) {
          envToSave.SLACK_WEBHOOK_URL = url;
          const pingNow = await askConfirm("Test Slack?", true);
          if (pingNow) {
            const res = await sendTestSlackPing({ webhookUrl: url, factoryName });
            railLine(`${res.ok ? glyph.ok : glyph.warn} ${res.message}`);
            slackTested = res.ok;
          }
        }
      }
    }

    railStepDone(
      5,
      TOTAL,
      "Gate & End",
      `${gateEngine === "none" ? "no gate" : `${gateEngine} gate`} · ${publishers.map((p) => p.name).join(" + ") || "no publisher"}`,
    );

    // ── Write files, validate, lock ──────────────────────────────────────
    await mkdir(outDir, { recursive: true });
    const createdFiles: string[] = [];

    for (const s of steps) {
      if (s.kind === "verify") {
        createdFiles.push(
          ...(await createHoldoutFiles(outDir, s.holdoutSuite.replace(/^\.\//, ""), holdoutRunner)),
        );
      }
    }

    const hasVerify = steps.some((s) => s.kind === "verify");
    if (gateEngine !== "none") {
      const gateManifest = defaultReleaseGate(
        gateName,
        gateEngine,
        hasVerify,
        sandboxDriver === "docker" || sandboxDriver === "firecracker",
      );
      await mkdir(path.join(outDir, "gates"), { recursive: true });
      await writeFile(
        path.join(outDir, "gates", `${gateName}.yaml`),
        stringifyYaml(gateManifest),
        "utf8",
      );
      createdFiles.push(`gates/${gateName}.yaml`);
    }

    const manifest: FactoryManifest = {
      apiVersion: API_VERSION,
      kind: "Factory",
      metadata: {
        name: factoryName,
        labels: { managedBy: "open-factory" },
      },
      config: {
        sandboxes: {
          default: makeSandboxConfig(sandboxDriver, agent),
        },
        workflow: {
          budget: {
            maxDuration: "20m",
            maxCostUsd,
            enforceProxyMetering: enforceProxy,
          },
          steps,
        },
        triggers,
        publishers,
      },
    };

    const factoryYamlPath = path.join(outDir, "factory.yaml");
    await writeFile(factoryYamlPath, stringifyYaml(sanitizeManifestForYaml(manifest)), "utf8");
    createdFiles.unshift("factory.yaml");

    await writeFile(
      path.join(outDir, "task.json"),
      JSON.stringify(
        {
          id: "task-001",
          type: "feature",
          title: `Starter task for ${factoryName}`,
          description: "Describe the requirement or bugfix here (or pass --prompt / --issue).",
          payload: {},
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    createdFiles.push("task.json");

    const envKeys: Array<{ key: string; hint: string }> = [
      {
        key:
          agent === "codex"
            ? "OPENAI_API_KEY"
            : agent === "gemini"
              ? "GEMINI_API_KEY"
              : "ANTHROPIC_API_KEY",
        hint: `Used by Control-Plane LLM Proxy (--proxy) for ${agent} (hard $${maxCostUsd} cap)`,
      },
    ];
    if (usesSlack) {
      envKeys.push({
        key: "SLACK_WEBHOOK_URL",
        hint: "Slack Incoming Webhook URL for approvals / end notifications",
      });
    }
    await writeDotEnvExample(outDir, envKeys);
    createdFiles.push(".env.example");
    if (Object.keys(envToSave).length > 0) {
      await upsertDotEnv(outDir, envToSave);
      createdFiles.push(".env");
    }

    const errors = validateWorkflowGraph(manifest);
    if (errors.length > 0) {
      console.error(ui.red("\nValidation error:"));
      for (const e of errors) console.error(`  - ${e}`);
      return 1;
    }

    const lock = await generateLockfile(manifest, { baseDir: outDir });
    await writeLockfile(path.join(outDir, "factory.lock"), lock);
    createdFiles.push("factory.lock");

    const relYaml = path.join(relOut, "factory.yaml");
    const details: Array<[string, string]> = [
      ["Pipeline", formatPipeline(steps, triggers)],
      ["Files", createdFiles.join(", ")],
      [
        "Ready",
        `${detected.agentInstalled ? `${agent} CLI ok` : `${agent} CLI not found`}${usesSlack ? ` · Slack ${slackTested ? "tested" : envToSave.SLACK_WEBHOOK_URL ? "in .env" : "dry-run"}` : ""}`,
      ],
      ["Run", ui.cyan(`npm run factory -- run -f ${relYaml} --prompt "..." --repo <git-repo>`)],
    ];
    if (primaryTrigger.type !== "manual") {
      details.push([
        "Watch",
        ui.cyan(`npm run factory -- watch -f ${relYaml} --repo <git-repo> --prevent-sleep`),
      ]);
    }
    railOutro(`Created ${relOut}/`, details);
    return 0;
  } catch (err) {
    if (err instanceof PromptCancelledError) {
      console.log(`${glyph.railEnd}  ${ui.dim("cancelled")}\n`);
      return 130;
    }
    throw err;
  }
}

/**
 * `factory add [trigger|step|approve|verifier|factory|gate|hook] [name] [-f factory.yaml]`
 */
export async function runAddCommand(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const nonInteractive = Boolean(flags.yes || flags.y);
  const file = typeof flags.file === "string" ? flags.file : "factory.yaml";
  const factoryPath = path.resolve(process.cwd(), file);
  const baseDir = path.dirname(factoryPath);

  if (!existsSync(factoryPath)) {
    console.error(
      ui.red(`Factory manifest not found at ${factoryPath}. Run \`factory init\` first or pass -f <path>.`),
    );
    return 1;
  }

  try {
    const manifest = await loadFactoryFile(factoryPath);
    const steps = manifest.config.workflow.steps;
    const triggers = manifest.config.triggers;
    const defaultSandboxKey = Object.keys(manifest.config.sandboxes)[0] ?? "default";
    if (!manifest.config.sandboxes[defaultSandboxKey]) {
      manifest.config.sandboxes[defaultSandboxKey] = makeSandboxConfig("local", "claude");
    }

    railIntro("open-factory", `add to ${path.relative(process.cwd(), factoryPath) || "factory.yaml"}`);
    railLine(`Current   ${formatPipeline(steps, triggers)}`);

    let sub = positionals[0];
    if (!sub) {
      if (nonInteractive) {
        console.error(
          "Usage: factory add <trigger|step|approve|verifier|factory|gate|hook> [name] -f <factory.yaml>",
        );
        return 1;
      }
      sub = await askVertical("What would you like to add?", [
        { value: "trigger", label: "trigger", hint: "manual, github-issue, webhook, or cron" },
        { value: "step", label: "work", hint: "AI agent (spec / plan / implement / review)" },
        { value: "approve", label: "approve", hint: "human checkpoint (Slack or CLI) + optional revise loop" },
        { value: "verifier", label: "verify", hint: "out-of-band hidden holdout tests + retry loop" },
        { value: "factory", label: "factory", hint: "compose another oci:// or local factory" },
        { value: "gate", label: "gate", hint: "builtin YAML or opa-wasm policy gate" },
        { value: "hook", label: "hook", hint: "lifecycle webhook notification" },
      ]);
    }

    const nameArg = positionals[1];

    if (sub === "trigger") {
      const validTriggers: TriggerKindChoice[] = [
        "manual",
        "github-issue-labeled",
        "url-watch",
        "git-watch",
        "file-watch",
        "webhook",
        "cron",
      ];
      const triggerFlag =
        nameArg && validTriggers.includes(nameArg as TriggerKindChoice)
          ? (nameArg as TriggerKindChoice)
          : undefined;
      triggers.push(await promptForTrigger(nonInteractive, triggerFlag, flags));
    } else if (sub === "step" || sub === "work") {
      const id = slugify(
        nameArg ?? (nonInteractive ? uniqueStepId("implement", steps) : await askText("Step ID", uniqueStepId("review", steps))),
      );
      const isReadOnly =
        flags["read-only"] === true ||
        flags.mode === "spec" ||
        flags.mode === "plan" ||
        flags.mode === "review"
          ? true
          : nonInteractive
            ? id !== "implement"
            : (await askInline<"read-only" | "edit-repo">("Access", [
                { value: "read-only", label: "read-only", hint: `writes ${id}.md` },
                { value: "edit-repo", label: "edit repo", hint: "writes changes.patch" },
              ])) === "read-only";
      const defaultPrompt = isReadOnly
        ? `Inspect the task and upstream inputs read-only and produce ${id}.md.`
        : "Implement the task cleanly in the repository and run existing tests.";
      const prompt =
        typeof flags.prompt === "string"
          ? flags.prompt
          : nonInteractive
            ? defaultPrompt
            : await askText("Prompt", defaultPrompt);
      const outName = isReadOnly ? id : "changes";
      steps.push({
        id,
        kind: "work",
        sandbox: defaultSandboxKey,
        worker: "open-factory-coding-agent",
        prompt,
        inputs: autoInputsForStep(isReadOnly ? "spec" : "implement", steps),
        outputs: [outName],
      });
    } else if (sub === "approve") {
      const channel: "slack-approval" | "github-comment" | "manual-approval" =
        flags.channel === "slack" || flags.channel === "slack-approval"
          ? "slack-approval"
          : flags.channel === "github" || flags.channel === "github-comment"
            ? "github-comment"
            : flags.channel === "manual" || flags.channel === "manual-approval"
              ? "manual-approval"
              : nonInteractive
                ? "manual-approval"
                : await askInline("Channel", [
                    { value: "manual-approval", label: "cli" },
                    { value: "github-comment", label: "github-comment" },
                    { value: "slack-approval", label: "slack" },
                  ]);
      const id = slugify(nameArg ?? uniqueStepId("clarify", steps));
      const prompt =
        typeof flags.prompt === "string"
          ? flags.prompt
          : "Review upstream output and approve or request revisions";
      const lastProducer = [...steps].reverse().find((s) => s.kind === "work" || s.kind === "factory");
      steps.push({
        id,
        kind: "approve",
        worker: channel,
        prompt,
        inputs: autoInputsForStep("approve", steps),
        ...(lastProducer ? { onReject: { loopTo: lastProducer.id, maxIterations: 3 } } : {}),
      });
    } else if (sub === "verifier" || sub === "verify") {
      const runner: TestRunnerChoice =
        typeof flags.runner === "string"
          ? (flags.runner as TestRunnerChoice)
          : nonInteractive
            ? "node"
            : await askVertical<TestRunnerChoice>("Holdout test runner", [
                { value: "node", label: "node --test", hint: "Node.js built-in test runner" },
                { value: "pytest", label: "pytest", hint: "Python pytest suite" },
                { value: "go", label: "go test", hint: "Go test suite" },
                { value: "cargo", label: "cargo test", hint: "Rust Cargo test suite" },
              ]);
      const id = slugify(nameArg ?? uniqueStepId("grade-holdout", steps));
      const holdoutRel = existsSync(path.join(baseDir, "holdout")) ? `./holdout-${id}` : "./holdout";
      await createHoldoutFiles(baseDir, holdoutRel, runner);
      const lastWork = [...steps].reverse().find((s) => s.kind === "work" || s.kind === "factory");
      steps.push({
        id,
        kind: "verify",
        verifier: "testcontainers",
        holdoutSuite: holdoutRel,
        inputs: autoInputsForStep("verify", steps),
        outputs: [],
        ...(lastWork ? { onFailure: { loopTo: lastWork.id, maxIterations: 3 } } : {}),
      });
    } else if (sub === "factory") {
      const id = slugify(nameArg ?? uniqueStepId("sub-factory", steps));
      const uses =
        typeof flags.uses === "string"
          ? flags.uses
          : nonInteractive
            ? "oci://ghcr.io/my-org/sub-factory:v1"
            : await askText("Factory ref (oci://... or ./path/factory.yaml)", "oci://ghcr.io/my-org/sub-factory:v1");
      const rawOuts =
        typeof flags.outputs === "string"
          ? flags.outputs
          : nonInteractive
            ? "output"
            : await askText("Exported output(s)", "output");
      const outputs = rawOuts.split(",").map((s) => s.trim()).filter(Boolean);
      steps.push({
        id,
        kind: "factory",
        uses,
        inputs: autoInputsForStep("factory", steps),
        outputs: outputs.length > 0 ? outputs : ["output"],
      });
    } else if (sub === "gate") {
      const engine: "builtin" | "opa-wasm" =
        flags.engine === "opa-wasm"
          ? "opa-wasm"
          : flags.engine === "builtin" || nonInteractive
            ? "builtin"
            : await askVertical("Policy Gate engine", [
                { value: "builtin", label: "builtin (YAML)", hint: "declarative YAML rules over signed Ledger" },
                { value: "opa-wasm", label: "opa-wasm", hint: "WebAssembly OPA Rego policy" },
              ]);
      const gateName = slugify(nameArg ?? "security-gate");
      const gateManifest = defaultReleaseGate(
        gateName,
        engine,
        steps.some((s) => s.kind === "verify"),
      );
      await mkdir(path.join(baseDir, "gates"), { recursive: true });
      await writeFile(
        path.join(baseDir, "gates", `${gateName}.yaml`),
        stringifyYaml(gateManifest),
        "utf8",
      );
      for (const pub of manifest.config.publishers) {
        if (!pub.requireGates.includes(gateName)) pub.requireGates.push(gateName);
      }
    } else if (sub === "hook") {
      const validEvents: Array<keyof HooksConfig> = [
        "onAwaitingHuman",
        "onGateDeny",
        "onFailure",
        "afterRun",
        "beforeStep",
        "afterStep",
        "onRetry",
        "beforeRun",
      ];
      const ev: keyof HooksConfig =
        nameArg && validEvents.includes(nameArg as keyof HooksConfig)
          ? (nameArg as keyof HooksConfig)
          : nonInteractive
            ? "onAwaitingHuman"
            : await askVertical("Lifecycle hook event", [
                { value: "onAwaitingHuman", label: "onAwaitingHuman", hint: "when a run pauses for approval" },
                { value: "onGateDeny", label: "onGateDeny", hint: "when a Gate blocks publication" },
                { value: "onFailure", label: "onFailure", hint: "when a run fails" },
                { value: "afterRun", label: "afterRun", hint: "when a run finishes (pass or fail)" },
                { value: "onRetry", label: "onRetry", hint: "when a verify/approve loopback triggers" },
              ]);
      const url =
        typeof flags.webhook === "string"
          ? flags.webhook
          : nonInteractive
            ? "https://hooks.slack.com/services/REPLACE/ME/HERE"
            : await askText("Webhook URL", "https://hooks.slack.com/services/REPLACE/ME/HERE");
      const hookName = slugify(typeof flags.name === "string" ? flags.name : `${ev}-webhook`);
      if (!manifest.config.hooks) manifest.config.hooks = emptyHooksConfig();
      manifest.config.hooks[ev].push({ name: hookName, webhook: url, continueOnError: true });
    } else {
      console.error(
        `Unknown \`factory add\` target "${sub}". Expected: trigger, step, approve, verifier, factory, gate, or hook.`,
      );
      return 1;
    }

    const errors = validateWorkflowGraph(manifest);
    if (errors.length > 0) {
      console.error(ui.red("Refusing to write invalid factory.yaml:"));
      for (const e of errors) console.error(`  - ${e}`);
      return 1;
    }

    await writeFile(factoryPath, stringifyYaml(sanitizeManifestForYaml(manifest)), "utf8");
    const lockPath = path.join(baseDir, "factory.lock");
    if (existsSync(lockPath)) {
      const lock = await generateLockfile(manifest, { baseDir });
      await writeLockfile(lockPath, lock);
    }

    railOutro(`Updated ${path.relative(process.cwd(), factoryPath) || "factory.yaml"}`, [
      ["Pipeline", formatPipeline(manifest.config.workflow.steps, triggers)],
    ]);
    return 0;
  } catch (err) {
    if (err instanceof PromptCancelledError) {
      console.log(`${glyph.railEnd}  ${ui.dim("cancelled")}\n`);
      return 130;
    }
    throw err;
  }
}

async function checkBinary(bin: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 3000 });
    return (stdout || stderr).trim().split(/\r?\n/)[0];
  } catch {
    return undefined;
  }
}

/**
 * `factory doctor` — minimalist environment check.
 */
export async function runDoctorCommand(): Promise<number> {
  railIntro("open-factory", "environment check");

  const row = (ok: boolean, name: string, detail: string) => {
    const mark = ok ? glyph.radioOn : glyph.radioOff;
    railLine(`${mark} ${name.padEnd(20)} ${ok ? detail : ui.dim(detail)}`);
  };

  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  row(nodeMajor >= 22, "node", `v${process.versions.node} ${nodeMajor >= 22 ? "(ok)" : "(requires >= 22)"}`);

  const gitVer = await checkBinary("git", ["--version"]);
  row(Boolean(gitVer), "git", gitVer ?? "not found");

  const dockerVer = await checkBinary("docker", ["info", "--format", "{{.ServerVersion}}"]);
  row(Boolean(dockerVer), "docker", dockerVer ? `v${dockerVer} (SLSA L3 ready)` : "daemon not running");

  const ghVer = await checkBinary("gh", ["--version"]);
  row(Boolean(ghVer), "gh", ghVer ?? "not installed");

  const claudeVer = await checkBinary("claude", ["--version"]);
  row(Boolean(claudeVer), "claude", claudeVer ?? "not installed");

  const codexVer = await checkBinary("codex", ["--version"]);
  row(Boolean(codexVer), "codex", codexVer ?? "not installed");

  const geminiVer = await checkBinary("gemini", ["--version"]);
  row(Boolean(geminiVer), "gemini", geminiVer ?? "not installed");

  const cosignVer = await checkBinary("cosign", ["version"]);
  row(Boolean(cosignVer), "cosign", cosignVer ? "installed" : "not installed");

  if (process.platform === "darwin") {
    const caffeinateOk = Boolean(await checkBinary("which", ["caffeinate"]));
    row(caffeinateOk, "caffeinate", caffeinateOk ? "available (--prevent-sleep)" : "not found");
  }

  railLine();
  row(Boolean(process.env.ANTHROPIC_API_KEY), "ANTHROPIC_API_KEY", process.env.ANTHROPIC_API_KEY ? "set" : "not set");
  row(Boolean(process.env.OPENAI_API_KEY), "OPENAI_API_KEY", process.env.OPENAI_API_KEY ? "set" : "not set");
  row(Boolean(process.env.GEMINI_API_KEY), "GEMINI_API_KEY", process.env.GEMINI_API_KEY ? "set" : "not set");
  row(
    Boolean(process.env.SLACK_WEBHOOK_URL || (process.env.SLACK_BOT_TOKEN && process.env.SLACK_CHANNEL)),
    "Slack",
    process.env.SLACK_WEBHOOK_URL ? "SLACK_WEBHOOK_URL set" : process.env.SLACK_BOT_TOKEN ? "SLACK_BOT_TOKEN set" : "not set (dry-run)",
  );
  row(
    Boolean(process.env.FACTORY_CAS_S3_BUCKET),
    "S3 CAS",
    process.env.FACTORY_CAS_S3_BUCKET ? `bucket=${process.env.FACTORY_CAS_S3_BUCKET}` : "local .factory/cas",
  );
  console.log(`${glyph.railEnd}  ${ui.dim("done")}\n`);
  return 0;
}
