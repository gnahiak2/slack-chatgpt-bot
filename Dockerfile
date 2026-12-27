# syntax=docker/dockerfile:1
FROM oven/bun:1.5.0-slim

USER root

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/data \
    WORKSPACES_DIR=/app/workspaces \
    AGENT_STATE_DIR=/app/agent-state \
    PATH="/opt/venv/bin:$PATH"

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      git \
      python3 \
      python3-venv \
      ripgrep \
      tini \
      util-linux \
 && rm -rf /var/lib/apt/lists/*

# Pinned Python libraries used by the bundled skills.
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir --disable-pip-version-check \
      python-docx==1.1.2 \
      openpyxl==3.1.5 \
      python-pptx==1.0.2 \
 && /opt/venv/bin/python -c "import docx, openpyxl, pptx"

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production \
 && rm -rf /root/.bun/install/cache

COPY src ./src
COPY skills ./skills

ARG TARGETARCH
RUN set -eux; \
    case "$TARGETARCH" in \
      amd64) pkg=codex-linux-x64; triple=x86_64-unknown-linux-musl ;; \
      arm64) pkg=codex-linux-arm64; triple=aarch64-unknown-linux-musl ;; \
      *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    codex="/app/node_modules/@openai/${pkg}/vendor/${triple}/bin/codex"; \
    test -x "$codex"; \
    chmod 0755 /app /app/node_modules; \
    chmod -R a+rX /app/node_modules/@openai; \
    ln -s "$codex" /usr/local/bin/codex; \
    codex --version; \
    chown -R root:root /app/skills; \
    find /app/skills -type d -exec chmod 0555 {} +; \
    find /app/skills -type f -exec chmod 0444 {} +; \
    mkdir -p /app/data /app/workspaces /app/agent-state; \
    chown root:root /app/data /app/workspaces /app/agent-state; \
    chmod 0700 /app/data; \
    chmod 0711 /app/workspaces /app/agent-state

USER root

EXPOSE 3000

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bun", "src/index.ts"]
