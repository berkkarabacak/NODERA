import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const action = process.argv[2] ?? "start";
const portableBin =
  process.env.PG_BIN ?? path.resolve(root, "../.tools/postgresql/pgsql/bin");
const executable = (name) =>
  path.join(portableBin, process.platform === "win32" ? `${name}.exe` : name);
const data = path.join(root, ".local", "postgres");
const hasDocker =
  spawnSync("docker", ["--version"], {
    stdio: "ignore",
    shell: process.platform === "win32",
  }).status === 0;
const run = (command, args) => {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    env: process.env,
  });
  if (result.status !== 0)
    throw new Error(
      `${path.basename(command)} exited with ${result.status ?? "unknown"}.`,
    );
};

if (hasDocker) {
  if (action === "start")
    run("docker", ["compose", "up", "-d", "--wait", "db", "identity"]);
  else if (action === "stop")
    run("docker", ["compose", "stop", "db", "identity"]);
  else run("docker", ["compose", "ps"]);
} else {
  if (!fs.existsSync(executable("pg_ctl"))) {
    throw new Error(
      "Docker is unavailable and no portable PostgreSQL was found. Start db/identity with Compose or set PG_BIN.",
    );
  }
  if (action === "start") {
    fs.mkdirSync(path.join(root, ".local"), { recursive: true });
    if (!fs.existsSync(path.join(data, "PG_VERSION"))) {
      const passwordFile = path.join(root, ".local", "pg-password");
      fs.writeFileSync(passwordFile, "nodera_dev_password\n", { mode: 0o600 });
      run(executable("initdb"), [
        "-D",
        data,
        "-U",
        "postgres",
        "--auth=scram-sha-256",
        `--pwfile=${passwordFile}`,
        "--encoding=UTF8",
        "--locale=C",
      ]);
      fs.rmSync(passwordFile, { force: true });
    }
    const ready = spawnSync(
      executable("pg_isready"),
      ["-h", "127.0.0.1", "-p", "55432"],
      { stdio: "ignore" },
    );
    if (ready.status !== 0)
      run(executable("pg_ctl"), [
        "-D",
        data,
        "-l",
        path.join(root, ".local", "postgres.log"),
        "-o",
        "-p 55432 -h 127.0.0.1",
        "start",
      ]);
    console.log(
      "Portable PostgreSQL is ready at 127.0.0.1:55432. Start the identity app with pnpm dev.",
    );
  } else if (action === "stop") {
    if (fs.existsSync(path.join(data, "PG_VERSION")))
      run(executable("pg_ctl"), ["-D", data, "stop", "-m", "fast"]);
  } else {
    run(executable("pg_isready"), ["-h", "127.0.0.1", "-p", "55432"]);
  }
}
