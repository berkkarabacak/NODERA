import { PrismaClient } from "@prisma/client";

export { Prisma, PrismaClient } from "@prisma/client";
export type Database = PrismaClient;
export type Transaction = PrismaClient;

export function createDatabase(): PrismaClient {
  return new PrismaClient({
    log:
      process.env.NODE_ENV === "test" ? ["warn", "error"] : ["warn", "error"],
  });
}
