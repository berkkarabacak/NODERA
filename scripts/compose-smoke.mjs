import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { stopChild, waitFor } from "./processes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env"), quiet: true });
const evidence = path.join(root, "artifacts", "compose");
const work = path.join(root, "artifacts", "compose-work");
fs.rmSync(evidence, { recursive: true, force: true });
fs.mkdirSync(evidence, { recursive: true });
fs.mkdirSync(work, { recursive: true });
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const composeProject = process.env.COMPOSE_PROJECT_NAME;
if (!composeProject || !/^[a-z0-9][a-z0-9_-]*$/.test(composeProject))
  throw new Error("An isolated, valid COMPOSE_PROJECT_NAME is required.");

const redact = (value) =>
  String(value)
    .replace(/postgresql:\/\/[^\s@]+@/gi, "postgresql://[redacted]@")
    .replace(/(bearer\s+)[a-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(
      /((?:secret|token|password|cookie)["'\s:=]+)[^\s,"'}]+/gi,
      "$1[redacted]",
    )
    .replace(
      /dev-(?:web|session|planner|revoked|outsider|short)[a-z-]*/g,
      "[redacted]",
    )
    .replace(/nodera_dev_password/g, "[redacted]");

function command(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    cwd: root,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
    shell: process.platform === "win32" && executable === pnpm,
  });
  if (result.error) throw result.error;
  if (options.allowFailure) return result;
  if (result.status !== 0)
    throw new Error(
      redact(
        `${executable} ${args.join(" ")} failed (${result.status}).\n${result.stdout}\n${result.stderr}`,
      ),
    );
  if (options.inherit && result.stdout) process.stdout.write(result.stdout);
  if (options.inherit && result.stderr) process.stderr.write(result.stderr);
  return result;
}

async function healthyContainer(service) {
  const id = command("docker", ["compose", "ps", "-q", service], {
    allowFailure: true,
  });
  const container = id.stdout.trim();
  if (id.status !== 0 || !container) return false;
  const result = command(
    "docker",
    ["inspect", "--format", "{{.State.Health.Status}}", container],
    { allowFailure: true },
  );
  return result.status === 0 && result.stdout.trim() === "healthy";
}

async function httpStatus(url, redirect = "follow") {
  const response = await fetch(url, {
    redirect,
    signal: AbortSignal.timeout(5000),
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, ok: response.ok, body };
}

let app;
let appOutput = "";
let status = "failed";
let failure = null;
const startedAt = new Date().toISOString();
try {
  await waitFor(
    async () =>
      (await healthyContainer("db")) && (await healthyContainer("identity")),
    "healthy Compose PostgreSQL and OIDC containers",
    180_000,
  );
  const services = command("docker", ["compose", "config", "--services"])
    .stdout.trim()
    .split(/\r?\n/);
  if (!services.includes("db") || !services.includes("identity"))
    throw new Error("The Compose project does not contain db and identity.");

  app = spawn(pnpm, ["dev"], {
    cwd: root,
    env: process.env,
    shell: process.platform === "win32",
    detached: process.platform !== "win32",
  });
  const capture = (chunk) => {
    appOutput += chunk.toString();
    process.stdout.write(chunk);
  };
  app.stdout.on("data", capture);
  app.stderr.on("data", capture);
  const appExited = new Promise((resolve) => app.once("exit", resolve));
  let exited = false;
  void appExited.then(() => {
    exited = true;
  });

  await waitFor(
    async () => {
      if (exited) throw new Error(redact(appOutput));
      const [live, ready, web, issuer] = await Promise.all([
        httpStatus(`${process.env.API_ORIGIN}/health/live`),
        httpStatus(`${process.env.API_ORIGIN}/health/ready`),
        fetch(`${process.env.WEB_ORIGIN}/projects`, {
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        }),
        httpStatus(`${process.env.OIDC_ISSUER}/health/live`),
      ]);
      return (
        live.ok &&
        ready.ok &&
        ready.body?.database === "connected" &&
        web.status >= 300 &&
        web.status < 400 &&
        issuer.ok &&
        issuer.body?.service === "nodera-identity"
      );
    },
    "the Compose-backed browser, API, and issuer",
    180_000,
  );
  await waitFor(
    () =>
      appOutput.includes(
        "Nodera worker ready; PostgreSQL connectivity verified.",
      ),
    "the API-adjacent worker startup and its database check",
  );
  if (!appOutput.includes("Reusing the healthy OIDC issuer"))
    throw new Error("pnpm dev did not reuse the Compose OIDC issuer.");

  const browserReport = path.join(work, "browser.json");
  command(pnpm, ["exec", "playwright", "test", "tests/e2e/compose.spec.ts"], {
    inherit: true,
    env: {
      PLAYWRIGHT_JSON: browserReport,
      PLAYWRIGHT_OUTPUT: path.join(work, "playwright"),
    },
  });
  const browser = JSON.parse(fs.readFileSync(browserReport, "utf8"));
  if (browser.stats.expected !== 1 || browser.stats.unexpected !== 0)
    throw new Error("The Compose browser sign-in did not pass exactly once.");

  const databaseRow = command("docker", [
    "compose",
    "exec",
    "-T",
    "db",
    "psql",
    "-U",
    "postgres",
    "-d",
    "nodera",
    "-At",
    "-c",
    "SELECT current_database(), current_setting('server_version'), (SELECT count(*) FROM principal);",
  ]).stdout.trim();
  const [database, serverVersion, principals] = databaseRow.split("|");
  if (database !== "nodera" || Number(principals) < 1)
    throw new Error(
      "The seeded application schema was not found in Compose PostgreSQL.",
    );

  let finalHealth;
  await waitFor(
    async () => {
      const health = await Promise.all([
        httpStatus(`${process.env.API_ORIGIN}/health/live`),
        httpStatus(`${process.env.API_ORIGIN}/health/ready`),
        httpStatus(`${process.env.OIDC_ISSUER}/health/live`),
      ]);
      const [live, ready, identity] = health;
      if (
        !live.ok ||
        !ready.ok ||
        ready.body?.database !== "connected" ||
        !identity.ok ||
        identity.body?.service !== "nodera-identity"
      )
        return false;
      finalHealth = health;
      return true;
    },
    "a stable final API, database, and issuer health observation",
    30_000,
  );
  const [live, ready, identity] = finalHealth;
  status = "passed";
  const summary = {
    status,
    startedAt,
    observedAt: new Date().toISOString(),
    runner: "Docker-enabled CI runner",
    githubRunId: process.env.GITHUB_RUN_ID ?? null,
    githubRunAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
    composeProject,
    documentedCommands: [
      "cp .env.example .env",
      "docker compose up -d --build --wait db identity",
      "pnpm db:migrate",
      "pnpm db:seed",
      "pnpm dev",
    ],
    composeServices: services,
    database: {
      container: "db",
      database,
      serverVersion,
      seededPrincipalCount: Number(principals),
    },
    identity: { ...identity, issuer: process.env.OIDC_ISSUER },
    api: { live, ready },
    worker: {
      started: true,
      log: "Nodera worker ready; PostgreSQL connectivity verified.",
    },
    reusedExternalIdentity: true,
    browserSignIn: {
      passed: true,
      identity: "mira",
      tests: browser.stats.expected,
    },
    secrets:
      "No credentials, cookies, tokens, or connection URLs are included.",
  };
  fs.writeFileSync(
    path.join(evidence, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
  );
  console.log(
    `Compose smoke PASSED: PostgreSQL ${serverVersion}, OIDC, browser sign-in, API health, and worker startup.`,
  );
  console.log(`Sanitized Compose evidence: ${JSON.stringify(summary)}`);
} catch (error) {
  failure = redact(error.stack ?? error);
  fs.writeFileSync(path.join(evidence, "failure.txt"), `${failure}\n`);
  const diagnostics = command("docker", ["compose", "ps"], {
    allowFailure: true,
  });
  fs.writeFileSync(
    path.join(evidence, "compose-ps.txt"),
    redact(`${diagnostics.stdout}\n${diagnostics.stderr}`),
  );
  console.error(failure);
  process.exitCode = 1;
} finally {
  await stopChild(app, { processGroup: process.platform !== "win32" });
  fs.rmSync(work, { recursive: true, force: true });
}
