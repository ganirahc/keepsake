# Keepsake

Save highlights, pages, images, links and notes from anywhere on the web. Free, private, and now syncs across devices.

- `keepsake-extension/` the Chrome extension (load unpacked)
- `docs/` the website version, served by GitHub Pages (generated, don't edit by hand)
- `supabase/schema.sql` the database table + security rules for sync
- `scripts/build-docs.sh` copies the website files into `docs/`

## One-time setup for sync

1. **Create a Supabase project** at supabase.com (free). Pick a region near you and save the database password somewhere.
2. **Create the table:** Supabase dashboard → *SQL Editor* → *New query* → paste all of `supabase/schema.sql` → *Run*.
3. **Make sign-up simple:** *Authentication → Sign In / Providers → Email* → turn **Confirm email** off (wording may differ slightly). Otherwise Supabase emails a confirmation link before the first sign-in.
4. **Copy your keys:** *Project Settings → API*: the **Project URL** and the **anon / publishable** key.
5. **Paste them into `keepsake-extension/config.js`.** Never use the `service_role` key.
6. **Reload the extension** (`chrome://extensions` → reload icon on Keepsake).
7. Open the library → click **Sign in to sync** → *Create account*. Do the same on your other computer, with the same email and password.

## Put the website on GitHub Pages

```bash
./scripts/build-docs.sh          # copies the site into docs/
git add . && git commit -m "Add sync and web version" && git push
```
Then on GitHub: repo → *Settings → Pages* → *Deploy from a branch* → branch `main`, folder `/docs` → Save. The site appears at `https://<your-username>.github.io/<repo-name>/`. Sign in there with the same account to read and edit your keeps from any browser, including your phone.

Run `./scripts/build-docs.sh` again whenever you change files in `keepsake-extension/`.

## How sync works

Each keep is a row in `records`, owned by your account (row-level security means nobody else can read it). Every change is stamped with a time; if two devices edit the same keep, the newest edit wins. Deletes sync too. Saves upload within a couple of seconds, other devices pick them up within about 5 minutes (extension) or a minute (open library page), and when you open or focus the library. Everything is also kept locally, so it works offline and syncs when you reconnect.

## Notes

- The website can browse, search and edit. Saving from other sites needs the extension (only extensions can read selected text on other pages).
- Back up occasionally with **Export**. Free Supabase projects may pause after a period of inactivity; check Supabase's current terms.
- The anon key is public by design, but only because of the security rules in `schema.sql`. Don't skip step 2.
