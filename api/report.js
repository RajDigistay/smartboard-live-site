// The audit log: a read-only "who did what" report for one day. SUPERADMIN ONLY — this is the record of
// what everyone on the board did, so it sits with the top tier rather than with every admin.
// Same session check as api/hs.js, then super-admin only. Used by who.html.
const whoDidWhat = require("./_who");

module.exports = async (req, res) => {
  if (req.method !== "POST") { res.status(405).json({ error: "POST only" }); return; }
  const auth = require("./_auth");
  let who;
  try { who = await auth.authenticate(req); }
  catch (e) {
    res.status(500).json({ error: e && e.noDb ? "No database attached yet — add a Postgres store to this Vercel project." : "Sign-in is temporarily unavailable" });
    return;
  }
  if (!who.ok) { res.status(who.status).json({ error: who.error }); return; }
  if (who.actor.mustChange) { res.status(403).json({ error: "Set a new password before continuing", mustChange: true }); return; }
  if (!auth.isSuperAdmin(who.actor.role)) { res.status(403).json({ error: "The audit log is restricted to the super admin" }); return; }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const day = String((body && body.day) || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) { res.status(400).json({ error: "Pick a day (YYYY-MM-DD)" }); return; }
  const token = process.env.HUBSPOT_TOKEN || "";
  if (!token) { res.status(500).json({ error: "HUBSPOT_TOKEN is not set" }); return; }
  try { res.status(200).json(await whoDidWhat(token, day)); }
  catch (e) { res.status(200).json({ error: "HubSpot error: " + ((e && e.message) || String(e)) }); }
};
