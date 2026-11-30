import "dotenv/config";
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    // Not env(): `prisma generate` must work at build time without a database URL.
    url: process.env["DATABASE_URL"] ?? "",
  },
});
