# Telehealth Order Pipeline

Event-driven telehealth order lifecycle and SLA monitoring service built with NestJS, Prisma, PostgreSQL, Redis/BullMQ, Prometheus, and Grafana.

## Workspace Structure

- `apps/api` (`@pipeline/api`) — NestJS API server, Prisma schema/migrations/seed, health checks, and BullMQ configuration.
- `packages/contracts` (`@pipeline/contracts`) — Shared order stages, SLA segment definitions, and Zod webhook envelope schemas.
- `docker/postgres` — PostgreSQL role initialization script (`pipeline_migrator` and `pipeline_app`).
- `observability/` — Prometheus scrape configuration and Grafana datasource provisioning.

## Prerequisites

- Node.js (v20+ recommended)
- pnpm (`pnpm-workspace.yaml` monorepo)
- Docker & Docker Compose

## Quickstart

```bash
# 1. Install dependencies
pnpm install

# 2. Configure environment variables
cp .env.example .env

# 3. Start PostgreSQL, Redis, Prometheus, and Grafana
docker compose up -d

# 4. Generate Prisma client, apply migrations, and seed pharmacies/SLA policies
pnpm db:generate
pnpm db:migrate
pnpm db:seed

# 5. Build and run the API
pnpm build
pnpm dev
```

## Available Endpoints

- `GET /health` — Liveness probe.
- `GET /ready` — Readiness probe checking PostgreSQL and Redis connectivity.
- `GET /docs` — Swagger / OpenAPI documentation.
