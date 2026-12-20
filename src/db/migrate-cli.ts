import { postgresDb } from "./db.js";
import { migrate } from "./migrate.js";

const url = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_ADMIN_URL or DATABASE_URL");
  process.exit(1);
}
const db = postgresDb(url);
try {
  const ran = await migrate(db);
  console.log(ran.length ? `Applied: ${ran.join(", ")}` : "Database is up to date");
} finally {
  await db.close();
}
