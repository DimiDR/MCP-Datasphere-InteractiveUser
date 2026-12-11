# =============================================================================
# SAP Datasphere Interactive MCP - multi-user HTTP server
# Multi-stage build: npm ci + tsc -> minimal Node.js 22 runtime (non-root, tini)
#
# Build:  docker build -t dsp-mcp .
#         docker build --build-arg INSTALL_DATASPHERE_CLI=false -t dsp-mcp .   (without the official CLI)
# Run:    docker run -p 8080:8080 --read-only --tmpfs /tmp:rw,nosuid,nodev,size=512m \
#           -v dsp-mcp-data:/data --env-file mcp.env dsp-mcp
# See docs/Betrieb-Mehrbenutzer.md
# =============================================================================

# --- Build stage -------------------------------------------------------------
FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build && npm prune --omit=dev

# --- Runtime stage -----------------------------------------------------------
FROM node:22-alpine AS runtime
ARG INSTALL_DATASPHERE_CLI=true

# tini: PID 1 that forwards SIGTERM; ca-certificates for HTTPS to Datasphere / IAS.
RUN apk upgrade --no-cache && apk add --no-cache tini ca-certificates

# The official CLI is spawned per call by datasphere_cli_run and the CLI-based tools.
# Installed before npm is removed; the runtime never calls npm itself.
RUN if [ "$INSTALL_DATASPHERE_CLI" = "true" ]; then npm install -g --omit=dev @sap/datasphere-cli && npm cache clean --force; fi \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

RUN addgroup -S dspmcp && adduser -S dspmcp -G dspmcp \
 && mkdir -p /data/vault /data/cli-home /data/workspace \
 && chown -R dspmcp:dspmcp /data && chmod 700 /data/vault

WORKDIR /app
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY package.json tenants.example.json ./
COPY cli-knowledge ./cli-knowledge

ENV NODE_ENV=production \
    DSP_TRANSPORT=http-streamable \
    DSP_HTTP_ADDR=0.0.0.0:8080 \
    DSP_TRUST_PROXY=1 \
    DSP_AUDIT=stderr \
    DSP_VAULT_DIR=/data/vault \
    DSP_CLI_HOME=/data/cli-home \
    DSP_CLI_PATH=/usr/local/lib/node_modules/@sap/datasphere-cli/terminal.js \
    DSP_TOKEN_FILE=none \
    TMPDIR=/tmp \
    HOME=/tmp

USER dspmcp
EXPOSE 8080
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
