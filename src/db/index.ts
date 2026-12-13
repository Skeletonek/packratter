import { DatabaseSync } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';

const dbPath = `${config.DATA_DIR}/db.sqlite`;
mkdirSync(config.DATA_DIR, { recursive: true });

export const sqlite = new DatabaseSync(dbPath);

sqlite.exec('PRAGMA journal_mode = WAL;');
sqlite.exec('PRAGMA foreign_keys = ON;');

export const db = drizzle({ client: sqlite });

/** Checkpoint and close so db.sqlite alone is a complete snapshot for backups. */
export function closeDatabase(): void {
  sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  sqlite.close();
}

export function applyMigrations(): void {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS _migrations (
    name TEXT PRIMARY KEY,
    applied_at INTEGER NOT NULL DEFAULT (unixepoch())
  );`);

  const migrationsDir = join(import.meta.dirname, 'migrations');
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  const appliedRows = sqlite.prepare('SELECT name FROM _migrations').all() as { name: string }[];
  const applied = new Set(appliedRows.map((row) => row.name));

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    sqlite.exec(sql);
    sqlite.prepare('INSERT INTO _migrations (name) VALUES (?)').run(file);
  }

  seedSsoConfig();
}

// The runtime-editable SSO configuration is seeded exactly once: an empty
// table plus complete SSO_* env vars become its first row, after which the
// row wins and later .env changes are inert.
function seedSsoConfig(): void {
  if (!config.SSO_ISSUER || !config.SSO_CLIENT_ID || !config.SSO_CLIENT_SECRET) return;
  sqlite
    .prepare(
      `INSERT INTO sso_config
         (id, enabled, issuer, client_id, client_secret, scopes, admin_claim, admin_value, auto_create, require_verified_email, seeded_from_env)
       SELECT 'default', 1, ?, ?, ?, ?, ?, ?, ?, ?, 1
       WHERE NOT EXISTS (SELECT 1 FROM sso_config)`,
    )
    .run(
      config.SSO_ISSUER,
      config.SSO_CLIENT_ID,
      config.SSO_CLIENT_SECRET,
      config.SSO_SCOPES ?? 'openid profile email',
      config.SSO_ADMIN_CLAIM ?? null,
      config.SSO_ADMIN_VALUE ?? null,
      config.SSO_AUTO_CREATE ? 1 : 0,
      config.SSO_REQUIRE_VERIFIED_EMAIL ? 1 : 0,
    );
}
