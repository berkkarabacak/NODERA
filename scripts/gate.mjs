import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";
import { pipeLogs, stopChild, waitFor } from "./processes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env"), quiet: true });
const milestone = process.argv[2]?.toUpperCase();
const manifest = JSON.parse(
  fs.readFileSync(path.join(root, "tests/gates.json"), "utf8"),
);
if (!milestone || !manifest[milestone])
  throw new Error(
    `Unknown gate ${milestone ?? "(missing)"}. Choose ${Object.keys(manifest).join(", ")}.`,
  );
const suites = manifest[milestone];
for (const [kind, files] of Object.entries(suites)) {
  if (!Array.isArray(files) || files.length === 0)
    throw new Error(`Gate ${milestone} has an empty ${kind} manifest.`);
  for (const file of files)
    if (!fs.existsSync(path.join(root, file)))
      throw new Error(`Gate manifest file is missing: ${file}`);
}
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const artifacts = path.join(root, "artifacts", "gates", milestone);
fs.rmSync(artifacts, { recursive: true, force: true });
fs.mkdirSync(artifacts, { recursive: true });
const databaseName = `nodera_${milestone.toLowerCase()}_gate`;
if (!/^nodera_(?:m\d+|mvp)_gate$/.test(databaseName))
  throw new Error("Unsafe test database name.");
const baseUrl = new URL(
  process.env.DATABASE_URL ??
    "postgresql://postgres:nodera_dev_password@127.0.0.1:55432/nodera",
);
const databaseUrl = new URL(baseUrl);
databaseUrl.pathname = `/${databaseName}`;
const adminUrl = new URL(baseUrl);
adminUrl.pathname = "/postgres";
const env = {
  ...process.env,
  NODE_ENV: "test",
  DATABASE_URL: databaseUrl.toString(),
  TEST_DATABASE_URL: databaseUrl.toString(),
  OIDC_ISSUER: process.env.OIDC_ISSUER ?? "http://127.0.0.1:4010",
  API_ORIGIN: process.env.API_ORIGIN ?? "http://127.0.0.1:3001",
  WEB_ORIGIN: process.env.WEB_ORIGIN ?? "http://127.0.0.1:3000",
  TREE_PAGE_SIZE: process.env.TREE_PAGE_SIZE ?? "2",
  ALLOWED_ORIGINS:
    process.env.ALLOWED_ORIGINS ??
    "http://127.0.0.1:3000,http://localhost:3000,http://127.0.0.1:7100,http://localhost:7100",
  TEST_STACK_TOKEN: randomBytes(24).toString("base64url"),
  EVIDENCE_DIR: artifacts,
};
let stack;
let failureProbe = false;
const counts = { unit: 0, integration: 0, e2e: 0, total: 0 };
const run = (args, options = {}) => {
  const result = spawnSync(pnpm, args, {
    cwd: root,
    env: options.env ?? env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${pnpm} ${args.join(" ")} exited with ${result.status ?? "unknown"}.`,
    );
};
const resetDatabase = async (dropOnly = false) => {
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    await client.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [databaseName],
    );
    await client.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    if (!dropOnly) await client.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await client.end();
  }
};

try {
  if (milestone === "M0") {
    const probe = path.join(root, "tests/unit/__intentional_failure.spec.ts");
    fs.writeFileSync(
      probe,
      "import { expect, test } from 'vitest';\ntest('intentional gate-runner failure probe', () => { expect(true).toBe(false); });\n",
    );
    try {
      const result = spawnSync(
        pnpm,
        [
          "exec",
          "vitest",
          "run",
          "--config",
          "vitest.config.ts",
          "tests/unit/__intentional_failure.spec.ts",
        ],
        {
          cwd: root,
          env,
          stdio: "inherit",
          shell: process.platform === "win32",
        },
      );
      if (result.error) throw result.error;
      if (result.status === 0)
        throw new Error(
          "The intentional failing assertion unexpectedly passed.",
        );
      failureProbe = true;
      console.log(
        "Failure probe observed a nonzero exit as required; restoring the passing manifest.",
      );
    } finally {
      fs.rmSync(probe, { force: true });
    }
  }
  await resetDatabase();
  run(["db:migrate"]);
  run(["db:seed"]);
  run(["build:packages"]);
  run(["--filter", "@nodera/api", "build"]);
  stack = spawn(process.execPath, ["scripts/test-stack.mjs"], {
    cwd: root,
    env,
  });
  pipeLogs(stack, "stack");
  await waitFor(
    async () => {
      const [api, identity, web, status] = await Promise.all([
        fetch(`${env.API_ORIGIN}/health/ready`),
        fetch(`${env.OIDC_ISSUER}/health/live`),
        fetch(env.WEB_ORIGIN, { redirect: "manual" }),
        fetch("http://127.0.0.1:4920/status", {
          headers: { "x-test-control-token": env.TEST_STACK_TOKEN },
        }).then((response) => response.json()),
      ]);
      return (
        api.ok &&
        identity.ok &&
        web.status < 400 &&
        status.ready.includes("worker") &&
        status.ready.includes("api")
      );
    },
    "web, API, worker, identity, and PostgreSQL",
    180_000,
  );

  for (const [kind, files] of Object.entries(suites)) {
    if (kind !== "unit") continue;
    const report = path.join(artifacts, `${kind}.json`);
    run([
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.config.ts",
      "--reporter=json",
      `--outputFile=${report}`,
      ...files,
    ]);
    const result = JSON.parse(fs.readFileSync(report, "utf8"));
    if (
      !result.numTotalTests ||
      result.numTotalTests < 1 ||
      result.numFailedTests
    )
      throw new Error(`${kind} test count/assertion gate failed.`);
    counts[kind] = result.numTotalTests;
  }
  const e2eReport = path.join(artifacts, "e2e.json");
  run(["exec", "playwright", "test", ...suites.e2e], {
    env: {
      ...env,
      PLAYWRIGHT_JSON: e2eReport,
      PLAYWRIGHT_OUTPUT: path.join(artifacts, "playwright"),
    },
  });
  const browserResult = JSON.parse(fs.readFileSync(e2eReport, "utf8"));
  if (!browserResult.stats?.expected || browserResult.stats.unexpected)
    throw new Error("Playwright test count/assertion gate failed.");
  counts.e2e = browserResult.stats.expected;
  if (suites.integration?.length) {
    const report = path.join(artifacts, "integration.json");
    run([
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.integration.config.ts",
      "--reporter=json",
      `--outputFile=${report}`,
      ...suites.integration,
    ]);
    const result = JSON.parse(fs.readFileSync(report, "utf8"));
    if (
      !result.numTotalTests ||
      result.numTotalTests < 1 ||
      result.numFailedTests
    )
      throw new Error("integration test count/assertion gate failed.");
    counts.integration = result.numTotalTests;
  }
  counts.total = counts.unit + counts.integration + counts.e2e;
  fs.writeFileSync(
    path.join(artifacts, "summary.json"),
    JSON.stringify(
      {
        milestone,
        status: "passed",
        runId: randomUUID(),
        counts,
        failureProbe,
        manifest: suites,
        services: ["web", "API", "worker", "OIDC issuer", "PostgreSQL"],
        observedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  console.log(
    `Gate ${milestone} PASSED: ${counts.total} tests (${counts.unit} unit, ${counts.integration} integration, ${counts.e2e} browser).`,
  );
} catch (error) {
  fs.writeFileSync(
    path.join(artifacts, "failure.txt"),
    `${error.stack ?? error}\n`,
  );
  console.error(error);
  process.exitCode = 1;
} finally {
  await stopChild(stack);
  await resetDatabase(true).catch((error) =>
    console.error(`Test database cleanup failed: ${error.message}`),
  );
}
