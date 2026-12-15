# Upgrading the live board to email + password sign-in

One-off runbook for the switch from shared passcodes to email accounts.
Normal first-time setup is in [README.md](README.md); this file is for the
board that is **already live on Vercel with passcodes**.

The order matters. Steps 1 and 2 are safe to do on the running board — the
code deployed today ignores them. Step 3 is the switchover: every passcode
stops working the moment it deploys, and only the super admin can get in until
they add everyone. Do step 3 when the team isn't mid-work, with the super admin
free to follow on immediately. About fifteen minutes in total.

## Step 1 — Attach the database (safe)

Vercel → the project → **Storage** → **Create Database** → **Postgres** (Neon)
→ **Free** plan → **Connect** it to this project, ticking Production.

Connecting sets `POSTGRES_URL` for you. The board creates its own tables on
first run: nothing to import, migrate or maintain. The free plan gives 1 GB,
needs no card, and Neon does not bill overages — the user list is kilobytes.

## Step 2 — Add three variables (safe)

**Settings → Environment Variables**, each ticked for Production:

| Name | Value |
| --- | --- |
| `BOOTSTRAP_SUPERADMIN_EMAIL` | the super admin's email — the address they will actually type |
| `BOOTSTRAP_SUPERADMIN_PASSWORD` | a long random password, used once |
| `BOOTSTRAP_SUPERADMIN_NAME` | their display name |

Leave every existing variable alone for now, `HUBSPOT_TOKEN` and the old
`BOARD_PASS_*` included.

These three only do anything **while no active super admin row exists**. Once
one does they stop working, so they are not a back door. Leave them in place —
but read ["If the super admin is ever unreachable"](#if-the-super-admin-is-ever-unreachable)
before relying on them as a recovery route, because the condition is stricter
than "everyone is locked out".

> Whoever types the bootstrap password knows it. Either let the super admin set
> that field themselves, or have them change it as soon as step 3 lands (the
> board forces a change at first sign-in regardless).

## Step 3 — Deploy (the switchover)

**This project is not linked to GitHub.** The live board is deployed from the
maintainer's own machine with the Vercel CLI, so merging to `main` deploys
nothing by itself — the switchover happens only when someone runs the deploy.
That is a useful safety margin: the code can land on `main` and be reviewed
with the board still running as normal.

Read the change before deploying it. It replaces the whole sign-in path and
runs with the HubSpot token, so it deserves a read rather than a straight
deploy. `api/_auth.js`, `api/auth.js` and the bridge script at the top of
`index.html` are the parts that matter.

Confirm steps 1 and 2 are really done, then:

```bash
git pull && vercel --prod
```

The board should show an email + password sign-in instead of the passcode box.

Seeing *"No database attached yet"* means step 1 didn't take: check the
database is connected to this project, then deploy again.

## Step 4 — The super admin adds everyone

They sign in with the bootstrap email and password, set a real password when
prompted, then **👥 Users** → add each person (email, name, role) → pass on the
one-time password shown once. See [README.md § 5](README.md#5-use-it).

Use the display names people already have in the activity log, or old entries
won't line up with new ones.

Checked against HubSpot on 2026-12-15: the `smartboard_owner` dropdown has
accumulated **seven** labels for **four** people — `Ajay`, `Raj`, `shivendu`,
`shubham S`, `Shubham`, `Shubham Shiraguppi`, `Shivendu Gaur`. Of the 32
tickets that carry an owner, **none** uses `Shubham`, `shubham S` or
`shivendu`, and only the full names appear in the activity log. So the short
forms are dead labels, not people:

| Add this | Not these |
| --- | --- |
| `Raj` | — |
| `Shubham Shiraguppi` | `Shubham`, `shubham S` |
| `Shivendu Gaur` | `shivendu` |

Adding a separate "Shubham" would create an account for somebody who does not
exist.

## Step 5 — Delete the old passcode variables

Once everyone is in, remove the passcode variables. As of 2026-12-15 those
are `BOARD_PASSCODE`, `BOARD_PASS_SHUBHAM_SHIRAGUPPI`,
`BOARD_PASS_SHIVENDU_GAUR` and `BOARD_USERS` — check the project for any
other `BOARD_PASS_*`. They do nothing now. No redeploy needed.

Keep `HUBSPOT_TOKEN`, `POSTGRES_URL` and the three `BOOTSTRAP_SUPERADMIN_*`.

## If the super admin is ever unreachable

`BOOTSTRAP_SUPERADMIN_*` only takes effect while no **active** super admin row
exists, so it will not let a second person in while the existing account is
active. To recover: deactivate that row in `board_users`, set the three
variables to whoever needs access, redeploy, and sign in.

That is deliberate — it is what stops the bootstrap variables being a standing
back door — but it does mean whoever holds `POSTGRES_URL` can always reach the
database directly. The role split is a working agreement about who does what,
not a lock against whoever owns the Vercel project.

## Rolling back

Nothing here is destructive. Redeploying the previous build restores the
passcode board; the database and new variables simply sit unused.
