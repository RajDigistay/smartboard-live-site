// Email + password sign-in for the board, backed by Postgres.
//
// Shape of it:
//   • Passwords are stored as scrypt hashes (node's own crypto, no dependency), never reversible.
//   • A successful sign-in returns a signed session token. The password is sent ONCE, at sign-in;
//     every later request carries only the token, in an Authorization: Bearer header.
//   • Tokens are stateless (HMAC-signed) but carry the user's token_epoch, so changing or resetting
//     a password invalidates every token that user already had.
//   • Role and active flag are re-read from the database (cached ~30s per warm instance), so a
//     deactivation or role change takes effect without anyone signing out.
//   • Sign-in is rate limited per email and per IP, because this board sits on a public URL.
//
// Nothing here needs an environment variable per person: the directory is rows in Postgres,
// managed from the board's Users panel. The only env vars are POSTGRES_URL, and the two optional
// BOOTSTRAP_* ones used to create (or recover) the first super admin.

const crypto = require("crypto");
const db = require("./_db");
const { normRole, isAdmin, isSuperAdmin, normEmail, looksLikeEmail, publicUser } = require("./_users");

// ---------------------------------------------------------------- passwords
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
const MIN_PASSWORD = 10;

const scrypt = (pw, salt) => new Promise((res, rej) =>
  crypto.scrypt(String(pw), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p },
    (e, key) => (e ? rej(e) : res(key))));

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), key.toString("base64")].join("$");
}

// Constant-time, and never throws on a malformed stored value — it just fails to verify.
async function verifyPassword(pw, stored) {
  try {
    const p = String(stored || "").split("$");
    if (p.length !== 6 || p[0] !== "scrypt") return false;
    const salt = Buffer.from(p[4], "base64");
    const want = Buffer.from(p[5], "base64");
    const key = await new Promise((res, rej) =>
      crypto.scrypt(String(pw), salt, want.length, { N: +p[1], r: +p[2], p: +p[3] },
        (e, k) => (e ? rej(e) : res(k))));
    return key.length === want.length && crypto.timingSafeEqual(key, want);
  } catch (e) { return false; }
}

function passwordProblem(pw) {
  const s = String(pw == null ? "" : pw);
  if (s.length < MIN_PASSWORD) return "Use at least " + MIN_PASSWORD + " characters";
  if (s.length > 200) return "That password is too long";
  if (!s.trim()) return "Use at least " + MIN_PASSWORD + " characters";
  return "";
}

// Unambiguous alphabet: no O/0, l/1/I — these get read aloud and typed by hand.
const TEMP_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
function generateTempPassword(len) {
  const n = len || 14;
  const out = [];
  while (out.length < n) {
    for (const b of crypto.randomBytes(n * 2)) {
      if (b < 256 - (256 % TEMP_ALPHABET.length)) out.push(TEMP_ALPHABET[b % TEMP_ALPHABET.length]);
      if (out.length >= n) break;
    }
  }
  return out.join("");
}

// ---------------------------------------------------------------- session tokens
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;   // 7 days; password change/reset cuts it short
const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

let _secret = null;
async function sessionSecret() {
  if (_secret) return _secret;
  // Generated once and kept in the database, so it is not one more thing to set by hand and it
  // stays the same across deploys (tokens survive a redeploy).
  let v = await db.configGet("session_secret");
  if (!v) v = await db.configSetOnce("session_secret", crypto.randomBytes(32).toString("base64"));
  _secret = Buffer.from(v, "base64");
  return _secret;
}

async function signToken(user) {
  const payload = { u: String(user.id), e: normEmail(user.email), k: Number(user.token_epoch || 0), x: Date.now() + TOKEN_TTL_MS };
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.createHmac("sha256", await sessionSecret()).update(body).digest();
  return body + "." + b64u(sig);
}

// Signature + expiry only. Whether the user still exists, is active and what role they hold is a
// database question, answered by authenticate() — never trusted from the token.
async function readToken(token) {
  try {
    const [body, sig] = String(token || "").split(".");
    if (!body || !sig) return null;
    const want = crypto.createHmac("sha256", await sessionSecret()).update(body).digest();
    const got = unb64u(sig);
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    const p = JSON.parse(unb64u(body).toString("utf8"));
    if (!p || !p.u || !p.x || Date.now() > Number(p.x)) return null;
    return p;
  } catch (e) { return null; }
}

// ---------------------------------------------------------------- user lookups
const USER_CACHE_MS = 30000;
const _userCache = new Map();   // id -> { at, row }

async function userById(id, maxAgeMs) {
  const key = String(id);
  const hit = _userCache.get(key);
  const maxAge = maxAgeMs == null ? USER_CACHE_MS : maxAgeMs;
  if (hit && Date.now() - hit.at < maxAge) return hit.row;
  await db.ensureSchema();
  const r = await db.query("SELECT * FROM board_users WHERE id = $1", [key]);
  const row = (r.rows && r.rows[0]) || null;
  _userCache.set(key, { at: Date.now(), row });
  return row;
}
async function userByEmail(email) {
  await db.ensureSchema();
  const r = await db.query("SELECT * FROM board_users WHERE lower(email) = $1", [normEmail(email)]);
  return (r.rows && r.rows[0]) || null;
}
function forgetUser(id) { _userCache.delete(String(id)); }

// The board's own team list (the ticket Owner dropdown): every active user, by name.
async function activeUserNames() {
  await db.ensureSchema();
  const r = await db.query("SELECT name, email FROM board_users WHERE active ORDER BY lower(name)");
  const seen = new Set(); const out = [];
  (r.rows || []).forEach((u) => {
    const nm = String(u.name || "").trim() || normEmail(u.email);
    if (nm && !seen.has(nm)) { seen.add(nm); out.push(nm); }
  });
  return out;
}

// ---------------------------------------------------------------- authenticating a request
function bearer(req) {
  const h = (req && req.headers) || {};
  const a = String(h.authorization || h.Authorization || "");
  const m = a.match(/^Bearer\s+(.+)$/i);
  if (m) return m[1].trim();
  return String(h["x-board-token"] || "").trim();
}

// Returns { ok:true, user } or { ok:false, status, error }. The ONLY way any endpoint should
// decide who is calling.
async function authenticate(req) {
  const token = bearer(req);
  if (!token) return { ok: false, status: 401, error: "Sign in to use the board" };
  const p = await readToken(token);
  if (!p) return { ok: false, status: 401, error: "Your session has expired — sign in again" };
  const row = await userById(p.u);
  if (!row) return { ok: false, status: 401, error: "This account no longer exists" };
  if (!row.active) return { ok: false, status: 403, error: "This account has been deactivated" };
  if (Number(row.token_epoch || 0) !== Number(p.k || 0)) {
    return { ok: false, status: 401, error: "Your password changed — sign in again" };
  }
  return { ok: true, user: row, actor: publicUser(row) };
}

// ---------------------------------------------------------------- rate limiting
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_EMAIL = 8;         // wrong passwords for one account before it pauses
const MAX_PER_IP = 30;           // wrong passwords from one address, across accounts

function clientIp(req) {
  const h = (req && req.headers) || {};
  const xf = String(h["x-forwarded-for"] || "").split(",")[0].trim();
  return xf || String(h["x-real-ip"] || "") || "";
}

async function loginBlocked(email, ip) {
  await db.ensureSchema();
  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  const r = await db.query(
    `SELECT
       count(*) FILTER (WHERE lower(email) = $1) AS by_email,
       count(*) FILTER (WHERE ip = $2 AND $2 <> '') AS by_ip
     FROM board_login_attempts
     WHERE NOT ok AND at > $3`, [normEmail(email), String(ip || ""), since]);
  const row = (r.rows && r.rows[0]) || {};
  const byEmail = Number(row.by_email || 0), byIp = Number(row.by_ip || 0);
  if (byEmail >= MAX_PER_EMAIL) return { blocked: true, scope: "email", retryAfterSec: Math.ceil(WINDOW_MS / 1000) };
  if (byIp >= MAX_PER_IP) return { blocked: true, scope: "ip", retryAfterSec: Math.ceil(WINDOW_MS / 1000) };
  return { blocked: false, byEmail, byIp };
}

async function recordAttempt(email, ip, ok) {
  await db.ensureSchema();
  await db.query("INSERT INTO board_login_attempts (email, ip, ok) VALUES ($1, $2, $3)",
    [normEmail(email), String(ip || ""), !!ok]);
  if (ok) {
    // A correct password clears that account's failures, so one person fumbling their password
    // doesn't leave themselves locked out for the rest of the window.
    await db.query("DELETE FROM board_login_attempts WHERE lower(email) = $1 AND NOT ok", [normEmail(email)]);
  }
  // Opportunistic prune so the table can't grow without bound.
  if (Math.random() < 0.02) {
    await db.query("DELETE FROM board_login_attempts WHERE at < $1",
      [new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()]).catch(() => {});
  }
}

// ---------------------------------------------------------------- first super admin / recovery
// Runs only while there is NO active super admin. Normally inert; if everyone is somehow locked
// out, setting the two BOOTSTRAP_* variables and signing in restores access.
async function bootstrapIfNeeded() {
  await db.ensureSchema();
  const r = await db.query("SELECT count(*)::int AS n FROM board_users WHERE active AND role = 'superadmin'");
  if (Number((r.rows && r.rows[0] && r.rows[0].n) || 0) > 0) return { done: false, reason: "a super admin already exists" };

  const email = normEmail(process.env.BOOTSTRAP_SUPERADMIN_EMAIL || "");
  const pw = process.env.BOOTSTRAP_SUPERADMIN_PASSWORD || "";
  if (!email || !pw) return { done: false, reason: "no BOOTSTRAP_SUPERADMIN_EMAIL / BOOTSTRAP_SUPERADMIN_PASSWORD set" };
  if (!looksLikeEmail(email)) return { done: false, reason: "BOOTSTRAP_SUPERADMIN_EMAIL is not an email address" };
  if (passwordProblem(pw)) return { done: false, reason: "BOOTSTRAP_SUPERADMIN_PASSWORD: " + passwordProblem(pw) };

  const hash = await hashPassword(pw);
  const name = (process.env.BOOTSTRAP_SUPERADMIN_NAME || email.split("@")[0]).trim();
  await db.query(
    `INSERT INTO board_users (email, name, role, pass_hash, must_change, active, created_by)
     VALUES ($1, $2, 'superadmin', $3, true, true, 'bootstrap')
     ON CONFLICT (email) DO UPDATE
       SET role = 'superadmin', active = true, pass_hash = EXCLUDED.pass_hash,
           must_change = true, token_epoch = board_users.token_epoch + 1`,
    [email, name, hash]);
  const row = await userByEmail(email);
  if (row) forgetUser(row.id);
  return { done: true, email: email };
}

// ---------------------------------------------------------------- sign in
async function login(req, email, password) {
  const e = normEmail(email), ip = clientIp(req);
  if (!e || !password) return { ok: false, status: 400, error: "Enter your email and password" };

  // Before the first sign-in ever, this is what creates the first super admin.
  await bootstrapIfNeeded().catch(() => {});

  const gate = await loginBlocked(e, ip);
  if (gate.blocked) {
    return { ok: false, status: 429, retryAfterSec: gate.retryAfterSec,
      error: gate.scope === "email"
        ? "Too many wrong passwords for this account. Try again in 15 minutes, or ask the super admin to reset it."
        : "Too many sign-in attempts from this network. Try again in 15 minutes." };
  }

  const row = await userByEmail(e);
  // Same wording and comparable work whether or not the account exists, so this can't be used to
  // find out who has an account.
  const good = row && row.active ? await verifyPassword(password, row.pass_hash) : await verifyPassword(password, "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
  if (!row || !row.active || !good) {
    await recordAttempt(e, ip, false);
    return { ok: false, status: 401, error: "That email and password don't match" };
  }

  await recordAttempt(e, ip, true);
  await db.query("UPDATE board_users SET last_login_at = now() WHERE id = $1", [row.id]);
  forgetUser(row.id);
  return { ok: true, token: await signToken(row), user: publicUser(row) };
}

// ---------------------------------------------------------------- changing your own password
async function changeOwnPassword(user, currentPassword, newPassword) {
  const problem = passwordProblem(newPassword);
  if (problem) return { ok: false, status: 400, error: problem };
  // Someone still on a one-time password has already proved they hold it: the session token in
  // their hand was minted by that password moments ago, and nothing else issues one. Asking for
  // it a second time proves nothing, and it invites the browser's password manager to autofill
  // a stored credential over the field. For a voluntary change the check still earns its keep,
  // because it stops a walk-up on an unattended signed-in session.
  if (!user.must_change) {
    if (!(await verifyPassword(currentPassword, user.pass_hash))) {
      // 400, not 401. A 401 here is indistinguishable from an expired session, so the client
      // clears the token and drops to the sign-in screen — which sends the person round the
      // same loop instead of showing them what was actually wrong.
      return { ok: false, status: 400, error: "Your current password isn't right" };
    }
  }
  if (await verifyPassword(newPassword, user.pass_hash)) {
    return { ok: false, status: 400, error: "That's the same as your current password" };
  }
  const hash = await hashPassword(newPassword);
  // Bumping token_epoch signs out this account's other sessions, including the one that was
  // handed the temporary password.
  await db.query(
    `UPDATE board_users SET pass_hash = $1, must_change = false, pass_changed_at = now(),
            token_epoch = token_epoch + 1 WHERE id = $2`, [hash, user.id]);
  forgetUser(user.id);
  const row = await userById(user.id, 0);
  return { ok: true, token: await signToken(row), user: publicUser(row) };
}

// ---------------------------------------------------------------- managing users (super admin)
async function listUsers() {
  await db.ensureSchema();
  const r = await db.query("SELECT * FROM board_users ORDER BY active DESC, lower(name), lower(email)");
  return (r.rows || []).map(publicUser);
}

async function countActiveSuperAdmins(exceptId) {
  const r = await db.query(
    "SELECT count(*)::int AS n FROM board_users WHERE active AND role = 'superadmin' AND ($1::text IS NULL OR id <> $1::bigint)",
    [exceptId == null ? null : String(exceptId)]);
  return Number((r.rows && r.rows[0] && r.rows[0].n) || 0);
}

async function createUser(actor, input) {
  const email = normEmail(input && input.email);
  const name = String((input && input.name) || "").trim() || email.split("@")[0];
  const role = normRole(input && input.role);
  if (!looksLikeEmail(email)) return { ok: false, status: 400, error: "Enter a valid email address" };
  await db.ensureSchema();
  if (await userByEmail(email)) return { ok: false, status: 409, error: "Someone already has that email address" };

  const temp = generateTempPassword();
  const hash = await hashPassword(temp);
  const r = await db.query(
    `INSERT INTO board_users (email, name, role, pass_hash, must_change, active, created_by)
     VALUES ($1, $2, $3, $4, true, true, $5) RETURNING *`,
    [email, name, role, hash, normEmail(actor.email)]);
  // Shown to the super admin once, to pass on. It is a hash from here on, so it cannot be shown again
  // — only reset.
  return { ok: true, user: publicUser(r.rows[0]), tempPassword: temp };
}

async function updateUser(actor, input) {
  const id = String((input && input.id) || "");
  if (!id) return { ok: false, status: 400, error: "Which user?" };
  await db.ensureSchema();
  const row = await userById(id, 0);
  if (!row) return { ok: false, status: 404, error: "That user no longer exists" };

  const next = {
    name: input.name == null ? row.name : (String(input.name).trim() || row.name),
    role: input.role == null ? normRole(row.role) : normRole(input.role),
    active: input.active == null ? !!row.active : !!input.active,
  };
  // Never let the last way in disappear: the board would need the BOOTSTRAP_* variables to recover.
  const losingSuper = isSuperAdmin(row.role) && row.active && (next.role !== "superadmin" || !next.active);
  if (losingSuper && (await countActiveSuperAdmins(id)) === 0) {
    return { ok: false, status: 409, error: "This is the only super admin — make someone else a super admin first" };
  }
  const r = await db.query(
    `UPDATE board_users SET name = $1, role = $2, active = $3,
            token_epoch = token_epoch + CASE WHEN $3 THEN 0 ELSE 1 END
     WHERE id = $4 RETURNING *`, [next.name, next.role, next.active, id]);
  forgetUser(id);
  return { ok: true, user: publicUser(r.rows[0]) };
}

async function resetPassword(actor, input) {
  const id = String((input && input.id) || "");
  await db.ensureSchema();
  const row = await userById(id, 0);
  if (!row) return { ok: false, status: 404, error: "That user no longer exists" };
  const temp = generateTempPassword();
  const hash = await hashPassword(temp);
  await db.query(
    `UPDATE board_users SET pass_hash = $1, must_change = true, token_epoch = token_epoch + 1 WHERE id = $2`,
    [hash, id]);
  forgetUser(id);
  return { ok: true, user: publicUser(await userById(id, 0)), tempPassword: temp };
}

async function deleteUser(actor, input) {
  const id = String((input && input.id) || "");
  await db.ensureSchema();
  const row = await userById(id, 0);
  if (!row) return { ok: false, status: 404, error: "That user no longer exists" };
  if (String(actor.id) === id) return { ok: false, status: 409, error: "You can't delete your own account" };
  if (isSuperAdmin(row.role) && row.active && (await countActiveSuperAdmins(id)) === 0) {
    return { ok: false, status: 409, error: "This is the only super admin — make someone else a super admin first" };
  }
  await db.query("DELETE FROM board_users WHERE id = $1", [id]);
  forgetUser(id);
  return { ok: true };
}

module.exports = {
  // passwords
  hashPassword, verifyPassword, passwordProblem, generateTempPassword, MIN_PASSWORD,
  // sessions
  signToken, readToken, authenticate, bearer, clientIp, TOKEN_TTL_MS,
  // directory
  userById, userByEmail, activeUserNames, forgetUser,
  // flows
  login, changeOwnPassword, bootstrapIfNeeded,
  // management
  listUsers, createUser, updateUser, resetPassword, deleteUser, countActiveSuperAdmins,
  // roles, re-exported so callers have one place to import from
  normRole, isAdmin, isSuperAdmin, normEmail, looksLikeEmail, publicUser,
};
