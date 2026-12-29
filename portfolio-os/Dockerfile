#syntax=docker/dockerfile:1

# ------------------------------------------------------------------------------
# 1. Base stage: Node.js 22 LTS with build tools for native addons (better-sqlite3)
# ------------------------------------------------------------------------------
FROM node:22-bookworm-slim AS base
WORKDIR /app

# Install build dependencies required for native compilation
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

# ------------------------------------------------------------------------------
# 2. Dependencies stage: Clean install of dependencies
# ------------------------------------------------------------------------------
FROM base AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# ------------------------------------------------------------------------------
# 3. Builder stage: Run tests and build standalone Next.js output
# ------------------------------------------------------------------------------
FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Execute tests during build to ensure regression-free container artifacts
RUN npm test

# Build Next.js application (also regenerates portfolio.db if absent via check-index.ts)
RUN npm run build

# ------------------------------------------------------------------------------
# 4. Production Runner stage: Minimal standalone non-root container
# ------------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# Install only curl for container healthchecks (no build toolchain in runner)
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Create non-root system user
RUN groupadd --system --gid 1001 nodejs && \
    useradd --system --uid 1001 -g nodejs nextjs

# Copy only standalone runtime output and required static/data assets
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/portfolio.db ./portfolio.db

USER nextjs

EXPOSE 3000

# Continuous healthcheck
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:3000/api/p2p/channel || exit 1

CMD ["node", "server.js"]
