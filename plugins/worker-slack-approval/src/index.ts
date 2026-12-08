import { randomUUID } from "node:crypto";
import {
  SPI_VERSION,
  type ArtifactRef,
  type PluginHandshake,
  type WorkerDriver,
  type WorkerExecuteRequest,
  type WorkerResult,
} from "@open-factory/spec";

export interface SlackApprovalOptions {
  webhookUrl?: string;
  botToken?: string;
  channel?: string;
  fetchImpl?: typeof fetch;
}

export interface SlackApprovalBlockPayload {
  channel?: string;
  text: string;
  blocks: Array<Record<string, unknown>>;
}

export function buildSlackApprovalBlocks(params: {
  runId: string;
  stepId: string;
  resumeToken: string;
  prompt?: string;
  inputs: Record<string, ArtifactRef>;
  channel?: string;
}): SlackApprovalBlockPayload {
  const artifactLines = Object.entries(params.inputs).map(
    ([name, ref]) => `• \`${name}\` (${ref.sizeBytes}B, \`${ref.digest.slice(0, 19)}...\`)`,
  );

  const promptText =
    params.prompt ?? `Human review requested for workflow run \`${params.runId}\` at step \`${params.stepId}\`.`;

  const approveCmd = `factory resume ${params.runId} --token ${params.resumeToken} --approve`;
  const answerCmd = `factory resume ${params.runId} --token ${params.resumeToken} --approve --answer "<your response>"`;
  const rejectCmd = `factory resume ${params.runId} --token ${params.resumeToken} --reject`;

  const blocks: Array<Record<string, unknown>> = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: `Open Factory Approval Required: ${params.stepId}`,
        emoji: true,
      },
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Run ID:*\n\`${params.runId}\`` },
        { type: "mrkdwn", text: `*Step:*\n\`${params.stepId}\`` },
      ],
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Prompt:*\n${promptText}`,
      },
    },
  ];

  if (artifactLines.length > 0) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Input Artifacts (CAS):*\n${artifactLines.join("\n")}`,
      },
    });
  }

  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: [
        "*Resume Workflow:*",
        `• Approve: \`${approveCmd}\``,
        `• Approve with answer: \`${answerCmd}\``,
        `• Reject: \`${rejectCmd}\``,
      ].join("\n"),
    },
  });

  return {
    ...(params.channel ? { channel: params.channel } : {}),
    text: `Open Factory approval required for ${params.runId} (${params.stepId})`,
    blocks,
  };
}

/**
 * Async Slack Human-in-the-Loop Approval Worker Plugin (v0.5).
 * Posts a rich Slack Block Kit card via Incoming Webhook or Bot Token (`chat.postMessage`)
 * and pauses the workflow at zero compute (`AWAITING_HUMAN`) with a single-use resume token.
 */
export class SlackApprovalWorkerDriver implements WorkerDriver {
  readonly handshake: PluginHandshake = {
    spiVersion: SPI_VERSION,
    name: "slack-approval",
    capabilities: ["worker.async-human", "worker.slack"],
  };

  private readonly webhookUrl?: string;
  private readonly botToken?: string;
  private readonly channel?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: SlackApprovalOptions = {}) {
    this.webhookUrl = opts.webhookUrl ?? process.env.SLACK_WEBHOOK_URL;
    this.botToken = opts.botToken ?? process.env.SLACK_BOT_TOKEN;
    this.channel = opts.channel ?? process.env.SLACK_CHANNEL;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  async execute(req: WorkerExecuteRequest): Promise<WorkerResult> {
    const start = Date.now();
    const resumeToken = `slack_${randomUUID().slice(0, 12)}`;
    const payload = buildSlackApprovalBlocks({
      runId: req.runId,
      stepId: req.stepId,
      resumeToken,
      prompt: req.prompt,
      inputs: req.inputs,
      channel: this.channel,
    });

    let deliveryMode: "webhook" | "bot-api" | "dry-run" = "dry-run";
    let messageTs: string | undefined;

    if (this.webhookUrl) {
      const resp = await this.fetchImpl(this.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: req.signal,
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        throw new Error(`Slack webhook failed (${resp.status}): ${errText.slice(0, 300)}`);
      }
      deliveryMode = "webhook";
    } else if (this.botToken && this.channel) {
      const resp = await this.fetchImpl("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${this.botToken}`,
        },
        body: JSON.stringify(payload),
        signal: req.signal,
      });
      const json = (await resp.json()) as { ok?: boolean; error?: string; ts?: string };
      if (!resp.ok || !json.ok) {
        throw new Error(`Slack chat.postMessage failed: ${json.error ?? resp.statusText}`);
      }
      deliveryMode = "bot-api";
      messageTs = json.ts;
    }

    return {
      outcome: "AWAITING_HUMAN",
      resumeToken,
      outputs: [],
      trace: {
        workerId: req.workerRef,
        exitCode: 0,
        stdoutTail: `Slack approval dispatched (${deliveryMode}) for run ${req.runId}`,
      },
      usage: {
        durationMs: Date.now() - start,
        costUsd: 0,
        metering: "worker-reported",
      },
      summary: {
        deliveryMode,
        channel: this.channel,
        messageTs,
        resumeToken,
      },
    };
  }
}
