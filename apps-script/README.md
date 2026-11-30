# Photo upload backend (Google Apps Script)

`photos.html` on the site sends guests' photos and videos here, and this script
saves them into a Google Drive folder, one subfolder per guest name. Guests
don't need a Google account. Files are sent in 4 MB chunks through a Drive
resumable upload, so big videos work and a dropped connection only resends
one chunk.

## One-time setup (about 15 minutes)

### 1. Create the script and Drive folder

1. Go to <https://script.google.com>, click **New project**, and name it
   "Wedding Photos".
2. Click the gear (**Project Settings**), turn on **Show "appsscript.json"
   manifest file in editor**, and copy the **Script ID**.
3. In the editor, replace `Code.gs` and `appsscript.json` with the files in
   this folder.
4. Pick `setup` in the function dropdown and click **Run**. Approve the
   permissions prompt. (It warns that the app isn't verified. That's expected
   for your own script: **Advanced → Go to Wedding Photos**.) The log prints
   the URL of the new "Wedding Photos · 10.29.2027" folder in your Drive.

### 2. Deploy the web app

1. **Deploy → New deployment → Web app**.
2. Execute as **Me**. Who has access: **Anyone**.
3. Click **Deploy**, then copy the **Web app URL** (ends in `/exec`) and the
   **Deployment ID**.
4. Paste the URL into `UPLOAD_URL` at the top of `photos.js` and push. The
   page at `/photos.html` is now live.

### 3. Let GitHub Actions redeploy on push (optional)

After this, editing anything in `apps-script/` and pushing to `main` updates
the live script without changing its URL.

1. Turn on the Apps Script API for your account:
   <https://script.google.com/home/usersettings>.
2. On your computer: `npm install -g @google/clasp@2.4.2`, then `clasp login`.
   This writes `~/.clasprc.json`.
3. In the GitHub repo, go to **Settings → Secrets and variables → Actions**:
   - Secret `CLASPRC_JSON`: the full contents of `~/.clasprc.json`
   - Variable `APPS_SCRIPT_ID`: the Script ID from step 1
   - Variable `APPS_SCRIPT_DEPLOYMENT_ID`: the Deployment ID from step 2

`~/.clasprc.json` holds a token for your Google account. Keep it in GitHub
Secrets only and never commit it.

## Day-to-day controls

Uploads open and close on a schedule: they open at 11:00 AM on Wednesday,
October 27, 2027 (48 hours before the ceremony) and close one week later, at
11:00 AM on Wednesday, November 3. Before that the page says when sharing
opens; after it, the page thanks guests. Nothing to remember on the day.

Adjust in **Project Settings → Script properties** (no redeploy needed):

| Property       | Effect                                                              |
| -------------- | ------------------------------------------------------------------- |
| `OPENS_AT`     | When uploads open, e.g. `2027-10-27T11:00:00-04:00`.                |
| `CLOSES_AT`    | When uploads close, e.g. `2027-11-03T11:00:00-04:00`.               |
| `UPLOADS_OPEN` | Override: `true` forces open (testing), `false` forces closed. Delete it to follow the schedule. |
| `MAX_MB`       | Largest file accepted, in MB (default 2048).                        |
| `FOLDER_ID`    | Destination folder (set by `setup()`).                              |

## Limits worth knowing

- Uploads count against your Drive storage (15 GB free).
- Apps Script consumer quotas allow about 20,000 URL fetches a day. That's one
  per 4 MB chunk, which comes to roughly 80 GB a day, far beyond a wedding.
- The upload URL is public. Anyone who has it can upload while uploads are
  open, but nobody can see, list, or download what's in the folder.
