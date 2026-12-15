# Nodera

Nodera is an issue tracker for people and external agents. People work in Projects, Work items, Board, Roadmap, item details and Settings. Agents connect over Streamable HTTP at `/mcp`. Both clients use the same work items, permissions, versions and workflow rules.

- [Deployment, OIDC, backup and restore](docs/deployment.md)
- [Invite people and connect an agent](docs/access.md)
- [MVP scope and deferred features](MVP_SCOPE.md)

## First project

Create a project, add a root work item, then use **Add child** or connect an agent in Settings. Open an item to set dates, priority, responsibility or blockers. Use **Move** in Work items to move a branch or place it before a sibling. The board uses the selected workflow. Drag a card or use its **Move to** menu. In the default workflow, report a result before submitting for review. A human can accept the work or request changes. Project progress counts completed leaf items. The roadmap shows their date range and retains unscheduled work.

The browser refreshes open views periodically. Agents should use `get_changes` with the previous `nextSequence` and follow cursors or offsets for large result sets.

## Supported toolchain

- Node.js **24.21.0** (`.nvmrc` and `.node-version`)
- pnpm **10.24.0** (`packageManager` in `package.json`)
- PostgreSQL **17.12**; Compose uses `postgres:17.12@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9`
- Official `@modelcontextprotocol/sdk` **1.32.x**, protocol **2025-11-25**

The handover's `PRODUCT_SPEC.md` and `IMPLEMENTATION_PLAN.md` remain at the repository root. The extracted `Nodera-Backend-Handover/` directory is intentionally ignored because the ZIP is already tracked.

## Reproducible local setup

```sh
nvm use
npm install --global pnpm@10.24.0
cp .env.example .env
pnpm install --frozen-lockfile
# Start the maintained local OIDC app and PostgreSQL with Compose:
# --wait holds until both service health checks pass, before migrating.
docker compose up -d --build --wait db identity
pnpm db:migrate
pnpm db:seed
pnpm dev
```

Use a fresh, isolated Compose project for a clean verification: `COMPOSE_PROJECT_NAME=nodera_clean docker compose up -d --build --wait db identity`. Keep that variable set for subsequent Compose commands and finish with `COMPOSE_PROJECT_NAME=nodera_clean docker compose down -v`.

Open `http://127.0.0.1:3000/projects`. The local issuer offers synthetic Mira (owner), Vera (viewer), Olivia (outsider), and Blake (other tenant) identities. API liveness/readiness is at `http://127.0.0.1:3001/health/live` and `/health/ready`; MCP is at `http://127.0.0.1:3001/mcp`.

Compose alone sets `OIDC_BIND_HOST=0.0.0.0` so the issuer is reachable through its loopback-only host port mapping. With the `.env.example` issuer configured, `pnpm dev` requires its health check to pass and reuses it instead of starting a second process on port 4010. Without an explicitly configured issuer, `pnpm dev` manages the local identity process itself. It also starts PostgreSQL when needed, applies migrations/seeds, and starts web, API, and worker. For `npm run dev -- --port 7100`, the script forwards the host/port to Next.js. If Docker is unavailable, an explicitly supplied portable PostgreSQL can be used with `PG_BIN=/path/to/pgsql/bin`; this is a local fallback, not a claim that Compose was exercised.

The Docker-enabled CI `compose` job performs this clean sequence with an isolated project name and runs `node scripts/compose-smoke.mjs`. Its smoke test proves container health, real OIDC browser sign-in, API liveness/readiness, worker startup, and seeded data in Compose PostgreSQL, then uploads redacted evidence.

## Machine authentication

For normal use, project admins can create a scoped, revocable token from Settings. The local fixture issuer also supports OAuth client credentials. Human project owners/administrators enroll an agent principal before it can read or mutate a project. Agent grants are project-scoped and can only narrow authority.

```sh
curl http://127.0.0.1:4010/token \
  -u planner:dev-planner-secret \
  -d grant_type=client_credentials \
  -d 'scope=work:read work:write' \
  -d 'resource=nodera://api'
```

Use the returned bearer token at `/mcp`. The API validates issuer, audience, expiry, revocation, scopes, and current project membership on every request. `GET /.well-known/oauth-protected-resource/mcp` publishes discovery metadata. The fixture identity app refuses production startup.

## Checks and milestone gates

Ticket-level implementation and verification evidence is recorded in [docs/evidence/M0-M1.md](docs/evidence/M0-M1.md).

```sh
pnpm check
pnpm gate M0
pnpm gate M1
pnpm gate MVP
```

`pnpm check` runs formatting, ESLint, shared-package builds, TypeScript, and nonempty fast unit tests. Each gate creates an isolated database named `nodera_m0_gate`, `nodera_m1_gate` or `nodera_mvp_gate`, applies committed migrations and synthetic fixtures, boots web/API/worker/OIDC, runs the explicit manifest in `tests/gates.json`, verifies collected test counts, and drops only that test database. M0 also proves that an intentional failing assertion exits nonzero before restoring the passing manifest. Reports, redacted MCP transcripts, journey evidence, and Playwright video are written under `artifacts/gates/`.

Browser acceptance uses a real OIDC authorization-code + PKCE login and Playwright. MCP acceptance uses the official SDK client, discovers tools, performs authenticated calls, and records JSON-RPC messages without credentials. M1.06 restarts only API and worker, retains PostgreSQL, and repeats the same browser read.

## Configuration and production safety

Development and test defaults are documented in `.env.example`; real secrets belong in deployment-owned secret storage. Production rejects missing required settings, fixture credentials, a loopback development issuer, wildcard origins, short session secrets, and unencrypted nonloopback web/API origins. Terminate TLS at a trusted proxy and set `ALLOWED_ORIGINS` to the exact external web origins. Keep database and issuer URLs on trusted networks; do not expose the fixture issuer or test control port.

The web app never connects directly to PostgreSQL. REST and MCP call the same `ProjectService` and `WorkItemService`. Item creation holds the project topology/key lock, rechecks membership, validates parents, allocates permanent numbers and ordered events, and stores the audit event and idempotency receipt in one transaction. Successful receipts are scoped to principal, project, command, and key; the intended retention window is at least 30 days.

## Layout

- `apps/web`: Next.js browser and OIDC callback/session handling
- `apps/api`: NestJS REST, auth, readiness, and official MCP Streamable HTTP transport
- `apps/worker`: separate PostgreSQL-checked worker with graceful shutdown
- `apps/identity`: maintained `oidc-provider` local-only issuer
- `packages/contracts`: shared runtime schemas and DTOs
- `packages/core`: access policy and shared project/work-item services
- `packages/db`: Prisma schema, forward SQL migration, and synthetic seed
- `tests`: unit, real-database integration, SDK protocol, and Playwright acceptance suites
