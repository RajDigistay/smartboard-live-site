// Postgres for the board's user directory. Attaching a Postgres store in Vercel sets POSTGRES_URL
// for you — that is the ONLY thing anyone has to do in Vercel. Users themselves are then added,
// removed and re-roled from the board's own Users panel, never from environment variables.
//
// The schema is created on demand (CREATE TABLE IF NOT EXISTS), so there is no migration step:
// the first request after a deploy builds anything missing. Safe to run concurrently.
//
// Tests inject a query function with setQuery() and run the very same SQL against PGlite.

let _query = null;        // injected by tests
let _pool = null;         // @vercel/postgres pool, created lazily in production

// fn(text, params) -> { rows: [...] }
function setQuery(fn) { _query = fn; _schema = null; }

async function query(text, params) {
  if (_query) return _query(text, params || []);
  if (!_pool) {
    if (!process.env.POSTGRES_URL) {
      const e = new Error("POSTGRES_URL is not set — attach a Postgres store to this Vercel project");
      e.noDb = true;
      throw e;
    }
    // Required lazily so a board with no database attached still reports a clean error
    // instead of failing to load the function at all.
    _pool = require("@vercel/postgres").createPool({ connectionString: process.env.POSTGRES_URL });
  }
  return _pool.query(text, params || []);
}

// All statements are IF NOT EXISTS, so this is idempotent and cheap to re-run. Kept to one
// promise per warm instance so concurrent requests don't each rebuild it.
let _schema = null;
function ensureSchema() {
  if (!_schema) _schema = (async () => {
    await query(`CREATE TABLE IF NOT EXISTS board_config (
      key   text PRIMARY KEY,
      value text NOT NULL
    )`);
    await query(`CREATE TABLE IF NOT EXISTS board_users (
      id              bigserial PRIMARY KEY,
      email           text NOT NULL UNIQUE,
      name            text NOT NULL DEFAULT '',
      role            text NOT NULL DEFAULT 'member',
      pass_hash       text NOT NULL,
      must_change     boolean NOT NULL DEFAULT true,
      active          boolean NOT NULL DEFAULT true,
      created_at      timestamptz NOT NULL DEFAULT now(),
      created_by      text NOT NULL DEFAULT '',
      last_login_at   timestamptz,
      pass_changed_at timestamptz,
      token_epoch     bigint NOT NULL DEFAULT 0
    )`);
    // Login attempts back the rate limit. Rows older than the window are pruned on write.
    await query(`CREATE TABLE IF NOT EXISTS board_login_attempts (
      id    bigserial PRIMARY KEY,
      email text NOT NULL DEFAULT '',
      ip    text NOT NULL DEFAULT '',
      ok    boolean NOT NULL,
      at    timestamptz NOT NULL DEFAULT now()
    )`);
    await query(`CREATE INDEX IF NOT EXISTS board_login_attempts_email_at ON board_login_attempts (email, at DESC)`);
    await query(`CREATE INDEX IF NOT EXISTS board_login_attempts_ip_at ON board_login_attempts (ip, at DESC)`);
    // Lower-case uniqueness: emails are normalised before every read and write, and this stops a
    // second row sneaking in with different capitalisation if one ever isn't.
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS board_users_email_lower ON board_users (lower(email))`);
  })().catch((e) => { _schema = null; throw e; });
  return _schema;
}

// A small key/value table, used for the session signing secret so that it doesn't need to be
// another thing someone has to set by hand.
async function configGet(key) {
  await ensureSchema();
  const r = await query("SELECT value FROM board_config WHERE key = $1", [key]);
  return (r.rows && r.rows[0] && r.rows[0].value) || null;
}
// First writer wins: concurrent cold starts all end up agreeing on one value.
async function configSetOnce(key, value) {
  await ensureSchema();
  await query("INSERT INTO board_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING", [key, value]);
  return configGet(key);
}

module.exports = { query, ensureSchema, configGet, configSetOnce, setQuery };
