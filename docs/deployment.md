# Deploy Nodera on one Docker host

This runbook uses [compose.production.yaml](../compose.production.yaml), the checked-out release and an external OpenID Connect provider. Production runs Caddy, Next.js, the Nest API, the worker, PostgreSQL 17 and a one-shot migration job. The development Compose file, fixture issuer and seed users stay out of this stack.

## Prepare the host and provider

1. Use a Linux host with Docker Engine, the Compose v2 plugin or newer, Bash and OpenSSL. Point a dedicated DNS name such as `issues.example.com` at it. Make TCP 80 and 443 reachable for Caddy's certificate issuance and HTTPS. Only Caddy publishes ports. Keep the PostgreSQL volume on durable storage.
2. Register a **confidential** OIDC web application. Enable authorization code flow, PKCE S256, `client_secret_basic`, `openid profile` and signed ID tokens with public keys available through JWKS. Allow exactly `https://issues.example.com/auth/callback`. The web and API containers must reach the HTTPS issuer and its discovery endpoints. An issuer can include a path, for example `https://id.example.com/realms/team`.
3. Identify the owner's exact immutable `sub` claim **for this web client**. Providers with pairwise subjects can issue a different value for each client. Verify the issuer and subject with the identity administrator before the first startup. No login auto-enrolls users.
4. From the release directory, prepare a private environment file. Start with a clean shell. Exported environment variables take precedence over Compose's env file.

```bash
umask 077
cp .env.production.example .env.production
chmod 600 .env.production
openssl rand -hex 32
openssl rand -hex 32
openssl rand -hex 32
```

Fill every blank in [the example](../.env.production.example). Put one distinct result in each of `DB_ADMIN_PASSWORD`, `DB_APP_PASSWORD` and `SESSION_SECRET`. Set `NODERA_HOST` to a DNS name alone. Copy the provider's exact `OIDC_ISSUER`, `WEB_CLIENT_ID` and `WEB_CLIENT_SECRET`. Use single quotes around values with literal `$` characters. `OIDC_AUDIENCE` identifies the API for externally issued machine credentials. The default works with Nodera's own project tokens. Set `OWNER_SUBJECT`, `OWNER_NAME` and `WORKSPACE_NAME` for the initial workspace.

Restrict access to Docker and the env file. Container environments include secrets. Avoid printing the expanded Compose configuration in build logs. Back up the env file separately in a secret manager. Keep the Compose project name stable across updates because it selects the data volumes.

## Start and verify

Use the following shell function in each session. The migration service builds the shared production image used by all four application processes.

```bash
nodera() {
  docker compose --env-file .env.production -f compose.production.yaml "$@"
}
nodera config --quiet
nodera build migrate
nodera up -d --wait --wait-timeout 240
nodera ps --all
nodera logs --tail=50 migrate
curl -fsS https://issues.example.com/health/live
curl -fsS https://issues.example.com/health/ready
curl -fsS https://issues.example.com/.well-known/oauth-protected-resource/mcp
```

Replace the sample domain in the checks. `migrate` must exit with status 0. It runs Prisma migrations and provisions one workspace and one human owner in an empty database. Later runs require the same active owner and never grant a replacement access. Startup fails on an issuer or subject mismatch. Check the provider configuration against the original deployment before attempting recovery.

The runtime role `nodera_app` has data permissions and cannot update Prisma migration records. The worker checks its database connection every five seconds. It does not execute agents. The API's liveness endpoint reports that the process is running. Public readiness checks the web process, API, PostgreSQL connection and OIDC discovery, cached for five minutes. Inspect `nodera logs --tail=80 web api worker gateway` on failure. A health check alone cannot verify an OIDC client's secret or redirect registration.

Open `https://issues.example.com/projects` in a new browser, sign in as the verified owner and create a project and one work item. Check the item after a page reload. In project settings, add members by verified subject and issue scoped agent tokens only to intended agents. Connect clients using Streamable HTTP at `https://issues.example.com/mcp` with `Authorization: Bearer <project-token>`. Store each one-time token in the agent's secret manager and revoke it when access ends. The session exchange stays internal to the stack.

## Back up and restore

Schedule regular PostgreSQL backups and a backup before each upgrade. Use an encrypted destination outside the source tree. Keep an off-host copy and periodically rehearse a restore. A database dump includes issues, comments, audit history, permissions and credential digests. The external provider, its accounts, the release revision and environment secrets require separate backups. Caddy stores certificates in its own named volume.

```bash
set -euo pipefail
umask 077
backup_dir="$HOME/nodera-backups"
mkdir -p "$backup_dir"
filename="nodera-$(date -u +%Y%m%dT%H%M%SZ).dump"
archive="$backup_dir/$filename"
nodera exec -T db pg_dump -U nodera_admin -Fc --no-owner --no-acl nodera > "$archive"
nodera exec -T db pg_restore --list < "$archive" > /dev/null
(cd "$backup_dir" && sha256sum "$filename") > "$archive.sha256"
```

Copy the dump and its `.sha256` file together, keeping their filenames. The checksum records only the filename so it works in another directory or on another host.

### Verify the archive and restore privately

Use a **separate, clean release directory** at the revision matching the backup. Keep the original installation and volumes intact. In the new directory, save the backed-up production settings as `.env.recovery` with mode 600. Use a clean Bash session. Set `archive` below to the actual path on this host.

The commands create a private `.env.production` with a new session secret and a unique, persistent Compose project name. They refuse to overwrite an existing deployment file. Only PostgreSQL and the migration job run during this step.

```bash
set -euo pipefail
umask 077
archive="/recovery/nodera-20261215T120000Z.dump"
(cd "$(dirname "$archive")" && sha256sum -c "$(basename "$archive").sha256")
unset COMPOSE_PROJECT_NAME SESSION_SECRET
restore_project="nodera-restore-$(openssl rand -hex 8)"
(
  set -o noclobber
  {
    sed -E '/^(COMPOSE_PROJECT_NAME|SESSION_SECRET)=/d' .env.recovery
    printf '\nCOMPOSE_PROJECT_NAME=%s\nSESSION_SECRET=%s\n' "$restore_project" "$(openssl rand -hex 32)"
  } > .env.production
)
nodera() {
  docker compose --env-file .env.production -f compose.production.yaml "$@"
}
nodera config --quiet
nodera config --images | grep -Fx "$restore_project-app:local"
nodera up -d --wait db
nodera exec -T db pg_restore -U nodera_admin --single-transaction \
  --no-owner --no-acl -d nodera < "$archive"
nodera build migrate
nodera run --rm migrate
nodera exec -T db psql -U nodera_admin -d nodera -v ON_ERROR_STOP=1 \
  -c "SELECT count(*) AS projects FROM project" \
  -c "SELECT count(*) AS items FROM work_item" \
  -c "SELECT count(*) AS owners FROM membership WHERE role='owner'"
```

Check the counts against the snapshot. The migration job recreates the application role and verifies the original owner. For a rehearsal, stop here and run `nodera down` from the recovery directory.

### Cut over to the recovered project

1. Stop writes to the previous installation and release ports 80 and 443 on the recovery host. Account for changes since the snapshot before proceeding. **Restrict HTTPS ingress to recovery operators** at the upstream firewall or load balancer before starting Caddy. The gateway publishes ports immediately. Keep HTTP certificate validation reachable if Caddy needs a new certificate.
2. From the recovery directory, run `nodera up -d --wait --wait-timeout 240`. Repeat the HTTPS, owner login and issue checks while access is restricted. Review project memberships, roles, agent scopes and tokens against the current access list. Reapply removals and revocations since the snapshot. Rotate restored agent tokens if their status is uncertain. A new session secret invalidates browser sessions only.
3. Reopen HTTPS to users and agents after those checks pass. Keep the recovery directory and its new `.env.production` as the active deployment. Update backup jobs, service scripts and secret storage to use this directory and the saved `COMPOSE_PROJECT_NAME`. Run all future `nodera` commands there so they select the recovered volumes.

## Restart, upgrade and rotate secrets

Use `nodera down` followed by `nodera up -d --wait --wait-timeout 240` for a complete restart. Named volumes survive. **Never use `down -v` against a production project.** For an upgrade, take a backup, build the new release image and stop existing writers before restarting the stack. Check the migration log and verify a known item. For rollback after an incompatible migration, restore the previous archive into an isolated project with its matching application revision.

Changing `SESSION_SECRET` invalidates browser sessions. Coordinate changes to `WEB_CLIENT_SECRET` with the OIDC provider. For either change, update the env file and recreate the affected services with `nodera up -d --wait`. The migration job reconciles `DB_APP_PASSWORD` on startup. Rotate the admin password explicitly with `nodera exec db psql -U nodera_admin -d nodera` and `\password nodera_admin` during maintenance and immediately update `DB_ADMIN_PASSWORD` in the private file. PostgreSQL only applies `POSTGRES_PASSWORD` when initializing an empty volume.

## Reproduce the production smoke check

Use a disposable Linux runner with Docker, ports 80 and 443 free and the repository's Node and pnpm versions.

```bash
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium
bash scripts/production-smoke.sh
```

The workflow uses a random Compose project and generated test secrets. It mounts a short-lived test certificate and a disposable Keycloak realm only through [the CI overlay](../deploy/test/compose.yaml). It checks denied and accepted logins, CSRF, project creation, authenticated MCP initialization, identity persistence, owner protection, database privileges and restoration to a separate database. It also retries item creation after a full container restart and compares the item ID and receipt with the original. Evidence is written to `artifacts/production`. The script removes only the disposable project and its volumes.
