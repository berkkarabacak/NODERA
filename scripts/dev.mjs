import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { nodeCommand, pipeLogs, stopChild } from "./processes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env"), quiet: true });
const args = process.argv.slice(2);
const option = (name, fallback) =>
  args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const port = Number(option("--port", process.env.PORT ?? "3000"));
const host = option("--host", "127.0.0.1");
const webOrigin = `http://${host}:${port}`;
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const run = (command, commandArgs) => {
  const result = spawnSync(command, commandArgs, {
    cwd: root,
    env: process.env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} ${commandArgs.join(" ")} failed.`);
};
run(pnpm, ["build:packages"]);
run(pnpm, ["--filter", "@nodera/api", "build"]);
run(process.execPath, ["scripts/services.mjs", "start"]);
run(pnpm, ["db:migrate"]);
run(pnpm, ["db:seed"]);
const env = {
  ...process.env,
  WEB_ORIGIN: webOrigin,
  API_ORIGIN: process.env.API_ORIGIN ?? "http://127.0.0.1:3001",
  ALLOWED_ORIGINS: `${webOrigin},http://localhost:${port},http://127.0.0.1:3000,http://127.0.0.1:7100`,
};
const children = [
  ["identity", ["--import", "tsx", "src/main.ts"]],
  ["api", ["dist/main.js"]],
  ["worker", ["--import", "tsx", "src/main.ts"]],
  [
    "web",
    [
      path.join(root, "apps/web/node_modules/next/dist/bin/next"),
      "dev",
      "--hostname",
      host,
      "--port",
      String(port),
    ],
  ],
].map(([name, commandArgs]) => {
  const child = nodeCommand(commandArgs, {
    cwd: path.join(root, "apps", name),
    env,
  });
  pipeLogs(child, name);
  return child;
});
console.log(`Nodera web: ${webOrigin}`);
console.log(`Nodera API: ${env.API_ORIGIN}`);
console.log(
  `Nodera OIDC: ${process.env.OIDC_ISSUER ?? "http://127.0.0.1:4010"}`,
);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await Promise.all(children.map(stopChild));
}
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => void close().then(() => process.exit(0)));
for (const child of children)
  child.once("exit", (code) => {
    if (!closing && code) void close().then(() => process.exit(code));
  });
