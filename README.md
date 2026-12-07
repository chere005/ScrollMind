# ScrollMind

An infinite scroll, or grid, for drawing in with a Wacom. Full-screen handwriting for Wacom pen displays, with an infinite vertical scroll and an expanding grid. Write with a pressure-sensitive pen, then arrange your work with a mouse and keyboard. ScrollMind runs on macOS and Windows and saves your writing locally.

## Download and install

The macOS download requires **macOS 13 or later on Apple silicon (M1 or newer)**.

Download the arm64 ZIP from the [latest release](https://github.com/chere005/ScrollMind/releases/latest), unzip it, and move **ScrollMind.app** to **Applications**.

Releases are Developer ID signed and **notarized by Apple**, so macOS opens them without a warning. (Versions up to 2.0.0 were signed but not notarized; if macOS blocks one of those on first launch, see [Apple's instructions for opening downloaded apps](https://support.apple.com/en-us/102445).)

### Updates

ScrollMind checks the GitHub releases a few seconds after it opens and every 12 hours, on macOS and on Windows. It asks before it downloads a newer version, then asks again before restarting; your writing is saved first, and **Later** installs the update the next time you quit. On macOS, **ScrollMind ▸ Check for Updates…** asks at any time. A copy opened from a disk image or from outside Applications does not update itself.

### Windows

The Windows version requires **Windows 10 or later (x64)**. Run **ScrollMind-Setup-<version>.exe**, the Windows installer attached to every release (a GitHub Actions workflow builds it from the release tag). It installs for the current user and needs no administrator rights. Open .sm files in Explorer with ScrollMind.

The installer is **not code signed**. If SmartScreen blocks it, choose **More info**, then **Run anyway**. Updates the app downloads itself are checked against the SHA-512 in the release's `latest.yml` and do not show that warning.

## Write and arrange

- **Ink:** Pen, Pencil, Fountain, Marker, and Highlighter; four widths from Fine to Broad; eight color swatches and a color wheel with brightness and hex controls.
- **Fill:** color a closed outline of ink or a Grid shape with the current ink color; the color lies beneath the ink and is saved, exported, and undoable.
- **Selection:** rectangular selection, moving, resizing, copy, cut, paste, duplicate, and undo/redo.
- **Highlighting:** translucent strokes keep writing visible; separate passes build color.
- **Shapes:** in Scroll mode, draw basic shapes as editable strokes. In Grid mode, move and resize flowchart shapes and attach automatically routed arrows.
- **Scrolls:** keep several open, switch between them, and organize each with sections, markers, and page breaks.
- **Paper:** plain, dotted, ruled, or square grid in ivory, parchment, white, or midnight blue. Grid mode starts in midnight blue and adds pages as you draw past their edges.

Hover over the small circle at the top to reveal the pen controls. The sidebar holds scrolls, paper settings, and file controls. Both stay out of the writing area when closed.

ScrollMind opens on a connected Wacom display when available. Its screen selector can move the writing window to another display.

## Save and share

Scrolls save automatically in `~/Documents/ScrollMind` (`Documents\ScrollMind` on Windows), with recovery snapshots. Open scrolls and the active view return after restarting. On Windows, shutting down, restarting, or logging off waits for the final save. No account or cloud service is required; iCloud sync (below) is there if you want it.

Scrolls and Grids have separate workspaces. Export an editable Scroll or Grid as a **.sm** file, which ScrollMind recognizes as either, or export either as vector **SVG** or paginated **PDF**. Opening a native file creates a working copy in its workspace.

On a Mac, **File > Copy to iCloud Drive** (off until ticked) keeps a copy of every Scroll and Grid in iCloud Drive/ScrollMind/Scrolls and /Grids as `<name>.sm`, brought up to date a few seconds after writing settles, at launch and before quitting; copies follow renames and deletions. Your writing folder stays as it is, and changes made to a copy are not brought back. The copies open in ScrollMind on another computer, and in the browser version, whose Open… reads a `.sm` with `src/core/sm-file.mjs`.

### iCloud sync

**File > Sync with iCloud…** (or **iCloud sync…** in the sidebar, which is how Windows reaches it) signs in with an Apple ID: **Sign in with Apple ID…** opens your web browser, where you sign in (your password manager and passkeys work there); ScrollMind never shows Apple's sign-in in a window of its own. From then on every Scroll and Grid is kept the same on each computer signed in to that Apple ID, on the Mac and on Windows, and in the ScrollMind tab in MindSuite (seancheren.com/MindSuite) after the same Apple ID signs in there: what you write, rename or delete on one shows up on the others. It syncs soon after launch, a few seconds after writing settles, every few minutes while signed in, and again after a failure (offline included) until it catches up. Documents that arrive from elsewhere come in closed, under their own names; another version of an open one appears in place without moving your view or changing your pen; one deleted elsewhere goes to Deleted Scrolls (or Grids), recoverable. An empty, untouched document is not sent until something is written in it; a document here with exactly the writing of one already in iCloud (the same Apple ID on a new computer, say) is taken as that document, not sent again. Signing out stops it and leaves every document here as it is; what each Apple ID last agreed with iCloud is kept, so signing back in (or into another Apple ID and back) carries on without doubling anything. A file iCloud Drive's Optimize Storage moved off the Mac, or a workspace list ScrollMind cannot read, is left alone, never sent as a deletion. The sync works without Copy to iCloud Drive, and Copy to iCloud Drive stays exactly as it was.

**Never losing ink.** Every write names the change tag of the version it replaces (CloudKit's `recordChangeTag`), so CloudKit refuses a write over a version this computer has not seen. When a document changed in two places since they last agreed, both are kept: yours stays as it is, the other appears beside it as a closed document named `<name> (from <device>, <date time>)`, and ScrollMind says so in its status line and in the iCloud Sync window. A document deleted on one computer but written on another comes back; scrolling and choosing a pen are not changes. The document on screen is never changed behind the window: before another version goes into it, the window saves what it has and takes no edits for that moment, then shows the new version in place; if something was written meanwhile, both are kept instead. Every CloudKit call names the Apple ID its pass began with, so signing into another Apple ID mid-pass writes nothing there. A version that does not match its checksum never replaces anything.

**How it is kept.** The signed-in Apple ID's private CloudKit database, in the container and with the web token NoteMind uses (`src/main/icloud-web.cjs`, Development environment); the whole sync is `src/core/icloud-sync.mjs`, the same file the web tab loads from the release, run on the desktop by `src/main/icloud-sync-service.cjs` over the writing folder (`src/main/icloud-sync-host.cjs`) and the iCloud Sync window (`src/main/icloud-web-bridge.cjs`, `icloud-web-page.js`, `icloud-web.html`). Signing in: the browser opens seancheren.com/account/apple/, which runs Apple's sign-in and posts the CloudKit web token back to a one-shot listener on 127.0.0.1 (`src/main/apple-signin.cjs`, the same file and protocol as NoteMind's: `POST /apple` with the state ScrollMind made, one attempt, 10 minutes, cancellable); the token is kept in the iCloud Sync window's own session, in the cookie CloudKit JS used for its persisted sign-in before, so an earlier sign-in still works, and Sign Out clears it. Records:

- `ScrollMindFile` `smf-<40 hex of sha256("sync:" + document id)>`, one per document: `syncId`, `kind`, `name`, `revision`, `content` (SHA-256 of the writing, without view or pen), `deleted` (1 = tombstone, no assets), `device`, `modified`, `snapshot` (the document as gzip'd JSON in ordered 12 MiB assets), `encoding`, `payloadBytes`, `payloadSha`; and 2.3.0's fields for its readers: `path`, `bytes`, `sha256`, `format`, the `.sm` as `file` or ordered 12 MiB `parts`, and `smRevision` (the revision that `.sm` is). The web cannot write a `.sm`; a desktop that receives a web revision adds one.
- `ScrollMindSync` `scrollmind-sync`: the list of documents (`entries`: id, record, kind, name, revision, deleted, …), so nothing is queried; merged by revision and written with its change tag.
- `ScrollMindIndex` `scrollmind-index`: 2.3.0's list (`files`), rewritten from the sync list for readers that only know it, naming each document whose record holds a current `.sm`.

These record types must exist in the container's schema (CloudKit does not make them from these saves). While one is missing, CloudKit refuses the save with `NOT_FOUND: could not find record_type …` (a missing record type, not a missing record): the pass stops there, saves and deletes nothing more and never reads it as anything deleted, the iCloud Sync window says plainly that ScrollMind's storage in iCloud is not set up yet (and that nothing was changed, or, when the pass had already saved or written something before the refusal, that it stopped partway and kept what it did), the refusal itself goes to the log, and sync tries again on its normal interval. A missing `ScrollMindIndex` only goes to the log: that list is for 2.3.0 readers, and sync works without it.

A computer upgraded from 2.3.0 retires the records its "Scrolls on the Web" published (they are replaced by synced ones). 2.3.0 named those records after the file's path, the same on every Mac, so another Mac still on 2.3.0 may list a retired record until that file changes there. A 2.3.0 Mac still publishing keeps working, one way, but rewrites `scrollmind-index` with its own copies; each 2.4 pass that finds it different puts the full list back. Tombstones leave the sync list after 90 days (their records stay), so the list stays well under CloudKit's record size. The state lives in `App/icloud-sync-state.json`, the log in `Logs/icloud-sync.log`. `SCROLLMIND_FAKE_CLOUD=<folder>` (test runs only) points a run at a folder standing in for one Apple ID's database (`tests/support/fake-cloud.cjs`).

Another Electron host of ScrollMind's document store (MindSuite Desktop) can run the same sync with `createSyncService` from `src/main/icloud-sync-service.cjs`, given the store, the writing folder, a way to send `sync:changed` to the page, and `holdShown` (the hold above, as `src/main/main.cjs` does it with `sync:hold`/`sync:held`/`sync:release`); the page already listens (`onSyncChanged`, `onSyncHold`, `onSyncRelease` in `src/main/preload.cjs`). Without `holdShown`, the document on screen is left until it is not on screen.

See the [pen buttons](docs/PEN-BUTTONS.md) for exactly what each side button of the pen does, the [controls guide](docs/CONTROLS.md) for keyboard shortcuts (Ctrl on Windows), and scroll management, or the [native format reference](docs/SCROLL-FORMAT.md) for storage and recovery details.

## Development

Use a Node.js version with `node:sqlite` support. Install dependencies with `npm ci`, run locally with `npm start`, and check changes with `npm run preflight`. UI tests run in hidden windows with temporary data.

The drawing model is separate from the desktop shell. `npm run build:win` creates the unsigned Windows installer in `dist/`, `npm run build:win:dir` an unpacked app, and `npm run release:win` a verified installer with its SHA-256 checksum. See [distribution](docs/SIGNING.md) for the notarized macOS build, the Windows installer workflow, and publishing a release.

## Licensing

[ScrollMind copyright](COPYRIGHT.txt), the Electron and Chromium licenses, and full notices for the packaged npm dependencies are in `ScrollMind.app/Contents/Resources` on macOS and beside `ScrollMind.exe` on Windows.

Windows packages also include the [installer notices](licenses/windows-installer/README.txt), including the NSIS runtime, plug-ins, and elevation helper.
