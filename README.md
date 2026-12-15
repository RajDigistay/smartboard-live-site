# Smart Board — Live Site

A web version of the HubSpot ticket Smart Board with **two-way sync**: changes
in HubSpot appear on the board (auto-refresh every 30s), and edits on the board
(status, priority, dates, type, tasks, descriptions, notes) write straight back
to HubSpot.

## Setup, start to finish

Roughly five minutes, once. Details for each step are below.

1. **HubSpot** → create a Private App, copy the token. ([step 1](#1-create-the-hubspot-private-app))
2. **Deploy** this folder to Vercel. ([step 2](#2-deploy-to-vercel))
3. **Vercel → Storage → Create Database → Postgres → Connect.** This is free (Neon's
   free plan: 1 GB, no card, no overage billing) and sets `POSTGRES_URL` for you.
   The board creates its own tables on first run — nothing to migrate or maintain.
4. **Vercel → Settings → Environment Variables:** add `HUBSPOT_TOKEN`,
   `BOOTSTRAP_SUPERADMIN_EMAIL` and `BOOTSTRAP_SUPERADMIN_PASSWORD`. ([step 3](#3-attach-a-database-and-set-the-environment-variables))
5. **Redeploy**, open the URL, sign in with that bootstrap email and password, and
   set a real password when prompted.
6. **👥 Users** in the header → add everyone else. ([step 5](#5-use-it))

From then on, adding or removing a person is step 6 only — never Vercel.

## How it works

```
Browser  ──►  /api/auth   (sign in, manage users)  ──►  Postgres  (who may sign in)
         ──►  /api/hs     (serverless, holds token) ──►  HubSpot CRM API
         ──►  /api/report (audit log, super admin)
              │  session token            │  HubSpot token (never sent to browser)
              └──── tickets / writes ◄────┘
```

- `index.html` — the board, plus a bridge script that signs people in and routes
  the board's data calls to `/api/hs`.
- `api/hs.js` — the proxy. Holds the HubSpot token and translates the board's
  operations into HubSpot v3/v4 API calls.
- `api/auth.js` + `api/_auth.js` — sign-in, password changes, user management.
- `api/_db.js` — the Postgres schema (created automatically on first run).
- `api/report.js` + `who.html` — the audit log. Super admin only.

**Signing in.** There is no HubSpot login on a public URL, so the board has its
own: people sign in with their **work email and a password they choose**. The
super admin adds people in the board's **Users** panel — nothing in Vercel, and
no redeploy, to give someone access or take it away.

A password is never stored, only a salted **scrypt** hash. A successful sign-in
returns a signed session token (7 days) that the browser sends as
`Authorization: Bearer …`; the server re-reads the account on every request, so
a deactivated or reset account stops working immediately rather than when the
token expires. Sign-in is rate limited per email and per IP. The HubSpot token
lives only in the server environment and never reaches the browser.

Who someone is decides both their name in the activity log and what they may do
— **member**, **admin** or **super admin**; see [Roles](#4-roles).

## 1. Create the HubSpot Private App

In portal **242531638**: Settings → Integrations → Private Apps → **Create a private app**.

On the **Scopes** tab, enable read **and** write for the CRM objects the board uses:

| Object   | Scopes to enable                                     |
| -------- | ---------------------------------------------------- |
| Tickets  | `crm.objects.tickets.read`, `crm.objects.tickets.write` |
| Deals    | `crm.objects.deals.read`  (for the hotel names)      |
| Tasks    | read + write (checklists)                            |
| Notes    | read + write (ticket notes)                          |

> In current HubSpot portals, Tasks and Notes read/write are covered by the
> **`crm.objects.commercepayments`**-style granular toggles listed under
> **CRM → “Tasks”** and **“Notes”**. If you don't see separate Note/Task
> toggles, granting `crm.objects.contacts.read/write` plus the engagement
> scopes shown in the picker is sufficient — enable read + write wherever
> "Tasks" and "Notes" appear.

Create the app, then copy the **Access token** (looks like `pat-na2-…`).
**Keep it secret — do not paste it into chat or commit it.**

## 2. Deploy to Vercel

**Option A — Vercel CLI (from this folder):**

```bash
npm i -g vercel
vercel            # first run: link/create the project, accept defaults
vercel --prod     # deploy to the production URL
```

**Option B — Dashboard:** push this folder to a Git repo, then Vercel →
**Add New → Project → Import**, and deploy (framework preset: *Other*).

## 3. Attach a database and set the environment variables

The user directory (emails, password hashes, roles) lives in Postgres.

**Vercel → Storage → Create Database → Postgres**, then **Connect** it to this
project. That sets `POSTGRES_URL` for you. The board creates its own tables
(`board_users`, `board_config`, `board_login_attempts`) the first time it runs —
there is no migration to run.

Then set these in **Settings → Environment Variables** (see `.env.example`):

| Variable | Required | What it's for |
|---|---|---|
| `HUBSPOT_TOKEN` | yes | The Private App token from step 1. |
| `POSTGRES_URL` | yes | Set for you when you connect the database. |
| `BOOTSTRAP_SUPERADMIN_EMAIL` | first deploy | The first super admin's email. |
| `BOOTSTRAP_SUPERADMIN_PASSWORD` | first deploy | A long throwaway password; you must change it at first sign-in. |
| `BOOTSTRAP_SUPERADMIN_NAME` | optional | Display name, e.g. `Ajay`. Defaults to the part before the `@`. |

The three `BOOTSTRAP_*` variables only do anything **while no active super admin
exists**. Once one does, they are ignored — so they can't be used as a back door
into a running board. They are also the way back in, with one caveat worth
knowing: they work only while no **active** super admin row exists. If the
super admin account is still active but nobody can sign in to it, deactivate
that row in `board_users` first, then set these and redeploy.

Redeploy after changing any variable.

> The board signs its session tokens with a secret it generates once and keeps
> in the database, so there is no signing key for you to set or rotate.

## 4. Roles

Each account carries a role. Every check below is enforced **on the server**
in `api/hs.js` and `api/report.js` — the browser's role only decides what gets
drawn, never what's allowed.

| Can do                                                      | member | admin | super admin |
| ----------------------------------------------------------- | :----: | :---: | :---------: |
| Board: tickets, tasks, prerequisites, OTA tracker, notes      |   ✓    |   ✓   |      ✓      |
| See their own activity                                        |   ✓    |   ✓   |      ✓      |
| See the whole team's activity                                 |        |   ✓   |      ✓      |
| Property services (Revenue Mgmt + Google ARI)                 |        |   ✓   |      ✓      |
| Rewrite OTA stage attribution · deal property history         |        |   ✓   |      ✓      |
| **Delete notes** (`archive_note`)                             |        |       |      ✓      |
| **The audit log** (`who.html`, 📋 View Activity Logs)         |        |       |      ✓      |

Who holds what today: **Ajay** is the super admin, **Raj** is the admin, and
everyone else is a member.

A super admin can do everything an admin can — the tier is strictly additive.
When adding a check, test with `isAdmin()` for "admin or above" and
`isSuperAdmin()` only for the two reserved rows; never compare role strings
directly, or a super admin ends up with less access than an admin.

To change someone's role, set `role` in `BOARD_USERS`, or edit their entry in
`EXTRA_USERS` in `api/_users.js`. Unrecognised roles fall back to `member`.

## 5. Use it

**First sign-in.** Open the production URL, sign in with the bootstrap email and
password, and the board immediately asks you to set a password of your own.

**Adding everyone else.** As super admin, click **👥 Users** in the header:

1. Type their work email, their name, and pick a role.
2. **Add user** shows a one-time password **once** — copy it and pass it on.
3. They sign in with it and are made to choose their own password straight away.

Use the same display names people already have in the activity log (e.g. `Raj`
rather than `Rajesh K.`), or past entries won't line up with new ones.

The same panel re-roles people, resets a forgotten password (which signs that
person out everywhere), deactivates an account, or deletes it. **Deactivate**
is usually what you want when someone leaves: it blocks access but keeps their
name readable on everything they did. The board won't let you remove the last
super admin, or delete your own account.

The Owner dropdown on tickets is drawn from the active users here, so adding
someone also makes them assignable.

## Notes & tuning

- **Refresh cadence:** `index.html` polls every 30s (`setInterval(..., 30000)`).
  Raise the number to reduce API calls; lower it for fresher data.
- **Rotate access:** reset or deactivate the person in the **Users** panel —
  both take effect immediately and sign them out everywhere. Rotate
  `HUBSPOT_TOKEN` in HubSpot if it's ever exposed.
- **Sessions** last 7 days. Changing a password, resetting one, or deactivating
  an account invalidates that person's existing sessions at once.
- **Rate limiting:** 8 failed sign-ins per email and 30 per IP in 15 minutes,
  then `429` for the rest of the window (`api/_auth.js`).
- **Build version:** `BUILD` appears in both `api/hs.js` and `index.html` and
  must be bumped in both together — open boards compare the two and reload
  themselves when the server is newer. After a role change this is what gets
  everyone onto the new rules without being told to refresh.
- **Owner/portal** are pinned in `api/hs.js` (`OWNER`) and `index.html`
  (`OWNER`, `PORTAL`, region `na2`). Update both if they change.
- **Near-instant HubSpot→board updates** would need HubSpot webhooks + a push
  channel; polling every 30s is the simple, reliable default.
