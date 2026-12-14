import { randomBytes } from "node:crypto";
import {
  SPI_VERSION,
  type ArtifactRef,
  type HumanApprovalPrompt,
  type HumanApprovalResponse,
  type HumanArtifactPreview,
  type HumanChannel,
  type HumanDecision,
  type PluginHandshake,
  type WorkerDriver,
  type WorkerExecuteRequest,
  type WorkerResult,
} from "@open-factory/spec";

export interface SlackApprovalOptions {
  webhookUrl?: string;
  botToken?: string;
  appToken?: string;
  channel?: string;
  fetchImpl?: typeof fetch;
  webSocketCtor?: typeof WebSocket;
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
  inputs?: Record<string, ArtifactRef>;
  artifacts?: HumanArtifactPreview[];
  canRevise?: boolean;
  loopTo?: string;
  channel?: string;
}): SlackApprovalBlockPayload {
  const artifactLines = Object.entries(params.inputs ?? {}).map(
    ([name, ref]) => `• \`${name}\` (${ref.sizeBytes}B, \`${ref.digest.slice(0, 19)}...\`)`,
  );

  const promptText =
    params.prompt ??
    `Human review requested for workflow run \`${params.runId}\` at step \`${params.stepId}\`.`;

  const approveCmd = `factory resume ${params.runId} --token ${params.resumeToken} --approve`;
  const answerCmd = `factory resume ${params.runId} --token ${params.resumeToken} --approve --answer "<your response>"`;
  const reviseCmd = `factory resume ${params.runId} --token ${params.resumeToken} --revise "<feedback>"`;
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

  // Inline readable artifact previews (v0.8) so reviewers can read spec.md / plan.md right in Slack
  if (params.artifacts && params.artifacts.length > 0) {
    for (const art of params.artifacts) {
      const preview = art.preview
        ? art.preview.length > 2200
          ? `${art.preview.slice(0, 2200)}\n…`
          : art.preview
        : undefined;
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: preview
            ? `*Review \`${art.name}\`* (\`${art.digest.slice(0, 19)}…\`):\n\`\`\`\n${preview.trimEnd()}\n\`\`\``
            : `*Artifact:* \`${art.name}\` (\`${art.digest.slice(0, 19)}…\`)`,
        },
      });
    }
  } else if (artifactLines.length > 0) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Input Artifacts (CAS):*\n${artifactLines.join("\n")}`,
      },
    });
  }

  // Interactive Slack Block Kit buttons (handled via Socket Mode when SLACK_APP_TOKEN is set)
  const actionValue = JSON.stringify({ runId: params.runId, resumeToken: params.resumeToken });
  const actionElements: Array<Record<string, unknown>> = [
    {
      type: "button",
      action_id: "of_approve",
      text: { type: "plain_text", text: "Approve" },
      style: "primary",
      value: actionValue,
    },
    ...(params.canRevise
      ? [
          {
            type: "button",
            action_id: "of_revise",
            text: { type: "plain_text", text: `Revise (${params.loopTo ?? "retry"})` },
            value: actionValue,
          },
        ]
      : []),
    {
      type: "button",
      action_id: "of_reject",
      text: { type: "plain_text", text: "Reject" },
      style: "danger",
      value: actionValue,
    },
  ];
  blocks.push({
    type: "actions",
    block_id: `of_actions_${params.runId}`,
    elements: actionElements,
  });

  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: [
        "*Or reply in thread (`/approve`, `/revise <feedback>`, `/reject`) or via CLI:*",
        `• Approve: \`${approveCmd}\``,
        `• Answer: \`${answerCmd}\``,
        ...(params.canRevise ? [`• Revise: \`${reviseCmd}\``] : []),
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

export interface SlackTrackedThread {
  runId: string;
  resumeToken: string;
  stepId: string;
}

/**
 * Parses an incoming Slack Socket Mode envelope (either an interactive button click
 * or a thread reply message) into a normalized `HumanApprovalResponse`.
 */
export function parseSlackSocketEnvelope(
  envelope: Record<string, unknown>,
  trackedThreads: Map<string, SlackTrackedThread>,
): HumanApprovalResponse | undefined {
  const type = envelope.type;
  const payload = envelope.payload as Record<string, unknown> | undefined;
  if (!payload) return undefined;

  // 1. Interactive Block Kit button click
  if (type === "interactive" && payload.type === "block_actions") {
    const actions = payload.actions as Array<Record<string, unknown>> | undefined;
    const first = actions?.[0];
    if (!first || typeof first.action_id !== "string" || typeof first.value !== "string") {
      return undefined;
    }
    const decisionMap: Record<string, HumanDecision> = {
      of_approve: "approve",
      of_revise: "revise",
      of_reject: "reject",
    };
    const decision = decisionMap[first.action_id];
    if (!decision) return undefined;

    try {
      const meta = JSON.parse(first.value) as { runId?: string; resumeToken?: string };
      if (!meta.runId || !meta.resumeToken) return undefined;
      const user = payload.user as { username?: string; name?: string; id?: string } | undefined;
      return {
        runId: meta.runId,
        resumeToken: meta.resumeToken,
        decision,
        actor: user?.username ?? user?.name ?? user?.id,
      };
    } catch {
      return undefined;
    }
  }

  // 2. Thread reply inside Slack (`events_api` message event)
  if (type === "events_api") {
    const event = payload.event as Record<string, unknown> | undefined;
    if (!event || event.type !== "message" || event.bot_id || event.subtype) return undefined;
    const threadTs = typeof event.thread_ts === "string" ? event.thread_ts : undefined;
    if (!threadTs) return undefined;
    const tracked = trackedThreads.get(threadTs);
    if (!tracked) return undefined;

    const rawText = typeof event.text === "string" ? event.text.trim() : "";
    if (!rawText) return undefined;
    const actor = typeof event.user === "string" ? event.user : undefined;

    const slash = /^\/(approve|revise|reject)(?:\s+([\s\S]+))?$/i.exec(rawText);
    if (slash) {
      return {
        runId: tracked.runId,
        resumeToken: tracked.resumeToken,
        decision: slash[1]!.toLowerCase() as HumanDecision,
        text: slash[2]?.trim() || undefined,
        actor,
      };
    }

    // Plain thread reply defaults to approve + answer text (matching Slack Q&A workflow)
    return {
      runId: tracked.runId,
      resumeToken: tracked.resumeToken,
      decision: "approve",
      text: rawText,
      actor,
    };
  }

  return undefined;
}

/**
 * Bidirectional Slack `HumanChannel` plugin (v0.8):
 * - Outbound `present()`: posts Block Kit card with inline `spec.md`/`plan.md` previews + Approve/Revise/Reject buttons
 *   via Incoming Webhook or Bot API (`chat.postMessage`).
 * - Inbound `listen()`: connects via zero-ngrok Slack Socket Mode (`SLACK_APP_TOKEN` + `SLACK_BOT_TOKEN`) using
 *   Node 22's built-in `WebSocket` and normalizes button clicks and thread replies into `HumanApprovalResponse`.
 */
export class SlackHumanChannel implements HumanChannel {
  readonly handshake: PluginHandshake = {
    spiVersion: SPI_VERSION,
    name: "slack-approval",
    capabilities: ["channel.present", "channel.listen", "channel.slack", "channel.socket-mode"],
  };

  private readonly webhookUrl?: string;
  private readonly botToken?: string;
  private readonly appToken?: string;
  private readonly channel?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketCtor: typeof WebSocket;
  private readonly trackedThreads = new Map<string, SlackTrackedThread>();

  constructor(opts: SlackApprovalOptions = {}) {
    this.webhookUrl = opts.webhookUrl ?? process.env.SLACK_WEBHOOK_URL;
    this.botToken = opts.botToken ?? process.env.SLACK_BOT_TOKEN;
    this.appToken = opts.appToken ?? process.env.SLACK_APP_TOKEN;
    this.channel = opts.channel ?? process.env.SLACK_CHANNEL;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.webSocketCtor = opts.webSocketCtor ?? globalThis.WebSocket;
  }

  trackThread(threadTs: string, info: SlackTrackedThread): void {
    this.trackedThreads.set(threadTs, info);
  }

  async present(req: HumanApprovalPrompt, signal?: AbortSignal): Promise<{ externalId?: string } | void> {
    const payload = buildSlackApprovalBlocks({
      runId: req.runId,
      stepId: req.stepId,
      resumeToken: req.resumeToken,
      prompt: req.prompt,
      artifacts: req.artifacts,
      canRevise: req.canRevise,
      loopTo: req.loopTo,
      channel: this.channel,
    });

    if (this.botToken && this.channel) {
      const resp = await this.fetchImpl("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${this.botToken}`,
        },
        body: JSON.stringify(payload),
        signal,
      });
      const json = (await resp.json()) as { ok?: boolean; error?: string; ts?: string };
      if (!resp.ok || !json.ok) {
        throw new Error(`Slack chat.postMessage failed: ${json.error ?? resp.statusText}`);
      }
      if (json.ts) {
        this.trackThread(json.ts, {
          runId: req.runId,
          resumeToken: req.resumeToken,
          stepId: req.stepId,
        });
      }
      return { externalId: json.ts };
    }

    if (this.webhookUrl) {
      const resp = await this.fetchImpl(this.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        throw new Error(`Slack webhook failed (${resp.status}): ${errText.slice(0, 300)}`);
      }
      return { externalId: `webhook:${req.runId}:${req.stepId}` };
    }

    return { externalId: `dry-run:${req.runId}:${req.stepId}` };
  }

  async listen(
    onResponse: (resp: HumanApprovalResponse) => Promise<void> | void,
  ): Promise<() => Promise<void>> {
    if (!this.appToken) {
      // No SLACK_APP_TOKEN configured -> outbound-only mode (no-op listener)
      return async () => {};
    }

    const openRes = await this.fetchImpl("https://slack.com/api/apps.connections.open", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.appToken}`,
        "content-type": "application/x-www-form-urlencoded",
      },
    });
    const openJson = (await openRes.json()) as { ok?: boolean; url?: string; error?: string };
    if (!openRes.ok || !openJson.ok || !openJson.url) {
      throw new Error(`Slack Socket Mode apps.connections.open failed: ${openJson.error ?? openRes.statusText}`);
    }

    const ws = new this.webSocketCtor(openJson.url);
    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      let envelope: Record<string, unknown>;
      try {
        envelope = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }

      if (typeof envelope.envelope_id === "string") {
        try {
          ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
        } catch {
          // ignore ack error if socket closing
        }
      }

      const parsed = parseSlackSocketEnvelope(envelope, this.trackedThreads);
      if (parsed) {
        void Promise.resolve(onResponse(parsed)).catch(() => undefined);
      }
    });

    return async () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
  }
}

/**
 * Legacy v0.5 `WorkerDriver` wrapper kept for full backwards compatibility.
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
    const resumeToken = `slack_${randomBytes(16).toString("hex")}`;
    const payload = buildSlackApprovalBlocks({
      runId: req.runId,
      stepId: req.stepId,
      resumeToken,
      prompt: req.prompt,
      inputs: req.inputs,
      canRevise: Boolean(req.context.canRevise),
      loopTo: typeof req.context.loopTo === "string" ? req.context.loopTo : undefined,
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
        workerId: "slack-approval",
        exitCode: 0,
      },
      usage: {
        durationMs: Date.now() - start,
        metering: "worker-reported",
      },
      summary: {
        deliveryMode,
        channel: this.channel,
        messageTs,
        previewText: payload.text,
      },
    };
  }
}
