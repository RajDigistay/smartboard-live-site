// Smart Board — HubSpot proxy (Vercel serverless function)
// ------------------------------------------------------------------
// The public board calls window.cowork.callMcpTool(tool, args) exactly as it
// did inside Cowork. The browser POSTs {tool, args} here; this function holds
// the HubSpot Private App token (server-side only) and emulates the four MCP
// tools it used, translating each into standard HubSpot CRM v3/v4 API calls.
//
//   query_crm_data     -> ticket/task datasets, returned as "Dataset TSV:" text
//   search_crm_objects -> ticket search + association-based note lookup
//   get_crm_objects    -> ticket batch read (description content)
//   manage_crm_objects -> PATCH updates + create-with-association (tasks/notes)
//
// Auth: every request must carry a session token in the Authorization: Bearer header, issued by
// POST /api/auth when someone signs in with their email and password (see api/_auth.js). The
// password itself is sent once, at sign-in, and never reaches this function. The HubSpot token
// never reaches the browser.
// The signed-in account also decides the role (member / admin / superadmin), so every gate below is
// enforced here on the server — the browser's own role is only used to hide what it can't use.

const HS_BASE = "https://api.hubapi.com";
const OWNER = "165370772"; // Raj Kumar — portal 242531638 (na2)
// Roles: member < admin < superadmin (see api/_users.js). roleIsAdmin() means "admin or above" and gates
// everything an admin could already do; roleIsSuperAdmin() gates the operations reserved to the top
// tier — deleting notes (archive_note), the audit log (api/report.js) and managing users (api/auth.js).
const auth = require("./_auth");
const { isAdmin: roleIsAdmin, isSuperAdmin: roleIsSuperAdmin, normRole } = auth;
// Bump together with BUILD in index.html: open boards that run older code reload themselves.
const BUILD = "2026-12-15f";

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ isError: true, content: [{ type: "text", text: "POST only" }] });
    return;
  }

  // ---- session gate ----
  // Who is calling is decided entirely by the signed token; the browser is never asked to assert it.
  let who;
  try { who = await auth.authenticate(req); }
  catch (e) {
    const msg = e && e.noDb
      ? "No database attached yet — add a Postgres store to this Vercel project."
      : "Sign-in is temporarily unavailable: " + ((e && e.message) || String(e));
    res.status(500).json({ isError: true, content: [{ type: "text", text: msg }] });
    return;
  }
  if (!who.ok) {
    res.status(who.status).json({ isError: true, content: [{ type: "text", text: who.error }] });
    return;
  }
  const actorName = who.actor.name || who.actor.email || "User";
  const actorRole = who.actor.role;
  // Someone still on a one-time password can't touch the CRM until they've set their own.
  if (who.actor.mustChange) {
    res.status(403).json({ isError: true, mustChange: true, content: [{ type: "text", text: "Set a new password before continuing" }] });
    return;
  }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  const tool = String(body.tool || "");
  const args = body.args || {};

  // Cheap checks the board makes on a timer: which code version the server is on, and whether this
  // session is still good (the answer also refreshes the name/role shown in the header).
  if (tool === "build") { res.status(200).json({ structuredContent: { build: BUILD } }); return; }
  if (tool === "ping") { res.status(200).json({ ok: true, user: actorName, role: actorRole, email: who.actor.email }); return; }

  const token = process.env.HUBSPOT_TOKEN || "";
  if (!token) {
    res.status(500).json({ isError: true, content: [{ type: "text", text: "Server misconfigured: HUBSPOT_TOKEN is not set." }] });
    return;
  }

  try {

    let out;
    if (tool.endsWith("query_crm_data")) out = await handleQuery(token, args);
    else if (tool.endsWith("board_data")) out = await handleBoardData(token);
    else if (tool.endsWith("search_crm_objects")) out = await handleSearch(token, args);
    else if (tool.endsWith("get_crm_objects")) out = await handleGet(token, args);
    else if (tool.endsWith("manage_crm_objects")) out = await handleManage(token, args);
    else if (tool.endsWith("mirror_to_deal")) out = await handleMirror(token, args, actorName);
    else if (tool.endsWith("backfill_ticket")) out = await handleBackfillTicket(token, args, actorName);
    else if (tool.endsWith("list_properties")) out = await handleListProperties(token, args);
    else if (tool.endsWith("onhold_rule")) out = await handleOnHold(token, args);
    else if (tool.endsWith("find_owner")) out = await handleFindOwner(token, args);
    else if (tool.endsWith("get_activity")) out = await handleActivity(token, args, actorName, actorRole);
    else if (tool.endsWith("services_init")) out = await handleServicesInit(token, actorRole);
    else if (tool.endsWith("services_list")) out = await handleServicesList(token, actorRole);
    else if (tool.endsWith("services_save")) out = await handleServicesSave(token, actorRole, args);
    else if (tool.endsWith("ps_plan")) out = await handlePsPlan(token, actorRole, args, actorName);
    else if (tool.endsWith("prop_history")) out = await handlePropHistory(token, actorRole, args);
    else if (tool.endsWith("services_push")) out = await handleServicesPush(token, actorRole, args);
    else if (tool.endsWith("ota_init")) out = await handleOtaInit(token);
    else if (tool.endsWith("ota_state")) out = await handleOtaState(token, args);
    else if (tool.endsWith("ota_save")) out = await handleOtaSave(token, args, actorName);
    else if (tool.endsWith("ota_stage")) out = await handleOtaStage(token, args, actorName);
    else if (tool.endsWith("ota_attr")) out = await handleOtaAttr(token, args, actorRole);
    else if (tool.endsWith("ota_complete")) out = await handleOtaComplete(token, args, actorName);
    else if (tool.endsWith("ota_notes")) out = await handleOtaNotes(token, args);
    else if (tool.endsWith("add_ticket_note")) out = await handleAddTicketNote(token, args, actorName);
    else if (tool.endsWith("team_list")) { await ensureOwnerProp(token).then(() => syncOwnerOptions(token)).catch(() => {}); out = { structuredContent: { team: await teamNames(), ownerField: ownerFieldStatus } }; }
    else if (tool.endsWith("set_owner")) out = await handleSetOwner(token, args, actorName);
    else if (tool.endsWith("prereq_template_add")) out = await handlePrereqTemplateAdd(token, args);
    else if (tool.endsWith("prereq_template_remove")) out = await handlePrereqTemplateRemove(token, args);
    else if (tool.endsWith("prereq_template")) out = { structuredContent: { items: (await prereqTemplate(token)).items } };
    else if (tool.endsWith("prereq_remove")) out = await handlePrereqRemove(token, args);
    else if (tool.endsWith("prereq_sync")) out = await handlePrereqSync(token);
    else if (tool.endsWith("list_users")) out = { structuredContent: { users: await hubspotUsers(token) } };
    else if (tool.endsWith("archive_note")) out = await handleArchiveNote(token, args, actorRole);
    else if (tool.endsWith("ota_events")) out = await handleOtaEvents(token, args);
    else out = { isError: true, content: [{ type: "text", text: "Unknown tool: " + tool }] };

    res.status(200).json(out);
  } catch (e) {
    // Return as an MCP-style tool error (HTTP 200) so the board's own retry /
    // degradation handling kicks in rather than surfacing a raw 500.
    res.status(200).json({ isError: true, content: [{ type: "text", text: "HubSpot error: " + (e && e.message ? e.message : String(e)) }] });
  }
};

// ---------------------------------------------------------------- HubSpot fetch
// HubSpot allows only a few requests per second (searches especially). When it answers 429
// ("secondly limit"), wait a moment and try again instead of failing the whole board request.
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
async function hs(token, method, path, payload) {
  let r, text;
  for (let attempt = 0; ; attempt++) {
    r = await fetch(HS_BASE + path, {
      method,
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
    text = await r.text();
    if (r.status !== 429 || attempt >= 5) break;
    if (/daily/i.test(text)) break;                                   // the daily limit won't clear by waiting
    const ra = Number(r.headers && r.headers.get && r.headers.get("retry-after"));
    await sleep((ra > 0 && ra < 10 ? ra * 1000 : 400 * Math.pow(2, attempt)) + Math.floor(Math.random() * 250));
  }
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch (e) { j = null; }
  if (!r.ok) {
    const msg = (j && (j.message || j.error)) || text || ("HTTP " + r.status);
    const err = new Error(msg);
    err.status = r.status;
    throw err;
  }
  return j;
}

function chunks(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// TSV cell helpers — the board parses enum values via a trailing "(CODE)" and
// dates via a leading YYYY-MM-DD, so we shape values to match.
function cell(v) { if (v == null) return ""; return String(v).replace(/[\t\r\n]+/g, " ").trim(); }
function enumCell(v) { if (v == null || v === "") return ""; return "(" + String(v).replace(/[()\t\r\n]/g, "") + ")"; }
function dateCell(v) {
  if (v == null || v === "") return "";
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s;         // already ISO / date
  if (/^\d+$/.test(s)) { const d = new Date(Number(s)); if (!isNaN(d)) return d.toISOString(); } // epoch ms
  const d = new Date(s); if (!isNaN(d)) return d.toISOString();
  return "";
}

// ---------------------------------------------------------------- tickets read
const TICKET_PROPS = ["subject", "hs_ticket_priority", "hs_pipeline_stage", "createdate", "closed_date", "hs_lastmodifieddate", "hs_nextactivitydate", "ticket_type", "smartboard_owner", "smartboard_prereq_applied"];

// Board owner: which board team member is responsible for a ticket. Kept in its own ticket field
// (smartboard_owner) — HubSpot's ticket owner stays Raj, because the board loads Raj's tickets.
const BOARD_OWNER_PROP = "smartboard_owner";
const propReady = {};
function ensureTicketProp(token, name, def) {
  if (!propReady[name]) propReady[name] = (async () => {
    try { await hs(token, "GET", "/crm/v3/properties/tickets/" + name); return true; }
    catch (e) { if (e.status !== 404) throw e; }
    await hs(token, "POST", "/crm/v3/properties/tickets", Object.assign({ name: name, groupName: "ticketinformation" }, def));
    return true;
  })().catch((e) => { delete propReady[name]; throw e; });
  return propReady[name];
}
const ensureOwnerProp = (token) => ensureTicketProp(token, BOARD_OWNER_PROP, {
  label: "Smart Board – Owner", type: "string", fieldType: "text",
  description: "Internal: board team member responsible for this ticket (set on the Smart Board).",
});
// The board's ticket fields must exist before tickets are read with them (once per server instance).
const ensureBoardTicketProps = (token) => Promise.all([ensureOwnerProp(token).then(() => syncOwnerOptions(token)), ensureAppliedProp(token)]);
// The Owner field is a dropdown in HubSpot (so it can sit on HubSpot's "Create ticket" form):
// "Unassigned (No owner)" + every board user. Kept in sync with the board's users; names are never
// removed from it (so tickets already assigned to someone keep a valid value). Best-effort: if HubSpot
// refuses, the field keeps working as before and the reason is reported by team_list.
const OWNER_UNASSIGNED = "__unassigned";
let ownerOptsSig = "", ownerOptsFailAt = 0, ownerFieldStatus = { type: "", error: "" };
async function syncOwnerOptions(token) {
  const want = await teamNames();
  if (ownerOptsSig === want.join("|")) return;
  if (ownerOptsFailAt && Date.now() - ownerOptsFailAt < 600000) return;   // HubSpot refused recently: retry in 10 min
  try {
    const p = await hs(token, "GET", "/crm/v3/properties/tickets/" + BOARD_OWNER_PROP);
    const have = (p.options || []).map((o) => o.value);
    const names = want.concat(have.filter((v) => v !== OWNER_UNASSIGNED && want.indexOf(v) < 0));
    const options = [{ label: "Unassigned (No owner)", value: OWNER_UNASSIGNED, displayOrder: 0, hidden: false }]
      .concat(names.map((nm, i) => ({ label: nm, value: nm, displayOrder: i + 1, hidden: false })));
    const isDropdown = p.type === "enumeration" && p.fieldType === "select";
    const missing = options.some((o) => have.indexOf(o.value) < 0);
    if (!isDropdown || missing) {
      await hs(token, "PATCH", "/crm/v3/properties/tickets/" + BOARD_OWNER_PROP, Object.assign(
        { options: options, formField: true, description: "Board team member responsible for this ticket. Choose Unassigned (No owner) if nobody is assigned yet." },
        isDropdown ? {} : { type: "enumeration", fieldType: "select" }));
    }
    ownerOptsSig = want.join("|"); ownerOptsFailAt = 0; ownerFieldStatus = { type: "dropdown", error: "" };
  } catch (e) { ownerOptsFailAt = Date.now(); ownerFieldStatus = { type: "text", error: (e && e.message) || String(e) }; }
}

// ---------------------------------------------------------------- Prerequisites
// Every open OTA listing ticket gets a checklist of prerequisites. Each one is a HubSpot
// task on the ticket (added the same way as OTAs), named "Prerequisite: …" so the board keeps them apart
// from OTAs and ordinary tasks. The list = 3 standard items + custom items added "for all tickets", which
// are kept as the options of one internal ticket field. Each ticket remembers which items it has been
// given (smartboard_prereq_applied), so an item someone removes from a ticket is not added back.
const PREREQ_TYPES = ["OTA listing"];
const PREREQ_PREFIX = "Prerequisite: ";
const PREREQ_STD = [
  { key: "std_details", label: "Verify the OTA listing has the correct details" },
  { key: "std_email", label: "Obtain the hotel email account login" },
  { key: "std_docs", label: "Check the required documents are received" },
];
const PREREQ_TEMPLATE_PROP = "smartboard_prereq_template";
const PREREQ_APPLIED_PROP = "smartboard_prereq_applied";
const ensureAppliedProp = (token) => ensureTicketProp(token, PREREQ_APPLIED_PROP, {
  label: "Smart Board – Prerequisites added", type: "string", fieldType: "text",
  description: "Internal: which board prerequisites have been added to this ticket. Do not edit by hand.",
});
const ensureTemplateProp = (token) => ensureTicketProp(token, PREREQ_TEMPLATE_PROP, {
  label: "Smart Board – Prerequisite list", type: "enumeration", fieldType: "checkbox", formField: false,
  description: "Internal: custom prerequisites the board adds to every OTA listing and CM Integration ticket (one option per item). Do not edit by hand.",
  options: [{ label: "(list)", value: "_list", hidden: true, displayOrder: 0 }],
});
const normPrereq = (s) => String(s || "").replace(/^prerequisite:\s*/i, "").trim().toLowerCase().replace(/\s+/g, " ");
async function prereqTemplate(token) {
  await ensureTemplateProp(token);
  const p = await hs(token, "GET", "/crm/v3/properties/tickets/" + PREREQ_TEMPLATE_PROP);
  const options = p.options || [];
  const custom = options.filter((o) => !o.hidden && o.value !== "_list").map((o) => ({ key: o.value, label: o.label, custom: true }));
  return { items: PREREQ_STD.map((x) => ({ key: x.key, label: x.label, custom: false })).concat(custom), options: options };
}
async function setTemplateOptions(token, options) {
  await hs(token, "PATCH", "/crm/v3/properties/tickets/" + PREREQ_TEMPLATE_PROP, {
    options: options.map((o, i) => ({ label: o.label, value: o.value, hidden: !!o.hidden, displayOrder: i })),
  });
}
async function handlePrereqTemplateAdd(token, args) {
  const label = String((args && args.label) || "").replace(/^prerequisite:\s*/i, "").trim().slice(0, 200);
  if (!label) return { isError: true, content: [{ type: "text", text: "Missing label" }] };
  try {
    const tpl = await prereqTemplate(token);
    if (tpl.items.some((it) => normPrereq(it.label) === normPrereq(label))) return { structuredContent: { ok: true, already: true, items: tpl.items } };
    const opts = tpl.options.concat([{ label: label, value: "c_" + Date.now().toString(36), hidden: false }]);
    await setTemplateOptions(token, opts);
    return { structuredContent: { ok: true, items: (await prereqTemplate(token)).items } };
  } catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e) } }; }
}
async function handlePrereqTemplateRemove(token, args) {
  const key = String((args && args.key) || "");
  if (!/^c_/.test(key)) return { structuredContent: { ok: false, message: "Only custom items can be removed from the list" } };
  try {
    const tpl = await prereqTemplate(token);
    await setTemplateOptions(token, tpl.options.filter((o) => o.value !== key));
    return { structuredContent: { ok: true, items: (await prereqTemplate(token)).items } };
  } catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e) } }; }
}
// Remove one prerequisite from one ticket (archives its HubSpot task; recoverable in HubSpot for 90 days).
async function handlePrereqRemove(token, args) {
  const taskId = String((args && args.taskId) || "");
  if (!taskId) return { isError: true, content: [{ type: "text", text: "Missing taskId" }] };
  try {
    const t = await hs(token, "GET", "/crm/v3/objects/tasks/" + taskId + "?properties=hs_task_subject");
    if (!/^prerequisite:/i.test(String((t.properties && t.properties.hs_task_subject) || ""))) return { structuredContent: { ok: false, message: "Not a prerequisite" } };
    await hs(token, "DELETE", "/crm/v3/objects/tasks/" + taskId);
    return { structuredContent: { ok: true } };
  } catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e) } }; }
}
async function pool(items, size, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}
// Give every open OTA listing ticket the prerequisites it hasn't had yet. Safe to repeat:
// items already on a ticket (same name) are not added twice. Works through 10 tickets per call (more: true).
let prereqSyncing = null;
async function handlePrereqSync(token) {
  if (prereqSyncing) return prereqSyncing;
  prereqSyncing = (async () => {
    try {
      await ensureBoardTicketProps(token);
      const tpl = await prereqTemplate(token);
      const tickets = await fetchOwnerTickets(token);
      const todo = [];
      tickets.forEach((t) => {
        const p = t.properties || {};
        if (PREREQ_TYPES.indexOf(String(p.ticket_type || "").trim()) < 0) return;
        if (String(p.hs_pipeline_stage || "") === "4") return;            // closed
        const applied = String(p[PREREQ_APPLIED_PROP] || "").split(";").filter(Boolean);
        const missing = tpl.items.filter((it) => applied.indexOf(it.key) < 0);
        if (missing.length) todo.push({ id: String(t.id), applied: applied, missing: missing });
      });
      const batch = todo.slice(0, 10);
      const have = {};
      if (batch.length) {
        const assoc = await hs(token, "POST", "/crm/v4/associations/tickets/tasks/batch/read", { inputs: batch.map((b) => ({ id: b.id })) });
        const ticketsOf = {};
        (assoc.results || []).forEach((r) => { const from = String(r.from && r.from.id); (r.to || []).forEach((to) => { const tid = String(to.toObjectId || to.id); (ticketsOf[tid] = ticketsOf[tid] || []).push(from); }); });
        const taskIds = Object.keys(ticketsOf);
        const reads = await Promise.all(chunks(taskIds, 100).map((c) => hs(token, "POST", "/crm/v3/objects/tasks/batch/read", { properties: ["hs_task_subject"], inputs: c.map((id) => ({ id: id })) })));
        reads.forEach((j) => (j.results || []).forEach((o) => (ticketsOf[o.id] || []).forEach((tk) => { (have[tk] = have[tk] || new Set()).add(normPrereq(o.properties && o.properties.hs_task_subject)); })));
      }
      const creates = [];
      batch.forEach((b) => { const hv = have[b.id] || new Set(); b.missing.forEach((it) => { if (!hv.has(normPrereq(it.label))) creates.push({ ticketId: b.id, label: it.label }); }); });
      let added = 0; const failedTickets = new Set();
      await pool(creates, 4, async (c) => {
        try {
          const o = await hs(token, "POST", "/crm/v3/objects/tasks", { properties: { hs_task_subject: PREREQ_PREFIX + c.label, hs_task_status: "NOT_STARTED", hubspot_owner_id: OWNER, hs_timestamp: String(Date.now()) } });
          await hs(token, "PUT", "/crm/v4/objects/tasks/" + o.id + "/associations/default/tickets/" + c.ticketId, {});
          added++;
        } catch (e) { failedTickets.add(c.ticketId); }
      });
      const updates = batch.filter((b) => !failedTickets.has(b.id)).map((b) => ({ id: b.id, properties: { [PREREQ_APPLIED_PROP]: b.applied.concat(b.missing.map((m) => m.key)).join(";") } }));
      if (updates.length) await hs(token, "POST", "/crm/v3/objects/tickets/batch/update", { inputs: updates });
      return { structuredContent: { ok: true, added: added, tickets: updates.length, failed: failedTickets.size, more: todo.length > batch.length, items: tpl.items } };
    } catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e) } }; }
  })();
  try { return await prereqSyncing; } finally { prereqSyncing = null; }
}
// The board's team list (the ticket Owner dropdown) is every active account in the user directory,
// so adding someone in the Users panel is all it takes for them to be assignable. Cached briefly
// so a board refresh doesn't query the directory once per ticket write.
let _team = { at: 0, names: [] };
async function teamNames() {
  if (_team.at && Date.now() - _team.at < 30000) return _team.names;
  try { _team = { at: Date.now(), names: await auth.activeUserNames() }; }
  catch (e) { /* directory briefly unreachable: keep using the last list */ }
  return _team.names;
}
async function handleSetOwner(token, args, actor) {
  const ticketId = String((args && args.ticketId) || "");
  const name = String((args && args.name) || "").trim();
  if (!ticketId) return { isError: true, content: [{ type: "text", text: "Missing ticketId" }] };
  if (name && (await teamNames()).indexOf(name) < 0) return { structuredContent: { ok: false, message: "Not a board team member: " + name } };
  try {
    await ensureOwnerProp(token);
    ownerOptsSig = ""; ownerOptsFailAt = 0; await syncOwnerOptions(token);
    await hs(token, "PATCH", "/crm/v3/objects/tickets/" + ticketId, { properties: { [BOARD_OWNER_PROP]: name } });
  } catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e) } }; }
  // Log it like other field changes (best-effort).
  let mirrored = 0;
  try {
    const g = await gatherTicket(token, ticketId, { withNotes: false });
    const body = buildDealNote(g, { heading: "Ticket update", action: name ? "Owner set to " + name : "Owner cleared", highlightNote: "", actor: actor });
    mirrored = (await postActivityNote(token, ticketId, g.dealIds, body)).mirrored;
  } catch (e) { /* log best-effort */ }
  return { structuredContent: { ok: true, name: name, mirrored: mirrored } };
}

async function fetchOwnerTickets(token) {
  await ensureBoardTicketProps(token).catch(() => {});
  let after;
  const all = [];
  for (let i = 0; i < 50; i++) {
    const payload = {
      filterGroups: [{ filters: [{ propertyName: "hubspot_owner_id", operator: "EQ", value: OWNER }] }],
      properties: TICKET_PROPS,
      limit: 100,
    };
    if (after) payload.after = after;
    const j = await hs(token, "POST", "/crm/v3/objects/tickets/search", payload);
    (j.results || []).forEach((r) => all.push(r));
    const next = j.paging && j.paging.next && j.paging.next.after;
    if (!next) break;
    after = next;
  }
  return all;
}

// tickets -> associated deal names (the board's "hotel" column)
async function dealNamesForTickets(token, ticketIds) {
  const map = {};
  if (!ticketIds.length) return map;
  const dealByTicket = {};
  const dealIds = new Set();
  const dealAssoc = await Promise.all(chunks(ticketIds, 100).map((chunk) => hs(token, "POST", "/crm/v4/associations/tickets/deals/batch/read", { inputs: chunk.map((id) => ({ id: String(id) })) })));
  for (const j of dealAssoc) {
    (j.results || []).forEach((r) => {
      const from = r.from && r.from.id;
      const first = r.to && r.to[0];
      const to = first && (first.toObjectId || first.id);
      if (from && to) { dealByTicket[from] = String(to); dealIds.add(String(to)); }
    });
  }
  const nameById = {};
  const dealPages = await Promise.all(chunks([...dealIds], 100).filter((c) => c.length).map((chunk) => hs(token, "POST", "/crm/v3/objects/deals/batch/read", { properties: ["dealname"], inputs: chunk.map((id) => ({ id: String(id) })) })));
  for (const j of dealPages) {
    (j.results || []).forEach((d) => { nameById[d.id] = (d.properties && d.properties.dealname) || ""; });
  }
  for (const tid of Object.keys(dealByTicket)) map[tid] = nameById[dealByTicket[tid]] || "";
  return map;
}

// Board refresh: tickets + tasks from ONE owner-ticket search; their HubSpot reads run in parallel.
async function handleBoardData(token) {
  await ensureBoardTicketProps(token).catch(() => {});   // so the board's own ticket fields can be read (once per server instance)
  const tickets = await fetchOwnerTickets(token);
  const [tk, ts] = await Promise.all([ticketsTSV(token, tickets), tasksTSV(token, tickets)]);
  return { structuredContent: { tickets: tk, tasks: ts } };
}
async function ticketsTSV(token, pre) {
  const tickets = pre || await fetchOwnerTickets(token);
  const ids = tickets.map((t) => t.id);
  const dealName = await dealNamesForTickets(token, ids);
  const headers = ["[hs_object_id]", "[subject]", "[hs_ticket_priority]", "[hs_pipeline_stage]", "[createdate]", "[closed_date]", "[hs_lastmodifieddate]", "[hs_nextactivitydate]", "[ticket_type]", "[dealname]", "[smartboard_owner]"];
  const rows = tickets.map((t) => {
    const p = t.properties || {};
    return [
      t.id,
      cell(p.subject),
      enumCell(p.hs_ticket_priority),
      enumCell(p.hs_pipeline_stage),
      dateCell(p.createdate),
      dateCell(p.closed_date),
      dateCell(p.hs_lastmodifieddate),
      dateCell(p.hs_nextactivitydate),
      cell(p.ticket_type),
      cell(dealName[t.id] || ""),
      cell(p.smartboard_owner && p.smartboard_owner !== OWNER_UNASSIGNED ? p.smartboard_owner : ""),
    ].join("\t");
  });
  return "Dataset TSV:\n" + headers.join("\t") + "\n" + rows.join("\n");
}

// tasks on this owner's tickets: columns [task id][subject][status][due][ticket id]
async function tasksTSV(token, pre) {
  const tickets = pre || await fetchOwnerTickets(token);
  const ticketIds = tickets.map((t) => t.id);
  const taskToTicket = {};
  const taskIds = new Set();
  const assocPages = await Promise.all(chunks(ticketIds, 100).map((chunk) => hs(token, "POST", "/crm/v4/associations/tickets/tasks/batch/read", { inputs: chunk.map((id) => ({ id: String(id) })) })));
  for (const j of assocPages) {
    (j.results || []).forEach((r) => {
      const from = r.from && r.from.id;
      (r.to || []).forEach((to) => {
        const tid = String(to.toObjectId || to.id);
        if (tid && from) { taskToTicket[tid] = String(from); taskIds.add(tid); }
      });
    });
  }
  const taskProps = {};
  const taskPages = await Promise.all(chunks([...taskIds], 100).filter((c) => c.length).map((chunk) => hs(token, "POST", "/crm/v3/objects/tasks/batch/read", { properties: ["hs_task_subject", "hs_task_status", "hs_timestamp", "hs_task_completion_date"], inputs: chunk.map((id) => ({ id: String(id) })) })));
  for (const j of taskPages) {
    (j.results || []).forEach((t) => { taskProps[t.id] = t.properties || {}; });
  }
  const headers = ["[hs_object_id]", "[hs_task_subject]", "[hs_task_status]", "[hs_timestamp]", "[hs_task_completion_date]", "[hs_object_id]"];
  const rows = [];
  for (const taskId of Object.keys(taskToTicket)) {
    const p = taskProps[taskId] || {};
    rows.push([taskId, cell(p.hs_task_subject), enumCell(p.hs_task_status), dateCell(p.hs_timestamp), dateCell(p.hs_task_completion_date), taskToTicket[taskId]].join("\t"));
  }
  return "Dataset TSV:\n" + headers.join("\t") + "\n" + rows.join("\n");
}

async function handleQuery(token, args) {
  const sql = String((args && args.sql) || "");
  const text = /FROM\s+TASK/i.test(sql) ? await tasksTSV(token) : await ticketsTSV(token);
  return { content: [{ type: "text", text }] };
}

// ---------------------------------------------------------------- search
function findAssociatedWith(filterGroups) {
  for (const g of filterGroups || []) {
    if (g && Array.isArray(g.associatedWith) && g.associatedWith.length) {
      const a = g.associatedWith[0];
      return { parentType: a.objectType, ids: (a.objectIdValues || []).map(String) };
    }
  }
  return null;
}

async function associatedObjects(token, parentType, parentIds, childType, props) {
  const childIds = new Set();
  for (const chunk of chunks(parentIds, 100)) {
    const j = await hs(token, "POST", "/crm/v4/associations/" + parentType + "/" + childType + "/batch/read", { inputs: chunk.map((id) => ({ id: String(id) })) });
    (j.results || []).forEach((r) => {
      (r.to || []).forEach((to) => { const cid = String(to.toObjectId || to.id); if (cid) childIds.add(cid); });
    });
  }
  const properties = props && props.length ? props : ["hs_note_body", "hs_body_preview", "hs_timestamp", "hs_createdate"];
  const out = [];
  for (const chunk of chunks([...childIds], 100)) {
    if (!chunk.length) continue;
    const j = await hs(token, "POST", "/crm/v3/objects/" + childType + "/batch/read", { properties, inputs: chunk.map((id) => ({ id: String(id) })) });
    (j.results || []).forEach((o) => out.push({ id: o.id, properties: o.properties || {} }));
  }
  out.sort((a, b) => {
    const av = Date.parse(a.properties.hs_createdate || a.properties.hs_timestamp || 0) || 0;
    const bv = Date.parse(b.properties.hs_createdate || b.properties.hs_timestamp || 0) || 0;
    return bv - av;
  });
  return out;
}

async function handleSearch(token, args) {
  const objectType = args.objectType || "";
  const filterGroups = args.filterGroups || [];
  const props = args.properties || [];
  const assoc = findAssociatedWith(filterGroups);
  if (assoc) {
    const results = await associatedObjects(token, assoc.parentType, assoc.ids, objectType, props);
    return { structuredContent: { results } };
  }
  const payload = { filterGroups, properties: props, limit: args.limit || 100 };
  if (args.sorts) payload.sorts = args.sorts;
  if (args.after) payload.after = args.after;
  const j = await hs(token, "POST", "/crm/v3/objects/" + objectType + "/search", payload);
  return { structuredContent: { results: (j.results || []).map((r) => ({ id: r.id, properties: r.properties })) } };
}

// ---------------------------------------------------------------- get (batch read)
async function handleGet(token, args) {
  const objectType = args.objectType || "tickets";
  const ids = (args.objectIds || []).map(String);
  const props = args.properties || [];
  const j = await hs(token, "POST", "/crm/v3/objects/" + objectType + "/batch/read", { properties: props, inputs: ids.map((id) => ({ id })) });
  const objects = (j.results || []).map((o) => ({ id: o.id, properties: o.properties || {} }));
  return { structuredContent: { objects } };
}

// ---------------------------------------------------------------- writes
async function handleManage(token, args) {
  if (args.updateRequest) {
    const objs = args.updateRequest.objects || [];
    let updated = 0, failed = 0, message = "";
    for (const o of objs) {
      try {
        await hs(token, "PATCH", "/crm/v3/objects/" + o.objectType + "/" + o.objectId, { properties: o.properties || {} });
        updated++;
      } catch (e) { failed++; message = e && e.message ? e.message : String(e); }
    }
    return { structuredContent: { message, updateResults: { summary: { updated, created: 0, failed } } } };
  }
  if (args.createRequest) {
    const objs = args.createRequest.objects || [];
    const results = [];
    let created = 0, failed = 0, message = "";
    for (const o of objs) {
      try {
        const properties = Object.assign({}, o.properties || {});
        // HubSpot Tasks require hs_timestamp on creation; the board doesn't send
        // one for a plain checklist task, so default it to now.
        if (o.objectType === "tasks" && !properties.hs_timestamp) properties.hs_timestamp = String(Date.now());
        const c = await hs(token, "POST", "/crm/v3/objects/" + o.objectType, { properties });
        const newId = c && c.id;
        for (const a of o.associations || []) {
          try {
            await hs(token, "PUT", "/crm/v4/objects/" + o.objectType + "/" + newId + "/associations/default/" + a.targetObjectType + "/" + a.targetObjectId, {});
          } catch (e) { /* object created; association is best-effort */ }
        }
        results.push({ object: { id: String(newId) } });
        created++;
      } catch (e) { failed++; message = e && e.message ? e.message : String(e); }
    }
    return { structuredContent: { message, createResults: { summary: { created, failed }, results } } };
  }
  return { isError: true, content: [{ type: "text", text: "Unsupported manage request" }] };
}

// ---------------------------------------------------------------- deal-note composition
const STAGE_LABELS = { "1": "New", "3825884908": "In-Progress", "3": "Waiting on us", "3825884907": "Hold", "2": "Waiting on Customer", "4": "Closed" };
const PRI_LABELS = { URGENT: "Urgent", HIGH: "High", MEDIUM: "Medium", LOW: "Low", NONE: "No priority" };
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fmtDate(ts) { const s = String(ts || "").slice(0, 10); const p = s.split("-"); if (p.length !== 3) return s; return String(+p[2]) + " " + (MON[(+p[1]) - 1] || p[1]) + " " + p[0]; }
function escHtml(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m])); }
function stripHtml(s) { return String(s || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim(); }

async function assocIds(token, fromType, toType, id) {
  const j = await hs(token, "POST", "/crm/v4/associations/" + fromType + "/" + toType + "/batch/read", { inputs: [{ id: String(id) }] });
  const ids = [];
  (j.results || []).forEach((r) => (r.to || []).forEach((to) => { const x = String(to.toObjectId || to.id); if (x) ids.push(x); }));
  return ids;
}

// Reads a ticket's state (subject, type, priority, stage, tasks, deals, and
// optionally its full note history) in one place, so every deal note is built
// from the same data.
async function gatherTicket(token, ticketId, opts) {
  const withNotes = !!(opts && opts.withNotes);
  const tr = await hs(token, "POST", "/crm/v3/objects/tickets/batch/read", { properties: ["subject", "hs_ticket_priority", "hs_pipeline_stage", "ticket_type"], inputs: [{ id: ticketId }] });
  const tp = (tr.results && tr.results[0] && tr.results[0].properties) || {};
  const g = {
    subject: tp.subject || "(no subject)",
    type: tp.ticket_type || "—",
    priKey: PRI_LABELS[tp.hs_ticket_priority] ? tp.hs_ticket_priority : "NONE",
    stageKey: STAGE_LABELS[tp.hs_pipeline_stage] ? tp.hs_pipeline_stage : "1",
    id: String(ticketId), tasks: [], notes: [], dealIds: [],
  };
  try {
    const taskIds = await assocIds(token, "tickets", "tasks", ticketId);
    if (taskIds.length) {
      const tb = await hs(token, "POST", "/crm/v3/objects/tasks/batch/read", { properties: ["hs_task_subject", "hs_task_status"], inputs: taskIds.map((id) => ({ id })) });
      g.tasks = (tb.results || []).map((t) => ({ title: (t.properties && t.properties.hs_task_subject) || "Task", done: (t.properties && t.properties.hs_task_status) === "COMPLETED" }));
    }
  } catch (e) { /* tasks optional */ }
  if (withNotes) {
    try {
      const noteIds = await assocIds(token, "tickets", "notes", ticketId);
      if (noteIds.length) {
        const nb = await hs(token, "POST", "/crm/v3/objects/notes/batch/read", { properties: ["hs_note_body", "hs_createdate"], inputs: noteIds.map((id) => ({ id })) });
        g.notes = (nb.results || []).map((n) => ({ body: stripHtml(n.properties && n.properties.hs_note_body), ts: (n.properties && n.properties.hs_createdate) || "" })).filter((n) => n.body);
        g.notes.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));
      }
    } catch (e) { /* notes optional */ }
  }
  g.dealIds = await assocIds(token, "tickets", "deals", ticketId);
  return g;
}

// Builds the HTML note body. `heading` differs per use (live update vs snapshot);
// `action` is the "what changed" line; `highlightNote` is a single note to feature.
function buildDealNote(g, opts) {
  const o = opts || {};
  const priLabel = PRI_LABELS[g.priKey] || PRI_LABELS.NONE;
  const stgLabel = STAGE_LABELS[g.stageKey] || "New";
  let h = "";
  h += "<p><strong>" + escHtml(o.heading || "Ticket Update") + "</strong></p>";
  h += "<p><strong>" + escHtml(g.subject) + "</strong></p>";
  h += "<hr>";
  if (o.action) h += "<p><strong>Update:</strong> " + escHtml(o.action) + "</p>";
  h += "<p><strong>Status:</strong> " + escHtml(stgLabel) +
       "<br><strong>Priority:</strong> " + escHtml(priLabel) +
       "<br><strong>Type:</strong> " + escHtml(g.type) + "</p>";
  if (o.highlightNote) h += "<p><strong>Note added:</strong><br>" + escHtml(o.highlightNote) + "</p>";
  if (g.tasks && g.tasks.length) {
    const done = g.tasks.filter((x) => x.done).length;
    h += "<p><strong>Tasks &mdash; " + done + " of " + g.tasks.length + " complete</strong></p><ul>";
    g.tasks.forEach((x) => { h += "<li>" + escHtml(x.title) + " &mdash; " + (x.done ? "Complete" : "Pending") + "</li>"; });
    h += "</ul>";
  }
  if (g.notes && g.notes.length) {
    h += "<p><strong>Ticket Notes</strong></p><ul>";
    g.notes.forEach((n) => { const d = n.ts ? (escHtml(fmtDate(n.ts)) + " &mdash; ") : ""; h += "<li>" + d + escHtml(n.body) + "</li>"; });
    h += "</ul>";
  }
  const by = o.actor || "Raj";
  h += "<hr><p><em>Logged from the Smart Board &middot; by " + escHtml(by) + "</em></p>";
  // Machine-readable trail for the board's Activity feed (tiny/near-invisible in HubSpot).
  h += "<p style=\"font-size:1px;line-height:1px;color:#ffffff\">[SB]by=" + escHtml(by) + "|act=" + escHtml(o.action || o.heading || "update") + "|tk=" + escHtml(g.subject) + "|id=" + escHtml(g.id || "") + "</p>";
  return h;
}

async function postDealNote(token, dealIds, body, mentionIds) {
  let mirrored = 0, message = "";
  for (const dealId of dealIds) {
    try {
      // @mention the deal's AM Deal Owner so they get a HubSpot notification of this change.
      let amOwner = "";
      try { const dr = await hs(token, "GET", "/crm/v3/objects/deals/" + dealId + "?properties=am_deal_owner"); amOwner = (dr && dr.properties && dr.properties.am_deal_owner) || ""; } catch (e) { /* mention optional */ }
      const props = { hs_note_body: body, hs_timestamp: String(Date.now()), hubspot_owner_id: OWNER };
      const ids = [...new Set([amOwner].concat(mentionIds || []).map(String).filter(Boolean))];   // AM owner + anyone @mentioned
      if (ids.length) props.hs_at_mentioned_owner_ids = ids.join(";");
      const c = await hs(token, "POST", "/crm/v3/objects/notes", { properties: props });
      await hs(token, "PUT", "/crm/v4/objects/notes/" + (c && c.id) + "/associations/default/deals/" + dealId, {});
      mirrored++;
    } catch (e) { message = e && e.message ? e.message : String(e); }
  }
  return { mirrored, message };
}

// Live mirror: {ticketId, action, note} → posts a "what just happened" note to the deal.
async function handleMirror(token, args, actor) {
  const ticketId = String((args && args.ticketId) || "");
  if (!ticketId) return { structuredContent: { mirrored: 0 } };
  const g = await gatherTicket(token, ticketId, { withNotes: false });
  const body = buildDealNote(g, { heading: "Ticket update", action: (args && args.action) || "", highlightNote: (args && args.note) || "", actor: actor });
  const { mirrored, message } = await postActivityNote(token, ticketId, g.dealIds, body);
  return { structuredContent: { mirrored, dealIds: g.dealIds, message } };
}
// The board activity log (who did what) lives in these notes. They go on the ticket property (deal);
// a ticket with no linked property gets the note on the ticket itself, so no action goes unrecorded.
async function postActivityNote(token, ticketId, dealIds, body) {
  if (dealIds && dealIds.length) return postDealNote(token, dealIds, body);
  try {
    const c = await hs(token, "POST", "/crm/v3/objects/notes", { properties: { hs_note_body: body, hs_timestamp: String(Date.now()), hubspot_owner_id: OWNER } });
    await hs(token, "PUT", "/crm/v4/objects/notes/" + (c && c.id) + "/associations/default/tickets/" + ticketId, {});
    return { mirrored: 1, message: "" };
  } catch (e) { return { mirrored: 0, message: e && e.message ? e.message : String(e) }; }
}

// Backfill: {ticketId, dryRun} → posts a full "current state" snapshot (incl. all notes).
async function handleBackfillTicket(token, args, actor) {
  const ticketId = String((args && args.ticketId) || "");
  const dryRun = !!(args && args.dryRun);
  if (!ticketId) return { structuredContent: { mirrored: 0, dealIds: [] } };
  const g = await gatherTicket(token, ticketId, { withNotes: true });
  const body = buildDealNote(g, { heading: "Ticket Summary — Current State", actor: actor });
  if (dryRun) return { structuredContent: { dryRun: true, dealIds: g.dealIds, body } };
  const { mirrored, message } = await postDealNote(token, g.dealIds, body);
  return { structuredContent: { mirrored, dealIds: g.dealIds, message } };
}

// Activity feed: reads recent board notes and parses the [SB] trail → who did what, when.
// RBAC (enforced server-side, not just the UI): admins and superadmins see everyone's activity;
// members see ONLY their own — they never receive anyone else's actions.
const NOTE_DEAL = new Map();   // activity note id -> property (deal) name, for entries without a ticket id
async function handleActivity(token, args, actorName, role) {
  const isAdmin = roleIsAdmin(role);                       // admin or superadmin: the whole team's activity
  const me = String(actorName || "").trim().toLowerCase();
  // Members: fetch more rows so their own actions aren't crowded out before filtering.
  // Admins: page through up to 500 so the report's person filter covers longer periods.
  const limit = isAdmin ? Math.min(Number((args && args.limit)) || 60, 500) : 100;
  let results = [];
  try {
    let after;
    do {
      const j = await hs(token, "POST", "/crm/v3/objects/notes/search", {
        filterGroups: [{ filters: [{ propertyName: "hubspot_owner_id", operator: "EQ", value: String(OWNER) }] }],
        properties: ["hs_note_body", "hs_createdate"],
        sorts: [{ propertyName: "hs_createdate", direction: "DESCENDING" }],
        limit: Math.min(100, limit - results.length),
        after: after,
      });
      results = results.concat(j.results || []);
      after = j.paging && j.paging.next && j.paging.next.after;
    } while (after && results.length < limit);
  } catch (e) { /* return what was read so far */ }
  // The marker was written HTML-escaped (escHtml), so "&" in a task or ticket name arrives as "&amp;".
  // Decode it so names match the real task / ticket titles the report compares against.
  const unesc = (s) => String(s || "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").trim();
  const activity = [];
  results.forEach((n) => {
    const b = (n.properties && n.properties.hs_note_body) || "";
    const m = b.match(/\[SB\]by=([^|]*)\|act=([^|]*)\|tk=([^|<]*)(?:\|id=([^|<]*))?/);
    if (!m) return;
    const by = unesc(m[1]);
    if (!isAdmin && by.toLowerCase() !== me) return;  // members see only their own activity
    activity.push({ by: by, action: unesc(m[2]), ticket: unesc(m[3]), id: unesc(m[4] || ""), ts: (n.properties.hs_createdate || ""), _nid: String(n.id) });
  });
  // Entries written before the ticket id was added only name the ticket subject, and many tickets share a
  // subject (e.g. "CM integration"). Each entry is a note on the ticket's property (deal), so attach that
  // property's name; the board then matches subject + property. Notes never move, so this is cached.
  const need = [...new Set(activity.filter((a) => !a.id && !NOTE_DEAL.has(a._nid)).map((a) => a._nid))];
  if (need.length) {
    try {
      const n2d = {};
      for (const c of chunks(need, 100)) {
        const j = await hs(token, "POST", "/crm/v4/associations/notes/deals/batch/read", { inputs: c.map((id) => ({ id })) });
        (j.results || []).forEach((r) => { const to = (r.to || [])[0]; if (r.from && to) n2d[String(r.from.id)] = String(to.toObjectId || to.id); });
      }
      const names = {};
      for (const c of chunks([...new Set(Object.values(n2d))], 100)) {
        const j = await hs(token, "POST", "/crm/v3/objects/deals/batch/read", { properties: ["dealname"], inputs: c.map((id) => ({ id })) });
        (j.results || []).forEach((d) => { names[d.id] = (d.properties && d.properties.dealname) || ""; });
      }
      need.forEach((nid) => NOTE_DEAL.set(nid, n2d[nid] ? (names[n2d[nid]] || "") : ""));
    } catch (e) { /* leave unresolved; retried on the next load */ }
  }
  activity.forEach((a) => { if (!a.id) a.deal = NOTE_DEAL.get(a._nid) || ""; delete a._nid; });
  return { structuredContent: { activity: (isAdmin ? activity : activity.slice(0, 40)), role: normRole(role) } };
}

// Rule: add "On-Hold from owner" to the deal's Launch Pending Reasons (multi-select),
// without removing anything already set. Idempotent — if it's already there, no change.
async function handleOnHold(token, args) {
  const ticketId = String((args && args.ticketId) || "");
  if (!ticketId) return { structuredContent: { changed: 0, already: 0, dealIds: [] } };
  const OPT = "On-Hold from owner";
  const dealIds = await assocIds(token, "tickets", "deals", ticketId);
  let changed = 0, already = 0, message = "";
  for (const dealId of dealIds) {
    try {
      const r = await hs(token, "GET", "/crm/v3/objects/deals/" + dealId + "?properties=launch_pending_reasons");
      const cur = (r && r.properties && r.properties.launch_pending_reasons) || "";
      const vals = cur ? cur.split(";").map((s) => s.trim()).filter(Boolean) : [];
      if (vals.indexOf(OPT) > -1) { already++; continue; }   // already present → leave everything untouched
      vals.push(OPT);                                          // append only; keep all existing reasons
      await hs(token, "PATCH", "/crm/v3/objects/deals/" + dealId, { properties: { launch_pending_reasons: vals.join(";") } });
      changed++;
    } catch (e) { message = e && e.message ? e.message : String(e); }
  }
  return { structuredContent: { changed, already, dealIds, message } };
}

// ---------------------------------------------------------------- Property services (admin only)
// All Revenue-Management + Google-ARI tracking for a property is stored as JSON in one
// custom deal field (smartboard_services), so it lives in HubSpot and needs just one field.
const SERVICES_PROP = "smartboard_services";
async function ensureServicesProp(token) {
  try { await hs(token, "GET", "/crm/v3/properties/deals/" + SERVICES_PROP); return { exists: true }; }
  catch (e) { if (e.status !== 404) throw e; }
  await hs(token, "POST", "/crm/v3/properties/deals", {
    name: SERVICES_PROP, label: "Smart Board – Services (JSON)", type: "string", fieldType: "textarea",
    groupName: "dealinformation", description: "Internal: Smart Board service tracking (Revenue Management + Google ARI). JSON — do not edit by hand.",
  });
  return { created: true };
}
async function handleServicesInit(token, role) {
  if (!roleIsAdmin(role)) return { isError: true, content: [{ type: "text", text: "Admin only" }] };
  try { const r = await ensureServicesProp(token); return { structuredContent: { ok: true, created: !!r.created } }; }
  catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e), status: e && e.status } }; }
}
// Which deals are "properties": every hotel in the AM Pipeline except Churned, plus any deal linked to
// the board owner's tickets (so properties already tracked here never drop off the list).
const AM_PIPELINE = "1750378180";
const AM_CHURNED_STAGE = "2786608833";
// All deals matching the filters, paged by object id (not by search offset, which HubSpot caps at 10,000).
async function searchAllDeals(token, filters) {
  const ids = [];
  let last = "0";
  for (let i = 0; i < 200; i++) {
    const j = await hs(token, "POST", "/crm/v3/objects/deals/search", {
      filterGroups: [{ filters: filters.concat([{ propertyName: "hs_object_id", operator: "GT", value: last }]) }],
      properties: ["hs_object_id"], sorts: [{ propertyName: "hs_object_id", direction: "ASCENDING" }], limit: 100,
    });
    const rs = j.results || [];
    rs.forEach((r) => ids.push(String(r.id)));
    if (rs.length < 100) break;
    last = String(rs[rs.length - 1].id);
  }
  return ids;
}
// stage id -> "Stage label" for deal pipelines (best effort; the list still loads without labels).
async function dealStageLabels(token) {
  const map = {};
  try {
    const j = await hs(token, "GET", "/crm/v3/pipelines/deals");
    (j.results || []).forEach((p) => (p.stages || []).forEach((s) => { map[s.id] = { stage: s.label, pipeline: p.label }; }));
  } catch (e) { /* labels are optional */ }
  return map;
}
async function handleServicesList(token, role) {
  if (!roleIsAdmin(role)) return { isError: true, content: [{ type: "text", text: "Admin only" }] };
  const [tickets, pipelineIds, stages] = await Promise.all([
    fetchOwnerTickets(token),
    searchAllDeals(token, [
      { propertyName: "pipeline", operator: "EQ", value: AM_PIPELINE },
      { propertyName: "dealstage", operator: "NEQ", value: AM_CHURNED_STAGE },
    ]),
    dealStageLabels(token),
  ]);
  const ticketIds = tickets.map((t) => t.id);
  const fromTickets = new Set();
  const assoc = await Promise.all(chunks(ticketIds, 100).map((chunk) => hs(token, "POST", "/crm/v4/associations/tickets/deals/batch/read", { inputs: chunk.map((id) => ({ id: String(id) })) })));
  assoc.forEach((j) => (j.results || []).forEach((r) => (r.to || []).forEach((to) => { const d = String(to.toObjectId || to.id); if (d) fromTickets.add(d); })));
  const fromPipeline = new Set(pipelineIds);
  const dealIds = [...new Set([...fromPipeline, ...fromTickets])];
  const out = [];
  const pages = await Promise.all(chunks(dealIds, 100).filter((c) => c.length).map((chunk) => hs(token, "POST", "/crm/v3/objects/deals/batch/read", {
    properties: ["dealname", SERVICES_PROP, "pipeline", "dealstage", "booking_engine_setup"], inputs: chunk.map((id) => ({ id: String(id) })),
  })));
  pages.forEach((j) => (j.results || []).forEach((d) => {
    const p = d.properties || {};
    let svc = null;
    try { svc = JSON.parse(p[SERVICES_PROP] || "null"); } catch (e) { svc = null; }
    const st = stages[p.dealstage] || null;
    out.push({
      id: d.id, name: (p.dealname || "").trim() || "(unnamed property)", svc: svc,
      stage: st ? st.stage : (p.dealstage || ""), pipeline: st ? st.pipeline : (p.pipeline || ""),
      hsBE: String(p.booking_engine_setup || "").split(";").map((s) => s.trim()).filter(Boolean),
      source: fromPipeline.has(String(d.id)) ? "pipeline" : "tickets",
    });
  }));
  out.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  return { structuredContent: { properties: out, counts: { total: out.length, requested: dealIds.length, amPipeline: fromPipeline.size, fromTickets: fromTickets.size } } };
}
async function handleServicesSave(token, role, args) {
  if (!roleIsAdmin(role)) return { isError: true, content: [{ type: "text", text: "Admin only" }] };
  const dealId = String((args && args.dealId) || "");
  if (!dealId) return { isError: true, content: [{ type: "text", text: "Missing dealId" }] };
  const svc = (args && args.svc) || {};
  try {
    await ensureServicesProp(token);
    // The day plan is only changed through ps_plan, so keep the stored one (a stale browser copy can't wipe it).
    const stored = await readSvc(token, dealId);
    if (stored.plan) svc.plan = stored.plan; else delete svc.plan;
    await hs(token, "PATCH", "/crm/v3/objects/deals/" + dealId, { properties: { [SERVICES_PROP]: JSON.stringify(svc) } });
    return { structuredContent: { ok: true } };
  } catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e) } }; }
}
async function readSvc(token, dealId) {
  try {
    const j = await hs(token, "GET", "/crm/v3/objects/deals/" + dealId + "?properties=" + SERVICES_PROP);
    const v = JSON.parse((j.properties && j.properties[SERVICES_PROP]) || "null");
    return v && typeof v === "object" ? v : {};
  } catch (e) { if (e && e.status === 404) throw e; return {}; }
}
// Google ARI day plan for one property (admin): add to / remove from the plan, and mark the day it was
// finished. Stored with the property as svc.plan = {day, by, at, doneDay}; applied to the latest stored data.
async function handlePsPlan(token, role, args, actor) {
  if (!roleIsAdmin(role)) return { isError: true, content: [{ type: "text", text: "Admin only" }] };
  const dealId = String((args && args.dealId) || "");
  const action = String((args && args.action) || "");
  const day = String((args && args.day) || "");
  const isDay = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day);
  if (!dealId || ["add", "remove", "done", "undone"].indexOf(action) < 0 || (action !== "remove" && !isDay))
    return { isError: true, content: [{ type: "text", text: "Missing dealId, action or day" }] };
  try {
    await ensureServicesProp(token);
    const svc = await readSvc(token, dealId);
    if (action === "add") svc.plan = { day: day, by: actor, at: new Date().toISOString(), doneDay: (args && args.doneDay) || "" };
    else if (action === "remove") delete svc.plan;
    else if (svc.plan) svc.plan.doneDay = action === "done" ? day : "";
    await hs(token, "PATCH", "/crm/v3/objects/deals/" + dealId, { properties: { [SERVICES_PROP]: JSON.stringify(svc) } });
    return { structuredContent: { ok: true, plan: svc.plan || null } };
  } catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e) } }; }
}

// Push a Property-services note (pre-composed HTML) onto the hotelier's deal record.
async function handleServicesPush(token, role, args) {
  if (!roleIsAdmin(role)) return { isError: true, content: [{ type: "text", text: "Admin only" }] };
  const dealId = String((args && args.dealId) || "");
  const body = String((args && args.body) || "");
  if (!dealId || !body) return { isError: true, content: [{ type: "text", text: "Missing dealId or body" }] };
  // @mentions in the notes being sent: only real HubSpot users; shown in bold and marked as mentioned.
  const users = await hubspotUsers(token).catch(() => []);
  const wanted = new Set(((args && args.mentions) || []).map(String));
  const mentioned = users.filter((u) => wanted.has(String(u.id)));
  let html = body;
  mentioned.slice().sort((a, b) => b.name.length - a.name.length).forEach((u) => {
    const tag = escHtml("@" + u.name);
    html = html.split(tag).join("<strong>" + tag + "</strong>");
  });
  const { mirrored, message } = await postDealNote(token, [dealId], html, mentioned.map((u) => u.id));
  return { structuredContent: { ok: mirrored > 0, mirrored, message, mentioned: mentioned.map((u) => u.name) } };
}

// Read a deal property's value history (for recovery).
async function handlePropHistory(token, role, args) {
  if (!roleIsAdmin(role)) return { isError: true, content: [{ type: "text", text: "Admin only" }] };
  const dealId = String((args && args.dealId) || "");
  const prop = String((args && args.prop) || "smartboard_services");
  const j = await hs(token, "GET", "/crm/v3/objects/deals/" + dealId + "?propertiesWithHistory=" + encodeURIComponent(prop));
  const hist = (j.propertiesWithHistory && j.propertiesWithHistory[prop]) || [];
  return { structuredContent: { history: hist.map((h) => ({ value: h.value, ts: h.timestamp, source: h.sourceType })) } };
}

// ---------------------------------------------------------------- OTA listing tracker
// On an "OTA listing" ticket, every OTA (one HubSpot task each) tracks three stages —
// Shell created, Sent for QC, Live — as board metadata stored in ONE custom ticket field
// (smartboard_ota: JSON keyed by the OTA's task id). Individual stages are NEVER written to
// HubSpot. Only when all three are done and the OTA is marked complete do we close that OTA's
// HubSpot task and post a single summary note to the associated deal(s).
const OTA_PROP = "smartboard_ota";
async function ensureOtaProp(token) {
  try { await hs(token, "GET", "/crm/v3/properties/tickets/" + OTA_PROP); return { exists: true }; }
  catch (e) { if (e.status !== 404) throw e; }
  await hs(token, "POST", "/crm/v3/properties/tickets", {
    name: OTA_PROP, label: "Smart Board – OTA tracker (JSON)", type: "string", fieldType: "textarea",
    groupName: "ticketinformation", description: "Internal: Smart Board OTA listing tracker (Shell/QC/Live per OTA). JSON — do not edit by hand.",
  });
  return { created: true };
}
async function handleOtaInit(token) {
  try { const r = await ensureOtaProp(token); return { structuredContent: { ok: true, created: !!r.created } }; }
  catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e), status: e && e.status } }; }
}
// Read the stored OTA tracker JSON for a set of tickets → { ticketId: stateObjOrNull }.
async function handleOtaState(token, args) {
  const ids = ((args && args.ticketIds) || []).map(String).filter(Boolean);
  const map = {};
  for (const chunk of chunks(ids, 100)) {
    if (!chunk.length) continue;
    let j;
    try { j = await hs(token, "POST", "/crm/v3/objects/tickets/batch/read", { properties: [OTA_PROP], inputs: chunk.map((id) => ({ id })) }); }
    catch (e) { continue; } // property may not exist yet → treat as empty
    (j.results || []).forEach((t) => {
      let v = null;
      try { v = JSON.parse((t.properties && t.properties[OTA_PROP]) || "null"); } catch (e) { v = null; }
      map[t.id] = v;
    });
  }
  return { structuredContent: { ota: map } };
}
// OTA stage writes. The SERVER stamps who (the signed-in user) and when, and every write is applied
// to the latest stored state — never a browser's possibly stale copy — so a tick can't lose its name
// and one person's save can't wipe another person's ticks.
const OTA_STAGES = ["shell", "qc", "live", "integrated"];
async function readOta(token, ticketId) {
  try {
    const j = await hs(token, "GET", "/crm/v3/objects/tickets/" + ticketId + "?properties=" + OTA_PROP);
    const v = JSON.parse((j.properties && j.properties[OTA_PROP]) || "null");
    return v && typeof v === "object" ? v : {};
  } catch (e) { if (e && e.status === 404) throw e; return {}; }
}
async function writeOta(token, ticketId, st) {
  await ensureOtaProp(token);
  await hs(token, "PATCH", "/crm/v3/objects/tickets/" + ticketId, { properties: { [OTA_PROP]: JSON.stringify(st) } });
}
async function updateOta(token, ticketId, apply, check) {
  let cur = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    cur = await readOta(token, ticketId);
    const stop = apply(cur);
    if (stop) return { cur, stop };
    await writeOta(token, ticketId, cur);
    await sleep(150 + Math.floor(Math.random() * 200));
    const fresh = await readOta(token, ticketId);
    if (check(fresh)) return { cur: fresh };
    cur = fresh;
  }
  return { cur, lost: true };
}
// Tick / untick one stage of one OTA (current boards).
async function handleOtaStage(token, args, actor) {
  const ticketId = String((args && args.ticketId) || ""), taskId = String((args && args.taskId) || "");
  const stage = String((args && args.stage) || ""), val = !!(args && args.val);
  if (!ticketId || !taskId || OTA_STAGES.indexOf(stage) < 0) return { isError: true, content: [{ type: "text", text: "Missing ticketId, taskId or stage" }] };
  try {
    const stamp = new Date().toISOString();
    const r = await updateOta(token, ticketId, (cur) => {
      // An OTA completed in HubSpot before the tracker existed has no stored entry: start it as completed.
      const seed = args && args.derivedDone ? { shell: true, qc: true, live: true, integrated: false, done: true, sentTs: String(args.completed || ""), liveAt: String(args.completed || "") }
        : { shell: false, qc: false, live: false, integrated: false, done: false, sentTs: "" };
      const m = cur[taskId] || (cur[taskId] = seed);
      // Completed OTAs are locked, except "Integrated", which can still be ticked on OTAs completed before it existed.
      if (m.done && stage !== "integrated") return "done";
      if (!!m[stage] !== val) {
        m[stage] = val;
        m[stage + "At"] = val ? stamp : "";
        m[stage + "By"] = val ? actor : "";
      }
      return "";
    }, (fresh) => !!(fresh[taskId] && !!fresh[taskId][stage] === val));
    if (r.stop === "done") return { structuredContent: { ok: false, message: "This OTA is already complete", ota: r.cur } };
    if (r.lost) return { structuredContent: { ok: false, message: "Another change to this ticket was saved at the same moment — please tick it again", ota: r.cur } };
    return { structuredContent: { ok: true, ota: r.cur } };
  } catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e), status: e && e.status } }; }
}
// Older boards still send the whole ticket state. Merge it safely into what's stored: only stages this
// browser newly ticked are applied (stamped with the real user); anything it doesn't have is kept, so a
// stale copy can't erase other people's ticks or names. (Unticks from old boards are ignored.)
async function handleOtaSave(token, args, actor) {
  const ticketId = String((args && args.ticketId) || "");
  if (!ticketId) return { isError: true, content: [{ type: "text", text: "Missing ticketId" }] };
  const inc = (args && args.state) || {};
  try {
    const cur = await readOta(token, ticketId);
    Object.keys(inc).forEach((taskId) => {
      const a = inc[taskId] || {}; if (typeof a !== "object") return;
      const m = cur[taskId] || (cur[taskId] = { shell: false, qc: false, live: false, done: false, sentTs: "" });
      if (m.done) return;
      OTA_STAGES.forEach((st) => {
        if (a[st] && !m[st]) { m[st] = true; m[st + "At"] = a[st + "At"] || new Date().toISOString(); m[st + "By"] = actor; }
      });
    });
    await writeOta(token, ticketId, cur);
    return { structuredContent: { ok: true, ota: cur } };
  } catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e), status: e && e.status } }; }
}
// Admin-only: put names on stage ticks made before names were recorded ([{taskId, stage, by, at?}];
// by "" removes a name). Applies only to stages that are ticked in the stored state.
async function handleOtaAttr(token, args, role) {
  if (!roleIsAdmin(role)) return { isError: true, content: [{ type: "text", text: "Admins only" }] };
  const ticketId = String((args && args.ticketId) || "");
  const entries = Array.isArray(args && args.entries) ? args.entries : [];
  if (!ticketId || !entries.length) return { isError: true, content: [{ type: "text", text: "Missing ticketId or entries" }] };
  try {
    const cur = await readOta(token, ticketId);
    entries.forEach((e) => {
      const m = cur[String(e.taskId)]; const st = String(e.stage || "");
      if (!m || OTA_STAGES.indexOf(st) < 0 || !m[st]) return;
      if (e.by) { m[st + "By"] = String(e.by); if (!m[st + "At"] && e.at) m[st + "At"] = String(e.at); }
      else delete m[st + "By"];
    });
    await writeOta(token, ticketId, cur);
    return { structuredContent: { ok: true, ota: cur } };
  } catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e) } }; }
}
// Mark one OTA complete: close its HubSpot task, persist state, and post ONE summary note to the deal.
async function handleOtaComplete(token, args, actor) {
  const ticketId = String((args && args.ticketId) || "");
  const taskId = String((args && args.taskId) || "");
  const otaName = String((args && args.otaName) || "OTA");
  const st = (args && args.state) || {};
  if (!ticketId || !taskId) return { isError: true, content: [{ type: "text", text: "Missing ticketId or taskId" }] };
  let closed = false, message = "";
  // 0) All four stages, including Integrated, must be ticked before an OTA can be completed.
  try {
    const pre = await readOta(token, ticketId);
    const pm = pre[taskId];
    if (!pm || !pm.integrated) return { structuredContent: { ok: false, closed: false, mirrored: 0, message: "Tick Integrated before completing this OTA", ota: pre } };
  } catch (e) { return { structuredContent: { ok: false, closed: false, mirrored: 0, message: (e && e.message) || String(e) } }; }
  // 1) Close the OTA's HubSpot task. (hs_task_completion_date is read-only — HubSpot sets it
  // automatically when the status becomes COMPLETED, so we must NOT send it.)
  try { await hs(token, "PATCH", "/crm/v3/objects/tasks/" + taskId, { properties: { hs_task_status: "COMPLETED" } }); closed = true; }
  catch (e) { message = e && e.message ? e.message : String(e); }
  // 2) Persist board metadata on the latest stored state (never the browser's copy), stamping who completed it.
  let ota = null;
  try {
    const now = new Date().toISOString();
    const r = await updateOta(token, ticketId, (cur) => {
      const m = cur[taskId] || (cur[taskId] = Object.assign({ shell: true, qc: true, live: true }, (st && st[taskId]) || {}));
      m.shell = true; m.qc = true; m.live = true;
      if (!m.liveAt) m.liveAt = now;
      if (!m.liveBy) m.liveBy = actor;
      m.done = true; m.sentTs = now; m.doneBy = actor;
      return "";
    }, (fresh) => !!(fresh[taskId] && fresh[taskId].done));
    ota = r.cur;
  } catch (e) { /* best-effort */ }
  // 3) Post a single summary note to the associated deal(s) — the only HubSpot push for this OTA.
  let mirrored = 0;
  try {
    const dealIds = await assocIds(token, "tickets", "deals", ticketId);
    const g = await gatherTicket(token, ticketId, { withNotes: false });
    const body = buildOtaNote(g, otaName, actor);
    const r = await postActivityNote(token, ticketId, dealIds, body);
    mirrored = r.mirrored;
  } catch (e) { /* note best-effort */ }
  return { structuredContent: { ok: closed, closed, mirrored, message, ota } };
}
// Add a note to a ticket, TAGGED as Smart Board-created (hidden [SBN] marker with actor + ISO
// timestamp) so the report can show only board notes and attribute/date them reliably.
async function handleAddTicketNote(token, args, actor) {
  const ticketId = String((args && args.ticketId) || "");
  const bodyText = String((args && args.body) || "").trim();
  if (!ticketId || !bodyText) return { isError: true, content: [{ type: "text", text: "Missing ticketId or body" }] };
  const ts = Date.now();
  const iso = new Date(ts).toISOString();
  const by = actor || "User";
  // @mentions: only real HubSpot users are accepted. "@Name" is shown in bold in the note, and the people
  // are set as mentioned on the note, which is what makes HubSpot notify them.
  const users = await hubspotUsers(token).catch(() => []);
  const wanted = new Set(((args && args.mentions) || []).map(String));
  const mentioned = users.filter((u) => wanted.has(String(u.id)));
  let html = escHtml(bodyText);
  mentioned.slice().sort((a, b) => b.name.length - a.name.length).forEach((u) => {
    const tag = escHtml("@" + u.name);
    html = html.split(tag).join("<strong>" + tag + "</strong>");
  });
  html = html.replace(/\n/g, "<br>") +
    '<div style="font-size:1px;line-height:1px;color:#ffffff">[SBN]by=' + escHtml(by) + '|ts=' + iso + (mentioned.length ? "|m=" + mentioned.map((u) => u.id).join(",") : "") + '</div>';
  const props = { hs_note_body: html, hs_timestamp: String(ts) };
  if (mentioned.length) props.hs_at_mentioned_owner_ids = mentioned.map((u) => u.id).join(";");
  const c = await hs(token, "POST", "/crm/v3/objects/notes", { properties: props });
  const noteId = c && c.id;
  try { await hs(token, "PUT", "/crm/v4/objects/notes/" + noteId + "/associations/default/tickets/" + ticketId, {}); } catch (e) { /* note created; association best-effort */ }
  return { structuredContent: { ok: true, id: String(noteId), ts: iso, by: by, mentioned: mentioned.map((u) => u.name) } };
}
// Active HubSpot users (owners) for @mentions — cached for 10 minutes per warm server instance.
let USERS_CACHE = { at: 0, list: null };
async function hubspotUsers(token) {
  if (USERS_CACHE.list && Date.now() - USERS_CACHE.at < 600000) return USERS_CACHE.list;
  const list = []; let after;
  do {
    const j = await hs(token, "GET", "/crm/v3/owners/?limit=500&archived=false" + (after ? "&after=" + encodeURIComponent(after) : ""));
    (j.results || []).forEach((o) => {
      const name = ((o.firstName || "") + " " + (o.lastName || "")).trim() || o.email || "";
      if (name) list.push({ id: String(o.id), name: name, email: o.email || "" });
    });
    after = j.paging && j.paging.next && j.paging.next.after;
  } while (after);
  list.sort((a, b) => a.name.localeCompare(b.name));
  USERS_CACHE = { at: Date.now(), list };
  return list;
}

// Reconstruct OTA stage-completion events from the ticket's smartboard_ota property HISTORY.
// Every ota_save PATCH is a timestamped version; by walking versions oldest→newest we find when
// each stage (and the OTA completion) first became true — giving real dates even for stages
// ticked before per-stage timestamps existed. Returns { ticketId: [{taskId, stage, status, ts}] }.
function parseJsonSafe(s) { try { return JSON.parse(s); } catch (e) { return null; } }
async function handleOtaEvents(token, args) {
  const ids = ((args && args.ticketIds) || []).map(String).filter(Boolean);
  const STAGES = [["shell", "Shell created"], ["qc", "Sent for QC"], ["live", "Live stage done"], ["integrated", "Integrated"]];
  const out = {};
  for (const ticketId of ids) {
    try {
      const j = await hs(token, "GET", "/crm/v3/objects/tickets/" + ticketId + "?propertiesWithHistory=" + encodeURIComponent(OTA_PROP));
      const hist = (j.propertiesWithHistory && j.propertiesWithHistory[OTA_PROP]) || [];
      const versions = hist.map((h) => ({ ts: h.timestamp, val: parseJsonSafe(h.value) }))
        .filter((v) => v.val && typeof v.val === "object");
      versions.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0)); // oldest first
      const seen = {}; const events = [];
      versions.forEach((v) => {
        Object.keys(v.val).forEach((taskId) => {
          const st = v.val[taskId] || {};
          STAGES.forEach((sd) => {
            const key = taskId + "|" + sd[0];
            if (st[sd[0]] && !seen[key]) { seen[key] = true; events.push({ taskId: taskId, stage: sd[0], status: sd[1], ts: v.ts }); }
          });
          const dkey = taskId + "|done";
          if (st.done && !seen[dkey]) { seen[dkey] = true; events.push({ taskId: taskId, stage: "done", status: "Marked live", ts: v.ts }); }
        });
      });
      out[ticketId] = events;
    } catch (e) { out[ticketId] = []; }
  }
  return { structuredContent: { events: out } };
}

// Archive (delete) a single note by id. SUPERADMIN ONLY: board notes carry the activity log and the
// audit trail, so deleting one erases history — that is reserved to the top tier, admins included.
// (Recoverable in HubSpot for 90 days.)
async function handleArchiveNote(token, args, role) {
  if (!roleIsSuperAdmin(role)) return { isError: true, content: [{ type: "text", text: "Deleting notes is restricted to the super admin" }] };
  const noteId = String((args && args.noteId) || "");
  if (!noteId) return { isError: true, content: [{ type: "text", text: "Missing noteId" }] };
  try { await hs(token, "DELETE", "/crm/v3/objects/notes/" + noteId); return { structuredContent: { ok: true } }; }
  catch (e) { return { structuredContent: { ok: false, message: (e && e.message) || String(e) } }; }
}

// Ticket notes for a set of tickets → { ticketId: [{body, ts, sb, by}] } (newest first).
// `sb` = added through the Smart Board (has the hidden [SBN] marker); `by`/`ts` come from the
// marker when present, else HubSpot's created date. Uses batch association reads (efficient for
// many tickets). The report filters to sb===true and applies the date range client-side.
async function handleOtaNotes(token, args) {
  const ids = ((args && args.ticketIds) || []).map(String).filter(Boolean);
  const perTicket = Math.min(Number((args && args.limit)) || 50, 200);
  const noteToTicket = {}; const noteIds = new Set();
  for (const chunk of chunks(ids, 100)) {
    if (!chunk.length) continue;
    const j = await hs(token, "POST", "/crm/v4/associations/tickets/notes/batch/read", { inputs: chunk.map((id) => ({ id })) });
    (j.results || []).forEach((r) => {
      const from = r.from && r.from.id;
      (r.to || []).forEach((to) => { const nid = String(to.toObjectId || to.id); if (nid && from && !noteToTicket[nid]) { noteToTicket[nid] = String(from); noteIds.add(nid); } });
    });
  }
  const byTicket = {};
  for (const chunk of chunks([...noteIds], 100)) {
    if (!chunk.length) continue;
    const nb = await hs(token, "POST", "/crm/v3/objects/notes/batch/read", { properties: ["hs_note_body", "hs_createdate", "hs_timestamp", "hs_object_source"], inputs: chunk.map((id) => ({ id })) });
    (nb.results || []).forEach((n) => {
      const tid = noteToTicket[n.id]; if (!tid) return;
      const raw = (n.properties && n.properties.hs_note_body) || "";
      if (/\[SB\]by=/.test(raw)) return;   // a board activity-log entry, not a note someone wrote
      const m = raw.match(/\[SBN\]by=([^|<]*)\|ts=([^<\]|]*)/);
      // A ticket note is "Smart Board" if it carries our marker (new notes) OR was created via the
      // API/integration (the board's addNote). Notes authored in HubSpot's UI are CRM_UI → excluded.
      const src = (n.properties && n.properties.hs_object_source) || "";
      const sb = !!m || src === "INTEGRATION" || src === "API";
      const by = m ? (m[1] || "").trim() : "";
      const markerTs = m ? (m[2] || "").trim() : "";
      const body = stripHtml(raw).replace(/\[SB[N]?\]by=.*/i, "").trim();
      if (!body) return;
      const ts = markerTs || (n.properties && (n.properties.hs_createdate || n.properties.hs_timestamp)) || "";
      (byTicket[tid] || (byTicket[tid] = [])).push({ body: body, ts: ts, sb: sb, by: by });
    });
  }
  Object.keys(byTicket).forEach((tid) => { byTicket[tid].sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0)); byTicket[tid] = byTicket[tid].slice(0, perTicket); });
  ids.forEach((id) => { if (!byTicket[id]) byTicket[id] = []; });
  return { structuredContent: { notes: byTicket } };
}
function buildOtaNote(g, otaName, actor) {
  const by = actor || "Raj";
  let h = "";
  h += "<p><strong>OTA listing complete</strong></p>";
  h += "<p><strong>" + escHtml(g.subject) + "</strong></p>";
  h += "<hr>";
  h += "<p><strong>OTA:</strong> " + escHtml(otaName) + " &mdash; now live</p>";
  h += "<p><strong>Stages completed:</strong></p><ul><li>Shell created</li><li>Sent for QC</li><li>Live</li><li>Integrated</li></ul>";
  h += "<hr><p><em>Logged from the Smart Board &middot; by " + escHtml(by) + "</em></p>";
  h += "<p style=\"font-size:1px;line-height:1px;color:#ffffff\">[SB]by=" + escHtml(by) + "|act=" + escHtml("OTA live: " + otaName) + "|tk=" + escHtml(g.subject) + "|id=" + escHtml(g.id || "") + "</p>";
  return h;
}

// Look up HubSpot owners (users), optionally by email.
async function handleFindOwner(token, args) {
  const email = String((args && args.email) || "").toLowerCase();
  const path = "/crm/v3/owners/" + (email ? ("?email=" + encodeURIComponent(email)) : "?limit=200");
  const j = await hs(token, "GET", path);
  const owners = (j.results || []).map((o) => ({ id: o.id, email: o.email, name: ((o.firstName || "") + " " + (o.lastName || "")).trim() }));
  return { structuredContent: { owners } };
}

// Read-only schema lookup: returns matching properties (name/label/type/options).
async function handleListProperties(token, args) {
  const objectType = (args && args.objectType) || "deals";
  const q = String((args && args.search) || "").toLowerCase();
  const j = await hs(token, "GET", "/crm/v3/properties/" + objectType);
  const props = (j.results || [])
    .filter((p) => !q || (p.label || "").toLowerCase().includes(q) || (p.name || "").toLowerCase().includes(q))
    .map((p) => ({ name: p.name, label: p.label, type: p.type, fieldType: p.fieldType, options: (p.options || []).map((o) => o.value) }));
  return { structuredContent: { properties: props } };
}
