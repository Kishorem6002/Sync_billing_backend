import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/prisma/client";

export type Db = PrismaClient;

export function createPrisma(databaseUrl: string, poolMax: number): PrismaClient {
  const adapter = new PrismaPg({
    connectionString: databaseUrl,
    max: poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // Guard rail: no single statement may run away with a connection.
    statement_timeout: 15_000,
    application_name: "sync-billing",
    // The adapter sends DateTime parameters without a UTC offset, so PostgreSQL reads them in
    // the session time zone. Pin the session to UTC so every stored instant is correct
    // regardless of the server's configured TimeZone (a local install may be Asia/Calcutta).
    options: "-c TimeZone=UTC",
  });
  return new PrismaClient({ adapter });
}
