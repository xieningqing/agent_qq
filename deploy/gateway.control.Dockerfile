# Reuse the normal image built by the default Compose file. This keeps Docker
# CLI installation isolated to the optional control layer.
FROM deploy-gateway:latest

ENV NODE_ENV=production
WORKDIR /app

COPY gateway-ts/package*.json ./
RUN apt-get update && apt-get install -y --no-install-recommends docker.io && rm -rf /var/lib/apt/lists/*
RUN npm ci --omit=dev && npm cache clean --force

COPY gateway-ts/dist ./dist
COPY gateway-ts/public ./public
COPY config/gateway.docker.yaml ./config/gateway.docker.yaml
RUN mkdir -p plugins

EXPOSE 8002
CMD ["node", "dist/index.js", "/app/config/gateway.docker.yaml"]
