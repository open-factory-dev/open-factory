<div align="center">

# 🏭 Open Factory

**An open-source Software Factory Control Plane for verifiable, policy-governed AI + CI delivery.**

*Wrap, don't replace.* Orchestrate coding agents, isolated sandboxes, out-of-band holdout verifiers, cryptographic SLSA/agent-trace ledgers, and central security gates from declarative YAML or TypeScript.

[![CI](https://github.com/open-factory-dev/open-factory/actions/workflows/ci.yml/badge.svg)](https://github.com/open-factory-dev/open-factory/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6.svg)](https://www.typescriptlang.org/)
[![Status](https://img.shields.io/badge/status-v1.0-brightgreen.svg)](#roadmap)

[⚡ Quickstart](#-quickstart) • [🧠 Mental Model](#-30-second-mental-model) • [🎨 Example Workflows](#-example-workflows) • [🤖 Supported Agents](#-supported-coding-agents) • [🔌 Plugins](#-starter-plugins) • [🛠️ Write a Plugin](#-how-to-add-plugins) • [💻 CLI Reference](#-cli-reference) • [📖 Glossary](./GLOSSARY.md)

<br />

<img src="./assets/open-factory.gif" alt="Open Factory — composable software factory primitives assembling into different factory topologies" width="880" />

</div>

---

## ✨ Why Open Factory?

Interactive local coding agents (like Claude Code + MCP) are great when you're sitting at your laptop steering a session in 1–3 repos. **They break down once you move to unattended, multi-repo, or regulated delivery:**

- 🧪 **Agents shouldn't grade their own homework:** If an agent shares a workspace and shell with its tests, it can read or weaken assertions to pass. Open Factory runs grading inside a physically separate out-of-band **`Verifier`** with hidden holdout tests.
- 🔁 **No runaway loops or wasted compute:** Bounded repair cycles (`work → verify → sanitized feedback → retry`), hard duration/iteration caps, **zero-cost pauses** while waiting for humans (`AWAITING_HUMAN`), and **mid-workflow replay** from cached artifacts.
- 🛡️ **Multi-repo governance without drift:** Platform and security teams publish versioned **OCI Factory Packs** (`extends:`) and central **`Gates`** attached via label selectors—downstream repos cannot weaken budgets or delete mandatory security checks.
- 🔐 **Cryptographic proof across humans, CI, and AI:** Signing keys live strictly inside the Control Plane, emitting signed **Ed25519 in-toto / SLSA + `agent-trace`** attestations bound to immutable `sha256` artifact digests.
- 🧩 **No vendor lock-in:** Mix Claude Code, Codex CLI, Gemini CLI, deterministic build containers, OPA policies, and human reviewers in one `Workflow`.

> [!TIP]
> **Rule of thumb:** Actively coding interactively at your laptop? Use Claude Code + MCP directly. Running repeatable, unattended, policy-enforced pipelines across repos or teams? Wrap your agents (and MCP tools) inside Open Factory.

---

## 🧠 30-Second Mental Model

> A **`Task`** starts a **`Workflow`**. Each work step puts a **`Worker`** (an AI agent, build tool, or human) inside an isolated **`Sandbox`** to produce an immutable **`Artifact`**. An out-of-band **`Verifier`** grades it against unseen holdout tests, the Control Plane stamps a signed receipt into the **`Ledger`**, a central **`Gate`** checks org policies fail-closed, and a **`Publisher`** ships the approved result (e.g., a GitHub PR with unified diff + audit trail).

```mermaid
flowchart LR
    T["📥 Task<br/>task.json · --prompt · --issue"] --> WF["⚙️ Control Plane<br/>WorkflowEngine · SQLite · Hooks"]
    WF --> SBX["📦 Sandbox + 🤖 Worker<br/>Docker · Firecracker · Agent"]
    SBX -->|"sha256 Artifact"| CAS["🔐 CAS & Ledger<br/>Local/S3 · Ed25519 · Sigstore"]
    CAS --> VER["🧪 Out-of-Band Verifier<br/>Hidden Holdout Suite"]
    VER -.->|"🔁 Sanitized feedback<br/>bounded retry"| WF
    CAS --> GATE["🛡️ Gate Broker<br/>OPA WASM · Builtin · RPC"]
    GATE -->|"✅ ALLOW"| PUB["🚀 Publisher<br/>GitHub PR · Signed Audit"]

    classDef input fill:#f1f5f9,stroke:#475569,color:#0f172a
    classDef control fill:#eef2ff,stroke:#4f46e5,color:#1e1b4b
    classDef exec fill:#ecfdf5,stroke:#059669,color:#064e3b
    classDef verify fill:#fffbeb,stroke:#d97706,color:#78350f
    classDef gate fill:#fef2f2,stroke:#dc2626,color:#7f1d1d
    classDef pub fill:#f0f9ff,stroke:#0284c7,color:#0c4a6e

    class T input
    class WF,CAS control
    class SBX exec
    class VER verify
    class GATE gate
    class PUB pub
```

See [GLOSSARY.md](./GLOSSARY.md) for plain-English definitions of every primitive and term.

---

## 🎨 Example Workflows

Because every primitive is composable, the same Control Plane can assemble completely different factory topologies:

### 1. 📄 Spec-Driven Feature Factory (Confluence → Slack Q&A → Plan → Code → PR)
Fetches requirements, drafts a spec with clarifying questions, **pauses at zero compute** in Slack until a human replies (`--answer` / `--response`), then plans, implements, verifies out-of-band, and opens a PR:

```mermaid
flowchart LR
    C["📄 Confluence<br/>Fetch Requirement"] --> S["🧠 Spec Worker<br/>Draft Spec & Questions"]
    S --> A["💬 Slack Approval<br/>⏸️ Zero-Cost Pause<br/>+ Q&A Answers"]
    A -->|"answers.json"| P["📋 Plan Worker<br/>Read-Only Mode"]
    P -->|"plan.md"| I["🤖 Coding Agent<br/>Claude · Codex · Gemini"]
    I -->|"changes.patch"| V["🧪 Holdout Verifier<br/>Hidden Test Suite"]
    V -.->|"🔁 Fail: Sanitized<br/>Feedback (max 3)"| I
    V -->|"✅ Pass"| G["🛡️ Policy Gate<br/>OPA WASM + Ledger"]
    G -->|"✅ ALLOW"| PR["🚀 GitHub PR<br/>Diff + Signed Audit"]

    classDef doc fill:#f1f5f9,stroke:#475569,color:#0f172a
    classDef work fill:#ecfdf5,stroke:#059669,color:#064e3b
    classDef human fill:#f5f3ff,stroke:#7c3aed,color:#2e1065
    classDef verify fill:#fffbeb,stroke:#d97706,color:#78350f
    classDef gate fill:#fef2f2,stroke:#dc2626,color:#7f1d1d
    classDef pub fill:#f0f9ff,stroke:#0284c7,color:#0c4a6e

    class C doc
    class S,P,I work
    class A human
    class V verify
    class G gate
    class PR pub
```

### 2. 🔒 Hermetic CVE Patching Factory (Zero-Network Sandbox → SLSA L3 PR)
Inherits org security policies via `extends:`, runs agents inside a `--network=none` Docker container or Firecracker microVM, scans for critical vulnerabilities, verifies against unseen holdouts, and enforces mandatory org gates:

```mermaid
flowchart LR
    ALERT["🚨 CVE Alert<br/>Dependabot · Renovate"] --> PACK["📦 Org OCI Pack<br/>extends: + Cosign<br/>+ factory.lock"]
    PACK --> PATCH["🔒 Hermetic Patch<br/>Docker / Firecracker<br/>egress: deny-all"]
    PATCH --> SCAN["🔍 Build & SBOM<br/>vuln-summary.json"]
    SCAN --> HOLDOUT["🧪 Holdout Verifier<br/>Unseen Regression Suite"]
    HOLDOUT -.->|"🔁 Retry<br/>Bounded Loop"| PATCH
    HOLDOUT --> LEDGER["🔐 Sigstore DSSE<br/>SLSA L3 Attestation"]
    LEDGER --> GATE["🛡️ Org Security Gate<br/>0 Critical CVEs<br/>SLSA L3 Required"]
    GATE -->|"✅ ALLOW"| PR["🚀 Verified PR<br/>+ Audit Receipt"]

    classDef trigger fill:#fef2f2,stroke:#dc2626,color:#7f1d1d
    classDef pack fill:#eef2ff,stroke:#4f46e5,color:#1e1b4b
    classDef sec fill:#ecfdf5,stroke:#059669,color:#064e3b
    classDef verify fill:#fffbeb,stroke:#d97706,color:#78350f
    classDef pub fill:#f0f9ff,stroke:#0284c7,color:#0c4a6e

    class ALERT,GATE trigger
    class PACK,LEDGER pack
    class PATCH,SCAN sec
    class HOLDOUT verify
    class PR pub
```

### 3. 💰 Hardened Bugfix Factory (LLM Proxy Spend Cap + Lifecycle Hooks)
Keeps **zero raw API keys inside the Sandbox** via the Control Plane LLM Proxy (hard HTTP `429` kill switch on `maxCostUsd`) and fires `config.hooks:` commands and webhooks around every lifecycle transition:

```mermaid
flowchart LR
    ISS["🐛 GitHub Issue<br/>factory run --issue 42"] --> H1["🪝 beforeStep Hook<br/>Pre-Flight Policy Check"]
    H1 --> AGENT["🤖 Coding Agent<br/>Dummy Proxy Token Only"]
    AGENT -->|"LLM Requests"| PROXY["💰 Control-Plane Proxy<br/>Injects Keys Out-of-Band<br/>Hard $USD Circuit Breaker"]
    PROXY -.->|"🛑 429 Hard Cap"| AGENT
    AGENT -->|"changes.patch"| VER["🧪 Out-of-Band Verifier<br/>Isolated Git Clone"]
    VER --> GATE["🛡️ Gate Broker<br/>Builtin · OPA · JSON-RPC"]
    GATE -.->|"❌ DENY"| H2["🪝 onGateDeny Hook<br/>PagerDuty · Slack Alert"]
    GATE -->|"✅ ALLOW"| PUB["🚀 GitHub PR<br/>Temp-Clone Push"]
    PUB --> H3["🪝 afterRun Hook<br/>Audit Webhook"]

    classDef input fill:#f1f5f9,stroke:#475569,color:#0f172a
    classDef hook fill:#fdf4ff,stroke:#a21caf,color:#4a044e
    classDef work fill:#ecfdf5,stroke:#059669,color:#064e3b
    classDef proxy fill:#eef2ff,stroke:#4f46e5,color:#1e1b4b
    classDef verify fill:#fffbeb,stroke:#d97706,color:#78350f
    classDef gate fill:#fef2f2,stroke:#dc2626,color:#7f1d1d
    classDef pub fill:#f0f9ff,stroke:#0284c7,color:#0c4a6e

    class ISS input
    class H1,H2,H3 hook
    class AGENT work
    class PROXY proxy
    class VER verify
    class GATE gate
    class PUB pub
```

---

## ⚡ Quickstart

**Prerequisites:** Node.js `>= 22.0.0` (uses built-in `node:sqlite` and `node:crypto`), `git`. Optional: `claude` / `codex` / `gemini` CLI, `gh` CLI, and Docker.

```bash
git clone https://github.com/open-factory-dev/open-factory.git
cd open-factory
npm install
npm run build
npm test
```

### 0. Build Your Own Factory Step by Step (`factory init`)
Auto-detects your coding agent (`claude`/`codex`/`gemini`), git repo, and test runner in a clean 5-step guided CLI flow to assemble `work` (plain-English `prompt:` + automatic read-only vs. repo-edit inference from `outputs:`), `approve` (CLI / GitHub comments / Slack with revise loopback), `verify`, `factory` (composable OCI sub-factories), `Gate`, and `github-pr` / `notify` end nodes:

```bash
# 5-step interactive CLI scaffolder (generates factory.yaml, .env.example, factory.lock)
npm run factory -- init ./my-factory

# Run as an always-on laptop Trigger Watcher (GitHub issues / url-watch / webhooks / cron + macOS caffeinate)
npm run factory -- watch -f ./my-factory/factory.yaml --repo ./my-app --prevent-sleep --proxy
```

### 1. Offline CVE Maintenance Demo (~100ms, zero API keys)
Demonstrates `factory.lock` verification, bounded repair loops (iteration 1 fails out-of-band holdout → count-only feedback → iteration 2 passes), Ed25519 attestations, fail-closed `Gate` enforcement, and mid-workflow `replay`. Because this demo uses `driver: local` (SLSA L0, untrusted host process), pass `--unsafe-local`:

```bash
npm run factory -- run \
  -f examples/cve-maintenance-pack/factory.yaml \
  -t examples/cve-maintenance-pack/task.json \
  --frozen-lockfile --unsafe-local

# Inspect signed Ed25519 attestations, step history, and Gate verdict
npm run factory -- runs
npm run factory -- inspect <RUN_ID>

# Mid-workflow replay (skips upstream `implement`, reuses cached sha256 artifacts)
npm run factory -- replay <RUN_ID> \
  --from build-and-scan \
  --workspace examples/cve-maintenance-pack --unsafe-local
```

### 2. Real Bugfix Loop with Claude Code (`claude` CLI)
Snapshots [`examples/real-bugfix-factory/sample-app`](./examples/real-bugfix-factory/sample-app) into an immutable `git bundle`, invokes `claude` to fix 3 bugs in `pricing.mjs`, applies the real `git diff` in an isolated Docker holdout `Verifier` (or `--unsafe-local` on host without Docker) running hidden `node --test` checks via JUnit XML (`expectedTests: 4`, count-only feedback), signs the `Ledger`, checks the `Gate`, and emits a PR + `.patch`:

```bash
FACTORY_AGENT=claude npm run factory -- run \
  -f examples/real-bugfix-factory/factory.yaml \
  -t examples/real-bugfix-factory/task.json \
  --repo examples/real-bugfix-factory/sample-app --unsafe-local
```

*(Using a `claude.ai` subscription login while a stale `ANTHROPIC_API_KEY` is in your env? Prefix with `env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN`.)*

### 3. Read-Only Plan → Human Approval → Implement (`--prompt` / `--issue`)
Runs read-only planning, parks the run at **zero compute** for you to review `plan.md`, then resumes into coding and out-of-band verification:

```bash
# Start from an inline --prompt (or --issue 42 via gh CLI)
FACTORY_AGENT=claude npm run factory -- run \
  -f examples/plan-and-implement-factory/factory.yaml \
  --prompt "Fix quantity, coupon bounds, and currency rounding in pricing.mjs" \
  --repo examples/real-bugfix-factory/sample-app --unsafe-local

# Resume after reviewing the generated plan
npm run factory -- resume <RUN_ID> --token <RESUME_TOKEN> --approve \
  --workspace examples/plan-and-implement-factory --unsafe-local
```

### 4. Hermetic Docker Container Sandbox (`--network=none`, SLSA L2)
With Docker running locally (runs non-root, `--network=none`, `--read-only`, `--cap-drop=ALL`; SLSA L2 with local signing key, L3 requires an external isolated signer/KMS):

```bash
docker build -t open-factory-docker-worker:local examples/docker-isolated-factory
npm run factory -- run \
  -f examples/docker-isolated-factory/factory.yaml \
  -t examples/docker-isolated-factory/task.json
```

---

## 🤖 Supported Coding Agents

[`@open-factory/worker-coding-agent`](./plugins/worker-coding-agent) (`open-factory-coding-agent` CLI) wraps multiple coding harnesses behind the uniform `/factory/in` → `/factory/out` contract. Select the backend with `FACTORY_AGENT` (or `task.payload.agent` / `--agent`):

| Agent (`FACTORY_AGENT`) | CLI Invoked | Access Modes | Usage & Trace Captured | Auth / Env Vars |
| :--- | :--- | :--- | :--- | :--- |
| **`claude`** *(default)* | `claude -p --output-format json` | Read-only (`Read,Glob,Grep` when `outputs: [spec\|plan\|review\|...]`) & Repo-edit (`acceptEdits` when `outputs: [changes]`) | Exact `model`, `promptHash`, `num_turns`, input/output tokens, `costUsd` | `claude.ai` login, `ANTHROPIC_API_KEY`, or Control-Plane LLM Proxy (`--proxy`). Cloud credentials (`AWS_*`, `GOOGLE_*`, `VERTEX_*`, `CLAUDE_*`) are stripped from sandboxes |
| **`codex`** | `codex exec` | Read-only & Repo-edit (`--full-auto`) | `model`, `promptHash`, changed files | `OPENAI_API_KEY` / Codex login |
| **`gemini`** | `gemini -p` | Read-only & Repo-edit | `model`, `promptHash`, changed files | `GEMINI_API_KEY` / Gemini login |
| **`command`** | `/bin/sh -c "$FACTORY_AGENT_CMD"` | Read-only & Repo-edit | Optional last-line JSON `{ model, toolCalls, costUsd }` + `promptHash` | Any custom script, local Ollama wrapper, or deterministic test harness |

- Every `work` step takes a plain-English `prompt:` (inline text or a relative file like `./prompts/spec.md`) and automatically infers **read-only** vs. **repo-edit** from `outputs:` (`outputs: [changes]` edits the repo and emits `changes.patch`; any other output like `outputs: [spec]` runs read-only and emits `<output>.md`). Override explicitly with `readOnly: true|false` if needed.
- Every AI step automatically loads all upstream CAS artifacts mounted in `/factory/in` (`spec.md`, `answers.json`, `plan.md`, `feedback.txt`) into its prompt—so `Spec → Slack Q&A (with --revise loopback) → Plan → Implement → Review` chains with zero glue scripts.

---

## 🔌 Starter Plugins

Every integration lives behind a narrow **Service Provider Interface (SPI)** defined in [`packages/spec/src/spi.ts`](./packages/spec/src/spi.ts):

| Package | SPI Contract | Driver / Binary Name | What It Does |
| :--- | :--- | :--- | :--- |
| [`@open-factory/sandbox-docker`](./plugins/sandbox-docker) | `SandboxDriver` | `docker`, `local` | Hardened non-root Docker (`--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--read-only`, non-root `--user`, RO/RW mounts) + opt-in `--unsafe-local` host dev driver (`SLSA L0`) |
| [`@open-factory/sandbox-firecracker`](./plugins/sandbox-firecracker) | `SandboxDriver` | `firecracker` | **Experimental** Linux KVM microVM driver speaking Firecracker's Unix socket API + warm snapshots (requires custom `vsockExecCommand` guest runner for `exec`) |
| [`@open-factory/worker-oci`](./plugins/worker-oci) | Worker OCI Contract | `/factory/{in,out,trace.json}` | Zero-SDK container filesystem contract & trace schema validator |
| [`@open-factory/worker-coding-agent`](./plugins/worker-coding-agent) | Worker CLI | `open-factory-coding-agent` | Multi-harness coding & read-only spec/plan/review worker (`claude`, `codex`, `gemini`, `command`) with live streaming logs, automatic read-only vs. repo-edit inference, and `trace.json` |
| [`@open-factory/worker-mcp`](./plugins/worker-mcp) | MCP Bridge CLI | `open-factory-mcp-worker` | Runs any standard Model Context Protocol (MCP) stdio server tool as a hermetic `work` step with `{{task.*}}` interpolation |
| [`@open-factory/channel-github-comment`](./plugins/channel-github-comment) | `HumanChannel` | `github-comment` | Zero-app bidirectional GitHub Issue/PR comment approval channel via `gh` CLI (inline `spec.md` preview + `/approve`, `/revise`, `/reject` replies) |
| [`@open-factory/worker-slack-approval`](./plugins/worker-slack-approval) | `HumanChannel` & `WorkerDriver` | `slack-approval` | Bidirectional Slack Block Kit approval channel with inline previews, Approve/Revise/Reject buttons, and zero-ngrok Socket Mode `listen()` |
| [`@open-factory/verifier-testcontainers`](./plugins/verifier-testcontainers) | `VerifierDriver` | `testcontainers` | Out-of-band Docker-isolated holdout grading harness (note: invokes `docker run` directly rather than Testcontainers SDK): clones `repo.bundle` separately, applies `changes.patch`, executes unseen holdout tests in a `--network=none --read-only` non-root container, enforces `expectedTests` via nonce JUnit XML, and returns count-only feedback by default |
| [`@open-factory/gate-opa-wasm`](./plugins/gate-opa-wasm) | `GateEvaluator` | `opa-wasm` | Pure sub-millisecond WebAssembly OPA evaluator (`@open-policy-agent/opa-wasm`) with `sha256` caching and fail-closed verdicts |
| [`@open-factory/publisher-github-pr`](./plugins/publisher-github-pr) | `PublisherDriver` | `github-pr` | Opens live GitHub PRs via authenticated **`gh` CLI** (or `GITHUB_TOKEN` REST API), pushing branches from an isolated temp clone so your working tree is never touched; defaults to inspectable dry-run markdown + `.patch` |
| [`@open-factory/publisher-notify`](./plugins/publisher-notify) | `PublisherDriver` | `notify` | Sends verified completion summaries (SLSA level, attestation count, artifact digests) to Slack Block Kit or any HTTP webhook; defaults to local dry-run JSON receipt |
| Built-in CLI & Core adapters | `WorkerDriver`, `GateEvaluator`, `ArtifactRouter` | `manual-approval`, `builtin`, `S3ArtifactRouter` | Zero-cost CLI pause/resume approval worker, declarative YAML rule gate evaluator, and zero-dependency AWS SigV4 S3/MinIO/R2 CAS |

---

## 🛠️ How to Add Plugins

You rarely need to touch Open Factory's core to support a new tool or language. Choose the lightest extension point that fits:

### 1. Add a Custom Worker (Zero Framework SDK — Any Language)
Any script, CLI binary on `PATH`, or OCI container image works as a `Worker` out of the box. Just read inputs from `$FACTORY_IN` (`/factory/in`) and write outputs to `$FACTORY_OUT` (`/factory/out`):

```bash
#!/usr/bin/env bash
set -euo pipefail
# Read mounted inputs (task.json, repo.bundle, upstream outputs, feedback.txt)
cat "$FACTORY_IN/task.json" > /dev/null

# Write immutable output artifacts (hashed into sha256 CAS automatically)
echo '{"status":"ok"}' > "$FACTORY_OUT/report.json"

# Optional: emit trace.json (usage/model) and vuln-summary.json (SBOM metrics for Gates)
echo '{"workerId":"my-scanner","costUsd":0}' > "$FACTORY_OUT/trace.json"
echo '{"scanner":"trivy","criticalVulns":0,"highVulns":0}' > "$FACTORY_OUT/vuln-summary.json"
```

Reference it directly in `factory.yaml` as a local path (`worker: ./my-worker.sh`), a `PATH` binary (`worker: my-worker`), or an OCI image (`worker: oci://ghcr.io/my-org/my-worker:v1`).

### 2. Add an Out-of-Band Holdout Suite (`Verifier`)
Create a `holdout/` directory **outside** the target repo containing a `holdout.json` manifest and your hidden test files:

```json
{
  "setupCommand": ["npm", "ci", "--ignore-scripts"],
  "command": ["node", "--test", ".holdout-tests/*.test.mjs"],
  "copyTo": ".holdout-tests"
}
```

Works with any test runner (`pytest`, `go test ./...`, `cargo test`, `mvn test`, Playwright). Point a `kind: verify` step at `holdoutSuite: ./holdout`.

### 3. Add a Central Security Gate (YAML Rules or OPA WASM)
Place gate files in `gates/*.yaml` (or an org policy repo). Gates attach automatically via `selector` labels:

```yaml
apiVersion: factory.oss/v1alpha1
kind: Gate
metadata:
  name: org-release-gate
spec:
  selector:
    matchLabels: { compliance: pci-dss }
    matchPublisher: github-pr
  engine: opa-wasm               # or "builtin" with declarative `rules:`
  wasmPath: ./policy.wasm        # built via: opa build -t wasm -e gate/allow policy.rego
  requiredPredicates:
    - https://slsa.dev/provenance/v1
    - https://factory.oss/eval-summary/v1
```

### 4. Add Workflow Lifecycle Hooks (`config.hooks:`)
Attach shell commands (`run:`) or HTTP `webhook:` notifications across **8 harness-agnostic Control Plane lifecycle events** (`beforeRun`, `afterRun`, `beforeStep`, `afterStep`, `onRetry`, `onAwaitingHuman`, `onGateDeny`, `onFailure`). Hooks merge **additively** across `extends:` so downstream repos cannot drop org audit hooks:

```yaml
config:
  hooks:
    beforeStep:
      - name: guard-prod-step
        matchSteps: [implement]
        run: ["./scripts/pre-step-check.sh"]
        continueOnError: false          # non-zero exit blocks the step fail-closed
    onAwaitingHuman:
      - name: notify-slack
        webhook: https://hooks.slack.com/services/...
```

### 5. Load Out-of-Process Polyglot Plugins (`config.plugins:`) or Implement a TypeScript SPI
Write a `SandboxDriver`, `WorkerDriver`, `VerifierDriver`, `GateEvaluator`, or `PublisherDriver` in **any language** (Go, Rust, Python, Node) speaking newline-delimited **JSON-RPC 2.0 over stdio** and register it directly in `factory.yaml`:

```yaml
config:
  plugins:
    - kind: publisher
      name: jira-release
      transport: stdio-jsonrpc
      command: ["./plugins/jira-publisher-bin"]
```

Or implement a TypeScript plugin directly under `plugins/<name>/` against the narrow SPI interfaces in [`packages/spec/src/spi.ts`](./packages/spec/src/spi.ts).

---

## 📦 Share, Inherit (`extends:`), & Compose (`kind: factory`) via OCI

Share any factory to GHCR, Docker Hub, ECR, or Harbor—and run it directly like a Docker image:

```bash
factory pack push -f factory.yaml --to oci://ghcr.io/my-org/packs/spec-to-pr:v1
factory run oci://ghcr.io/my-org/packs/spec-to-pr:v1 --prompt "Add OAuth" --repo ./my-app --verify-cosign
```

- **Inheritance (`extends:`):** Downstream repos inherit an org base factory—mandatory org `Gates`, `Triggers`, and `Hooks` append (cannot be deleted downstream), and `budget` keeps the stricter cap.
- **Composition (`kind: factory` + `uses:`):** Snap published factories together as steps inside a larger pipeline while sharing one `$USD` Proxy cap, CAS, and rolled-up cryptographic Ledger:

```yaml
workflow:
  steps:
    - id: spec-stage
      kind: factory
      uses: oci://ghcr.io/my-org/packs/spec-and-clarify:v1
      inputs: [task, repo]
      outputs: [spec, answers]
    - id: code-stage
      kind: factory
      uses: oci://ghcr.io/my-org/packs/verified-coder:v2
      inputs: [task, repo, spec-stage.spec, spec-stage.answers]
      outputs: [changes]
```

- **Typed SDK:** Prefer TypeScript over YAML? Use [`@open-factory/sdk`](./packages/sdk/src/index.ts) (`defineFactory`, `defineGate`, `workStep`, `verifyStep`, `approveStep`, `factoryStep`).

---

## 💻 CLI Reference

Run via `npm run factory -- <command>` (or globally after `npm link -w packages/cli`):

| Command | Description |
| :--- | :--- |
| `factory init [dir] [--preset spec-to-pr\|bugfix\|code-review] [--yes]` | Guided 5-step scaffolder generating `factory.yaml`, `factory.lock`, gates, holdouts, and `.env.example` |
| `factory add <trigger\|step\|approve\|verifier\|factory\|gate\|hook> [-f factory.yaml]` | Incrementally add supported primitives (`url-watch`, `git-watch`, `file-watch`, `github-comment`, etc.) |
| `factory watch -f <factory.yaml> [--repo <dir\|url>] [--channel <name>] [--prevent-sleep] [--proxy]` | Always-on Trigger Watcher (`github-issue`, `url-watch`, `git-watch`, `file-watch`, webhooks, cron, bidirectional `HumanChannel.listen()`, macOS `caffeinate`) |
| `factory serve -f <factory.yaml> [--repo <dir\|url>] [--port 8080] [--api-token <bearer>] [--otlp-endpoint <url>]` | Headless Team Control Plane API server (JSON REST API, real-time SSE event stream, OTLP traces, Bearer auth) |
| `factory doctor` | Check local runtimes, coding agent CLIs, Docker, `gh`, `cosign`, Slack, and S3 env vars |
| `factory validate -f <factory.yaml> [--gates <dir>]` | Resolve `extends:`, validate workflow graph, print Canonical IR summary |
| `factory lock -f <factory.yaml> [-o factory.lock]` | Pin all pack, plugin, sub-factory, sandbox, worker, and holdout refs to `sha256` digests |
| `factory run [oci://...] [-f <factory.yaml>] (-t <task.json> \| --prompt "<text>" \| --issue <num>) [--repo <dir\|url>] [--channel <name>] [--proxy] [--otlp-endpoint <url>] [--verify-cosign] [--frozen-lockfile]` | Execute a local or `oci://` factory end-to-end with SQLite persistence, auto-installed OCI plugins, live agent logs, LLM Proxy, S3 CAS, Ledger signing, Gates, Hooks, OTLP traces, and Publishing |
| `factory resume [runId] [--token <token>] [--approve \| --revise "<feedback>" \| --reject] [--answer "<text>"]` | Interactive zero-token resume picker (or scripted resume) with inline artifact preview, Q&A answers, revise loopbacks, or rejection |
| `factory replay <runId> --from <stepId> [--workspace <dir>] [--proxy]` | Clone upstream checkpoints and replay from `<stepId>` reusing cached CAS artifacts |
| `factory inspect <runId> [--export-sigstore <dir>] [--export-otlp <file.json>]` | Inspect steps, output artifact paths, verify Ed25519 Ledger attestations, preview paused approvals, and export Sigstore v0.3 DSSE bundles or OpenTelemetry OTLP traces |
| `factory runs` | List recent workflow runs and statuses |
| `factory pack build\|push\|pull ...` | Build, push, and pull complete OCI v1.1 Factory Packs (`factory.yaml`, `gates/`, `prompts/`, `holdout/`, `.env.example`, bundled `plugins/`, strictly excluding `.env`/keys) |
| `factory plugin push\|pull\|add ...` | Package, publish, pull, and attach declarative `plugin.yaml` OCI plugins (`uses: oci://...`) pinned in `factory.lock` |

---

<a id="roadmap"></a>
## 🗺️ Roadmap & Status

| Phase | Status | Highlights |
| :--- | :--- | :--- |
| **v0.1 — Day-0 Wedge** | ✅ **Complete** | Canonical IR & TS SDK, `extends:` + `factory.lock` + OCI v1.1 packs, SQLite `WorkflowEngine`, bounded loops, replay, zero-cost pause/resume, `sha256` CAS + git snapshotting, Ed25519 `Ledger`, fail-closed `GateBroker` + OPA WASM, hardened Docker & local sandboxes, multi-harness coding/planning agent (`claude`/`codex`/`gemini`/`command`), out-of-band holdout verifier (`setupCommand`), `gh` PR publisher (isolated temp-clone push), GitHub Actions CI |
| **v0.5 — Team Hardening** | ✅ **Complete** | Control Plane **LLM & Credential Proxy** (zero raw API keys in sandboxes + authoritative out-of-band token/USD metering & hard HTTP 429 kill switch), **Out-of-Process JSON-RPC 2.0 Polyglot Plugin Host** (`config.plugins:`), **Workflow Lifecycle Hooks** (`config.hooks:` across 8 events), zero-dependency **S3-Compatible Remote CAS** (AWS SigV4), **Sigstore v0.3 DSSE** attestation bundle export + **Cosign** pack verification, **Slack Approval Worker** (`slack-approval`) + human Q&A resume payloads (`--answer` / `--response`), and **Firecracker microVM** Sandbox driver + warm `snapshot()` support |
| **v0.6 – v0.8 — Channels, Observers & Complete OCI Ecosystem** | ✅ **Complete** | Channel-agnostic **`HumanChannel` SPI** + `--channel` runtime override, interactive zero-token `factory resume`, remote Git URL `--repo` snapshotting & live PR auto-wiring, live streaming agent logs, zero-LLM-cost **`url-watch` / `git-watch` / `file-watch`** triggers, complete secret-safe OCI Factory Packs, declarative **`plugin.yaml` + `uses: oci://...` installable OCI plugins** (`factory plugin push/pull/add`), bidirectional **`github-comment`** (`gh` CLI) and **Slack Socket Mode** channels, 3 official starter packs (`packs/`), and official hermetic Docker agent sandbox (`docker/agent-sandbox/Dockerfile`) |
| **v1.0 — MCP, OTLP, GitHub Action & Headless Team Server** | ✅ **Complete** | Standard **MCP stdio bridge worker** (`@open-factory/worker-mcp`), **OpenTelemetry OTLP/HTTP trace export** (`--export-otlp` & `OTEL_EXPORTER_OTLP_ENDPOINT`), headless Team Control Plane API server (**`factory serve`** with REST API, SSE live stream, and Bearer auth), and official composite **GitHub Action** ([`action/action.yml`](./action/action.yml)) |

---

## 📁 Repository Layout

```text
open-factory/
├── GLOSSARY.md                                      # Plain-English terminology reference
├── packages/
│   ├── spec/        # Canonical IR Zod schemas, in-toto/SLSA predicates, SPI contracts
│   ├── pack/        # YAML loader, extends: resolver, policy-safe merge, factory.lock, OCI v1.1 push/pull
│   ├── core/        # Control Plane: SQLite store, Local+S3 CAS, LLM Proxy, JSON-RPC Plugin Host, HookRunner, Ed25519+Sigstore DSSE Ledger, GateBroker, WorkflowEngine
│   ├── sdk/         # Typed factory.ts authoring SDK
│   └── cli/         # `factory` CLI entrypoint
├── plugins/
│   ├── sandbox-docker/            # Hardened Docker (--network=none, --cap-drop=ALL, --user) & local SandboxDriver
│   ├── sandbox-firecracker/       # Firecracker microVM SandboxDriver (Unix socket API + warm snapshots)
│   ├── worker-oci/                # /factory/{in,out,trace.json} OCI Worker contract
│   ├── worker-coding-agent/       # Multi-harness coding & planning Worker (claude, codex, gemini, command)
│   ├── worker-slack-approval/     # Async Slack Block Kit approval Worker (webhook + Bot API)
│   ├── verifier-testcontainers/   # Out-of-band holdout Verifier (git-patch test suites, setupCommand, sanitized feedback)
│   ├── gate-opa-wasm/             # Pure WebAssembly OPA GateEvaluator (@open-policy-agent/opa-wasm)
│   ├── publisher-github-pr/       # GitHub PR Publisher (gh CLI, REST API, isolated temp-clone push, dry-run diff bundle)
│   └── publisher-notify/          # Slack Block Kit & HTTP Webhook End Notification Publisher
└── examples/
    ├── cve-maintenance-pack/      # Offline Day-0 bounded repair loop demo
    ├── real-bugfix-factory/       # Real Git + Claude/Codex/Gemini + hidden node --test holdout demo
    ├── plan-and-implement-factory/# Read-only plan -> approve -> implement -> verify demo
    ├── docker-isolated-factory/   # Real Docker --network=none SLSA L3 container demo
    └── inherited-service-factory/ # 15-line child factory inheriting org pack & mandatory Gate
```

---

## 🔐 Security Model & Honest Guarantees

- **Safe-by-default isolation (CLI & Library):** `factory init` defaults to `driver: docker`, `WorkflowEngine` defaults to `requireIsolatedRuntime: true`, and `TestcontainersVerifierDriver` defaults to `requireDocker: true`. Running `driver: local` or host-mode verification requires explicitly opting in (`--unsafe-local` / `allowUnsafeLocal: true`) and produces **SLSA L0 (untrusted)** provenance.
- **Verified runtime isolation & honest SLSA levels:** SLSA Build Levels are granted **only** to Control-Plane-trusted runtimes (`DockerSandboxDriver` / `FirecrackerSandboxDriver`) with runtime isolation proof—never from YAML config or self-declared third-party plugin capability strings: unverified/local = **L0**, isolated + allowlist = **L1**, isolated + `egress: deny-all` = **L2**, **SLSA L3** requires an external isolated signer/KMS (`isolatedSigner: true`). Sigstore v0.3 DSSE export uses a local Ed25519 key (no Rekor transparency log yet).
- **Black-box holdout scenario grading:** `mode: "blackbox-scenarios"` runs each hidden scenario in a fresh `--network=none --read-only --cap-drop=ALL --user 10001:10001` Docker container with **zero writable host mounts** and **zero holdout files in the container**. The Control-Plane Grader never imports candidate code—defeating both `node:assert` monkey-patching and `/proc` JUnit forging—and defaults to `feedbackMode: "count"` so hidden assertion values never leak back to the agent.
- **Usable `--network=none` LLM Proxy (UDS bridge):** When `--proxy` is enabled with Docker `egress: deny-all`, the Control-Plane `LlmCredentialProxy` mounts a Unix Domain Socket (`/run/open-factory/proxy.sock`) into the `--network=none` container, keeping raw API keys on the host and direct internet access disabled while coding agents reach LLMs through the metered loopback-to-UDS bridge.
- **Org-controlled Gates & Control-Plane Truth:** Pass `--org-gates <dir|oci://...>` (with optional `--verify-cosign`) and `--require-gates` to enforce org policy gates bound by `matchRepo` / `matchPublisher` completely outside the untrusted repo. When policy gates are loaded, matching 0 gates is **DENIED** fail-closed. Worker-produced `vuln-summary.json` is signed as untrusted `worker-claim/v1`. Unverified PRs are titled `(Unverified)`.
- **Hardened Approvals & API:** `factory serve --api-token` enforces constant-time Bearer auth on every route except `GET /health` and never returns `resumeToken` in API responses. Resume tokens are 128-bit random values compared in constant time. `github-comment` never embeds `resumeToken` in public comments and requires explicit `allowedActors` or `OWNER`/`MEMBER`/`COLLABORATOR` role.
- **Red-Team Regression Suite:** [`packages/cli/src/redteam.test.ts`](./packages/cli/src/redteam.test.ts) runs automated adversarial tests covering findings #1–#12 and N1–N6 (assert monkey-patch, `/proc` JUnit forge, fuzz payloads, UDS proxy bridge, external `--org-gates`, safe library defaults, spoofed plugin capability rejection, feedback leak, SLSA L3 spoof, gate relabel dodge, token read, unauthorized commenter, secret env leak, worker claim spoofing, `egressAllowlist` rejection) on every `npm test`.

---

## 🤝 Contributing & License

1. Fork the repo and create a feature branch.
2. Run `npm run build && npm test` before opening a PR (includes the full red-team security regression suite).
3. Keep the Control Plane (`packages/core`) strictly vendor- and agent-agnostic—all tool integrations belong in `plugins/` behind SPI contracts.

Released under the [MIT License](./LICENSE).
