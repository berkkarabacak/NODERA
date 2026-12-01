import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nodeCommand, pipeLogs, stopChild, waitFor } from "./processes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const token = process.env.TEST_STACK_TOKEN;
if (!token || process.env.NODE_ENV !== "test")
  throw new Error("TEST_STACK_TOKEN and NODE_ENV=test are required.");
const children = new Map();
const ready = new Set();
let restarting = false;

function start(name) {
  const serviceDirectory = path.join(root, "apps", name);
  const sources = {
    identity: ["--import", "tsx", "src/main.ts"],
    api: ["dist/main.js"],
    worker: ["--import", "tsx", "src/main.ts"],
    web: [
      path.join(serviceDirectory, "node_modules/next/dist/bin/next"),
      "dev",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(new URL(process.env.WEB_ORIGIN).port),
    ],
  };
  const child = nodeCommand(sources[name], {
    cwd: serviceDirectory,
    env: process.env,
  });
  children.set(name, child);
  child.stdout?.on("data", (chunk) => {
    if (
      chunk
        .toString()
        .includes(name === "worker" ? "worker ready" : "listening at")
    )
      ready.add(name);
  });
  pipeLogs(child, name);
  child.once("exit", () => ready.delete(name));
  return child;
}

async function restartApiAndWorker() {
  restarting = true;
  try {
    await Promise.all(
      ["api", "worker"].map(async (name) => {
        await stopChild(children.get(name));
        ready.delete(name);
        start(name);
      }),
    );
    await waitFor(async () => {
      const response = await fetch(`${process.env.API_ORIGIN}/health/ready`);
      return response.ok && ready.has("worker") && ready.has("api");
    }, "restarted API and worker");
    return {
      restarted: true,
      apiPid: children.get("api").pid,
      workerPid: children.get("worker").pid,
    };
  } finally {
    restarting = false;
  }
}

for (const name of ["identity", "api", "worker", "web"]) start(name);
const control = http.createServer((request, response) => {
  void (async () => {
    if (request.headers["x-test-control-token"] !== token) {
      response.writeHead(403).end();
      return;
    }
    if (
      request.method === "POST" &&
      request.url === "/restart" &&
      !restarting
    ) {
      response.setHeader("content-type", "application/json");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(await restartApiAndWorker()));
      return;
    }
    if (request.url === "/status") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ready: [...ready],
          restarting,
          pids: Object.fromEntries(
            [...children].map(([name, child]) => [name, child.pid]),
          ),
        }),
      );
      return;
    }
    response.writeHead(404).end();
  })().catch((error) => {
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: error.message }));
  });
});
control.listen(4920, "127.0.0.1", () =>
  console.log("Test stack control listening at http://127.0.0.1:4920"),
);
async function close() {
  control.close();
  await Promise.all([...children.values()].map(stopChild));
}
process.once("SIGINT", () => void close().then(() => process.exit(0)));
process.once("SIGTERM", () => void close().then(() => process.exit(0)));
