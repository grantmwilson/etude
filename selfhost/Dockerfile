# syntax=docker/dockerfile:1
# Etude for a self-hosted server, built from the release that update.sh checks
# out in selfhost/app. This file lives outside Etude's own code, so upstream
# releases never conflict with it.

FROM node:24-bookworm-slim AS build
WORKDIR /app
# The web build is the memory peak; cap the heap so a 2 GB server (with swap) copes.
ENV NODE_OPTIONS=--max-old-space-size=1536
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    ETUDE_HOME=/data \
    ETUDE_HOST=0.0.0.0 \
    ETUDE_PORT=4610
COPY --from=build --chown=root:root /app /app
RUN ln -s /app/bin/etude.js /usr/local/bin/etude \
 && mkdir -p /data /backups && chown node:node /data /backups
USER node
EXPOSE 4610
# Only the web app is checked (no token needed for it), so the check never holds the token.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4610/').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "bin/etude.js", "serve"]
