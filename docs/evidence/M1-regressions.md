# M1 regression and Compose verification evidence

Scope: `main` at `ef22bebfa491ea501e573292c65072daf834e6c9`, with the M1 regression and Compose startup corrections on `fix/m1-regressions-m2-01`. M2.01 is tracked separately in [M2-01.md](./M2-01.md).

## M1 fixes and focused coverage

### Branch-scoped pagination and expansion

- `WorkItemService.getSubtree` filters the requested parent/branch in a recursive CTE before applying the page bound. Depth-first sibling order is deterministic (`sort_order`, then UUID), and signed cursors bind continuation to the actor, project, branch, depth, limit, and offset.
- The REST tree route and official MCP `get_subtree` tool use the same service and cursor contract. Project read permissions are checked for every page.
- The browser loads only a root page initially. Expanding a parent fetches missing children; root and per-parent continuation controls retrieve later sibling pages and merge them without duplicate IDs.

`tests/integration/m1-pagination.spec.ts` proves with pages of two or three rows that a parent outside the first root page returns its own children through REST and MCP, and that following cursors returns the complete ordered forest exactly once. `tests/e2e/m1-regressions.spec.ts` uses `TREE_PAGE_SIZE=2` and reaches both a late root and children on subsequent pages through the real browser UI.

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
