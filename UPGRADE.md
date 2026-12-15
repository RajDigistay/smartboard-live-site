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
| `BOOTSTRAP_SUPERADMIN_EMAIL` | the super admin's email |
| `BOOTSTRAP_SUPERADMIN_PASSWORD` | a long random password, used once |
| `BOOTSTRAP_SUPERADMIN_NAME` | their display name |

Leave every existing variable alone for now, `HUBSPOT_TOKEN` and the old
`BOARD_PASS_*` included.

These three only do anything **while no active super admin exists**. Once one
does they stop working, so they are not a back door — and they are the way back
in if everyone is ever locked out. Leave them in place.

> Whoever types the bootstrap password knows it. Either let the super admin set
> that field themselves, or have them change it as soon as step 3 lands (the
> board forces a change at first sign-in regardless).

## Step 3 — Deploy (the switchover)

Confirm steps 1 and 2 are really done, then merge to `main` and let Vercel
deploy. The board should show an email + password sign-in instead of the
passcode box.

Seeing *"No database attached yet"* means step 1 didn't take: check the
database is connected to this project, then redeploy.

## Step 4 — The super admin adds everyone

They sign in with the bootstrap email and password, set a real password when
prompted, then **👥 Users** → add each person (email, name, role) → pass on the
one-time password shown once. See [README.md § 5](README.md#5-use-it).

Use the display names people already have in the activity log, or old entries
won't line up with new ones.

## Step 5 — Delete the old passcode variables

Once everyone is in: remove `BOARD_PASSCODE`, every `BOARD_PASS_*`, and
`BOARD_USERS`. They do nothing now. No redeploy needed. Keep `HUBSPOT_TOKEN`,
`POSTGRES_URL` and the three `BOOTSTRAP_SUPERADMIN_*`.

## Rolling back

Nothing here is destructive. Redeploying the previous build restores the
passcode board; the database and new variables simply sit unused.
