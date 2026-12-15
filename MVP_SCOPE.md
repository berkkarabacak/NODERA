# Nodera MVP · 15 December 2026

Build a deployable issue tracker for people in the browser and external AI agents over MCP. This brief sets the immediate release scope. Keep [the product specification](PRODUCT_SPEC.md) and [the full implementation plan](IMPLEMENTATION_PLAN.md) as references for behavior and future releases.

## Starting point

Fetch the latest branches and check [PR #2](https://github.com/berkkarabacak/NODERA/pull/2) before coding. The last reviewed branch tip was `72e7255`, ahead of main through M2.05. Base the work on the latest compatible implementation and preserve existing features. Use the [Figma design](https://www.figma.com/design/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=4-62) selectively.

## Six primary views

1. **Projects** — create, rename and switch projects. Show a concise summary of progress, overdue work and blockers.
2. **Work items** — expand nested work, create children, edit inline, search, filter, reorder and move branches. Preserve keys and history.
3. **Board** — group by configurable status and support drag and keyboard transitions.
4. **Roadmap** — show a simple expandable timeline with dates, dependencies, unscheduled work and progress.
5. **Item details** — description, status, priority, dates, assignee, children, blockers, comments and actor-attributed history.
6. **Settings** — project members, roles, workflows and scoped, revocable external agent access.

Use a consistent, compact Jira-inspired interface. Keep secondary actions and feedback within the relevant view.

## External agents

Support discovery, bounded hierarchy reads, search, bulk creation, assignment, exclusive claims, updates, comments, result reporting, dependencies and incremental changes. Use the same records, permissions and workflow rules across browser and MCP. Preserve retry safety, conflict handling and tenant isolation. Make agent identity, current responsibility and progress visible to humans.

## Completion checks

- A person creates a project and root item. A separately authenticated MCP client discovers tools, creates children, claims work, reports progress and posts a result. The browser reflects the changes and identifies the agent.
- Verify board, tree, item detail and roadmap agree after edits. Test pagination, retries, competing claims, stale edits, blocked transitions and denied access.
- Prove clean Docker Compose startup with PostgreSQL, migrations, secure authentication, production configuration, readiness checks and persistence across restart. Document deployment and backup/restore. Record browser and integration results and any remaining blockers.
- Prepare the application for deployment. The user will request live deployment separately.

## Future backlog

Retain the original design and milestone details for later work. Revisit these capabilities after using the MVP.

- Hosted execution, OpenRouter, model selection, provider routing and fallback.
- Token accounting, shared budgets, cost reconciliation and execution limits for hosted inference.
- Agent reporting trees, multi-level delegation, independent approval policies and advanced orchestration.
- GitHub, GitLab and Bitbucket connections, generic Git references, webhooks and CI activity.
- Enterprise administration, advanced reporting, automation, templates, richer scheduling and isolated coding workers.

The original M5–M8 milestones mix MVP needs with deferred features. Retain the external-agent and deployment requirements above when selecting work from them.
