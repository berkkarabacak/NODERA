import { writeFile } from "node:fs/promises";
import { createDatabase } from "@nodera/db";

const db = createDatabase();
async function heartbeat() {
  await db.$queryRaw`SELECT 1`;
  if (process.env.WORKER_HEARTBEAT_FILE)
    await writeFile(process.env.WORKER_HEARTBEAT_FILE, String(Date.now()));
}
await heartbeat();
console.log("Nodera worker ready; PostgreSQL connectivity verified.");

let closing = false;
const interval = setInterval(async () => {
  if (closing) return;
  try {
    await heartbeat();
  } catch (error) {
    console.error("Worker database heartbeat failed.", error);
    await close();
    process.exit(1);
  }
}, 5000);

async function close() {
  if (closing) return;
  closing = true;
  clearInterval(interval);
  await db.$disconnect();
  console.log("Nodera worker stopped cleanly.");
}
process.once("SIGTERM", () => void close().then(() => process.exit(0)));
process.once("SIGINT", () => void close().then(() => process.exit(0)));
