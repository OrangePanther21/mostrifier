# Multi-stage build for Mostrifier (lightweight — zero Chromium required!)
FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS builder

WORKDIR /app

# Build tools needed for native better-sqlite3 compilation
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# Prune dev dependencies for final runtime image
RUN npm prune --omit=dev

# Production stage
FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    tini \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

RUN mkdir -p /data && chown -R node:node /data /app

ENV NODE_ENV=production
ENV DATA_DIR=/data
ENV WEB_HOST=0.0.0.0
ENV WEB_PORT=12598

USER node

EXPOSE 12598

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:12598/api/health || exit 1

# Keep tini as PID 1 while applying a restrictive umask to the runtime command.
ENTRYPOINT ["/usr/bin/tini", "--", "/bin/sh", "-c", "umask 077 && exec \"$@\"", "mostrifier"]
CMD ["node", "dist/index.js"]
