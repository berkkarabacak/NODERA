import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env"), quiet: true });
const defaults = {
  NODE_ENV: "development",
  DATABASE_URL:
    "postgresql://postgres:nodera_dev_password@127.0.0.1:55432/nodera",
  OIDC_ISSUER: "http://127.0.0.1:4010",
  OIDC_AUDIENCE: "nodera://api",
  WEB_CLIENT_ID: "nodera-web",
  WEB_CLIENT_SECRET: "dev-web-secret",
  SESSION_SECRET: "dev-session-secret-change-me",
  API_ORIGIN: "http://127.0.0.1:3001",
  WEB_ORIGIN: "http://127.0.0.1:3000",
  ALLOWED_ORIGINS:
    "http://127.0.0.1:3000,http://localhost:3000,http://127.0.0.1:7100,http://localhost:7100",
};
for (const [key, value] of Object.entries(defaults)) process.env[key] ??= value;
const command = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const result = spawnSync(command, process.argv.slice(2), {
  cwd: root,
  env: process.env,
  stdio: "inherit",
  shell: process.platform === "win32",
});
if (result.error) console.error(result.error);
process.exit(result.status ?? 1);
