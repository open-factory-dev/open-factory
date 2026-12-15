# Official Open Factory Hardened Coding Agent Sandbox
# Produces SLSA Build L2 with local Control-Plane signer (SLSA L3 requires external signer/KMS).
# Runs cleanly under:
#   docker run --rm --network=none --cap-drop=ALL --read-only \
#     --security-opt=no-new-privileges --tmpfs /tmp:rw,nosuid \
#     -v /host/proxy.sock:/run/open-factory/proxy.sock:rw \
#     -v /host/in:/factory/in:ro -v /host/out:/factory/out:rw \
#     ghcr.io/open-factory-dev/agent-sandbox:latest
FROM node:22-slim AS builder

WORKDIR /build
COPY package.json package-lock.json* tsconfig.base.json tsconfig.json ./
COPY packages ./packages
COPY plugins ./plugins

RUN npm ci --ignore-scripts && npm run build

FROM node:22-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Pre-install supported coding agent CLIs so `--network=none` + `--proxy` UDS bridge works out of the box
RUN npm install -g --no-audit --no-fund \
    @anthropic-ai/claude-code \
    @openai/codex \
    @google/gemini-cli

# Non-root runtime user with standard /factory/{in,out} mount points
RUN useradd -m -u 10001 factory \
  && mkdir -p /factory/in /factory/out /run/open-factory /opt/open-factory \
  && chown -R factory:factory /factory /run/open-factory /opt/open-factory

WORKDIR /opt/open-factory
COPY --from=builder --chown=factory:factory /build/package.json ./
COPY --from=builder --chown=factory:factory /build/node_modules ./node_modules
COPY --from=builder --chown=factory:factory /build/packages ./packages
COPY --from=builder --chown=factory:factory /build/plugins ./plugins

ENV PATH="/opt/open-factory/node_modules/.bin:${PATH}" \
    FACTORY_IN="/factory/in" \
    FACTORY_OUT="/factory/out" \
    HOME="/tmp"

USER 10001:10001
ENTRYPOINT ["open-factory-coding-agent"]
