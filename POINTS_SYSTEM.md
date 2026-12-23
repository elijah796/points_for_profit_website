# Points For Profit — Points & Receipt Tracking System

This document explains the points system added to the Points For Profit website:
the stack, the rules, the assumptions, and the setup steps.

> **Important:** The public website is static files on GitHub Pages. GitHub Pages
> cannot run a login, a database, or file storage. The points system therefore
> runs as a small Node.js server in this same repository, and that server serves
> **both** the existing public pages and the two login-protected sites
> (`/nonprofit` and `/manager`). See [Going live](#going-live).

---

## 1. What was built

Two separate sites with separate login pages and separate accounts:

| Site | Address | Who logs in | Accounts |
| --- | --- | --- | --- |
| Nonprofit site | `/nonprofit` (login: `/nonprofit/login`) | Nonprofit staff | One account per nonprofit organization (created by the manager) |
| Manager site | `/manager` (login: `/manager/login`) | Points For Profit owner/staff | Manager accounts (the first one is created from environment variables) |

- The public site has one small **“Log in”** link in the navigation (desktop and
  mobile) on `index.html`, `businesses.html`, and `Non-Profits.html`. It opens
  `login.html`, which has two choices: **Nonprofit** and **Manager**.
- The login pages (`/manager/login`, `/nonprofit/login`), the `login.html`
  chooser, and `404.html` show a link back to the home page and the contact
  footer (office phone, cell phone, email, address). The contact details are
  repeated in `server/views.js` (`publicFooter`), `login.html`, and `404.html`;
  update all three when they change.
- Both logged-in sites also have a **Main Site** link in the top bar, next to
  **Log out**. It opens the public home page (`/`) in the same tab and does not
  log the user out. The session stays active, so the browser **Back** button
  returns to the signed-in site.
- Businesses have **no accounts and no view**. They only appear as names in the
  organization list. There is no public sign-up, guest, demo, or read-only
  access.
- Every page of both sites is behind the login. A visitor who is not logged in
  and opens any `/nonprofit/...` or `/manager/...` page is sent to that site's
  login page. JSON helper routes return `401`. No points data, totals, receipt
  images, or forms are sent before login.
- Each site uses its own cookie (`pfp_nonprofit_session` and
  `pfp_manager_session`). A nonprofit session cannot open the manager site, and
  a manager session cannot open the nonprofit site. Trying to log in on the
  wrong site shows a clear message and does not log the person in.
- Both sites use the public site's existing files and look: `index.css`,
  `styles/navMenu.css`, the Roboto font, the logo image, the purple gradient,
  colors, rounded cards, and shadows. The new rules live in `styles/points.css`
  and `Scripts/points.js`.

---

## 2. Stack and why

| Part | Choice | Why |
| --- | --- | --- |
| Web server | **Node.js 24 + Express** | Small, well understood, one process can serve the existing static pages and the protected pages. Node 22.5+ is required. |
| Database | **SQLite** through Node's built-in `node:sqlite` (`DatabaseSync`) | No extra service or account. One database file in `data/points.db`. Whole numbers (cents and points) are stored exactly. Fine for a small network. |
| Login | **Own email + password login** with `node:crypto` scrypt password hashing and random session tokens stored (hashed) in SQLite | No third-party auth account or fee. Separate cookies per site. Sessions expire after 7 days. |
| File storage | **Local disk** in `DATA_DIR/uploads` | Receipt images are served only through logged-in routes that check who owns the receipt. No public bucket. |
| OCR / receipt reading | **tesseract.js** (free, runs on the server, no account or API key). Optional **OCR.space** free-tier API if `OCR_SPACE_API_KEY` is set | Works out of the box for free. OCR.space can be switched on later for better accuracy on hard receipt photos. |
| Hosting | **Render.com** (blueprint in `render.yaml`) with a small persistent disk | Low-cost hosting for a Node server with persistent SQLite + uploads. GitHub Pages cannot run this. |

Only three npm packages are needed: `express`, `multer` (file uploads), and
`tesseract.js` (OCR).

---

## 3. Points rules (implemented exactly)

- **The receipt gives only the money spent. The website calculates the points.**
  Nobody types in points. All points fields are read-only and update as soon as
  the organization, amount, or date changes, before submitting.
- **Money is stored in whole cents; points are whole numbers.**
  - Business spent at: **1,000,000 points per $1** = 10,000 points per cent.
  - Nonprofit spent at: **2,000,000 points per $1** = 20,000 points per cent (double).
  - Example: `$12.50` at a business = `1250 × 10,000 = 12,500,000 pts`.
  - Manager-entered spending uses the same rules.
- **No approval step.** A receipt and its points count the moment it is saved.
  There is no pending status, no review queue, and no approve button. Totals
  include the receipt at once. A nonprofit can edit or delete its own receipt;
  the manager can edit or delete any receipt.
- **Bonus points are pre-added by the system.** Each receipt stores a snapshot
  of the rules that applied (name, detail, points) so the manager can check the
  math later. Editing a receipt recalculates base and automatic bonus points
  with the rules that are active at that moment and keeps any manual
  adjustments.
- **Multiple rules:** if two rules match the same purchase, their bonus points
  are added together.
- **“Extra points per $1”** uses the same exact cents math:
  `bonus = floor(amount_cents × bonus_per_dollar / 100)`. Example: `$10.00` at a
  business with a `500,000 pts per $1` rule earns `10,000,000` base +
  `5,000,000` bonus = `15,000,000 pts`.
- **Flat bonus rules** add the fixed number of points once when the rule matches.
- **Manual adjustments (manager only):** the manager can add or remove bonus
  points on a single receipt with a short reason. Every adjustment is stored in
  `bonus_adjustments` with who made it and when. The reason is required.
  Nonprofits cannot change their own bonus points.
- **Manager personal receipts:** when a manager receipt has no nonprofit chosen,
  it is stored with no credited nonprofit and shows as **“Manager”** in the
  tables. Its points belong to no nonprofit. The manager can choose one
  nonprofit for a split receipt, or leave it as Manager.

### ⚠️ Bonus rules are a placeholder

**No bonus rules are pre-filled.** The owner will provide a document that
explains the bonus rules later. Until that document arrives, bonus points are
**0**, and only the base 1,000,000 / 2,000,000 per $1 rule applies.

When the document arrives, the manager enters the rules in **Manager → Bonus
Rules** — no code changes are needed. A rule supports:

- **Amount spent:** optional minimum and/or maximum (spending tiers).
- **Organization spent at:** all organizations, all businesses, all nonprofits,
  Pinnacle Partners, or one specific organization.
- **Bonus amount:** a flat number of points, or extra points per $1.
- **Start and end date** (optional, inclusive, compared to the purchase date).
- **On/off switch** (rules can be turned on and off without deleting them).

A rule applies when it is on, its date range includes the purchase date, the
organization spent at matches, and the amount is inside the min/max range.
Rules apply to receipts saved or edited from then on; receipts already saved
keep the bonus breakdown they were saved with. **If the owner's document says
two rules should not stack, or should combine differently, the calculation in
`server/points.js` (`calculateQuote`) is the one place to change.**

---

## 4. Google Sheet sync

The existing website loads businesses from the published CSV of the Google
Sheet (`gid=0`). The Non-Profits page loads nonprofits from a second published
CSV of the nonprofit tab. The server uses those same two published CSV links:

- `BUSINESSES_SHEET_CSV_URL` — default is the URL in `Scripts/businesses.js`.
- `NONPROFITS_SHEET_CSV_URL` — default is the URL in `Scripts/Non-Profits.js`.

The sheet is the source of the directory:

1. A **synced copy** is committed at `data/organizations.snapshot.json`
   (generated with `npm run make-snapshot`). It has 48 businesses and 18
   nonprofits at the time of writing, and lets the system start even if Google
   is temporarily unreachable.
2. On startup the server loads the snapshot only if the database has no
   organizations yet.
3. The server then fetches both published CSVs and **upserts** them into the
   `organizations` table: new rows are added, existing sheet rows are updated,
   and `#Pinnacle Partner` tags set the Pinnacle flag. It syncs at startup,
   every 6 hours by default, and whenever the manager presses **“Sync from
   Google Sheet”** on the Organizations page.
4. Rows the manager edits in the manager site are marked `manager_edited = 1`
   and are **not overwritten** by later sheet syncs. Rows added by the manager
   are never touched by sync. Nothing is deleted by sync.

If the owner adds a new tab or changes the sheet later, update the URL
environment variables (and run `npm run make-snapshot` to refresh the snapshot).
The snapshot is generated from the sheet, not typed by hand.

---

## 5. Receipt scanning (OCR)

- The nonprofit purchase form has **Take photo** (opens the phone camera) and
  **Choose file** buttons. Photos and files can also be attached in edit forms
  and in the manager upload form. Allowed types: JPG, PNG, WEBP, GIF, HEIC/HEIF,
  and PDF. The default size limit is 10 MB (`MAX_UPLOAD_MB`).
- When an image is selected, the browser posts it to `/nonprofit/api/ocr`
  (or `/manager/api/ocr`). The server reads the text, then parses:
  - **Store name** and tries to match it to an organization in the directory,
  - **Date** (MM/DD/YYYY, YYYY-MM-DD, “Dec 23, 2026”, etc.),
  - **Receipt total** (lines with TOTAL / AMOUNT DUE / GRAND TOTAL / BALANCE
    DUE; subtotals and savings lines are ignored).
- The form is pre-filled with the store, date, and amount. **The user checks
  and fixes anything before saving.** The OCR service never reads or supplies
  points.
- If OCR cannot read the image (or the file is a PDF), the form stays available
  for manual entry with a clear message.
- **Default engine:** tesseract.js runs locally in Node and downloads its
  English language data on first use (cached in `DATA_DIR/tesseract`). It needs
  outbound internet the first time. To use OCR.space instead, create a free key
  at <https://ocr.space/ocrapi> and set `OCR_SPACE_API_KEY`. If OCR.space fails,
  the server falls back to tesseract.js.

---

## 6. Features by site

### Nonprofit site (`/nonprofit`)

1. **Log a purchase:** searchable list of all businesses and nonprofits, amount,
   date, optional note, receipt photo/file (scan or manual).
2. **Scan a receipt:** pre-fills store, date, and amount; the user can fix
   anything.
3. **Bonus points preview:** base points, bonus points with the rule breakdown,
   and total points, shown with the formula
   (`amount × base rate + bonuses = total`) before saving.
4. **History:** total points, receipts count, total spent; list of the
   organization's own receipts with receipt image link, base, bonus, and total
   points; sort by date, amount, or organization name; filter by organization;
   edit and delete own receipts.
5. **Main Site** in the top bar opens the public website home page (`/`). The
   session stays active.
6. **Log out** ends the session.

A nonprofit account only sees receipts credited to its own organization.
Manager receipts credited to that nonprofit also appear in its totals and
history (read-only for the nonprofit; a nonprofit cannot edit or delete a
manager-uploaded line because `owner_type` is `manager`).

### Manager site (`/manager`)

1. **Summary (`/manager`):** total dollars, receipts, and points; a table for
   every business and nonprofit with total dollars spent, receipt count, total
   points, and the nonprofits that logged/credited spending there (with amounts).
2. **All receipts (`/manager/receipts`):**
   - Columns: date, nonprofit (or “Manager”), organization spent at, amount,
     base/bonus/manual/total points, receipt image link, edit/delete actions.
   - Sort by organization name (A–Z, Z–A), amount spent (high–low, low–high),
     date (newest, oldest). Default: newest first.
   - Filter by nonprofit (including “Manager”) and by organization spent at,
     plus a search box (store, nonprofit, note, date, email). Filters, search,
     and sort combine.
   - **Export CSV** downloads the currently filtered and sorted table
     (`/manager/receipts.csv` with the same query parameters).
3. **Upload & split (`/manager/upload`):** upload a receipt, enter the total and
   date, add split lines (organization + amount), and optionally credit the
   whole receipt to one nonprofit or leave it as Manager. Each split line
   becomes its own receipt record with its own base + bonus points and shows up
   in all tables and totals. The form shows the split sum, remaining amount, and
   a warning, and **blocks saving** when the split lines do not add up to the
   total. The server checks this again. Each line has its own live points
   preview.
4. **Bonus rules (`/manager/rules`):** add, edit, turn on/off, and delete rules
   as described in section 3. The page states that rules are a placeholder
   until the owner's document arrives.
5. **Edit any receipt (`/manager/receipts/:id/edit`):** change credited
   nonprofit/Manager, organization, amount, date, note, or receipt file;
   see the saved bonus breakdown and math; **add manual bonus adjustments**
   with a reason; delete the receipt.
6. **Organizations (`/manager/organizations`):** view all businesses and
   nonprofits, add or edit them, and run/see the Google Sheet sync.
7. **Accounts (`/manager/accounts`):** add nonprofit accounts (and additional
   manager accounts), reset any account's password, and remove access. Removing
   access deactivates the account and ends its sessions; the receipts it logged
   stay in history. The manager cannot remove their own account.
8. **Main Site** in the top bar opens the public website home page (`/`). The
   session stays active.
9. **Log out** ends the session.

---

## 7. Data model (SQLite)

- `organizations` — businesses and nonprofits (`kind`, `name`, `category`,
  `description`, `tags`, `site_url`, `is_pinnacle`, `source`,
  `external_key`, `manager_edited`).
- `users` — accounts only for `nonprofit` (linked to `org_id`) and `manager`
  (`org_id` null). `is_active` for removed accounts.
- `sessions` — hashed session tokens, user, site, expiry.
- `receipts` — one row per receipt or split line: `owner_type`
  (`nonprofit`/`manager`), `nonprofit_org_id` (credited nonprofit; null =
  Manager), `logged_by_user_id`, `organization_id` (spent at), `amount_cents`,
  `purchased_on`, `base_rate`, `base_points`, `bonus_points`,
  `bonus_breakdown` (JSON snapshot), `manual_adjustment_points`,
  `total_points`, `note`, receipt file info, `split_group_id`,
  `split_total_cents`, timestamps.
- `bonus_rules` — rule fields listed in section 3.
- `bonus_adjustments` — receipt id, points (signed), reason, manager, time.
- `sheet_sync` — last sync attempt/success and result.

Money and points are `INTEGER` columns. Points are calculated with integer
arithmetic from cents, so they never lose precision.

---

## 8. Assumptions (things not covered by the brief)

- **Two separate sites at `/nonprofit` and `/manager`** on the same domain,
  sharing one database and the same points rules behind the scenes.
- **“Organization name” sorting** in the manager’s All Receipts table sorts by
  the **organization spent at**, which is the table’s “Organization spent at”
  column. (If the owner wants to sort by the credited nonprofit instead, that
  is a small change in `RECEIPT_SORTS` in `server/routes-manager.js`.)
- **No approval step.** Every receipt counts as soon as it is saved. No pending
  or review status exists.
- **Default permissions:** a nonprofit can edit or delete receipts it logged;
  the manager can always edit or delete any receipt, including nonprofit
  receipts. Manager-uploaded lines credited to a nonprofit are visible to that
  nonprofit but only the manager can edit or delete them.
- **Bonus rules are not guessed.** Bonus points stay 0 until the manager enters
  rules. Multiple matching rules add together. Rules use the **purchase date**
  for their start/end dates and the **organization spent at** for their
  organization/group condition. “Spending tiers” are minimum/maximum receipt
  amount. Per-$1 bonuses round down to a whole point if the math is not exact.
- **Pinnacle Partners** are businesses whose sheet `Tags` column contains
  `#Pinnacle Partner` (or a business the manager marks as Pinnacle). The
  “Pinnacle Partners” rule group matches any organization with the Pinnacle
  flag.
- **Nonprofit-to-nonprofit double rate** uses the type of the organization
  **spent at** (destination). Spending at a business = 1,000,000 per $1;
  spending at a nonprofit = 2,000,000 per $1. Manager lines use the same rule.
- **Manager receipts** without a chosen nonprofit stay as manager records with
  points that belong to no nonprofit.
- **Split receipts:** the credit choice applies to the whole split receipt
  (one nonprofit or Manager), and every split line becomes its own receipt
  record. Splits must have at least one line and every line must be greater
  than $0.00.
- **Receipt files** are stored on local disk and served only through
  authenticated routes. If two split lines share a file, deleting one line does
  not delete the file while another line still uses it.
- **No accounts for businesses, no public sign-up, no public points page.**
- **Passwords** must be at least 8 characters. Logins have no email
  verification or password-reset email; the manager resets passwords.
- **Dates** are stored as `YYYY-MM-DD` and future purchase dates are rejected.
  “Today” uses UTC.

---

## 9. Environment variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `MANAGER_EMAIL` | First setup | — | Email for the first manager account. Created on startup if it does not exist. |
| `MANAGER_PASSWORD` | First setup | — | Password for that first manager account (at least 8 characters). |
| `MANAGER_NAME` | No | `Points For Profit Manager` | Display name for that account. |
| `PORT` | No | `3000` | Port the server listens on (Render sets this). |
| `DATA_DIR` | No | `<repo>/data` (or `~/pfp-data` on Hostinger, see section 11) | Folder for `points.db` and `uploads/`. A leading `~` means the user's home folder (for example `~/pfp-data`). Use a persistent path in production (for example `/var/data` on Render). |
| `BUSINESSES_SHEET_CSV_URL` | No | Published business sheet URL | Businesses CSV (Google Sheet tab `gid=0`). |
| `NONPROFITS_SHEET_CSV_URL` | No | Published nonprofit sheet URL | Nonprofits CSV (same as the Non-Profits page). |
| `SHEET_SYNC_ON_START` | No | `true` | Set to `false` to skip the startup sheet sync. |
| `SHEET_SYNC_INTERVAL_MINUTES` | No | `360` | Automatic sync interval. `0` disables it. |
| `OCR_SPACE_API_KEY` | No | — | Optional free OCR.space key. Without it, local tesseract.js is used. |
| `MAX_UPLOAD_MB` | No | `10` | Maximum receipt file size in MB. |
| `SESSION_DAYS` | No | `7` | Login session length in days. |

Keep real passwords and keys in the hosting dashboard (or a local `.env` file
that is **not** committed). Never commit `.env`.

---

## 10. Run it locally (for testing)

1. Install Node.js 22.5 or newer (Node 24 recommended).
2. In the repository folder run:
   ```bash
   npm install
   MANAGER_EMAIL=manager@example.com MANAGER_PASSWORD='change-this-password' npm start
   ```
   (On Windows PowerShell, set the variables with `$env:MANAGER_EMAIL="..."` first.)
3. Open <http://localhost:3000/>. The public site looks the same, with a new
   **Log in** link. The local database and uploaded receipts are created under
   `data/` (ignored by git).
4. Log in at `/manager/login` with the manager email/password. Go to
   **Accounts**, add a nonprofit account linked to an organization, then log in
   at `/nonprofit/login` in a separate browser (or log out first).
5. Optional: `npm run make-snapshot` refreshes `data/organizations.snapshot.json`
   from the live Google Sheet.

---

## 11. Going live

Pull request #20 merged this work into the **`Netlify`** branch. Before that
merge, `Netlify` was an older copy of the public site with no unique commits of
its own and sat behind `main`, so the merge also brought it up to date with
`main` (current WebP images, mobile menu fixes, and contact updates) plus the
points system. `Netlify` now contains all of `main` plus the points system;
`main` itself does not have the points system yet.

GitHub Pages and Netlify's static site hosting only serve files. They cannot
run the Node server's logins, SQLite database, receipt storage, or OCR. On a
static host, the login chooser (`/login.html`) checks for the app server,
shows a note, and disables the two login buttons; missing pages (including
`/nonprofit/...` and `/manager/...`) use `404.html`, which explains that
those sites need the app server. To put the points system online, the site
must be served by the Node server. The Render.com steps come first (a
blueprint is included); Hostinger Web/Cloud hosting is described after them.

1. **Create a Render.com account** and choose **New → Blueprint**, then pick this
   repository and the branch you will deploy (`Netlify`, which already has
   this work, or `main` after it is merged there). Render reads `render.yaml`
   and creates a Node web service with a
   1 GB persistent disk mounted at `/var/data`.
   (Equivalent steps on any Node host: build `npm ci --omit=dev`, start
   `npm start`, attach a persistent disk, set the environment variables above.)
2. **Set environment variables in the host dashboard:**
   - `MANAGER_EMAIL` and `MANAGER_PASSWORD` (the first manager login),
   - leave the sheet URLs at their defaults unless the sheets change,
   - optional `OCR_SPACE_API_KEY` for better receipt reading.
3. **Deploy.** Check `https://<your-render-url>/` shows the public site and
   `/login.html` shows the two login choices. Log in as the manager and add
   nonprofit accounts under **Accounts**.
4. **Move the domain `pointsforprofit.org`** from its current static host
   (GitHub Pages, or Netlify if it is connected to that branch) to the Node
   host: in Render, add the custom domain `pointsforprofit.org` (and `www` if
   used),
   then change the DNS records at the domain registrar to the values Render
   shows. Remove the old GitHub Pages DNS records only when the new host is
   verified. The `CNAME` file in the repository is not used by Render and can
   stay as it is.
5. **Important before publishing:** the `Netlify` branch now contains this
   work (and `main` will after it is merged there). If Netlify is connected to
   `Netlify`, or GitHub Pages to `main`, that branch's public site will show
   the new “Log in” links pointing to `/login.html`, `/nonprofit/login`, and
   `/manager/login`. The two points sites work only on the Node host, so
   **deploy the Node host and move the domain before (or at the same time as)
   publishing that branch** so the login link does not lead to a missing page.
   If the public site must stay on Netlify static hosting, the points backend
   still needs a Node-capable host with a persistent disk (or a later move to
   a managed database and file storage); Netlify static hosting alone cannot
   run it.
6. **Backups:** the database and receipt files live in the disk at
   `DATA_DIR` (`/var/data` on Render, `~/pfp-data` on Hostinger). Back up that
   disk/folder regularly (for example disk snapshots or a scheduled copy of
   `points.db` and `uploads/`).

### Hostinger Web or Cloud hosting (alternative to Render)

Hostinger's Node.js app hosting also works. The Free plan is enough for a
test: 1 Node.js website, 1 CPU core, 512 MB RAM, 1 GB storage, and a free
temporary `*.hostingersite.com` address with SSL for 12 months. The Free plan
has no SSH or FTP access.

1. In hPanel open **Websites** → **Create site** → **Web App**. Pick a domain,
   or click **Continue with temporary domain** for testing. On **Deploy your
   web app**, choose **Import your Git repository**, connect GitHub, and pick
   this repository and the branch to deploy (`Netlify`).
2. Build settings: **Node.js 24**, runtime **Node.js**, package manager npm,
   entry file `server/index.js`. Leave the build command and output directory
   empty. Saving the settings deploys the app.
3. Environment variables (website dashboard → **Environment variables**):
   - `MANAGER_EMAIL` and `MANAGER_PASSWORD` (the first manager login),
   - optional `MANAGER_NAME`,
   - optional `OCR_SPACE_API_KEY` for faster receipt reading,
   - `DATA_DIR` is optional on Hostinger. When the app runs from Hostinger's
     `hbuilds` folder and `DATA_DIR` is not set, it stores `points.db` and
     `uploads/` in `~/pfp-data` (the home folder, for example
     `/home/u123456789/pfp-data`), which deploys do not replace. You can also
     set `DATA_DIR=~/pfp-data` or the full path yourself.
   Saving environment variables redeploys the app. To see which folder the app
   chose, open **Runtime Logs** in the website dashboard sidebar and look for
   `Data directory: ...` after the restart.
4. Open the temporary address, check `/` and `/login.html`, then log in at
   `/manager/login` and add nonprofit accounts under **Accounts**.
5. `~/pfp-data` belongs to the hosting account, not to one app. Keep Hostinger
   pull request previews turned off in production, or give each app its own
   `DATA_DIR`; otherwise the live site and previews share the same database
   and receipts. On paid plans, **Files → FTP Accounts** shows the full home
   path under **Create New FTP account** (it looks like
   `/home/u123456789/domains/...`; the part before `/domains` is the home
   folder). The File Manager's **All hosting files** view shows folders only,
   not the server path. The Free plan has no FTP page, and you do not need it
   because `~/pfp-data` is used automatically.

Hostinger limits on Web/Cloud plans: the app stops after a period without
visitors and starts again on the next request; each request is stopped after
120 seconds; always-running background workers are not supported. On the Free
plan the site also sleeps after 7 days with no visitors; click **Wake** in the
Hostinger dashboard to start it again. Logins and saves are fast. The sheet
sync runs on each start and the manager has a **Sync now** button. Receipt OCR
is slower on shared CPU (512 MB RAM on the Free plan); an `OCR_SPACE_API_KEY`
makes it faster. For heavy use or no idle stops, use a VPS or Render.

Compared with `main`, the repository files are the same as before plus the new
server, styles, and points pages; the only change to existing public pages is
the added “Log in” navigation link and the new `login.html` chooser page.
Because the old `Netlify` branch was behind `main`, the merge into `Netlify`
also replaced old PNG image assets with the WebP images and menu/contact
updates that `main` already had. No existing page content, business directory,
or style was removed or rewritten by this work.
