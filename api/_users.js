// Roles and identity shapes. Pure helpers, no I/O — the user directory itself lives in Postgres
// (see api/_db.js and api/_auth.js).
//
// ---- Roles, least to most ----
//   member      the board itself: tickets, tasks, prerequisites, notes. Sees only their OWN activity.
//   admin       everything a member can do, plus Property services, the full activity feed,
//               OTA attribution and deal property history.
//   superadmin  everything an admin can do, plus the three things reserved to this tier:
//                 1. deleting notes (archive_note)
//                 2. the audit log  (who.html / api/report.js)
//                 3. managing users (api/auth.js)
//
// Always test with isAdmin() for "admin or above" and isSuperAdmin() for the reserved operations.
// Never compare role strings directly (role === "admin"): that would leave a superadmin with LESS
// access than an admin, which is the one thing this tier must never do.

const ROLES = ["member", "admin", "superadmin"];
const RANK = { member: 1, admin: 2, superadmin: 3 };

// Anything unrecognised is a member: a typo must never grant access.
// Accepts "super admin", "Super-Admin", "SUPERADMIN" and the like.
const normRole = (r) => {
  const x = String(r == null ? "" : r).toLowerCase().replace(/[\s._-]/g, "");
  return x === "superadmin" ? "superadmin" : x === "admin" ? "admin" : "member";
};
const isAdmin = (r) => RANK[normRole(r)] >= RANK.admin;        // admin OR superadmin
const isSuperAdmin = (r) => normRole(r) === "superadmin";

// Emails are the login name, so they are compared lowercased and trimmed everywhere.
const normEmail = (e) => String(e == null ? "" : e).trim().toLowerCase();
// Deliberately permissive — this rejects obvious nonsense, not unusual-but-valid addresses.
const looksLikeEmail = (e) => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(normEmail(e));

// What the browser is allowed to know about a user. Never includes pass_hash.
function publicUser(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    email: normEmail(row.email),
    name: row.name || "",
    role: normRole(row.role),
    mustChange: !!row.must_change,
    active: !!row.active,
    createdAt: row.created_at || null,
    createdBy: row.created_by || "",
    lastLoginAt: row.last_login_at || null,
  };
}

module.exports = { ROLES, RANK, normRole, isAdmin, isSuperAdmin, normEmail, looksLikeEmail, publicUser };
