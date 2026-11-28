// The postgres database provider. The host runs one Postgres cluster as a managed child process,
// started only when an installed server's manifest asks for it, with its data under /data. Each
// database the manifests name gets an owner role (LOGIN CREATEROLE, not a superuser) whose
// password the host generates and keeps; the server receives DATABASE_URL for that owner. Several
// servers may name the same database (an API and its worker) and then share it.
//
// The cluster listens on 127.0.0.1 only and is never routed, so nothing outside the add-on can
// reach it. Before a Home Assistant backup the add-on runs `node src/backup.mjs`, which writes a
// pg_dumpall file; the live data directory is excluded from backups and rebuilt from that file
// when it is missing.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { DATA, log, readJson, sleep, writeJson } from './util.mjs';

const run = promisify(execFile);
const SUPERUSER = 'postgres';
const START_TIMEOUT_MS = 60_000;
export const PG_DIR = path.join(DATA, 'postgres');
export const PG_DUMP = path.join(DATA, 'postgres-backup.sql');
const ROLES_FILE = path.join(DATA, 'postgres-roles.json');

/** Database names come from manifests: lowercase letters, digits and "_" only. */
export const DB_NAME_RE = /^[a-z][a-z0-9_]{0,40}$/;
export const dbNameFor = (manifest) => manifest.database.name || manifest.name.replaceAll('-', '_');

/** Debian's postgresql package installs to /usr/lib/postgresql/<major>/bin; elsewhere use PATH. */
export function findBinDir() {
  if (process.env.HOST_PG_BIN) return process.env.HOST_PG_BIN;
  const root = '/usr/lib/postgresql';
  try {
    const majors = readdirSync(root).filter((d) => /^\d+$/.test(d)).sort((a, b) => b - a);
    for (const m of majors) if (existsSync(path.join(root, m, 'bin', 'postgres'))) return path.join(root, m, 'bin');
  } catch {}
  try {
    return path.dirname(execFileSync('sh', ['-c', 'command -v postgres'], { encoding: 'utf8' }).trim());
  } catch {
    return null;
  }
}

export function createPostgres({
  dir = PG_DIR,
  port = Number(process.env.HOST_PG_PORT) || 5432,
  binDir = findBinDir(),
  socketDir = process.env.HOST_PG_SOCKET_DIR || `/tmp/ha-server-host-pg-${port}`,
} = {}) {
  const bin = (name) => path.join(binDir || '', name);
  // Postgres refuses to run as root. In the add-on (root) it runs as the postgres user the
  // Debian package creates; in local runs it runs as whoever runs the host.
  const asRoot = process.getuid?.() === 0;
  let ids = null;
  const runAs = () => {
    if (!asRoot) return {};
    if (!ids) ids = { uid: Number(execFileSync('id', ['-u', SUPERUSER], { encoding: 'utf8' })), gid: Number(execFileSync('id', ['-g', SUPERUSER], { encoding: 'utf8' })) };
    return ids;
  };
  const own = (p) => {
    if (asRoot) chownSync(p, runAs().uid, runAs().gid);
  };

  let child = null;
  let starting = null;
  let state = 'off'; // off | starting | ready | failed
  let detail = '';
  let roles = readJson(ROLES_FILE, {}); // database -> { role, password }
  const tail = [];

  function record(d) {
    for (const line of String(d).split('\n').filter((l) => l.trim())) tail.push(`${new Date().toISOString()} ${line}`);
    if (tail.length > 500) tail.splice(0, tail.length - 500);
  }

  /** Run SQL as the superuser over the local socket. Values go in as psql variables, never spliced. */
  async function psql(sql, { db = 'postgres', vars = {} } = {}) {
    const args = ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', socketDir, '-p', String(port), '-U', SUPERUSER, '-d', db];
    for (const [k, v] of Object.entries(vars)) args.push('-v', `${k}=${v}`);
    const { stdout } = await run(bin('psql'), [...args, '-c', sql], { env: { PATH: process.env.PATH }, ...runAs() });
    return stdout.trim();
  }
  // psql does not expand variables inside -c, so statements that need them are fed on stdin.
  async function psqlScript(script, { db = 'postgres', vars = {} } = {}) {
    const args = ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', socketDir, '-p', String(port), '-U', SUPERUSER, '-d', db];
    for (const [k, v] of Object.entries(vars)) args.push('-v', `${k}=${v}`);
    return new Promise((resolve, reject) => {
      const p = spawn(bin('psql'), args, { env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'pipe'], ...runAs() });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('error', reject);
      p.on('exit', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err.trim() || `psql exited ${code}`))));
      p.stdin.end(script);
    });
  }

  async function initCluster() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    own(dir);
    // Local socket: trust, and the socket directory is readable by the postgres user only.
    // TCP on 127.0.0.1: password (scram) for the per-database owners.
    await run(bin('initdb'), ['-D', dir, '-U', SUPERUSER, '-E', 'UTF8', '--locale=C', '--auth-local=trust', '--auth-host=scram-sha-256'], { env: { PATH: process.env.PATH }, ...runAs() });
  }

  async function waitAccepting() {
    const until = Date.now() + START_TIMEOUT_MS;
    let last = '';
    while (Date.now() < until) {
      if (!child) throw new Error(`postgres exited during startup: ${tail.slice(-3).join(' | ') || 'no output'}`);
      try {
        await psql('select 1');
        return;
      } catch (err) {
        last = err.message;
      }
      await sleep(500);
    }
    throw new Error(`postgres did not accept connections within ${START_TIMEOUT_MS / 1000}s: ${last}`);
  }

  async function restoreDump() {
    if (!existsSync(PG_DUMP)) return;
    log('postgres', 'restoring the cluster from the last backup dump');
    await run(bin('psql'), ['-X', '-q', '-v', 'ON_ERROR_STOP=0', '-h', socketDir, '-p', String(port), '-U', SUPERUSER, '-d', 'postgres', '-f', PG_DUMP], { env: { PATH: process.env.PATH }, ...runAs(), maxBuffer: 64 * 1024 * 1024 });
  }

  async function startCluster() {
    if (!binDir || !existsSync(bin('postgres'))) throw new Error('postgres is not installed in this host image');
    const fresh = !existsSync(path.join(dir, 'PG_VERSION'));
    if (fresh) await initCluster();
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    own(socketDir);
    chmodSync(socketDir, 0o700);
    // A stale pid file from an unclean stop blocks startup; the process it names is gone because
    // the whole add-on (and with it every child) restarted.
    rmSync(path.join(dir, 'postmaster.pid'), { force: true });
    const p = spawn(bin('postgres'), ['-D', dir, '-p', String(port), '-k', socketDir, '-c', 'listen_addresses=127.0.0.1', '-c', 'max_connections=60', '-c', 'shared_buffers=64MB'], {
      env: { PATH: process.env.PATH, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
      ...runAs(),
    });
    child = p;
    p.stdout.on('data', record);
    p.stderr.on('data', record);
    p.on('exit', (code, signal) => {
      if (child === p) child = null;
      if (p.stopping) return;
      state = 'failed';
      detail = `postgres exited (${signal || `code ${code}`})`;
      log('postgres', detail);
    });
    p.on('error', (err) => {
      record(err.message);
      if (child === p) child = null;
    });
    await waitAccepting();
    if (fresh) await restoreDump();
    log('postgres', `ready on 127.0.0.1:${port}`);
  }

  /** Start the cluster if it is not running. Safe to call from many places at once. */
  async function ensureReady() {
    if (state === 'ready' && child) return;
    if (!starting) {
      state = 'starting';
      detail = 'starting';
      starting = startCluster()
        .then(() => {
          state = 'ready';
          detail = '';
        })
        .catch((err) => {
          state = 'failed';
          detail = err.message;
          throw err;
        })
        .finally(() => (starting = null));
    }
    return starting;
  }

  // Servers that share a database (an API and its worker) start at the same time; provisioning one
  // database twice at once races on its owner role, so calls for the same database run in turn.
  const queues = new Map();
  function provision(database) {
    if (!DB_NAME_RE.test(database)) return Promise.reject(new Error(`"${database}" is not a valid database name`));
    const next = (queues.get(database) || Promise.resolve()).catch(() => {}).then(() => provisionNow(database));
    queues.set(database, next);
    return next;
  }

  /** Create (or confirm) the database and its owner role. Returns the env to inject. */
  async function provisionNow(database) {
    await ensureReady();
    let r = roles[database];
    if (!r) {
      r = { role: `${database}_owner`, password: randomBytes(24).toString('hex') };
      roles = { ...roles, [database]: r };
      writeJson(ROLES_FILE, roles, { mode: 0o600 });
    }
    // Idempotent: create or reset the owner, then create the database if it is missing. CREATEROLE
    // lets the owner make the server's own runtime roles; it never gets SUPERUSER or BYPASSRLS.
    await psqlScript(
      `select format('create role %I', :'role') where not exists (select 1 from pg_roles where rolname = :'role') \\gexec
select format('alter role %I with login createrole nosuperuser nocreatedb nobypassrls password %L', :'role', :'pw') \\gexec
select format('create database %I owner %I', :'db', :'role') where not exists (select 1 from pg_database where datname = :'db') \\gexec
select format('alter database %I owner to %I', :'db', :'role') \\gexec
select format('revoke all on database %I from public', :'db') \\gexec
`,
      { vars: { role: r.role, pw: r.password, db: database } },
    );
    return envFor(database);
  }

  function envFor(database) {
    const r = roles[database];
    if (!r || state !== 'ready') return null;
    const url = `postgres://${encodeURIComponent(r.role)}:${encodeURIComponent(r.password)}@127.0.0.1:${port}/${encodeURIComponent(database)}`;
    return { DATABASE_PROVIDER: 'postgres', DATABASE_URL: url };
  }

  /** Drop a database and its owner (used when a server is removed with its data). */
  async function deprovision(database) {
    const r = roles[database];
    if (!r) return;
    await ensureReady();
    await psqlScript(
      `select format('drop database if exists %I with (force)', :'db') \\gexec
select format('drop role if exists %I', :'role') \\gexec
`,
      { vars: { db: database, role: r.role } },
    );
    const { [database]: _gone, ...rest } = roles;
    roles = rest;
    writeJson(ROLES_FILE, roles, { mode: 0o600 });
  }

  /** Write a consistent dump of the whole cluster (roles included) for Home Assistant backups. */
  // Works from a separate process too (the backup hook): it only needs the cluster's socket.
  async function backup(file = PG_DUMP) {
    if (!existsSync(path.join(dir, 'PG_VERSION'))) return { ok: true, detail: 'no cluster, nothing to dump' };
    const tmp = `${file}.tmp`;
    const { stdout } = await run(bin('pg_dumpall'), ['-h', socketDir, '-p', String(port), '-U', SUPERUSER, '--clean', '--if-exists'], {
      env: { PATH: process.env.PATH },
      ...runAs(),
      maxBuffer: 1024 * 1024 * 1024,
    });
    writeFileSync(tmp, stdout, { mode: 0o600 });
    renameSync(tmp, file);
    return { ok: true, detail: `${Math.round(stdout.length / 1024)} KB` };
  }

  async function stop() {
    const p = child;
    if (!p) return;
    p.stopping = true;
    child = null;
    state = 'off';
    const exited = new Promise((r) => (p.exitCode !== null || p.signalCode !== null ? r() : p.once('exit', r)));
    p.kill('SIGINT'); // fast shutdown: rolls back open transactions, writes a clean checkpoint
    await Promise.race([exited, sleep(20_000)]);
    if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  }

  return {
    available: () => !!binDir && existsSync(bin('postgres')),
    ensureReady,
    provision,
    deprovision,
    envFor,
    backup,
    stop,
    logs: () => [...tail],
    status: () => ({ state, detail, port, databases: Object.keys(roles) }),
  };
}
