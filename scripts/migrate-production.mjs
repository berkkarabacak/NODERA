import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";

const {
  DATABASE_URL: connectionString,
  DB_APP_PASSWORD: password,
  OWNER_SUBJECT: subject,
  OWNER_NAME: displayName,
  WORKSPACE_NAME: workspace,
  OIDC_ISSUER: issuer,
} = process.env;

const database = new URL(connectionString);
const provider = new URL(issuer);
const secret = /^[0-9a-f]{64}$/i;
if (
  process.env.NODE_ENV !== "production" ||
  database.username !== "nodera_admin" ||
  !secret.test(database.password) ||
  !secret.test(password) ||
  database.password === password
)
  throw new Error(
    "Set independent hex database passwords for the production migration and application roles.",
  );

if (
  provider.protocol !== "https:" ||
  provider.username ||
  provider.password ||
  provider.search ||
  provider.hash ||
  ["127.0.0.1", "localhost", "[::1]"].includes(provider.hostname) ||
  !subject?.trim() ||
  subject !== subject.trim() ||
  !displayName?.trim() ||
  !workspace?.trim()
)
  throw new Error(
    "Set a valid production issuer, owner subject, display name and workspace name.",
  );

execFileSync(
  process.execPath,
  [
    "node_modules/prisma/build/index.js",
    "migrate",
    "deploy",
    "--schema",
    "packages/db/prisma/schema.prisma",
  ],
  { stdio: "inherit" },
);

const client = new pg.Client({ connectionString });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("LOCK TABLE workspace IN EXCLUSIVE MODE");
  const existing = await client.query("SELECT 1 FROM workspace LIMIT 1");
  if (!existing.rowCount) {
    const workspaceId = randomUUID();
    const principalId = randomUUID();
    await client.query("INSERT INTO workspace (id,name) VALUES ($1,$2)", [
      workspaceId,
      workspace,
    ]);
    await client.query(
      "INSERT INTO principal (id,kind,display_name,issuer,subject) VALUES ($1,'human',$2,$3,$4)",
      [principalId, displayName, issuer, subject],
    );
    await client.query(
      "INSERT INTO membership (id,workspace_id,principal_id,role) VALUES ($1,$2,$3,'owner')",
      [randomUUID(), workspaceId, principalId],
    );
  } else {
    const owner = await client.query(
      `SELECT 1 FROM membership m JOIN principal p ON p.id=m.principal_id
        WHERE m.project_id IS NULL AND m.role='owner' AND p.kind='human'
        AND p.issuer=$1 AND p.subject=$2 AND p.revoked_at IS NULL`,
      [issuer, subject],
    );
    if (!owner.rowCount)
      throw new Error(
        "Existing workspace has no matching active owner. Check the configured issuer and subject. No new access was granted.",
      );
  }

  const role = await client.query(
    "SELECT 1 FROM pg_roles WHERE rolname='nodera_app'",
  );
  if (!role.rowCount) await client.query("CREATE ROLE nodera_app LOGIN");
  // Postgres utility statements do not accept query parameters. Quote via the server.
  const result = await client.query(
    "SELECT format('ALTER ROLE nodera_app PASSWORD %L', $1::text) AS sql",
    [password],
  );
  await client.query(result.rows[0].sql);
  await client.query(`
    GRANT USAGE ON SCHEMA public TO nodera_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO nodera_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO nodera_app;
    REVOKE ALL ON TABLE "_prisma_migrations" FROM nodera_app;
  `);
  await client.query("COMMIT");
  console.log(
    "Production migrations, application role and workspace owner verified.",
  );
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  await client.end();
}
