# Official Open Factory Hermetic Coding Agent Sandbox (SLSA L3 compatible)
# Runs cleanly under:
#   docker run --rm --network=none --cap-drop=ALL --read-only \
#     --security-opt=no-new-privileges --tmpfs /tmp:rw,nosuid \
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

# Non-root runtime user with standard /factory/{in,out} mount points
RUN useradd -m -u 10001 factory \
  && mkdir -p /factory/in /factory/out /opt/open-factory \
  && chown -R factory:factory /factory /opt/open-factory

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
