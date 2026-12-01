import { readEnvironment } from "@nodera/core";
import { createDatabase } from "@nodera/db";

readEnvironment();
const db = createDatabase();
await db.$queryRaw`SELECT 1`;
console.log("Nodera worker ready; PostgreSQL connectivity verified.");

let closing = false;
const interval = setInterval(async () => {
  if (closing) return;
  try {
    await db.$queryRaw`SELECT 1`;
  } catch (error) {
    console.error("Worker database heartbeat failed.", error);
    process.exitCode = 1;
    clearInterval(interval);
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
