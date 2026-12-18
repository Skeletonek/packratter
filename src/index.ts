import { buildServer } from './server.js';
import { applyMigrations, closeDatabase } from './db/index.js';
import { bootstrapAdmin } from './auth/bootstrap.js';
import { config } from './config.js';
import { startHousekeeping } from './lib/housekeeping.js';
import { scanToolchain } from './lib/toolchain.js';
import {
  findStaleDebIndexes,
  migrateDebPools,
  migrateGpgHomes,
  migrateKeyExpiryUnits,
  refreshKeyExpiries,
} from './lib/dataMigrations.js';
import { enqueueRebuild } from './jobs/queue.js';
import { resolve } from 'node:path';

async function main() {
  applyMigrations();
  migrateDebPools();
  migrateGpgHomes();
  migrateKeyExpiryUnits();
  refreshKeyExpiries();
  await bootstrapAdmin();
  startHousekeeping();

  const server = buildServer();
  // Surfacing the resolved paths makes a mispointed DATA_DIR (e.g. a relative
  // ./data landing inside the container filesystem) visible at boot.
  server.log.info(`data dir: ${resolve(config.DATA_DIR)}, gpg home: ${resolve(config.GPG_ROOT)}`);

  for (const [type, cap] of Object.entries(await scanToolchain())) {
    if (!cap.ok) {
      server.log.warn(
        `toolchain: ${type} repositories are disabled — missing tools: ${cap.missing.join(', ')}`,
      );
    }
  }

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      server.log.info(`received ${signal}, shutting down`);
      void server
        .close()
        .then(() => {
          try {
            closeDatabase();
          } catch (err) {
            server.log.warn({ err }, 'database close failed');
          }
          process.exit(0);
        })
        .catch(() => process.exit(0));
    });
  }

  await server.listen({ port: config.PORT, host: '0.0.0.0' });
  server.log.info(`Packratter listening on :${config.PORT}`);

  // Served deb indexes must not point at files that no longer exist — the
  // 0017 pool move left upgraded instances 404ing until the next manual
  // rebuild. Runs after the pool migration above; a rebuild clears it.
  const staleDeb = findStaleDebIndexes();
  if (staleDeb.length > 0) {
    server.log.info(
      `deb indexes reference missing files: rebuilding ${staleDeb.length} environment(s)`,
    );
    for (const { repoId, envId } of staleDeb) {
      await enqueueRebuild(repoId, envId);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
