import { spawn } from "node:child_process";
import path from "node:path";

export function nodeCommand(args, options = {}) {
  return spawn(process.execPath, args, { ...options, shell: false });
}

export function packageBinary(root, packagePath, executable) {
  return path.join(root, packagePath, "node_modules", executable);
}

export function pipeLogs(child, name) {
  child.stdout?.on("data", (chunk) =>
    process.stdout.write(`[${name}] ${chunk}`),
  );
  child.stderr?.on("data", (chunk) =>
    process.stderr.write(`[${name}] ${chunk}`),
  );
}

export async function stopChild(child, { processGroup = false } = {}) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const terminate = (signal) => {
    if (processGroup && process.platform !== "win32")
      process.kill(-child.pid, signal);
    else child.kill(signal);
  };
  const timeout = setTimeout(() => terminate("SIGKILL"), 5000);
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
    });
    await new Promise((resolve) => {
      killer.once("error", resolve);
      killer.once("close", resolve);
    });
  } else {
    terminate("SIGTERM");
  }
  await exited;
  clearTimeout(timeout);
}

export async function waitFor(check, description, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(
    `Timed out waiting for ${description}${lastError ? `: ${lastError.message}` : "."}`,
  );
}
