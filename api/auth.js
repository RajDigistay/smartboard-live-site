// Sign-in and user management for the board. The only endpoint a signed-out browser may call.
//
//   POST /api/auth  { action, ... }
//
//   action            who can call it            what it does
//   ----------------- ------------------------- -----------------------------------------------
//   login             anyone                    email + password -> session token
//   me                signed in                 who am I, what role, must I change my password
//   change_password   signed in                 set a new password (required after a reset)
//   users_list        super admin               the directory
//   user_create       super admin               add a person, returns a one-time password
//   user_update       super admin               rename, re-role, activate / deactivate
//   user_reset        super admin               new one-time password, signs that person out
//   user_delete       super admin               remove the account entirely
//
// Adding or removing people happens here, at runtime — never in environment variables, and never
// needing a redeploy.

const auth = require("./_auth");

const send = (res, code, body) => { res.status(code).json(body); };

module.exports = async (req, res) => {
  if (req.method !== "POST") return send(res, 405, { error: "POST only" });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  const action = String(body.action || "");

  try {
    // ---- the one action that needs no session ----
    if (action === "login") {
      const r = await auth.login(req, body.email, body.password);
      if (!r.ok) {
        if (r.retryAfterSec) res.setHeader("retry-after", String(r.retryAfterSec));
        return send(res, r.status || 401, { error: r.error });
      }
      return send(res, 200, { token: r.token, user: r.user });
    }

    // ---- everything else needs a valid session ----
    const who = await auth.authenticate(req);
    if (!who.ok) return send(res, who.status, { error: who.error });
    const me = who.actor;

    if (action === "me") return send(res, 200, { user: me });

    if (action === "change_password") {
      const r = await auth.changeOwnPassword(who.user, body.currentPassword, body.newPassword);
      if (!r.ok) return send(res, r.status || 400, { error: r.error });
      return send(res, 200, { token: r.token, user: r.user });
    }

    // A person still on a one-time password can do nothing else until they set their own.
    if (me.mustChange) return send(res, 403, { error: "Set a new password before continuing", mustChange: true });

    // ---- user management: super admin only ----
    const MANAGE = ["users_list", "user_create", "user_update", "user_reset", "user_delete"];
    if (MANAGE.indexOf(action) > -1) {
      if (!auth.isSuperAdmin(me.role)) return send(res, 403, { error: "Managing users is restricted to the super admin" });

      if (action === "users_list") return send(res, 200, { users: await auth.listUsers() });

      if (action === "user_create") {
        const r = await auth.createUser(me, body);
        if (!r.ok) return send(res, r.status, { error: r.error });
        return send(res, 200, { user: r.user, tempPassword: r.tempPassword });
      }
      if (action === "user_update") {
        const r = await auth.updateUser(me, body);
        if (!r.ok) return send(res, r.status, { error: r.error });
        return send(res, 200, { user: r.user });
      }
      if (action === "user_reset") {
        const r = await auth.resetPassword(me, body);
        if (!r.ok) return send(res, r.status, { error: r.error });
        return send(res, 200, { user: r.user, tempPassword: r.tempPassword });
      }
      if (action === "user_delete") {
        const r = await auth.deleteUser(me, body);
        if (!r.ok) return send(res, r.status, { error: r.error });
        return send(res, 200, { ok: true });
      }
    }

    return send(res, 400, { error: "Unknown action: " + action });
  } catch (e) {
    if (e && e.noDb) return send(res, 500, { error: "No database attached yet — add a Postgres store to this Vercel project." });
    return send(res, 500, { error: "Sign-in is temporarily unavailable: " + ((e && e.message) || String(e)) });
  }
};
