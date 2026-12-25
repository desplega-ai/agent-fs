import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "../storage/src/schema.ts",
  out: "./drizzle",
  dialect: "sqlite",
});
