import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  SPI_VERSION,
  type HumanApprovalPrompt,
  type HumanApprovalResponse,
  type HumanChannel,
  type HumanDecision,
  type PluginHandshake,
} from "@open-factory/spec";

const execFileAsync = promisify(execFile);

export interface GithubCommentChannelOptions {
  /** Target GitHub `owner/repo` slug (defaults to `GITHUB_REPO` env). */
  repo?: string;
  /** Target GitHub issue or PR number (defaults to `GITHUB_ISSUE_NUMBER` env). */
  issueNumber?: number;
  /** Poll interval in milliseconds for `listen()` (default 15s). */
  pollIntervalMs?: number;
  /** Optional allowlist of GitHub usernames permitted to approve/revise/reject. */
  allowedActors?: string[];
  /** Injectable command runner for tests. */
  execGh?: (args: string[]) => Promise<string>;
}

export interface ParsedSlashReply {
  decision: HumanDecision;
  text?: string;
  runId?: string;
  token?: string;
}

export interface GithubIssueCommentRecord {
  id: string | number;
  body: string;
  author?: { login?: string } | string;
  authorAssociation?: string;
  createdAt?: string;
}

export const TRUSTED_GITHUB_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export const MARKER_PREFIX = "<!-- open-factory:";

/**
 * Renders a clean Markdown review comment for GitHub Issues / PRs with inline
 * artifact previews and slash-command reply instructions.
 * Security: NEVER embeds `resumeToken` in the public GitHub comment body.
 */
export function renderGithubApprovalComment(req: HumanApprovalPrompt): string {
  const marker = `${MARKER_PREFIX}run=${req.runId}:step=${req.stepId} -->`;
  const lines: string[] = [
    marker,
    `### Open Factory Approval Required · \`${req.stepId}\``,
    "",
    `> **Run:** \`${req.runId}\` · **Step:** \`${req.stepId}\``,
  ];

  if (req.prompt) {
    lines.push("", `**Prompt:** ${req.prompt}`);
  }

  for (const art of req.artifacts) {
    lines.push("", `<details open>`, `<summary><strong>Review ${art.name}</strong> (<code>${art.digest.slice(0, 19)}…</code>)</summary>`, "");
    if (art.preview) {
      const clipped = art.preview.length > 3000 ? `${art.preview.slice(0, 3000)}\n…` : art.preview;
      lines.push("```markdown", clipped.trimEnd(), "```");
    } else {
      lines.push(`_(binary or external artifact: \`${art.name}\`)_`);
    }
    lines.push("", `</details>`);
  }

  lines.push(
    "",
    "#### Reply to this thread with one of:",
    `- \`/approve\` or \`/approve <your answers>\` — continue workflow`,
    ...(req.canRevise
      ? [`- \`/revise <feedback>\` — loop back to \`${req.loopTo ?? "previous step"}\` with feedback`]
      : []),
    `- \`/reject\` — stop this run`,
  );

  return lines.join("\n");
}

/**
 * Parses a human reply comment containing `/approve`, `/revise`, or `/reject`.
 * Ignores Open Factory's own prompt comments (containing `MARKER_PREFIX`).
 */
export function parseGithubApprovalReply(commentBody: string): ParsedSlashReply | undefined {
  if (!commentBody || commentBody.includes(MARKER_PREFIX)) return undefined;
  const trimmed = commentBody.trim();
  const match = /^\/(approve|revise|reject)(?:\s+([\s\S]+))?$/im.exec(trimmed);
  if (!match) return undefined;

  const decision = match[1]!.toLowerCase() as HumanDecision;
  const text = match[2]?.trim() || undefined;
  return { decision, text };
}

/**
 * Extracts `{ runId, stepId }` from an Open Factory prompt comment marker.
 * Public comments intentionally never contain `resumeToken`.
 */
export function extractApprovalMarker(
  commentBody: string,
): { runId: string; stepId: string } | undefined {
  const modern = /<!-- open-factory:run=([^:\s]+):step=([^:\s]+) -->/.exec(commentBody);
  if (modern) {
    return { runId: modern[1]!, stepId: modern[2]! };
  }
  const legacy = /<!-- open-factory:run=([^:\s]+):token=[^:\s]+:step=([^:\s]+) -->/.exec(commentBody);
  if (legacy) {
    return { runId: legacy[1]!, stepId: legacy[2]! };
  }
  return undefined;
}

/**
 * Reference v0.8 Bidirectional GitHub Issue/PR Comment `HumanChannel` plugin.
 * Uses the authenticated `gh` CLI (zero extra OAuth apps or servers required).
 */
export class GithubCommentHumanChannel implements HumanChannel {
  readonly handshake: PluginHandshake = {
    spiVersion: SPI_VERSION,
    name: "github-comment",
    capabilities: ["channel.present", "channel.listen", "channel.github"],
  };

  private readonly repo?: string;
  private readonly issueNumber?: number;
  private readonly pollIntervalMs: number;
  private readonly allowedActors?: Set<string>;
  private readonly execGh: (args: string[]) => Promise<string>;
  private readonly tracked = new Map<string, { repo: string; issueNumber: number; runId: string; resumeToken: string }>();
  private readonly processedCommentIds = new Set<string>();

  constructor(opts: GithubCommentChannelOptions = {}) {
    this.repo = opts.repo ?? process.env.GITHUB_REPO;
    this.issueNumber =
      opts.issueNumber ??
      (process.env.GITHUB_ISSUE_NUMBER ? Number.parseInt(process.env.GITHUB_ISSUE_NUMBER, 10) : undefined);
    this.pollIntervalMs = opts.pollIntervalMs ?? 15_000;
    const envAllowed = process.env.GITHUB_ALLOWED_ACTORS
      ?.split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const actors = opts.allowedActors
      ? opts.allowedActors.map((a) => a.toLowerCase())
      : envAllowed && envAllowed.length > 0
        ? envAllowed
        : undefined;
    this.allowedActors = actors ? new Set(actors) : undefined;
    this.execGh =
      opts.execGh ??
      (async (args: string[]) => {
        const { stdout } = await execFileAsync("gh", args, { timeout: 15_000 });
        return stdout;
      });
  }

  trackPending(target: { repo: string; issueNumber: number; runId: string; resumeToken: string }): void {
    this.tracked.set(target.resumeToken, target);
  }

  async present(req: HumanApprovalPrompt): Promise<{ externalId?: string } | void> {
    const body = renderGithubApprovalComment(req);
    if (!this.repo || !this.issueNumber) {
      return { externalId: `dry-run:github-comment:${req.runId}:${req.stepId}` };
    }

    const stdout = await this.execGh([
      "issue",
      "comment",
      String(this.issueNumber),
      "--repo",
      this.repo,
      "--body",
      body,
    ]);
    this.trackPending({
      repo: this.repo,
      issueNumber: this.issueNumber,
      runId: req.runId,
      resumeToken: req.resumeToken,
    });
    return { externalId: stdout.trim() || `${this.repo}#${this.issueNumber}` };
  }

  /**
   * Polls comments on tracked GitHub issues/PRs for `/approve`, `/revise`, or `/reject`
   * replies occurring after the latest Open Factory approval marker.
   */
  async pollOnce(
    onResponse: (resp: HumanApprovalResponse) => Promise<void> | void,
  ): Promise<number> {
    let handled = 0;
    const targets = Array.from(this.tracked.values());

    for (const target of targets) {
      const raw = await this.execGh([
        "issue",
        "view",
        String(target.issueNumber),
        "--repo",
        target.repo,
        "--json",
        "comments",
      ]);
      const parsed = JSON.parse(raw) as { comments?: GithubIssueCommentRecord[] };
      const comments = parsed.comments ?? [];

      let latestMarker: { runId: string; stepId: string } | undefined;
      for (const c of comments) {
        const marker = extractApprovalMarker(c.body);
        if (marker) {
          latestMarker = marker;
          continue;
        }
        if (!latestMarker) continue;
        if (latestMarker.runId !== target.runId) continue;

        const cid = String(c.id);
        if (this.processedCommentIds.has(cid)) continue;

        const actor = typeof c.author === "string" ? c.author : c.author?.login;
        // Fail-closed authorization: require explicit allowedActors OR trusted repo role (OWNER/MEMBER/COLLABORATOR)
        if (this.allowedActors) {
          if (!actor || !this.allowedActors.has(actor.toLowerCase())) {
            continue;
          }
        } else {
          const assoc = c.authorAssociation?.toUpperCase() ?? "";
          if (!TRUSTED_GITHUB_ASSOCIATIONS.has(assoc)) {
            continue;
          }
        }

        const reply = parseGithubApprovalReply(c.body);
        if (!reply) continue;

        this.processedCommentIds.add(cid);
        this.tracked.delete(target.resumeToken);
        await onResponse({
          runId: target.runId,
          resumeToken: target.resumeToken,
          decision: reply.decision,
          text: reply.text,
          actor,
        });
        handled += 1;
      }
    }
    return handled;
  }

  async listen(
    onResponse: (resp: HumanApprovalResponse) => Promise<void> | void,
  ): Promise<() => Promise<void>> {
    const timer = setInterval(() => {
      void this.pollOnce(onResponse).catch(() => undefined);
    }, this.pollIntervalMs);
    return async () => {
      clearInterval(timer);
    };
  }
}
