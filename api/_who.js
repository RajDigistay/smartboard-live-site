// Read-only "who did what" report for one day across the Smart Board tickets (admin only).
// Used by api/report.js. Only reads from HubSpot (search, batch read, association read, owners).
// Sources: HubSpot property history of every ticket / task field and of the board OTA tracker
// field, plus the board Activity log notes ([SB]by=...), which name the person.

const OWNER = "165370772";                 // same owner the board uses (api/hs.js)
const OTA_PROP = "smartboard_ota";
const TZ_MIN = 330;                        // IST (+05:30), the board local time

module.exports = async function whoDidWhat(TOKEN, DAY) {
const dayStart = Date.parse(DAY + "T00:00:00Z") - TZ_MIN * 60000;
const dayEnd = dayStart + 86400000;
const inDay = (ts) => { const t = Date.parse(ts); return t >= dayStart && t < dayEnd; };

async function hs(method, p, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch("https://api.hubapi.com" + p, {
      method, headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429) { await new Promise((s) => setTimeout(s, 1500 * (attempt + 1))); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error((j && j.message) || ("HTTP " + r.status)); e.status = r.status; throw e; }
    return j;
  }
  throw new Error("rate limited");
}
// Read-only POSTs only: search, batch/read and association batch/read.
const chunks = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };

async function ownerTickets() {
  const out = []; let after;
  do {
    const j = await hs("POST", "/crm/v3/objects/tickets/search", {
      filterGroups: [{ filters: [{ propertyName: "hubspot_owner_id", operator: "EQ", value: OWNER }] }],
      properties: ["subject"], limit: 100, after,
    });
    out.push(...(j.results || []).map((t) => t.id));
    after = j.paging && j.paging.next && j.paging.next.after;
  } while (after);
  return out;
}
async function assoc(from, to, ids) {
  const map = {};
  for (const c of chunks(ids, 100)) {
    const j = await hs("POST", `/crm/v4/associations/${from}/${to}/batch/read`, { inputs: c.map((id) => ({ id: String(id) })) });
    (j.results || []).forEach((r) => { map[r.from.id] = (r.to || []).map((t) => String(t.toObjectId || t.id)); });
  }
  return map;
}
async function readWithHistory(type, ids, props, hist) {
  const out = {};
  for (const c of chunks(ids, 50)) {
    const j = await hs("POST", `/crm/v3/objects/${type}/batch/read`, { inputs: c.map((id) => ({ id: String(id) })), properties: props, propertiesWithHistory: hist });
    (j.results || []).forEach((r) => { out[r.id] = r; });
  }
  return out;
}
async function ownersByUserId() {
  const m = {};
  try {
    const j = await hs("GET", "/crm/v3/owners?limit=500");
    (j.results || []).forEach((o) => { if (o.userId) m[String(o.userId)] = [o.firstName, o.lastName].filter(Boolean).join(" ") || o.email || String(o.userId); });
  } catch (e) { /* owners scope may be missing — fall back to user ids */ }
  return m;
}
async function activityNotes() {
  const out = []; let after;
  do {
    const j = await hs("POST", "/crm/v3/objects/notes/search", {
      filterGroups: [{ filters: [
        { propertyName: "hubspot_owner_id", operator: "EQ", value: OWNER },
        { propertyName: "hs_createdate", operator: "GTE", value: String(dayStart - 3600000) },
        { propertyName: "hs_createdate", operator: "LT", value: String(dayEnd + 3600000) },
      ] }],
      properties: ["hs_note_body", "hs_createdate"], sorts: [{ propertyName: "hs_createdate", direction: "ASCENDING" }], limit: 100, after,
    });
    (j.results || []).forEach((n) => {
      const b = (n.properties && n.properties.hs_note_body) || "";
      const m = b.match(/\[SB\]by=([^|]*)\|act=([^|]*)\|tk=([^|<]*)(?:\|id=([^|<]*))?/);
      if (m) out.push({ by: m[1].trim(), action: m[2].trim().replace(/&amp;/g, "&"), ticket: m[3].trim().replace(/&amp;/g, "&"), id: (m[4] || "").trim(), ts: n.properties.hs_createdate });
    });
    after = j.paging && j.paging.next && j.paging.next.after;
  } while (after);
  return out;
}

const TICKET_FIELDS = { hs_pipeline_stage: "Status", hs_ticket_priority: "Priority", closed_date: "Target date", ticket_type: "Type", subject: "Subject", content: "Description", hubspot_owner_id: "Owner" };
const TASK_FIELDS = { hs_task_status: "Task status", hs_task_subject: "Task name", hs_timestamp: "Task due date" };
const STAGE_LABEL = { shell: "Shell created", qc: "Sent for QC", live: "Live", integrated: "Integrated", done: "Marked complete" };

// Changes in the day from one property's history (newest-first list from HubSpot).
function historyChanges(hist) {
  const v = (hist || []).slice().sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const out = [];
  for (let i = 0; i < v.length; i++) {
    if (!inDay(v[i].timestamp)) continue;
    const prev = i > 0 ? v[i - 1].value : null;
    if (prev === v[i].value) continue;
    out.push({ ts: v[i].timestamp, from: prev, to: v[i].value, sourceType: v[i].sourceType || "", sourceLabel: v[i].sourceLabel || "", userId: v[i].updatedByUserId ? String(v[i].updatedByUserId) : "" });
  }
  return out;
}

  const ticketIds = await ownerTickets();
  const tickets = await readWithHistory("tickets", ticketIds, ["subject", "hs_pipeline_stage"], Object.keys(TICKET_FIELDS).concat([OTA_PROP]));
  const t2d = await assoc("tickets", "deals", ticketIds);
  const dealIds = [...new Set(Object.values(t2d).flat())];
  const deals = {};
  for (const c of chunks(dealIds, 100)) {
    const j = await hs("POST", "/crm/v3/objects/deals/batch/read", { inputs: c.map((id) => ({ id })), properties: ["dealname"] });
    (j.results || []).forEach((d) => { deals[d.id] = d.properties.dealname || ""; });
  }
  const t2task = await assoc("tickets", "tasks", ticketIds);
  const taskIds = [...new Set(Object.values(t2task).flat())];
  const tasks = await readWithHistory("tasks", taskIds, ["hs_task_subject", "hs_createdate"], Object.keys(TASK_FIELDS));
  const users = await ownersByUserId();
  const acts = await activityNotes();

  const info = (tid) => { const t = tickets[tid] || {}; const p = t.properties || {}; const d = (t2d[tid] || [])[0]; return { ticketId: tid, subject: p.subject || "", property: (d && deals[d]) || "" }; };
  const changes = [];

  for (const tid of Object.keys(tickets)) {
    const t = tickets[tid]; const pw = t.propertiesWithHistory || {};
    for (const f of Object.keys(TICKET_FIELDS)) {
      historyChanges(pw[f]).forEach((c) => changes.push(Object.assign({ kind: "ticket", field: TICKET_FIELDS[f], fieldKey: f }, info(tid), c)));
    }
    // OTA tracker: diff consecutive JSON versions → one row per stage tick / untick.
    const v = (pw[OTA_PROP] || []).slice().sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    let prev = {};
    v.forEach((h) => {
      let cur = {}; try { cur = JSON.parse(h.value || "{}") || {}; } catch (e) { cur = {}; }
      if (inDay(h.timestamp)) {
        const ids = new Set(Object.keys(prev).concat(Object.keys(cur)));
        ids.forEach((taskId) => {
          const a = prev[taskId] || {}, b = cur[taskId] || {};
          ["shell", "qc", "live", "integrated", "done"].forEach((st) => {
            if (!!a[st] === !!b[st]) return;
            const task = tasks[taskId]; const ota = (task && task.properties && task.properties.hs_task_subject) || ("task " + taskId);
            changes.push(Object.assign({ kind: "ota", field: "OTA " + STAGE_LABEL[st], ota, stage: st, from: a[st] ? "ticked" : "", to: b[st] ? "ticked" : "unticked", ts: h.timestamp, sourceType: h.sourceType || "", sourceLabel: h.sourceLabel || "", userId: h.updatedByUserId ? String(h.updatedByUserId) : "", recordedBy: b[st + "By"] || "" }, info(tid)));
          });
        });
      }
      prev = cur;
    });
  }
  for (const tid of Object.keys(t2task)) {
    (t2task[tid] || []).forEach((taskId) => {
      const k = tasks[taskId]; if (!k) return; const pw = k.propertiesWithHistory || {};
      const title = (k.properties && k.properties.hs_task_subject) || "Task";
      if (k.properties && inDay(k.properties.hs_createdate)) changes.push(Object.assign({ kind: "task", field: "Task added", task: title, from: "", to: title, ts: k.properties.hs_createdate, sourceType: "", sourceLabel: "", userId: "" }, info(tid)));
      for (const f of Object.keys(TASK_FIELDS)) {
        historyChanges(pw[f]).forEach((c) => { if (f === "hs_task_subject" && c.from === null) return; changes.push(Object.assign({ kind: "task", field: TASK_FIELDS[f], fieldKey: f, task: title }, info(tid), c)); });
      }
    });
  }

  // Attribute each change. 1) name stored by the board  2) matching named Activity entry
  // 3) HubSpot user (edits made directly in HubSpot)  4) OTA ticks: likely person from nearby
  // named actions on the same ticket  5) otherwise not recorded.
  const kindOf = (a) => /^Status changed/.test(a) ? "hs_pipeline_stage" : /^Priority changed/.test(a) ? "hs_ticket_priority" : /^Target date/.test(a) ? "closed_date"
    : /^Description updated/.test(a) ? "content" : /^Task (completed|reopened)/.test(a) ? "hs_task_status" : /^Task renamed/.test(a) ? "hs_task_subject"
    : /^Task added/.test(a) ? "added" : /^OTA live/.test(a) ? "done" : /^Note added/.test(a) ? "note" : "other";
  const used = new Set();
  const near = (c, maxMin, pred) => acts.map((a, i) => ({ a, i, d: Math.abs(Date.parse(a.ts) - Date.parse(c.ts)) / 60000 }))
    .filter((x) => x.d <= maxMin && (x.a.id ? x.a.id === c.ticketId : x.a.ticket === c.subject) && pred(x.a, x.i)).sort((x, y) => x.d - y.d);
  changes.forEach((c) => {
    const key = c.kind === "ota" ? (c.stage === "done" ? "done" : null) : c.field === "Task added" ? "added" : c.fieldKey;
    if (c.recordedBy) { c.who = c.recordedBy; c.how = "Recorded by the board"; return; }
    if (key) {
      const m = near(c, 5, (a, i) => !used.has(i) && kindOf(a.action) === key)[0];
      if (m) { used.add(m.i); c.who = m.a.by; c.how = "Activity log: " + m.a.action; return; }
    }
    if (c.userId && c.sourceType !== "INTEGRATION") { c.who = users[c.userId] || ("HubSpot user " + c.userId); c.how = "Edited directly in HubSpot (" + (c.sourceType || "UI") + ")"; return; }
    if (c.kind === "ota") {
      const m = near(c, 20, () => true);
      const names = [...new Set(m.map((x) => x.a.by))];
      if (names.length === 1) { c.who = names[0]; c.likely = true; c.how = "Likely: " + names[0] + " made a named change on this ticket " + Math.round(m[0].d) + " min away (" + m[0].a.action + ")"; return; }
      if (names.length > 1) { c.who = ""; c.how = "Not recorded — both " + names.join(" and ") + " were active on this ticket within 20 min"; return; }
    }
    c.who = ""; c.how = "Not recorded";
  });
  // Named actions with no field change behind them (notes, anything unmatched).
  acts.forEach((a, i) => {
    if (used.has(i) || !inDay(a.ts)) return;
    const tid = (a.id && tickets[a.id]) ? a.id : Object.keys(tickets).find((id) => ((tickets[id].properties || {}).subject || "") === a.ticket) || "";
    changes.push(Object.assign({ kind: "activity", field: kindOf(a.action) === "note" ? "Note added" : "Board action", from: "", to: a.action, ts: a.ts, who: a.by, how: "Activity log" }, tid ? info(tid) : { ticketId: "", subject: a.ticket, property: "" }));
  });

  changes.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  return { day: DAY, tz: "+05:30", generated: new Date().toISOString(), tickets: ticketIds.length, changes };
};
