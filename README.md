# Box Tracker (storage-app)

A phone-friendly web app for knowing what's in every storage box and where each box is.
Built for one household: two logins, one shared inventory.

- **Boxes** get a short code (B001, B002…) and a place (Garage, Attic, Storage unit…).
- **Items** go in boxes, with an optional quantity, *Fragile* flag and notes. Type an item and press Enter; the keyboard stays up for the next one.
- **Things not in a box** (furniture, a ladder) can sit directly in a place. Open the place from **Places** to add them.
- **Boxes with no place**: leave a box's place blank if you'd rather not record it (e.g. a fire box).
- **Boxes inside boxes**: move a box into another box (like a knick-knack box inside a bin), and mark a box **Full**.
- **Owners**: mark an item or a box as Spencer, Elizabeth or Shared, and tap a name under the search bar to see only that owner's things. A box's owner covers everything in it, including boxes inside it and anything added later. In a box with no owner, each item can have its own.
- **Search** finds any item or box and tells you the box code and the place.
- **Move** an item (or several at once) to another box, or a box to another place.
- **Labels**: print QR labels. Scanning one with a phone camera opens that box.
- **Works offline**: once you've signed in on a phone, the app opens, searches and accepts changes with no signal, then syncs when you're back online.
- **Installable**: add it to your home screen and it opens like a normal app.

## How it's built (and why)

| Piece | What it does | Why this choice |
|---|---|---|
| Plain HTML, CSS, JavaScript in `public/` | The app itself | No build tools to install or break. What's in the folder is what gets served. |
| Firebase Hosting | Serves the app at `https://storage-app-a6fa9.web.app` | Free, HTTPS by default (required for installing a PWA). |
| Firebase Authentication (Email/Password) | The two logins | You create both accounts by hand; there's no public sign-up page. |
| Cloud Firestore | The database | Syncs live between both phones and keeps an offline copy on each. |
| `firestore.rules` | Who may read/write | The real lock on your data. Only the two listed accounts get in. |
| `public/sw.js` (service worker) | Saves the app's files on the phone | Lets the app open in a basement with no signal. |

Files you'll touch most:

- `public/js/firebase-config.js` – your Firebase project settings (already filled in).
- `firestore.rules` – the two allowed accounts (already filled in with your UIDs).
- `public/sw.js` – bump `VERSION` whenever you change the app so phones pick up the new copy.

## One-time setup (Windows)

You only do steps 1–5 once.

### 1. Turn on the Firebase pieces (in the browser)

Open the [Firebase console](https://console.firebase.google.com/) and pick **storage-app-a6fa9**.

1. **Build > Authentication > Get started > Sign-in method**: enable **Email/Password** (leave "Email link" off).
2. **Authentication > Users > Add user**: add yourself, then add your wife. Pick temporary passwords; either of you can use "Forgot password?" in the app later.
3. **Authentication > Settings > User actions**: untick **Enable create (sign-up)**. This stops strangers from creating accounts through Firebase directly. (The rules below would block them anyway; this is a second lock.)
4. **Build > Firestore Database > Create database**: choose **production mode**, and a location close to you, such as `us-east4` (Northern Virginia). The location can't be changed later.

### 2. Install Node.js and the Firebase command-line tool

1. Install **Node.js LTS** from <https://nodejs.org> (accept the defaults).
2. Open **PowerShell** (Start menu > type "PowerShell") and run:

   ```powershell
   npm install -g firebase-tools
   ```

   If you get *"running scripts is disabled on this system"*, run this once, answer **Y**, and try again:

   ```powershell
   Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
   ```

3. Sign the tool into your Google account (a browser window opens):

   ```powershell
   firebase login
   ```

### 3. Get the code onto your computer

Easiest way: install [GitHub Desktop](https://desktop.github.com/), sign in, then **File > Clone repository > sawilhelm10/storage-app**. Note the folder it clones into (usually `Documents\GitHub\storage-app`).

### 4. The two allowed accounts (already done)

`firestore.rules` already lists the user IDs (UIDs) of your two accounts. If you ever add or replace an account, copy its **User UID** from **Authentication > Users** into that list and run `firebase deploy --only firestore:rules`.

### 5. Deploy

In PowerShell, go to the folder and deploy everything (app + rules):

```powershell
cd "$HOME\Documents\GitHub\storage-app"
firebase deploy
```

When it finishes it prints the address: **https://storage-app-a6fa9.web.app**. Open it and sign in.

## Install it on your phones

- **iPhone**: open the address in **Safari** > Share button > **Add to Home Screen**.
- **Android**: open it in **Chrome** > ⋮ menu > **Install app** (or "Add to Home screen").

Sign in once while you have signal. After that it works offline.

Tip for QR labels on iPhone: the Camera app opens scanned links in Safari, not the home-screen app, and Safari keeps its own sign-in. So sign in once in Safari too, and scanning labels will drop you straight into the box.

## Making changes later

1. Edit the files (or have Claude open a pull request and merge it, then **Fetch/Pull** in GitHub Desktop).
2. If anything in `public/` changed, open `public/sw.js` and bump `VERSION` (e.g. `"v1"` → `"v2"`).
3. Run `firebase deploy` again. Phones get the new version the next time the app is opened online.

Only changed the rules? `firebase deploy --only firestore:rules` is faster.

## Backing up and restoring

**Places > Download backup** saves the whole inventory as `storage-backup-<date>.json`. It needs a connection, because it reads the database rather than the phone's saved copy. The file is plain text that anyone can open and it lists everything you own, so keep it somewhere private and never commit it to this repo.

To get something back, go to **Places > Restore or import from a file** and choose the backup. The app lists what's in the backup but no longer in the app, and you tick what to bring back. Things return to the box and place they were in when the backup was made, under the same ID, so printed QR labels keep working.

A restore only brings back *deleted* records. It does not undo edits or moves to things that still exist. A backup is a snapshot, so anything added after it was made isn't in it.

## Importing your old spreadsheets (one time)

1. Deploy the app (`firebase deploy`).
2. On a computer, open the app, sign in, go to **Places > Restore or import from a file**.
3. Choose the import file (`inventory-import.json`, kept outside this repo because it lists personal documents) and tap **Import**.

Running it a second time is safe: everything already imported is skipped. If a box code from the file (e.g. B001) is already used by a box you made yourself, the imported box gets the next free code and the app tells you which.

The file format: `locations`, `boxes` (with `code`, `label`, `location` or `parent`, `full`, `notes`) and `items` (with `name`, `notes`, `fragile`, and `box` or `location`), each with a unique `key`.

## How the data is stored

Three Firestore collections, all shared by the household:

| Collection | Fields |
|---|---|
| `locations` | `name` |
| `boxes` | `code` (e.g. `B007`), `num` (7), `label`, `locationId` or `parentBoxId` (a box inside another box), `full`, `owner`, `notes` |
| `items` | `name`, `qty`, `fragile`, `owner`, `notes`, and either `boxId` or `locationId` (stored loose in a place) |

`owner` is `Spencer`, `Elizabeth`, `Shared`, or empty. An item in an owned box doesn't store the box's owner; the app works it out from the box, so changing the box changes everything in it. The names are listed in both `public/js/db.js` and `firestore.rules`.

Every record also gets `createdAt`, `updatedAt` and `updatedBy` (the email of whoever last changed it).
This matches the Google Sheets layout (bin name, location, then *Contents / Fragile / Notes* rows), which is how an import would work.

## Testing locally (optional)

You don't need this to use the app. It runs the app against fake, local Firebase services so nothing touches your real data. It needs Java 21 or newer installed.

```powershell
firebase emulators:start
```

Then open <http://localhost:4000> (the emulator dashboard), add test users under **Authentication** (temporarily put their UIDs in `firestore.rules`), and open the app at <http://localhost:5000/?emulator>.
