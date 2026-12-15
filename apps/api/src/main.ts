import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { PrismaClient } from "@nodera/db";
import { readEnvironment } from "@nodera/core";
import { AppModule } from "./app.module.js";
import { HttpFilter } from "./http.filter.js";

const config = readEnvironment();
const app = await NestFactory.create(AppModule, {
  logger: ["log", "warn", "error"],
});
app.enableCors({
  origin: config.allowedOrigins,
  credentials: true,
  allowedHeaders: [
    "content-type",
    "authorization",
    "x-csrf-token",
    "mcp-protocol-version",
    "mcp-session-id",
    "last-event-id",
  ],
  exposedHeaders: [
    "mcp-session-id",
    "mcp-protocol-version",
    "www-authenticate",
  ],
});
app.useGlobalFilters(new HttpFilter());
const url = new URL(config.apiOrigin);
await app.listen(
  Number(process.env.API_BIND_PORT ?? (url.port || 3001)),
  process.env.API_BIND_HOST ?? url.hostname,
);
console.log(`Nodera API listening at ${config.apiOrigin}`);

let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  const database = app.get(PrismaClient);
  await app.close();
  await database.$disconnect();
}
process.once("SIGTERM", () => void close().then(() => process.exit(0)));
process.once("SIGINT", () => void close().then(() => process.exit(0)));
