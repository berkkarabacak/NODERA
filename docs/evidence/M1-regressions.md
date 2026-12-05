# M1 regression and Compose verification evidence

Scope: `main` at `ef22bebfa491ea501e573292c65072daf834e6c9`, with the M1 regression and Compose startup corrections on `fix/m1-regressions-m2-01`. M2.01 is tracked separately in [M2-01.md](./M2-01.md).

## M1 fixes and focused coverage

### Branch-scoped pagination and expansion

- `WorkItemService.getSubtree` filters the requested parent/branch in a recursive CTE before applying the page bound. Depth-first sibling order is deterministic (`sort_order`, then UUID), and signed cursors bind continuation to the actor, project, branch, depth, limit, offset, and tree revision.
- The REST tree route and official MCP `get_subtree` tool use the same service and cursor contract. Project read permissions are checked for every page.
- The browser loads only a root page initially. Manual expansion and automatic expansion after child creation share `expandBranch`, which fetches missing children; root and per-parent continuation controls retrieve later sibling pages and merge them without duplicate IDs.
- Cursor version 2 carries the project's existing `next_event_sequence` tree revision. A repeatable-read transaction keeps the revision, recursive page, and mapped records on one snapshot. If any project mutation changes that revision between requests, REST returns 409 and MCP returns an error with code `CURSOR_EXPIRED` and `restartRequired: true`; the client must restart from the first page instead of risking skipped or repeated rows.

`tests/integration/m1-pagination.spec.ts` proves with pages of two or three rows that a parent outside the first root page returns its own children through REST and MCP, and that following cursors returns the complete ordered forest exactly once. It also creates children under an earlier root through authenticated MCP calls between page requests, verifies the stale-cursor conflict through both REST and MCP, and confirms that a restarted read returns every item exactly once. `tests/e2e/m1-regressions.spec.ts` uses `TREE_PAGE_SIZE=2`, reaches both a late root and children on subsequent pages, and adds a child through the browser under a previously collapsed parent with three existing children. The saved branch loads its existing siblings and continuation pages without duplicating the new child.

### One logical create after a lost response

The browser stores one idempotency key with the serialized parent/title/description draft. An unchanged retry reuses both; edited input or a newly opened create receives a new key. A successful create clears the attempt, so a deliberate second item with the same title is not treated as a retry.

The Playwright regression lets the real server commit the first request, reads its successful response, then aborts that response before it reaches the browser. Retrying through the UI submits the identical payload and idempotency key, displays original key `RETRY-1`, and leaves one work item and one `create_item` event. A second intentional create with the same title uses a fresh key and creates `RETRY-2` with its own event. Both new regression files are in the M1 gate manifest.

## Passing prerequisite checks

Local environment: pinned Node.js 24.21.0 / pnpm 10.24.0, real portable PostgreSQL 17.12, real OIDC, browser, API, worker, and official MCP client. Docker is unavailable on this machine; Compose verification is assigned to the Docker-enabled CI runner below.

| Check | Observed result |
| --- | --- |
| `pnpm check` | Passed: formatting, ESLint, shared builds, all typechecks, and 13 unit tests. |
| `pnpm gate M0` | **19 passed**: 13 unit, 5 integration, 1 browser. The intentional gate-runner failure probe returned nonzero and was removed. |
| `pnpm gate M1` | **38 passed**: 13 unit, 21 integration, 4 browser. |

The M1 browser/MCP journey created human parent `APP-1` and authenticated-agent child `APP-2`, restarted API and worker while retaining PostgreSQL, then observed `APP-2` with parent `APP-1`. Creators remained **Mira Chen** and **External planner**. The gate run ID was `4b6cbec2-6f04-4438-b74c-fbd772641287`; the M0 run ID was `9e16f8b3-cfb4-4174-bd45-24ca4d22c2e9`. Test databases were dropped after their runs.

Initial draft PR CI run: [46736114859](https://github.com/berkkarabacak/NODERA/actions/runs/46736114859). Its ordinary `gates` job passed on commit `f6cf76f85ee4df4be5cab2f1461b715daaf40323`.

## Final combined-tree checks

With M2.01 integrated, the complete local sequence was rerun. The two shared move-contract cases account for the increase from the prerequisite unit counts. The review follow-up adds one integration test and one browser test to M1.

| Check | Observed result | Run ID |
| --- | --- | --- |
| `pnpm check` | Passed: formatting, ESLint, shared builds, all typechecks, and **15 unit tests**. | — |
| `pnpm gate M0` | **21 passed**: 15 unit, 5 integration, 1 browser. The intentional failure probe returned nonzero and was removed. | `b58cc191-ec6c-4518-b59b-f826d7a9a670` |
| `pnpm gate M1` | **42 passed**: 15 unit, 22 integration, 5 browser. | `b89a751b-8275-4cdd-a59f-ba0bbe8bf55a` |

The final M1 journey again restarted API and worker and displayed human parent `APP-1` and authenticated-MCP child `APP-2` with the correct parent and creators, Mira Chen and External planner.

## Clean Docker Compose verification

The first Compose job reached the corrected startup path: migrations, seed, external-issuer reuse, worker startup, and real browser sign-in all succeeded. It then failed when a single final health re-read returned `fetch failed`. The final observation now has a bounded retry, and the smoke script prints the same sanitized summary that it uploads.

A later clean run, [46756290587](https://github.com/berkkarabacak/NODERA/actions/runs/46756290587), exposed a separate startup race: detached Compose startup returned while PostgreSQL was still initializing, and `pnpm db:migrate` failed with Prisma `P1001`. The ordinary gates job passed. The documented Compose startup, smoke-evidence command list, and local service bootstrap now use `--wait` to hold for the existing PostgreSQL and OIDC health checks before migration. The smoke script retains its independent health assertions and real browser/API/worker checks.

The corrected clean sequence passed on commit `c48c9501fd99c4d9dcee12efecff080143fa592a` in [CI run 46759307399](https://github.com/berkkarabacak/NODERA/actions/runs/46759307399), including both jobs. Its [redacted Compose artifact](https://github.com/berkkarabacak/NODERA/actions/runs/46759307399/artifacts/15546648405) records the exact `--wait` command, Compose PostgreSQL 17.12 with eight seeded principals, real OIDC browser sign-in, API liveness/readiness with a connected database, issuer reuse, and the worker's successful database check. The downloaded artifact's SHA-256 matched the Actions metadata. A [sanitized evidence copy](./compose-summary-c48c950.json) preserves the observed result and source links. The CI gate artifacts independently report **21 M0 tests** (run `871cf72e-29dd-4545-a7c1-c84adcd94ecb`) and **42 M1 tests** (run `b45b028f-6e56-4dfa-99af-53c2699a4a73`), with `APP-1` → `APP-2` and both creators retained after the API/worker restart.

The repeated clean run on commit `dd1c20f` passed in [CI run 46739495736](https://github.com/berkkarabacak/NODERA/actions/runs/46739495736), including both the Compose job and the ordinary gates job. From a fresh checkout, the job copied `.env.example` to `.env`, used isolated Compose project `nodera_compose_46739495736_1`, built and started `db` and `identity`, applied migrations, seeded, and launched the app with `pnpm dev`.

Observed Compose results:

- PostgreSQL **17.12**, database `nodera`, with eight seeded principals in the Compose container.
- Compose OIDC health 200; `pnpm dev` reused that healthy issuer instead of starting a duplicate.
- API liveness 200 and readiness 200 with `database: connected`.
- Worker startup logged its successful PostgreSQL connectivity check.
- One real Playwright OIDC sign-in as Mira passed.
- The cleanup step removed both containers, the isolated network, and its PostgreSQL volume.

The sanitized machine-readable result is [compose-summary.json](./compose-summary.json). It records the actual job and artifact links. The uploaded artifact is [nodera-compose-evidence, artifact 15538295238](https://github.com/berkkarabacak/NODERA/actions/runs/46739495736/artifacts/15538295238). No credentials, cookies, bearer tokens, or database connection URLs are included.
