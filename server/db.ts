import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "@shared/schema";

const isProduction = process.env.NODE_ENV === "production";

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 10_000,
  ssl: isProduction ? { rejectUnauthorized: false } : false,
});

// pg removes disconnected idle clients. Handle the event so Node stays up.
pool.on("error", (error) => {
  console.error("[db] idle client disconnected:", error.message);
});

export const db = drizzle(pool, { schema });
