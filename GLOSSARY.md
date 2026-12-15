# Glossary — OSS Software Factory Framework

Plain-English definitions for all primitives, architectural concepts, security standards, and shorthand used in [Open Factory](./README.md).

---

## 1. Core Primitives (v0.1)

| Term | Definition |
| :--- | :--- |
| **Task** | The validated work order that starts a run (e.g., *"upgrade library X to v2.1"* or a feature spec). |
| **Workflow** | The graph of steps executed to fulfill a `Task`, supporting branches and bounded retry loops. Uses three explicit step kinds: `work`, `verify`, and `approve`. |
| **Sandbox** | An isolated, locked execution environment (Docker container or Firecracker microVM) with strict resource limits and deny-by-default network egress. |
| **Worker** | The active unit that does work inside a step—an AI coding agent, a deterministic build/scan tool, or a human reviewer. Runs either *inside* a `Sandbox` (OCI container contract) or *externally* over RPC (async human approvals). |
| **Artifact** | An immutable file or bundle (git patch, container image, SBOM, report) produced by a step and uniquely identified by its `sha256` hash. |
| **Verifier** | An out-of-band test world (e.g., Testcontainers, ephemeral K8s cluster, or digital twin) that grades an `Artifact` against hidden tests the `Worker` cannot see or modify. |
| **Ledger** | An append-only store of cryptographically signed receipts proving *what* was built, *who/which model* built it, *what inputs* were used, and *how it scored*. |
| **Gate** | A pure, deterministic policy check (OPA/CEL) that inspects the signed `Ledger` and decides `ALLOW`, `DENY`, or `ESCALATE_HUMAN` before anything ships. Owned by security/platform teams independently of app repos. |
| **Publisher** | The delivery adapter that ships an approved `Artifact` to the outside world—e.g., opening a GitHub PR (v0.1) or driving an ArgoCD canary rollout (v1.0). |

---

## 2. Fleet-Scale Primitives (v1.0)

| Term | Definition |
| :--- | :--- |
| **Blueprint** | A versioned, reusable service/repo template ("golden path") tracked as a live dependency so updates can be fanned out across every service generated from it. |
| **Trigger** | An event adapter that converts external signals (GitHub webhooks, Jira tickets, CVE advisories, Datadog alerts) into validated `Tasks`. |
| **Catalog** | A live fleet inventory mapping every deployed service/asset back to its owner, active `Publisher`, deployed `Artifact` digest, and parent `Blueprint` digest. |

---

## 3. Architecture & Packaging

| Term | Definition |
| :--- | :--- |
| **Control Plane** | The thin OSS core engine built in this repository. It orchestrates `Workflows`, stores state, enforces budgets, and holds signing keys. Untrusted code never executes inside it. |
| **SPI (Service Provider Interface)** | A narrow, language-agnostic plugin contract (gRPC/JSON-RPC over stdio, OCI container contract, or WASM) that decouples the Control Plane from underlying tools so implementations can be swapped freely. |
| **Wrapped Ecosystem** | Existing third-party tools (Docker, Claude Code, Testcontainers, OPA, GitHub, ArgoCD, etc.) plugged in behind SPIs. Treated as untrusted and swappable. |
| **Canonical IR (Intermediate Representation)** | The single normalized internal JSON/Protobuf schema that both `factory.yaml` and the typed `factory.ts` SDK compile into before reaching the Control Plane. |
| **OCI Factory Pack** | A versioned, shareable bundle of factory configuration (`Workflow`, `Blueprint`, `Gates`) distributed through standard container registries (GHCR, ECR, Harbor, Artifactory) as an **OCI v1.1** artifact. |
| **`factory.lock`** | A digest lockfile committed to Git that pins every Pack, `Blueprint`, `Sandbox`, and `Worker` reference to an exact immutable `sha256` digest to prevent silent drift. |
| **Label & Repo Selector** | Matching rules (`matchRepo`, `matchLabels`, `matchPublisher`) that let security teams attach org-wide `Gates` (via `--org-gates`) without trusting repo-editable manifests. |
| **Budget Guard** | The Control Plane circuit breaker enforcing limits on wall-clock duration (`maxDuration`), retry iterations (`maxIterations`), and spend (`maxCostUsd`). |
| **LLM & Credential Proxy** *(v0.5)* | A Control Plane proxy at the `Sandbox` network boundary that injects API keys out-of-band (zero raw secrets inside `Sandboxes`) and meters real LLM token/dollar spend independently of untrusted `Workers`. |

---

## 4. Execution & Verification

| Term | Definition |
| :--- | :--- |
| **CAS (Content-Addressed Storage)** | Storage where blobs are stored and retrieved strictly by their cryptographic `sha256` hash, guaranteeing immutability once committed. |
| **Pass-by-Reference (`ArtifactRef`)** | Passing lightweight pointers (`{ digest, media_type, cas_uri }`) across plugin boundaries instead of streaming raw file contents over RPC. |
| **Hermetic** | Self-contained and reproducible—every input, image, and dependency is pinned to an exact digest with no ambient state or surprise network fetches. |
| **Deny-by-Default Egress** | Blocking all outbound network traffic from a `Sandbox` unless explicitly allowlisted, preventing data exfiltration or unauthorized API calls. |
| **Idempotent Teardown** | Guaranteeing that calling `Destroy` or `Teardown` on a `Sandbox` or `Verifier` multiple times succeeds cleanly with zero leaked containers, VMs, or cloud resources. |
| **Out-of-Band Verification & Holdout Suite** | Running grading tests physically outside the coding `Sandbox` against unseen test suites so an AI agent cannot inspect, copy, or weaken assertions to pass. |
| **Sanitized Feedback** | A redacted failure summary returned by a `Verifier` to a coding `Worker` on retry—detailed enough to diagnose the failure without leaking hidden holdout test code. |
| **Bounded Repair Cycle** | An automated `work → verify → fail → retry` loop capped by strict `maxIterations` and budget limits so agents cannot loop indefinitely. |
| **Zero-Cost Pause (`AWAITING_HUMAN` + `resume_token`)** | Tearing down all running compute while waiting for human input, persisting a `resume_token` in SQLite/Postgres so execution resumes cleanly when approved. |
| **Mid-Workflow Replay** | Re-running a `Workflow` starting from step `N` (`factory replay RUN_ID --from <step>`) using cached immutable `Artifacts` from steps `1..N-1` without re-executing upstream work. |
| **Digital Twin** | A realistic simulated or sandboxed replica of downstream APIs/services used inside a `Verifier` to test behavior safely without touching production. |

---

## 5. Security, Provenance & Policy

| Term | Definition |
| :--- | :--- |
| **Attestation** | A cryptographically signed statement asserting a verifiable fact about an `Artifact` (e.g., how it was built, by whom/which model, and what tests it passed). |
| **in-toto Statement & Predicate** | Industry-standard JSON envelope (`in-toto`) for attestations: the *subject* identifies the `Artifact` digest, and the *predicate* holds the structured metadata (e.g., SLSA build provenance or `agent-trace/v1`). |
| **Summary Predicate** | Compact, schema-validated metrics (e.g., `criticalVulns: 0`, `passRate: 1.0`) stamped into the signed `Ledger` so `Gates` can evaluate policies strictly from signed metadata without reading arbitrary CAS blobs. |
| **SLSA (Supply-chain Levels for Software Artifacts)** | A security standard (Build Track Levels 0–3) for tamper-resistant provenance. Open Factory produces L0 on local host runs, L1 on isolated containers with open egress, and L2 on isolated `--network=none` containers with a local Control-Plane signing key; Build L3 requires an external isolated signer/KMS off the build host. |
| **SBOM (Software Bill of Materials)** | A machine-readable dependency inventory (**SPDX** or **CycloneDX**) listing every component inside an `Artifact`, used for vulnerability scanning and compliance. |
| **Sigstore (`Cosign`, `Fulcio`, `Rekor`)** | Open-source signing stack: **Cosign** signs/verifies OCI artifacts and attestations; **Fulcio** issues short-lived keyless OIDC certificates; **Rekor** is an immutable public transparency log. |
| **OPA / Rego / OPA WASM / CEL** | Policy engines for `Gates`. **OPA** evaluates rules written in **Rego** (compiled to **WASM** for fast, sandboxed in-process execution in TypeScript); **CEL** is Google's lightweight expression language alternative. |
| **Fail-Closed & Completeness Checklist** | Verification policy where any missing signature, absent required predicate, broken digest chain, or unrecognized external parameter automatically causes a `Gate` to deny promotion. |

---

## 6. Transport & Lifecycle Shorthand

| Term | Definition |
| :--- | :--- |
| **PR Cliff** | The gap where AI coding tools stop at opening a pull request, leaving independent verification, compliance proof, progressive rollout, and fleet maintenance unsolved. |
| **Day-0 / Day-1 / Day-2** | **Day-0:** Installing and running locally with zero cluster setup. **Day-1:** Creating or shipping a new feature/service. **Day-2:** Ongoing fleet operations (CVE fixes, blueprint upgrades, incident remediation). |
| **gRPC / JSON-RPC over stdio** | Standard RPC protocols for communicating with local or remote plugin processes over pipes or Unix sockets. |
| **WASM / WIT** | WebAssembly (**WASM**) and WebAssembly Interface Types (**WIT**)—runs memory-safe, zero-network plugin logic (like `Gates`) inside the Control Plane at sub-millisecond latency. |
| **CloudEvents** | A CNCF standard JSON format for normalizing webhooks and alerts from disparate event sources (GitHub, Jira, Datadog) into one consistent envelope. |
| **OCI Referrers** | An OCI v1.1 registry capability for attaching signatures, SBOMs, and attestations directly to an artifact digest without mutating the artifact itself. |
