// Board logins, shared by api/hs.js and api/report.js.
// Users come from BOARD_USERS (JSON: [{"name","pass","role"}]); BOARD_PASSCODE stays a fallback for the
// "Raj" login so existing links keep working.
//
// EXTRA_USERS are added without touching BOARD_USERS: each one's passcode lives in its own environment
// variable (passEnv), and it gets the same role as an existing user (sameAs), read at login — so a new
// person can be set up without anyone needing to see or rewrite the other passcodes.
const EXTRA_USERS = [
  { name: "Shubham Shiraguppi", passEnv: "BOARD_PASS_SHUBHAM_SHIRAGUPPI", sameAs: "Shubham" },
  { name: "Shivendu Gaur", passEnv: "BOARD_PASS_SHIVENDU_GAUR", sameAs: "Shubham" },
];

// Forgiving compare: ignore case, spaces, and dash style so shared/"smart-dashed"
// or auto-capitalized passcodes still match.
const normPass = (s) => String(s || "").toLowerCase().replace(/[\s\-‐-―−]/g, "");

function boardUsers() {
  let list = [];
  try { list = JSON.parse(process.env.BOARD_USERS || "[]"); } catch (e) { list = []; }
  if (!Array.isArray(list)) list = [];
  const single = process.env.BOARD_PASSCODE || "";
  if (single && !list.some((u) => u && normPass(u.pass) === normPass(single))) list.push({ name: "Raj", pass: single, role: "admin" });
  EXTRA_USERS.forEach((x) => {
    const pass = process.env[x.passEnv] || "";
    if (!pass || list.some((u) => u && u.name === x.name)) return;               // not set up yet, or already in BOARD_USERS
    if (list.some((u) => u && normPass(u.pass) === normPass(pass))) return;      // never share a passcode with someone else
    const tmpl = list.find((u) => u && u.name === x.sameAs) || {};
    list.push({ name: x.name, pass: pass, role: tmpl.role || "member" });
  });
  return list;
}

module.exports = { boardUsers, normPass };
