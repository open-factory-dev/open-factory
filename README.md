# Open Factory

Open Factory runs AI coding agents as a pipeline you can check. An agent works on a task inside a container, hidden tests grade its patch, every step gets a signed record, a policy gate decides whether the result may ship, and the result becomes a pull request.

It wraps the tools you already use (Claude Code, Codex CLI, Gemini CLI, build containers, human reviewers) rather than replacing them.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](https://nodejs.org/)
[![Status](https://img.shields.io/badge/status-alpha-orange.svg)](#known-limitations)

> [!NOTE]
> **Alpha (0.x).** Use it for low-risk changes with spot-check human review, and only with the setup described in [Security model](#security-model): Docker sandboxes, `--proxy`, black-box holdouts, and org gates with `--require-gates`. SLSA Build L3 isn't available yet.

[Quickstart](#quickstart) · [How it works](#how-it-works) · [Security model](#security-model) · [Agents](#supported-coding-agents) · [Plugins](#plugins) · [Extending](#extending-open-factory) · [CLI](#cli-reference) · [Glossary](./GLOSSARY.md)

<img src="./assets/open-factory.gif" alt="One Open Factory run: the agent's first attempt fails 2 of 4 hidden tests, it gets count-only feedback, its second attempt passes, three attestations are signed, the gate allows it and a verified PR is produced" width="880" />

---

## Why Open Factory

Coding agents work well when you're watching them. Running them unattended, across many repos or under audit, raises problems that an interactive session doesn't have:

- **An agent shouldn't grade its own work.** The hidden tests live outside the repo and run in a different container from the agent. After a failed attempt, the agent is told only how many checks failed.
- **Retries need limits.** Each run has caps on attempts, time and cost. A run waiting for a person pauses without using compute, and you can replay a run from any step.
- **Policy belongs to the organisation, not each repo.** Platform teams publish factory packs that repos inherit with `extends:`, and keep their gates outside the repos they govern.
- **You should be able to audit what happened.** Every step gets an Ed25519-signed in-toto/SLSA record tied to the `sha256` digest of what it produced.
- **You shouldn't be locked to one vendor.** Agents, build containers, OPA policies and human approvals can be mixed in one workflow.

---

## How it works

A **Task** starts a **Workflow**. Each work step runs a **Worker** (an agent, a build tool or a person) in a **Sandbox** and produces **Artifacts**. A **Verifier** grades the result with hidden tests, the control plane signs a record of each step in the **Ledger**, **Gates** check policy, and a **Publisher** ships the result, usually as a GitHub PR.

```mermaid
flowchart LR
    T["Task<br/>task.json · --prompt · --issue"] --> CP["Control plane<br/>workflow engine · SQLite"]
    CP --> SBX["Sandbox + worker<br/>Docker · agent CLI"]
    SBX -->|"sha256 artifact"| L["Artifact store + ledger<br/>Ed25519 attestations"]
    L --> V["Verifier<br/>hidden holdout tests"]
    V -.->|"count-only feedback,<br/>bounded retry"| CP
    L --> G["Gates<br/>YAML rules · OPA WASM"]
    G -->|"ALLOW"| P["Publisher<br/>GitHub PR · webhook"]
```

[GLOSSARY.md](./GLOSSARY.md) defines each term.

---

## Quickstart

You need Node.js 22 or later and `git`. Docker is needed for isolated runs. The `claude`, `codex` or `gemini` CLI and `gh` are optional.

```bash
git clone https://github.com/open-factory-dev/open-factory.git
cd open-factory
npm install
npm run build
npm test        # includes the red-team tests; Docker tests are skipped if Docker isn't running
```

### 1. Offline demo, no API keys

A scripted agent fails the hidden tests once, gets count-only feedback, and passes on its second try. The run is signed, gated and written out as a dry-run PR. It runs on your machine, so it needs `--unsafe-local`:

```bash
npm run factory -- run \
  -f examples/cve-maintenance-pack/factory.yaml \
  -t examples/cve-maintenance-pack/task.json \
  --frozen-lockfile --unsafe-local

npm run factory -- runs                    # list runs
npm run factory -- inspect <RUN_ID>        # steps, artifacts, attestations, gate verdict
npm run factory -- replay <RUN_ID> --from build-and-scan \
  --workspace examples/cve-maintenance-pack --unsafe-local
```

### 2. Isolated Docker run

The worker runs in a container as a non-root user, with no network, a read-only filesystem and all Linux capabilities dropped. This is the default, and it produces SLSA Build L2 provenance:

```bash
docker build -t open-factory-docker-worker:local examples/docker-isolated-factory
npm run factory -- run \
  -f examples/docker-isolated-factory/factory.yaml \
  -t examples/docker-isolated-factory/task.json
```

### 3. A real agent fixing real bugs

Claude Code fixes three bugs in [`examples/real-bugfix-factory/sample-app`](./examples/real-bugfix-factory/sample-app). Five hidden scenarios grade the fix, and the result becomes a dry-run PR with a `.patch` file.

```bash
FACTORY_AGENT=claude npm run factory -- run \
  -f examples/real-bugfix-factory/factory.yaml \
  -t examples/real-bugfix-factory/task.json \
  --repo examples/real-bugfix-factory/sample-app --unsafe-local
```

This example uses `driver: local`, so the agent runs on your machine (SLSA L0) and Docker isn't needed. To isolate it, set `driver: docker` and `egress: deny-all` in `factory.yaml` and add `--proxy`. The container then has no network, and the agent reaches the model API through a socket to the proxy on your machine, using a short-lived token instead of your API key.

If you sign in to Claude with a claude.ai subscription but have an old `ANTHROPIC_API_KEY` set, prefix the command with `env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN`.

To approve a read-only plan before any code is written, run `examples/plan-and-implement-factory` the same way, then continue with `factory resume <RUN_ID> --token <TOKEN> --approve`.

### Start your own factory

```bash
npm run factory -- init ./my-factory      # uses driver: docker and egress: deny-all
npm run factory -- validate -f ./my-factory/factory.yaml
```

> [!IMPORTANT]
> `factory init` writes a placeholder scenario to `holdout/holdout.json` that passes for any patch. Replace it with real scenarios before you rely on a passing grade. See [Holdout suite](#holdout-suite).

---

## Security model

| Area | What's enforced |
| :--- | :--- |
| Sandboxes | `factory init` uses Docker with `egress: deny-all`. Containers run as user `10001`, with `--network=none`, a read-only root filesystem, all capabilities dropped and `no-new-privileges`. The engine and the verifier refuse to run on the host unless you pass `--unsafe-local` (or `allowUnsafeLocal: true` in code). |
| Grading | Holdouts default to black-box scenarios. Each scenario runs in a fresh container with the candidate's code mounted read-only and no holdout files present. The grader compares the answers in its own process and never loads the candidate's code. `setupCommand` also runs in a container, without network unless you set `allowSetupNetwork: true`. After a failure the agent learns only how many checks failed. |
| Model access | With `--proxy` and `egress: deny-all`, the proxy on your machine is shared into the container as a socket at `/run/open-factory/proxy.sock`. The agent gets a short-lived token, not your API key, and has no other network access. |
| Provenance | SLSA levels are only granted to the built-in Docker and Firecracker drivers, never from YAML or from what a third-party plugin says about itself. Host runs get L0, containers with open network L1, and containers with `deny-all` L2. L3 needs a signer off the build host, which doesn't exist yet. |
| Gates | `--org-gates <dir or oci://…>` loads gates from outside the repo, matched by `matchRepo` and `matchPublisher`. Org gates win over repo gates with the same name. `--require-gates` denies publishing if no gate matches, and live (non-dry-run) publishing turns it on automatically. Use `--verify-cosign` when loading gates from a registry. |
| PR titles | A PR is titled "Verified" only if black-box grading in a container passed, a gate matched, and the build was isolated. Everything else is titled "(Unverified)". |
| Worker claims | Files a worker writes about itself, such as `vuln-summary.json`, are signed as `worker-claim/v1`, so gates can tell them apart from the control plane's own records. |
| Approvals and API | `factory serve --api-token` requires the token on every route except `GET /health` and never returns resume tokens. Resume tokens are 128-bit. GitHub comment approvals need `allowedActors`, or an author who is an owner, member or collaborator. |
| Secrets | `AWS_*`, `GOOGLE_*`, `VERTEX_*` and `CLAUDE_*` variables are removed from sandboxes. With `--proxy`, your model API key stays on your machine. |

[`packages/cli/src/redteam.test.ts`](./packages/cli/src/redteam.test.ts) runs the known attacks against these checks on every `npm test`.

### Known limitations

- **White-box test runners can be fooled.** In `command` mode (for example `node --test`), the candidate's code runs alongside the test runner and can disable assertions or fake results. These runs are always titled "(Unverified)". Use black-box scenarios for anything that matters, and add a gate rule requiring `verificationModel == blackbox-isolated` (see [Gate](#gate)).
- **No SLSA L3 or transparency log yet.** The signing key is a local file (mode `0600`), so provenance stops at L2, and exported Sigstore bundles have no transparency-log entry.
- **No hostname allowlist yet.** `egress: allowlist` means open network (L1), and `egressAllowlist` is rejected until it can be enforced. Use `egress: deny-all` with `--proxy`.
- **Isolation is declared, not inspected.** The Docker driver reports the flags it ran the container with; it doesn't re-check the running container.
- **Firecracker is experimental.** The driver can boot a VM and take snapshots, but running commands inside it needs a guest runner you provide.

---

## Supported coding agents

[`@open-factory/worker-coding-agent`](./plugins/worker-coding-agent) (the `open-factory-coding-agent` CLI) wraps several agent CLIs behind the same `/factory/in` → `/factory/out` contract. Choose one with `FACTORY_AGENT`, `task.payload.agent` or `--agent`. The [`docker/agent-sandbox`](./docker/agent-sandbox) image includes all three model CLIs.

| `FACTORY_AGENT` | CLI invoked | Edit mode | Recorded in trace | Auth |
| :--- | :--- | :--- | :--- | :--- |
| `claude` (default) | `claude -p --output-format stream-json --verbose` | `acceptEdits` with `Read, Edit, Write, Glob, Grep, Bash` | model, prompt hash, turns, tokens, cost | claude.ai login or `ANTHROPIC_API_KEY` |
| `codex` | `codex exec` | `--full-auto` | model, prompt hash, changed files | Codex login or `OPENAI_API_KEY` |
| `gemini` | `gemini -p` | Gemini CLI defaults | model, prompt hash, changed files | Gemini login or `GEMINI_API_KEY` |
| `command` | `/bin/sh -c "$FACTORY_AGENT_CMD"` | your script | optional last-line JSON `{ model, toolCalls, costUsd }` | any; useful for scripted tests |

A step with `outputs: [changes]` edits the repo and emits `changes.patch`. Any other output, such as `outputs: [spec]`, runs read-only (for Claude, only `Read, Glob, Grep`) and emits `<output>.md`. Override with `readOnly: true` or `false`. Each AI step's prompt includes earlier outputs such as `spec.md`, `answers.json`, `plan.md` and `feedback.txt`.

---

## Plugins

Each integration implements an interface defined in [`packages/spec/src/spi.ts`](./packages/spec/src/spi.ts).

| Package | Interface | Name | What it does |
| :--- | :--- | :--- | :--- |
| [`sandbox-docker`](./plugins/sandbox-docker) | `SandboxDriver` | `docker`, `local` | Docker sandbox, plus a host-process driver that needs `--unsafe-local` |
| [`sandbox-firecracker`](./plugins/sandbox-firecracker) | `SandboxDriver` | `firecracker` | Experimental Firecracker microVM driver; needs your own guest runner |
| [`worker-oci`](./plugins/worker-oci) | Worker contract | `/factory/{in,out}` | Container file layout and `trace.json` schema |
| [`worker-coding-agent`](./plugins/worker-coding-agent) | Worker CLI | `open-factory-coding-agent` | The agent wrapper described above |
| [`worker-mcp`](./plugins/worker-mcp) | Worker CLI | `open-factory-mcp-worker` | Runs an MCP stdio server tool as a work step |
| [`channel-github-comment`](./plugins/channel-github-comment) | `HumanChannel` | `github-comment` | Approve, revise or reject from GitHub issue or PR comments via `gh` |
| [`worker-slack-approval`](./plugins/worker-slack-approval) | `HumanChannel`, `WorkerDriver` | `slack-approval` | Slack approval buttons over Socket Mode |
| [`verifier-testcontainers`](./plugins/verifier-testcontainers) | `VerifierDriver` | `testcontainers` | Holdout grader: applies the patch to a fresh clone and grades it in containers (uses `docker run`, not the Testcontainers SDK) |
| [`gate-opa-wasm`](./plugins/gate-opa-wasm) | `GateEvaluator` | `opa-wasm` | OPA policies compiled to WebAssembly |
| [`publisher-github-pr`](./plugins/publisher-github-pr) | `PublisherDriver` | `github-pr` | Opens PRs with `gh` or `GITHUB_TOKEN` from a temporary clone; dry-run by default |
| [`publisher-notify`](./plugins/publisher-notify) | `PublisherDriver` | `notify` | Slack or webhook summaries; dry-run by default |
| Built in | `WorkerDriver`, `GateEvaluator`, `ArtifactRouter` | `manual-approval`, `builtin`, S3 | Pause and resume from the CLI, YAML rule gates, S3-compatible artifact storage |

---

## Extending Open Factory

### Custom worker

Any script, binary on `PATH` or OCI image can be a worker. It reads inputs from `$FACTORY_IN` and writes outputs to `$FACTORY_OUT`:

```bash
#!/usr/bin/env bash
set -euo pipefail
cat "$FACTORY_IN/task.json" > /dev/null                  # inputs: task.json, repo.bundle, earlier outputs, feedback.txt
echo '{"status":"ok"}' > "$FACTORY_OUT/report.json"       # every output is stored by its sha256 digest

# Optional. Both are signed as the worker's own claims, so don't rely on them in security gates.
echo '{"workerId":"my-scanner","costUsd":0}' > "$FACTORY_OUT/trace.json"
echo '{"scanner":"trivy","criticalVulns":0}' > "$FACTORY_OUT/vuln-summary.json"
```

Reference it as `worker: ./my-worker.sh`, `worker: my-worker` or `worker: oci://ghcr.io/my-org/my-worker:v1`.

### Holdout suite

Put a `holdout/` folder outside the target repo with a `holdout.json`. The grader passes each scenario's inputs to the candidate and checks the result itself; the holdout files never enter the candidate's container.

```json
{
  "mode": "blackbox-scenarios",
  "runner": "node-esm",
  "module": "./pricing.mjs",
  "export": "calculateOrderTotal",
  "expectedTests": 2,
  "feedbackMode": "count",
  "sandboxImage": "node:22-alpine",
  "scenarios": [
    { "name": "multiplies price by quantity", "args": [[{ "price": 12.5, "quantity": 3 }], 0], "expect": 37.5 },
    { "name": "rejects coupon over 100", "args": [[{ "price": 10, "quantity": 1 }], 150], "expectThrows": "RangeError" }
  ]
}
```

- `runner`: `node-esm` calls an exported function with JSON arguments. `command` pipes each scenario's `stdin` into any program and checks `expect` (parsed JSON), `expectStdout` or `expectExitCode`.
- `expectedTests`: must equal the number of scenarios. All of them must run and pass.
- `feedbackMode`: `count` (default), `names` or `none`. Avoid `names` if your scenario names give away the expected behaviour.
- `sandboxImage`: the grading container. There are defaults for Node, Python, Go and Cargo commands.
- `setupCommand`: an optional dependency step. It runs in a container with no network unless you set `allowSetupNetwork: true`.

Point a `kind: verify` step at the folder with `holdoutSuite: ./holdout`.

### Gate

Keep org gates outside app repos and pass `--org-gates <dir or oci://…> --require-gates`. Match them by repo and publisher, not by labels the repo can edit:

```yaml
apiVersion: factory.oss/v1alpha1
kind: Gate
metadata:
  name: org-verified-patch
spec:
  selector:
    matchRepo: my-org/sample-app
    matchPublisher: github-pr
  engine: builtin                  # or opa-wasm with wasmPath: ./policy.wasm
  requiredPredicates:
    - https://slsa.dev/provenance/v1
    - https://factory.oss/eval-summary/v1
  rules:
    - id: holdout-100-pass
      field: ledger.summaries.eval.passRate
      op: "=="
      value: 1
      message: "All hidden scenarios must pass"
      onFail: DENY
    - id: blackbox-isolated-grader
      field: ledger.summaries.eval.verificationModel
      op: "=="
      value: blackbox-isolated
      message: "Must pass black-box scenarios graded in a container"
      onFail: DENY
    - id: isolated-build
      field: ledger.slsaBuildLevel
      op: ">="
      value: 2
      message: "Must run in a container with egress: deny-all"
      onFail: DENY
```

### Lifecycle hooks

Run commands or call webhooks on `beforeRun`, `afterRun`, `beforeStep`, `afterStep`, `onRetry`, `onAwaitingHuman`, `onGateDeny` and `onFailure`. Hooks inherited through `extends:` are kept, not replaced:

```yaml
config:
  hooks:
    beforeStep:
      - name: guard-prod-step
        matchSteps: [implement]
        run: ["./scripts/pre-step-check.sh"]
        continueOnError: false     # a non-zero exit blocks the step
    onAwaitingHuman:
      - name: notify-slack
        webhook: https://hooks.slack.com/services/...
```

### Plugins in other languages

A sandbox, worker, verifier, gate or publisher can be written in any language that speaks newline-delimited JSON-RPC 2.0 over stdio:

```yaml
config:
  plugins:
    - kind: publisher
      name: jira-release
      transport: stdio-jsonrpc
      command: ["./plugins/jira-publisher-bin"]
```

You can also write a TypeScript plugin under `plugins/<name>/`. To define factories in TypeScript instead of YAML, use [`@open-factory/sdk`](./packages/sdk/src/index.ts).

---

## Sharing and inheritance

Push a factory to an OCI registry and run it by reference:

```bash
factory pack push -f factory.yaml --to oci://ghcr.io/my-org/packs/spec-to-pr:v1
factory run oci://ghcr.io/my-org/packs/spec-to-pr:v1 --prompt "Add OAuth" --repo ./my-app --verify-cosign
```

- **Inheritance (`extends:`).** A repo builds on an org pack. Inherited gates, triggers and hooks are kept, and the stricter budget applies. Pin the pack in `factory.lock` and run with `--frozen-lockfile`.
- **Composition (`kind: factory`, `uses:`).** Published factories can be steps in a larger pipeline that shares one budget, artifact store and ledger.

Starter packs are in [`packs/`](./packs), and a GitHub Action is in [`action/action.yml`](./action/action.yml).

---

## CLI reference

Run commands with `npm run factory -- <command>`, or install the CLI globally with `npm link -w packages/cli`.

| Command | What it does |
| :--- | :--- |
| `factory init [dir] [--preset spec-to-pr\|bugfix\|code-review] [--sandbox docker\|local\|firecracker] [--yes]` | Creates `factory.yaml`, `factory.lock`, gates and a holdout suite |
| `factory add <trigger\|step\|approve\|verifier\|factory\|gate\|hook>` | Adds a piece to an existing factory |
| `factory validate -f <factory.yaml> [--gates <dir>]` | Resolves `extends:` and checks the workflow |
| `factory lock -f <factory.yaml> [-o factory.lock]` | Pins packs, plugins, images and holdouts to `sha256` digests |
| `factory run [oci://…] [-f <factory.yaml>] (-t <task.json> \| --prompt "…" \| --issue <n>)` | Runs a factory. Common flags: `--repo`, `--gh-repo`, `--org-gates`, `--require-gates`, `--gates`, `--lock`, `--frozen-lockfile`, `--proxy`, `--channel`, `--unsafe-local`, `--state-dir` |
| `factory resume [runId] [--token <t>] [--approve \| --revise "…" \| --reject]` | Continues a paused run |
| `factory replay <runId> --from <stepId>` | Re-runs from a step using stored outputs |
| `factory inspect <runId> [--export-sigstore <dir>] [--export-otlp <file>]` | Shows steps, outputs, attestations and gate decisions |
| `factory runs` | Lists recent runs |
| `factory watch -f <factory.yaml>` | Starts runs from triggers: GitHub issues, URL, git or file changes, webhooks, cron |
| `factory serve -f <factory.yaml> [--api-token <t>]` | Runs a REST and server-sent-events API for teams |
| `factory doctor` | Checks Node, agent CLIs, Docker, `gh`, Slack and S3 settings |
| `factory pack build\|push\|pull` | Builds and shares factory packs |
| `factory plugin push\|pull\|add` | Shares and installs plugins |

`run`, `resume`, `replay`, `watch` and `serve` also accept `--unsafe-local`. `watch` and `serve` accept `--org-gates` and `--require-gates`.

---

## Roadmap

| Done | Next |
| :--- | :--- |
| Workflow engine with retry limits, replay, and pause and resume; isolation on by default | A signer or KMS off the build host for SLSA Build L3, plus transparency-log entries |
| Docker sandboxes with no network, and model access through the `--proxy` socket | Checking the running container's isolation, not just the flags it was started with |
| Black-box grading by default, `setupCommand` in a container, count-only feedback | A hostname-filtering egress proxy so `egressAllowlist` can be enforced |
| Ed25519 ledger with in-toto/SLSA L2 provenance and Sigstore export; worker claims kept separate | A working Firecracker guest runner |
| Org gates from outside the repo, gates required for live publishing, YAML and OPA gates | A Postgres store for running more than one control-plane instance |
| Agent image with the Claude, Codex and Gemini CLIs; MCP worker | Tagged releases and CI-built container images |
| GitHub comment and Slack approvals, token-protected team API, OpenTelemetry export, OCI packs and plugins | |

---

## Repository layout

```text
packages/   spec (schemas, interfaces) · pack (YAML, extends:, lockfile, OCI) · core (engine, artifact store, ledger, gates, proxy) · sdk · cli
plugins/    sandboxes, workers, verifier, gates, publishers, approval channels (see Plugins)
packs/      starter packs: bugfix-verified, spec-to-pr, pr-security-review
examples/   cve-maintenance-pack, docker-isolated-factory, real-bugfix-factory,
            plan-and-implement-factory, inherited-service-factory
docker/     agent-sandbox image
action/     GitHub Action
```

---

## Contributing

1. Fork the repo and create a branch.
2. Start Docker, then run `npm run build && npm test` before opening a PR, so the sandbox and red-team tests run instead of being skipped.
3. Keep `packages/core` independent of any vendor or agent. Integrations belong in `plugins/`.
4. If you find a way around a security check, add it to `redteam.test.ts` with the fix.

Released under the [MIT License](./LICENSE).
