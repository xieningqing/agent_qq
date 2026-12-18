FROM node:24-bookworm-slim AS build

# Build needs devDependencies (TypeScript, tsx, vitest). Setting NODE_ENV=production
# here made npm ci omit them, so tsc was missing.
ENV NODE_ENV=development
WORKDIR /app

COPY gateway-ts/package*.json ./
# Force devDependencies regardless of NODE_ENV, and put typescript's bin on PATH
# explicitly so build tools cannot be dropped by the base image environment.
RUN npm ci --include=dev --no-audit --no-fund && \
    test -x ./node_modules/.bin/tsc && \
    ln -sf /app/node_modules/.bin/tsc /usr/local/bin/tsc

COPY gateway-ts ./
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production AGENT_QQ_ROOT=/app
WORKDIR /app

COPY gateway-ts/package*.json ./
# Docker CLI is optional. Installing it here required an apt download and made
# the whole image fail on an unreliable mirror; use docker-compose.control.yml
# to enable Docker management explicitly.
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY gateway-ts/public ./public
COPY config/gateway.docker.example.yaml ./config/gateway.docker.yaml
RUN mkdir -p plugins
COPY gateway-ts/plugins ./plugins

EXPOSE 8002
CMD ["node", "dist/index.js", "/app/config/gateway.docker.yaml"]

FROM runtime AS control
RUN apt-get update && apt-get install -y --no-install-recommends docker.io && rm -rf /var/lib/apt/lists/*
