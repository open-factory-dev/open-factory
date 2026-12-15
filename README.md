# Open Factory

**An open-source control plane for running AI coding agents and CI steps as a verifiable, policy-governed pipeline.**

*Wrap, don't replace.* Open Factory runs the agents and tools you already use (Claude Code, Codex CLI, Gemini CLI, build containers, human reviewers) inside sandboxes. It grades their output against hidden tests, signs a record of every step, checks it against policy gates, and opens a pull request.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](https://nodejs.org/)
[![Status](https://img.shields.io/badge/status-alpha-orange.svg)](#status-and-known-limitations)

> [!NOTE]
> **Status: alpha (0.x).** Suitable for low-risk unattended runs with sampling-based human review when run with Docker, `--proxy`, black-box scenario holdouts (now the default in `factory init` and starter packs), and `--org-gates --require-gates`. SLSA Build L3 requires an external isolated signer/KMS (local signer caps at L2). See [Status and known limitations](#status-and-known-limitations).

[Quickstart](#quickstart) · [How it works](#how-it-works) · [Security model](#security-model) · [Agents](#supported-coding-agents) · [Plugins](#plugins) · [Extending](#extending-open-factory) · [CLI](#cli-reference) · [Glossary](./GLOSSARY.md)

<img src="./assets/open-factory.gif" alt="Open Factory primitives assembling into different pipelines" width="880" />

---

## Why Open Factory

Interactive coding agents work well when you're steering a session yourself. Unattended, multi-repo or regulated delivery needs more than that:

- **Agents shouldn't grade their own work.** Hidden holdout tests live outside the repo and run in a separate container from the agent, and on a retry the agent only learns how many checks failed.
- **Loops need limits.** Repair cycles (work → verify → retry) have hard iteration, time and cost caps. Runs waiting for a human pause without using compute, and can be replayed from any step using cached artifacts.
- **Policy should live in one place.** Platform teams publish versioned factory packs that repos inherit with `extends:`. Gates attached by label decide whether a result may be published.
- **Every step leaves a signed record.** The control plane signs in-toto/SLSA provenance and agent traces with Ed25519, bound to the `sha256` digest of each artifact.
- **No vendor lock-in.** Mix agents, deterministic containers, OPA policies and human approvals in one workflow.

**Rule of thumb:** coding interactively at your laptop? Use Claude Code directly. Running repeatable, unattended pipelines across repos or teams? Wrap your agents in Open Factory.

---

## How it works

A **Task** starts a **Workflow**. Each work step runs a **Worker** (an agent, a build tool or a person) in a **Sandbox** and produces immutable **Artifacts**. A **Verifier** grades the result against hidden holdout tests, the control plane records signed attestations in the **Ledger**, **Gates** check policy, and a **Publisher** ships the result, usually as a GitHub PR.

```mermaid
flowchart LR
    T["Task<br/>task.json · --prompt · --issue"] --> CP["Control plane<br/>workflow engine · SQLite"]
    CP --> SBX["Sandbox + Worker<br/>Docker · agent CLI"]
    SBX -->|"sha256 artifact"| L["CAS + Ledger<br/>Ed25519 attestations"]
    L --> V["Verifier<br/>hidden holdout tests"]
    V -.->|"count-only feedback,<br/>bounded retry"| CP
    L --> G["Gates<br/>YAML rules · OPA WASM"]
    G -->|"ALLOW"| P["Publisher<br/>GitHub PR · webhook"]
```

[GLOSSARY.md](./GLOSSARY.md) defines every term.

---

## Quickstart

**Prerequisites:** Node.js 22 or later and `git`. Docker for isolated runs. Optional: the `claude`, `codex` or `gemini` CLI, and `gh`.

```bash
git clone https://github.com/open-factory-dev/open-factory.git
cd open-factory
npm install
npm run build
npm test        # includes the red-team regression suite; Docker tests skip if Docker isn't running
```

### 1. Offline demo (no API keys)

A scripted agent fails the hidden tests once, gets count-only feedback, then passes. The run is signed, gated and written out as a dry-run PR. It uses host processes, so it needs `--unsafe-local`:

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

The same pipeline shape with the worker in a hardened container: non-root, no network, read-only filesystem, all capabilities dropped. This is the default isolation and produces SLSA Build L2 provenance:

```bash
docker build -t open-factory-docker-worker:local examples/docker-isolated-factory
npm run factory -- run \
  -f examples/docker-isolated-factory/factory.yaml \
  -t examples/docker-isolated-factory/task.json
```

### 3. A real agent fixing real bugs

Claude Code fixes three bugs in [`examples/real-bugfix-factory/sample-app`](./examples/real-bugfix-factory/sample-app). Five hidden black-box scenarios grade the fix in isolated processes without importing candidate code into the grader, and the result becomes a dry-run PR with a `.patch`.

> [!NOTE]
> The example below uses `driver: local` (`--unsafe-local`, SLSA L0) for zero-Docker quickstart. For isolated execution, use `driver: docker` with `egress: deny-all` and `--proxy` (which mounts a Unix Domain Socket into the `--network=none` container so agents reach the model API with zero direct internet access and zero raw API keys inside the container).

```bash
FACTORY_AGENT=claude npm run factory -- run \
  -f examples/real-bugfix-factory/factory.yaml \
  -t examples/real-bugfix-factory/task.json \
  --repo examples/real-bugfix-factory/sample-app --unsafe-local
```

If you sign in to Claude with a claude.ai subscription but have an old `ANTHROPIC_API_KEY` set, prefix the command with `env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN`.

To pause for human approval of a read-only plan before any code is written, run `examples/plan-and-implement-factory` the same way, then continue with `factory resume <RUN_ID> --token <TOKEN> --approve`.

### Start your own factory

```bash
npm run factory -- init ./my-factory      # guided scaffolder; defaults to driver: docker, egress: deny-all
npm run factory -- validate -f ./my-factory/factory.yaml
```

---

## Security model

What's enforced today:

| Area | Behaviour |
| :--- | :--- |
| Sandboxes & Library Defaults | `factory init` defaults to `driver: docker` (`egress: deny-all`), `WorkflowEngine` defaults `requireIsolatedRuntime: true`, and the verifier defaults `requireDocker: true`. Containers run non-root (`--user 10001:10001`), `--network=none`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges`. Host execution (`driver: local`) is refused unless you pass `--unsafe-local` / `allowUnsafeLocal: true`. |
| Black-Box Grading | `factory init`, starter packs, and `real-bugfix-factory` default to `mode: "blackbox-scenarios"`. Each hidden scenario runs in a fresh isolated container with zero writable host mounts and zero holdout files in the container; the Control-Plane Grader runs all assertions outside the candidate process/container. `setupCommand` also runs inside a hardened Docker container when Docker grading is active. Retries get count-only feedback by default. |
| Model Proxy (`--proxy`) | When `--proxy` is enabled with Docker `egress: deny-all`, the host Control-Plane proxy exposes a Unix Domain Socket mounted at `/run/open-factory/proxy.sock` inside the `--network=none` container. Agents talk to a local loopback bridge with a short-lived stand-in token—zero direct internet access and zero raw API keys in the sandbox. |
| Provenance | SLSA Build level is granted only to Control-Plane-trusted built-in runtimes (`DockerSandboxDriver` / `FirecrackerSandboxDriver`), never from YAML config or third-party plugin capability strings: local/unverified = L0, isolated + open egress = L1, isolated + `deny-all` = L2. External isolated signer/KMS is required for L3. Sigstore bundles have no transparency-log entry yet. |
| Gates & PR Titles | Pass `--org-gates <dir\|oci://...>` (with `--verify-cosign`) and `--require-gates` to bind org gates by `matchRepo` / `matchPublisher` outside the untrusted repo; org gates take precedence over repo gates. Live (non-dry-run) publishers enforce `--require-gates` automatically. Worker-written scan files are signed as `worker-claim/v1`. A PR is titled **"Verified"** only when `verificationModel === "blackbox-isolated"`, a gate matched, and `slsaBuildLevel >= 1`—white-box and local runs publish as **"(Unverified)"**. |
| Approvals & API | `factory serve --api-token` enforces constant-time Bearer auth on every route except `GET /health` and never returns resume tokens. Resume tokens are 128-bit compared in constant time. `github-comment` never embeds tokens in public comments and requires `allowedActors` or an OWNER, MEMBER or COLLABORATOR author. |
| Secrets | Cloud credential prefixes (`AWS_*`, `GOOGLE_*`, `VERTEX_*`, `CLAUDE_*`) are stripped from sandboxes. With `--proxy`, raw model API keys stay strictly on the host. |

[`packages/cli/src/redteam.test.ts`](./packages/cli/src/redteam.test.ts) runs automated adversarial regression & fuzz tests for these on every `npm test`.

### Status and known limitations

- **Legacy white-box `command` mode (`node --test`, etc.) is untrusted against hostile patches:** In-process test runners share a process with candidate code (susceptible to assertion patching and stdout forgery). Keep `mode: "blackbox-scenarios"` (the default); white-box runs are always titled `(Unverified)`.
- **SLSA L3 & Sigstore transparency logs aren't available yet:** Signing keys live on the Control-Plane host (`0600`), capping provenance at SLSA Build L2, and exported Sigstore v0.3 bundles have an empty transparency log.
- **`egress: allowlist` without `--proxy` is open network (SLSA L1):** `egressAllowlist` is rejected fail-closed until a hostname-filtering forward proxy is wired. Use `egress: deny-all` with `--proxy` instead.
- **Isolation proof is asserted by built-in drivers:** Third-party plugins cannot spoof SLSA levels, though the built-in Docker driver currently attests its enforced CLI flags rather than re-running `docker inspect` mid-execution.
- **Firecracker is experimental:** The driver boots a VM via Firecracker's Unix socket API and supports snapshots, but `exec` requires a guest runner you supply.

---

## Supported coding agents

[`@open-factory/worker-coding-agent`](./plugins/worker-coding-agent) (the `open-factory-coding-agent` CLI) wraps several agent CLIs behind the same `/factory/in` → `/factory/out` contract. Choose one with `FACTORY_AGENT`, `task.payload.agent` or `--agent`:

| `FACTORY_AGENT` | CLI invoked | Edit mode | Captured in trace | Auth |
| :--- | :--- | :--- | :--- | :--- |
| `claude` (default) | `claude -p --output-format stream-json --verbose` | `acceptEdits` with `Read, Edit, Write, Glob, Grep, Bash` | model, prompt hash, turns, tokens, cost | claude.ai login or `ANTHROPIC_API_KEY` |
| `codex` | `codex exec` | `--full-auto` | model, prompt hash, changed files | Codex login or `OPENAI_API_KEY` |
| `gemini` | `gemini -p` | Gemini CLI defaults (no extra flags) | model, prompt hash, changed files | Gemini login or `GEMINI_API_KEY` |
| `command` | `/bin/sh -c "$FACTORY_AGENT_CMD"` | your script | optional last-line JSON `{ model, toolCalls, costUsd }` | any; useful for scripted tests |

A step with `outputs: [changes]` edits the repo and emits `changes.patch`. Any other output, such as `outputs: [spec]`, runs read-only (for Claude, only `Read, Glob, Grep`) and emits `<output>.md`. Override with `readOnly: true|false`. Each AI step's prompt automatically includes upstream artifacts such as `spec.md`, `answers.json`, `plan.md` and `feedback.txt`.

---

## Plugins

Every integration sits behind a Service Provider Interface (SPI) in [`packages/spec/src/spi.ts`](./packages/spec/src/spi.ts).

| Package | SPI | Name | What it does |
| :--- | :--- | :--- | :--- |
| [`sandbox-docker`](./plugins/sandbox-docker) | `SandboxDriver` | `docker`, `local` | Hardened Docker sandbox, plus a host-process driver that needs `--unsafe-local` |
| [`sandbox-firecracker`](./plugins/sandbox-firecracker) | `SandboxDriver` | `firecracker` | Experimental Firecracker microVM driver; needs your own guest runner for `exec` |
| [`worker-oci`](./plugins/worker-oci) | Worker contract | `/factory/{in,out}` | Container filesystem contract and `trace.json` schema |
| [`worker-coding-agent`](./plugins/worker-coding-agent) | Worker CLI | `open-factory-coding-agent` | Agent wrapper described above |
| [`worker-mcp`](./plugins/worker-mcp) | Worker CLI | `open-factory-mcp-worker` | Runs an MCP stdio server tool as a work step |
| [`channel-github-comment`](./plugins/channel-github-comment) | `HumanChannel` | `github-comment` | Approve, revise or reject from GitHub issue or PR comments via `gh` |
| [`worker-slack-approval`](./plugins/worker-slack-approval) | `HumanChannel`, `WorkerDriver` | `slack-approval` | Slack approval buttons, using Socket Mode |
| [`verifier-testcontainers`](./plugins/verifier-testcontainers) | `VerifierDriver` | `testcontainers` | Holdout grader. Applies the patch to a fresh clone and runs hidden tests in a hardened container (calls `docker run` directly, not the Testcontainers SDK) |
| [`gate-opa-wasm`](./plugins/gate-opa-wasm) | `GateEvaluator` | `opa-wasm` | OPA policies compiled to WebAssembly |
| [`publisher-github-pr`](./plugins/publisher-github-pr) | `PublisherDriver` | `github-pr` | Opens PRs via `gh` or `GITHUB_TOKEN` from a temporary clone; dry-run by default |
| [`publisher-notify`](./plugins/publisher-notify) | `PublisherDriver` | `notify` | Slack or webhook summaries; dry-run by default |
| Built in | `WorkerDriver`, `GateEvaluator`, `ArtifactRouter` | `manual-approval`, `builtin`, S3 | CLI pause and resume, YAML rule gates, S3-compatible artifact storage |

---

## Extending Open Factory

### Custom worker (any language)

Any script, binary on `PATH` or OCI image can be a worker. Read inputs from `$FACTORY_IN` and write outputs to `$FACTORY_OUT`:

```bash
#!/usr/bin/env bash
set -euo pipefail
cat "$FACTORY_IN/task.json" > /dev/null                  # inputs: task.json, repo.bundle, upstream outputs, feedback.txt
echo '{"status":"ok"}' > "$FACTORY_OUT/report.json"       # every output is hashed into the CAS

# Optional. Both are recorded as the worker's own claims, so don't rely on them in security gates.
echo '{"workerId":"my-scanner","costUsd":0}' > "$FACTORY_OUT/trace.json"
echo '{"scanner":"trivy","criticalVulns":0}' > "$FACTORY_OUT/vuln-summary.json"
```

Reference it as `worker: ./my-worker.sh`, `worker: my-worker` or `worker: oci://ghcr.io/my-org/my-worker:v1`.

### Holdout suite (Black-Box Scenarios — Default)

Put a `holdout/` folder **outside** the target repo with a `holdout.json` manifest using `mode: "blackbox-scenarios"`. Holdout files are **never copied** into the candidate container, and assertions run strictly in the Control-Plane Grader:

```json
{
  "mode": "blackbox-scenarios",
  "runner": "node-esm",
  "module": "./pricing.mjs",
  "export": "calculateOrderTotal",
  "expectedTests": 4,
  "feedbackMode": "count",
  "sandboxImage": "node:22-alpine",
  "scenarios": [
    { "name": "multiplies price by quantity", "args": [[{ "price": 12.5, "quantity": 3 }], 0], "expect": 37.5 },
    { "name": "rejects coupon > 100", "args": [[{ "price": 10, "quantity": 1 }], 150], "expectThrows": "RangeError" }
  ]
}
```

- `runner`: `"node-esm"` (invokes an exported JS/TS function via JSON stdin/stdout) or `"command"` (pipes `stdin` into any language CLI and checks `expect` JSON, `expectStdout`, and `expectExitCode`).
- `expectedTests`: required exact scenario count that must execute and pass.
- `feedbackMode`: `count` (default), `names`, or `none`.
- `sandboxImage`: the grading container (defaults exist for `node`, `python`, `go`, `cargo`).
- `setupCommand`: optional dependency step, executed inside a hardened Docker container (`--network none` unless `allowSetupNetwork: true`).

Point a `kind: verify` step at it with `holdoutSuite: ./holdout`.

### Gate

Put org gate files outside app repos and pass `--org-gates <dir|oci://...> --require-gates` (binding by `matchRepo` and `matchPublisher` rather than repo-editable labels):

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
      message: "All hidden holdout scenarios must pass"
      onFail: DENY
    - id: blackbox-isolated-grader
      field: ledger.summaries.eval.verificationModel
      op: "=="
      value: blackbox-isolated
      message: "Must pass isolated black-box holdout scenarios"
      onFail: DENY
    - id: isolated-build
      field: ledger.slsaBuildLevel
      op: ">="
      value: 2
      message: "Must run in an isolated sandbox with egress: deny-all"
      onFail: DENY
```

### Lifecycle hooks

Run commands or call webhooks on `beforeRun`, `afterRun`, `beforeStep`, `afterStep`, `onRetry`, `onAwaitingHuman`, `onGateDeny` and `onFailure`. Hooks from `extends:` are kept, not replaced:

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

### Out-of-process plugins

Write a sandbox, worker, verifier, gate or publisher in any language that speaks newline-delimited JSON-RPC 2.0 over stdio:

```yaml
config:
  plugins:
    - kind: publisher
      name: jira-release
      transport: stdio-jsonrpc
      command: ["./plugins/jira-publisher-bin"]
```

Or implement a TypeScript plugin under `plugins/<name>/` against the SPI. To author factories in TypeScript instead of YAML, use [`@open-factory/sdk`](./packages/sdk/src/index.ts).

---

## Sharing and inheritance

Push a factory to any OCI registry and run it by reference:

```bash
factory pack push -f factory.yaml --to oci://ghcr.io/my-org/packs/spec-to-pr:v1
factory run oci://ghcr.io/my-org/packs/spec-to-pr:v1 --prompt "Add OAuth" --repo ./my-app --verify-cosign
```

- **Inheritance (`extends:`).** A repo inherits an org pack. Inherited gates, triggers and hooks are kept, and the stricter budget wins. Pin the pack in `factory.lock` and run with `--frozen-lockfile`.
- **Composition (`kind: factory`, `uses:`).** Use published factories as steps of a larger pipeline, sharing one budget, artifact store and ledger.

Starter packs live in [`packs/`](./packs). A composite GitHub Action is in [`action/action.yml`](./action/action.yml).

---

## CLI reference

Run with `npm run factory -- <command>`, or install globally with `npm link -w packages/cli`. Commands that run work (`run`, `resume`, `replay`, `watch`, `serve`) also accept `--unsafe-local`.

| Command | Purpose |
| :--- | :--- |
| `factory init [dir] [--preset spec-to-pr\|bugfix\|code-review] [--trigger …] [--yes]` | Scaffold `factory.yaml`, `factory.lock`, gates and a holdout suite |
| `factory add <trigger\|step\|approve\|verifier\|factory\|gate\|hook>` | Add a piece to an existing factory |
| `factory validate -f <factory.yaml> [--gates <dir>]` | Resolve `extends:` and check the workflow |
| `factory lock -f <factory.yaml> [-o factory.lock]` | Pin packs, plugins, images and holdouts to `sha256` digests |
| `factory run [oci://…] [-f <factory.yaml>] (-t <task.json> \| --prompt "…" \| --issue <n>)` | Run a factory. Common flags: `--repo`, `--gh-repo`, `--org-gates`, `--require-gates`, `--gates`, `--lock`, `--frozen-lockfile`, `--proxy`, `--channel`, `--unsafe-local`, `--state-dir` |
| `factory resume [runId] [--token <t>] [--approve \| --revise "…" \| --reject]` | Continue a paused run |
| `factory replay <runId> --from <stepId>` | Re-run from a step, reusing cached artifacts |
| `factory inspect <runId> [--export-sigstore <dir>] [--export-otlp <file>]` | Show steps, artifacts, attestations and gate decisions |
| `factory runs` | List recent runs |
| `factory watch -f <factory.yaml>` | Run on triggers: GitHub issues, URL, git or file changes, webhooks, cron |
| `factory serve -f <factory.yaml> [--api-token <t>]` | Headless REST and SSE API for teams |
| `factory doctor` | Check Node, agent CLIs, Docker, `gh`, Slack and S3 settings |
| `factory pack build\|push\|pull` | Build and share OCI factory packs |
| `factory plugin push\|pull\|add` | Share and install OCI plugins |

---

## Roadmap

| Done | Next |
| :--- | :--- |
| Workflow engine with bounded retries, replay, pause/resume, and safe-by-default isolation | External signer or AWS KMS for SLSA Build L3, plus Sigstore transparency-log entries |
| Hardened Docker sandboxes (`--network=none`) + UDS `--proxy` bridge so agents reach LLMs with zero internet access | Runtime `docker inspect` verification of container isolation parameters |
| Black-box scenario grading (default in `factory init` & starter packs) + Docker-sandboxed `setupCommand` + count-only feedback | Hostname-filtering egress proxy for general `egressAllowlist` support |
| Ed25519 ledger with in-toto/SLSA L2 provenance, `worker-claim/v1` separation, and Sigstore DSSE export | Working Firecracker guest `exec` runner |
| External `--org-gates` (`matchRepo`), automatic `--require-gates` on live publishers, YAML & OPA WASM gates | Multi-replica Postgres store adapter (beyond single-node SQLite) |
| Agent image (`docker/agent-sandbox`) with Claude, Codex, and Gemini CLIs + MCP stdio worker | Tagged releases and automated CI container builds |
| GitHub-comment and Slack Socket Mode approvals, Bearer-protected team API server, OTLP export, OCI packs/plugins | — |

---

## Repository layout

```text
packages/   spec (schemas, SPI) · pack (YAML, extends:, lockfile, OCI) · core (engine, CAS, ledger, gates, proxy) · sdk · cli
plugins/    sandboxes, workers, verifier, gates, publishers, human channels (see Plugins)
packs/      starter factory packs: bugfix-verified, spec-to-pr, pr-security-review
examples/   cve-maintenance-pack, docker-isolated-factory, real-bugfix-factory,
            plan-and-implement-factory, inherited-service-factory
docker/     agent-sandbox image
action/     GitHub Action
```

---

## Contributing

1. Fork the repo and create a branch.
2. Run `npm run build && npm test` before opening a PR. Start Docker first so the sandbox and red-team tests run instead of skipping.
3. Keep `packages/core` vendor- and agent-neutral. Integrations belong in `plugins/`, behind the SPI.
4. If you find a way around a security check, add it to `redteam.test.ts` along with the fix.

Released under the [MIT License](./LICENSE).
