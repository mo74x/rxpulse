# ---- Stage 1: Base ----
FROM node:20-alpine AS base
RUN apk add --no-cache openssl libc6-compat
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate
WORKDIR /app

# ---- Stage 2: Install workspace dependencies ----
FROM base AS deps
COPY pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/contracts/package.json ./packages/contracts/
COPY apps/api/package.json ./apps/api/
RUN pnpm install --no-frozen-lockfile

# ---- Stage 3: Build contracts, Prisma client, and NestJS API ----
FROM deps AS builder
COPY packages/contracts ./packages/contracts
COPY apps/api ./apps/api

RUN pnpm --filter @pipeline/contracts build
RUN pnpm --filter @pipeline/api prisma generate
RUN pnpm --filter @pipeline/api build

# Materialize standalone production bundle (resolves workspace:@pipeline/contracts)
RUN pnpm deploy --filter=@pipeline/api --prod /prod/api
RUN cp -r /app/apps/api/dist /prod/api/dist
RUN cp -r /app/apps/api/prisma /prod/api/prisma
# Copy generated Prisma engine artifacts into the deployed node_modules
RUN PRISMA_GEN_DIR=$(find /app/node_modules/.pnpm -maxdepth 4 -type d -name ".prisma" | head -n 1) && \
    TARGET_DIR=$(find /prod/api/node_modules/.pnpm -maxdepth 3 -type d -name "@prisma+client*" | head -n 1)/node_modules && \
    cp -r "$PRISMA_GEN_DIR" "$TARGET_DIR/"

# ---- Stage 4a: One-shot DB Migrator & Seeder ----
FROM builder AS migrator
WORKDIR /app/apps/api
CMD ["sh", "-c", "pnpm prisma migrate deploy && pnpm prisma db seed"]

# ---- Stage 4b: Minimal Non-Root Production Runtime ----
FROM base AS runner
ENV NODE_ENV=production
WORKDIR /app

COPY --from=builder --chown=node:node /prod/api ./

USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]