// Postgres on the published app, PGlite when this file is used locally without DATABASE_URL.
const { readdir, readFile } = require('fs/promises');
const path = require('path');

const databaseUrl = (process.env.DATABASE_URL || '').trim();
const published = (process.env.CURSOR_APP_ID || '').trim() !== '';
const cache = globalThis;
const migrationsDir = path.join(__dirname, '..', 'migrations');

async function sql(text, params = []) {
  if (databaseUrl) {
    if (!cache.dbPool) {
      const { Pool } = require('pg');
      cache.dbPool = new Pool({ connectionString: databaseUrl, max: 5 });
    }
    return (await cache.dbPool.query(text, params)).rows;
  }
  const building = process.env.npm_lifecycle_event === 'build';
  if (published && !building) {
    throw new Error('DATABASE_URL is not set: declare the database in cursor-app.json and publish again');
  }
  if (!cache.dbLocal) {
    cache.dbLocal = startLocal().catch((error) => {
      cache.dbLocal = undefined;
      throw error;
    });
  }
  return (await (await cache.dbLocal).query(text, params)).rows;
}

async function startLocal() {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite(process.env.NODE_ENV === 'production' ? undefined : path.join(__dirname, '..', '.pglite'));
  try {
    await db.exec('create table if not exists schema_migrations (name text primary key)');
    const done = new Set((await db.query('select name from schema_migrations')).rows.map((row) => row.name));
    const files = (await readdir(migrationsDir).catch(() => [])).filter((file) => file.endsWith('.sql')).sort();
    for (const file of files.filter((name) => !done.has(name))) {
      const migration = await readFile(path.join(migrationsDir, file), 'utf8');
      await db.exec(migration);
      await db.query('insert into schema_migrations (name) values ($1)', [file]);
    }
    return db;
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}

async function loadViewerSettings(viewer) {
  const rows = await sql('select url, token, ca_file, proxy from gitlab_settings where viewer = $1', [viewer]);
  const row = rows[0];
  if (!row) return { url: '', token: '', caFile: '', proxy: '' };
  return { url: row.url || '', token: row.token || '', caFile: row.ca_file || '', proxy: row.proxy || '' };
}

async function saveViewerSettings(viewer, settings) {
  await sql(
    `insert into gitlab_settings (viewer, url, token, ca_file, proxy)
     values ($1, $2, $3, $4, $5)
     on conflict (viewer) do update set
       url = excluded.url,
       token = excluded.token,
       ca_file = excluded.ca_file,
       proxy = excluded.proxy`,
    [viewer, settings.url || '', settings.token || '', settings.caFile || '', settings.proxy || ''],
  );
}

module.exports = { sql, loadViewerSettings, saveViewerSettings };
