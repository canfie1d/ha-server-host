// Run by the Supervisor before a Home Assistant backup (config.yaml backup_pre). Dumps the
// Postgres cluster to /data/postgres-backup.sql so the backup holds a consistent copy; the live
// data directory is excluded. A failed dump keeps the previous file and does not block the backup.
import { createPostgres } from './lib/postgres.mjs';

try {
  const r = await createPostgres().backup();
  console.log(`[postgres] backup dump: ${r.detail}`);
} catch (err) {
  console.error(`[postgres] backup dump failed, keeping the previous dump: ${err.message}`);
}
