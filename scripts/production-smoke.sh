#!/usr/bin/env bash
# Linux only. Uses a unique disposable Compose project, DNS aliases and local TLS.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
SMOKE_DIR=$(mktemp -d)
export SMOKE_DIR
export COMPOSE_PROJECT_NAME="nodera-smoke-$(openssl rand -hex 8)"
export NODERA_BIND_ADDRESS=127.0.0.1 NODERA_HOST=nodera.test
export OIDC_ISSUER=https://issuer.nodera.test/realms/nodera
export OIDC_AUDIENCE=nodera://api WEB_CLIENT_ID=nodera-web
export OWNER_SUBJECT=2438e8e3-7a32-403e-a5a2-68b83139a80f
export OWNER_NAME="Production Owner" WORKSPACE_NAME="Smoke workspace"
for name in WEB_CLIENT_SECRET SESSION_SECRET DB_ADMIN_PASSWORD DB_APP_PASSWORD SMOKE_PASSWORD; do
  export "$name=$(openssl rand -hex 32)"
done

compose() {
  docker compose --env-file /dev/null -f compose.production.yaml -f deploy/test/compose.yaml "$@"
}
cleanup() {
  local code=$?
  if ((code)); then
    compose ps --all || true
    compose logs --tail=45 migrate api worker web gateway issuer || true
  fi
  compose down -v --remove-orphans || true
  rm -f "$SMOKE_DIR"/{tls.key,tls.crt,nodera-realm.json,nodera.dump,owner-guard.log}
  rmdir "$SMOKE_DIR"
}
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=nodera.test' \
  -addext 'subjectAltName=DNS:nodera.test,DNS:issuer.nodera.test' \
  -keyout "$SMOKE_DIR/tls.key" -out "$SMOKE_DIR/tls.crt" 2>/dev/null
SMOKE_SPKI=$(openssl x509 -in "$SMOKE_DIR/tls.crt" -noout -pubkey |
  openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A)
export SMOKE_SPKI
cat > "$SMOKE_DIR/nodera-realm.json" <<EOF
{
  "realm": "nodera", "enabled": true, "sslRequired": "external",
  "clients": [{
    "clientId": "$WEB_CLIENT_ID", "protocol": "openid-connect",
    "publicClient": false, "secret": "$WEB_CLIENT_SECRET",
    "redirectUris": ["https://nodera.test/auth/callback"],
    "attributes": { "pkce.code.challenge.method": "S256" }
  }],
  "users": [
    {"id": "$OWNER_SUBJECT", "username":"owner", "firstName":"Production", "lastName":"Owner", "email":"owner@nodera.test", "emailVerified":true, "enabled":true,
     "credentials":[{"type":"password", "value":"$SMOKE_PASSWORD", "temporary":false}]},
    {"username":"outsider", "firstName":"Test", "lastName":"Outsider", "email":"outsider@nodera.test", "emailVerified":true, "enabled":true,
     "credentials":[{"type":"password", "value":"$SMOKE_PASSWORD", "temporary":false}]}
  ]
}
EOF
chmod 644 "$SMOKE_DIR/tls.crt" "$SMOKE_DIR/nodera-realm.json"
mkdir -p artifacts/production
compose config --quiet
compose build migrate
compose up --detach --wait --wait-timeout 240
compose ps --all
node scripts/production-browser.mjs create
# Recreate all containers from the retained volumes, including a second migration run.
compose down
compose up --detach --wait --wait-timeout 240
node scripts/production-browser.mjs verify
if compose run --rm -T -e OWNER_SUBJECT=unprovisioned migrate > "$SMOKE_DIR/owner-guard.log" 2>&1; then
  echo "Unexpectedly accepted a replacement owner." >&2
  exit 1
fi
grep -Fq 'Existing workspace has no matching active owner' "$SMOKE_DIR/owner-guard.log"

compose exec -T db pg_dump -U nodera_admin -Fc --no-acl --no-owner nodera > "$SMOKE_DIR/nodera.dump"
compose exec -T db createdb -U nodera_admin -T template0 restore_test
compose exec -T db pg_restore -U nodera_admin --single-transaction --no-acl --no-owner -d restore_test < "$SMOKE_DIR/nodera.dump"
query() {
  compose exec -T db psql -U nodera_admin -XAt -v ON_ERROR_STOP=1 -d "$1" -c "$2"
}
test "$(query restore_test "SELECT count(*) FROM project WHERE key='SMOKE'")" = 1
test "$(query restore_test "SELECT count(*) FROM work_item")" = 1
test "$(query restore_test "SELECT count(*) FROM membership WHERE role='owner'")" = 1
test "$(query nodera "SELECT rolsuper OR rolcreatedb OR rolcreaterole FROM pg_roles WHERE rolname='nodera_app'")" = f
test "$(query nodera "SELECT has_table_privilege('nodera_app','_prisma_migrations','UPDATE')")" = f
printf '%s\n' 'PostgreSQL archive restored and owner, project, item and application role verified.' | tee artifacts/production/restore.txt
