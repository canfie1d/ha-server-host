// The postgres provider against a real cluster: provisioning, owner rights, isolation between
// databases, the manifest key, and the backup dump that rebuilds a missing cluster.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const work = mkdtempSync(path.join(tmpdir(), 'hsh-pg-'));
process.env.DATA_DIR = work;
const PORT = 25432 + Math.floor(Math.random() * 1000);
const { createPostgres, findBinDir, PG_DIR, PG_DUMP } = await import('../src/lib/postgres.mjs');
const { validateManifest, normalizeManifest } = await import('../src/lib/manifest.mjs');

const binDir = findBinDir();
const skip = binDir ? false : 'postgres is not installed';
let pg;

/** Run SQL as a provisioned owner over TCP with its password, the way a server connects. */
async function asOwner(env, sql) {
  const { stdout } = await run(path.join(binDir, 'psql'), ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', env.DATABASE_URL, '-c', sql]);
  return stdout.trim();
}

before(() => {
  if (skip) return;
  pg = createPostgres({ port: PORT, socketDir: path.join(tmpdir(), `hsh-pg-sock-${PORT}`) });
});

after(async () => {
  await pg?.stop();
  rmSync(work, { recursive: true, force: true });
});

test('the manifest accepts a postgres database and rejects bad ones', () => {
  const base = { manifestVersion: 1, name: 'my-api', start: 'node x.mjs', port: 3000, health: { heartbeat: '/h', health: '/h' } };
  assert.deepEqual(validateManifest({ ...base, database: { provider: 'postgres' } }), []);
  assert.equal(normalizeManifest({ ...base, database: { provider: 'postgres' } }).database.name, 'my_api');
  assert.equal(normalizeManifest({ ...base, database: { provider: 'postgres', name: 'shared' } }).database.name, 'shared');
  assert.equal(normalizeManifest(base).database, null);
  assert.match(validateManifest({ ...base, database: { provider: 'mysql' } }).join(), /provider/);
  assert.match(validateManifest({ ...base, database: { provider: 'postgres', name: 'Bad-Name' } }).join(), /database.name/);
  assert.match(
    validateManifest({ ...base, database: { provider: 'postgres' }, settings: [{ env: 'DATABASE_URL', label: 'x' }] }).join(),
    /set by the host's database/,
  );
});

test('provision starts the cluster and returns an owner URL that works', { skip }, async () => {
  const env = await pg.provision('app_one');
  assert.equal(env.DATABASE_PROVIDER, 'postgres');
  assert.match(env.DATABASE_URL, new RegExp(`^postgres://app_one_owner:[0-9a-f]{48}@127\\.0\\.0\\.1:${PORT}/app_one$`));
  assert.equal(pg.status().state, 'ready');
  assert.equal(await asOwner(env, 'select current_database()'), 'app_one');
  // The owner can create the server's own roles and tables, but is not a superuser.
  assert.equal(await asOwner(env, "select rolsuper::text || ',' || rolcreaterole::text || ',' || rolbypassrls::text from pg_roles where rolname = current_user"), 'false,true,false');
  await asOwner(env, "create role app_one_runtime login password 'x' nosuperuser; create table t (id int); insert into t values (1)");
  assert.equal(await asOwner(env, 'select count(*) from t'), '1');
});

test('provision is idempotent and keeps the same password', { skip }, async () => {
  const a = await pg.provision('app_one');
  const b = await pg.provision('app_one');
  assert.equal(a.DATABASE_URL, b.DATABASE_URL);
  assert.equal(await asOwner(b, 'select count(*) from t'), '1');
});

test('provisioning the same database from two servers at once works', { skip }, async () => {
  const [a, b] = await Promise.all([pg.provision('app_shared'), pg.provision('app_shared')]);
  assert.equal(a.DATABASE_URL, b.DATABASE_URL);
  await pg.deprovision('app_shared');
});

test('one database owner cannot reach another database', { skip }, async () => {
  const one = await pg.provision('app_one');
  const two = await pg.provision('app_two');
  const intoTwo = one.DATABASE_URL.replace(/\/app_one$/, '/app_two');
  await assert.rejects(asOwner({ DATABASE_URL: intoTwo }, 'select 1'), /permission denied/);
  assert.equal(await asOwner(two, 'select current_user'), 'app_two_owner');
});

test('bad database names are refused', { skip }, async () => {
  await assert.rejects(pg.provision('x; drop'), /not a valid database name/);
});

test('deprovision drops the database and its owner', { skip }, async () => {
  const env = await pg.provision('app_two');
  await pg.deprovision('app_two');
  await assert.rejects(asOwner(env, 'select 1'), /authentication failed|does not exist/);
  assert.deepEqual(pg.status().databases, ['app_one']);
});

test('a backup dump rebuilds a missing cluster', { skip }, async () => {
  const before = await pg.provision('app_one');
  const r = await pg.backup();
  assert.equal(r.ok, true);
  assert.ok(existsSync(PG_DUMP));
  await pg.stop();
  rmSync(PG_DIR, { recursive: true, force: true });
  const after = await pg.provision('app_one');
  assert.equal(after.DATABASE_URL, before.DATABASE_URL);
  assert.equal(await asOwner(after, 'select count(*) from t'), '1');
});
