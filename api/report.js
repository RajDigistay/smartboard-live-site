// Admin-only, read-only "who did what" report for one day. Same passcode check as api/hs.js;
// the HubSpot token stays on the server. Used by who.html.
const whoDidWhat = require("./_who");

module.exports = async (req, res) => {
  if (req.method !== "POST") { res.status(405).json({ error: "POST only" }); return; }
  const { boardUsers, normPass } = require("./_users");
  const list = boardUsers();
  const pass = req.headers["x-board-pass"] || "";
  const actor = list.find((u) => u && u.pass && normPass(u.pass) === normPass(pass));
  if (!actor) { res.status(401).json({ error: "Unauthorized" }); return; }
  if (String(actor.role || "").toLowerCase() !== "admin") { res.status(403).json({ error: "Admins only" }); return; }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const day = String((body && body.day) || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) { res.status(400).json({ error: "Pick a day (YYYY-MM-DD)" }); return; }
  const token = process.env.HUBSPOT_TOKEN || "";
  if (!token) { res.status(500).json({ error: "HUBSPOT_TOKEN is not set" }); return; }
  try { res.status(200).json(await whoDidWhat(token, day)); }
  catch (e) { res.status(200).json({ error: "HubSpot error: " + ((e && e.message) || String(e)) }); }
};
