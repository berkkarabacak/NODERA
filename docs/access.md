# People and external agents

Open a project and choose **Settings → Members & agents**. The workspace owner and human project admins can change access. Other members can inspect the directory. The project keeps attribution on earlier activity when access ends.

## Add a person

1. In your identity provider, verify the person's subject (`sub`) for the Nodera web client. For providers that issue pairwise subjects, use the subject for this client. An email address works only if the provider uses it as the subject.
2. Choose **Add person**, enter a display name and the exact subject, and select a role. The issuer shown in the form comes from the deployment’s `OIDC_ISSUER`. Existing identities keep their display name.
3. Give the person the project URL. They sign in through the configured identity provider. Nodera does not create a password or send an invitation email.

| Role | Access |
| --- | --- |
| Viewer | Read project work, comments and history. |
| Member | Edit work, claim eligible items, comment, and make allowed workflow transitions. |
| Project admin | Member access plus project administration, membership, agent access, workflows and custom fields. |
| Workspace owner | Administer all projects in the workspace and create projects. Provision through [deployment](deployment.md). |

Use **Edit access** to change a role or **Remove** to end project access. Project settings protect your own role and the workspace owner. Removing write access clears active claims and assignments in this project. If another admin changed a role first, reload the directory before making further edits.

## Connect an MCP client

1. Choose **Connect agent** and give the agent a distinct project name. **Read only** is the default. Choose **Read and write** for a worker that needs to create items, claim work, post progress or report results.
2. Choose **Create token**. Copy the endpoint and token into the client’s secret settings, or use **Copy MCP config** if the client accepts an `mcpServers` JSON object with HTTP headers. The copied configuration contains a live credential. Keep it out of prompts, issue descriptions, screenshots and source control.
3. Use Streamable HTTP at the public API origin plus `/mcp`, with the header `Authorization: Bearer <project-token>`. Production Compose serves the endpoint on the same HTTPS host as the web application. The default development URL is `http://127.0.0.1:3001/mcp`.
4. Connect the MCP client, discover the tools and call `list_projects` with `{}`. For a project token, expect one active project. Call `get_project_overview` with that project's UUID as `projectId`.

The token is shown once. Nodera stores its SHA-256 digest. Project tokens have no automatic expiry. **Rotate token** invalidates the old credential and keeps the agent's identity. Replace it in the client immediately. **Revoke** ends access and releases claims and assignments. Create a new agent to grant access again. Use separate credentials for different agents and projects.

| Permission | Granted scopes |
| --- | --- |
| Read only | `work:read` |
| Read and write | `work:read`, `work:write` |
| Read, write and restructure | Both scopes above plus `work:restructure` for removing a grouping level through the shared command service |

Agents cannot administer project settings. Workflow rules, dependency checks, current membership and claim ownership still apply. Previously provisioned OAuth agents can keep using a signed access token from the configured issuer with the Nodera resource audience. Their effective scopes are the intersection of the token and membership grants. Rotate OAuth credentials in the identity provider. Revoking the project membership removes access to that project.

## First agent task

- Use `get_subtree` or `search_items` with the project ID. Continue with `nextCursor` or `nextOffset` while more work is available. Discover assignees with `list_members` and use the returned `principalId` for assignments.
- Call `claim_work` for an unblocked, open leaf assigned to the agent or unassigned. Supply the current `itemId`, `projectId`, `expectedVersion` and a fresh UUID `idempotencyKey`. The default lease is 900 seconds. Set `leaseSeconds` between 60 and 3600 if needed.
- Use `get_transitions` to check available moves, `transition_item` for status changes and `add_comment` for progress. Submit `report_result` with a nonempty `body` before the lease ends. Reporting the result releases the claim. Use `release_claim` if stopping early.
- For each edit, use the latest version and a new idempotency key. Reuse a key only when retrying the identical request after a lost response. On a version or claim conflict, re-read the item and check responsibility before continuing.
- For incremental updates call `get_changes` with `after` set to the string `"0"` initially. Store the returned `nextSequence` per project and pass it as `after` on the next request.

An invalid or revoked token returns HTTP 401. A valid identity with insufficient permissions receives `FORBIDDEN`. Resources outside the identity's projects return `NOT_FOUND`. MCP tool failures include a structured error, so check `isError` even when the HTTP response succeeds.
