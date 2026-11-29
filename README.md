# ScrollMind

Full-screen handwriting for Wacom pen displays, with an infinite vertical scroll and an expanding grid. Write with a pressure-sensitive pen, then arrange your work with a mouse and keyboard. ScrollMind runs on macOS and Windows and saves your writing locally.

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

Scrolls save automatically in `~/Documents/ScrollMind` (`Documents\ScrollMind` on Windows), with recovery snapshots. Open scrolls and the active view return after restarting. On Windows, shutting down, restarting, or logging off waits for the final save. No account or cloud service is required.

Scrolls and Grids have separate workspaces. Export an editable Scroll or Grid as a **.sm** file, which ScrollMind recognizes as either, or export either as vector **SVG** or paginated **PDF**. Opening a native file creates a working copy in its workspace.

On a Mac, **File > Copy to iCloud Drive** (off until ticked) keeps a copy of every Scroll and Grid in iCloud Drive/ScrollMind/Scrolls and /Grids as `<name>.sm`, brought up to date a few seconds after writing settles, at launch and before quitting; copies follow renames and deletions. Your writing folder stays as it is, and changes made to a copy are not brought back. The copies open in ScrollMind on another computer, and in the browser version, whose Open… reads a `.sm` with `src/core/sm-file.mjs`.

**File > Show Scrolls on the Web…** (or **Scrolls on the web…** in the sidebar, which is also how Windows reaches it) signs in with an Apple ID, and the sign-in turns that copy on. From then on every copy is also kept in that Apple ID's private iCloud database (CloudKit), one record per file, sent again a few seconds after each save settles and deleted with its copy (a copy iCloud holds only as a placeholder stays published), so the ScrollMind tab in MindSuite (seancheren.com/MindSuite) lists and opens them after the same Apple ID signs in there. Only that Apple ID can read them, and nothing written on the web comes back. Turning Copy to iCloud Drive off pauses publishing (what is on the web stays as it was until the copy is back on); signing out stops it. It uses NoteMind's container and web token (`src/main/icloud-web.cjs`); record types `ScrollMindFile` (`path`, `bytes`, `modified`, `sha256`, `format`, `file` asset or `parts` asset list of ordered 12 MiB pieces) and `ScrollMindIndex` (`files`, `written`, `app`; record `scrollmind-index`). The record types appear in the container's Development schema the first time a Mac publishes; the web reader and the app both use the Development environment, as NoteMind does.

See the [pen buttons](docs/PEN-BUTTONS.md) for exactly what each side button of the pen does, the [controls guide](docs/CONTROLS.md) for keyboard shortcuts (Ctrl on Windows), and scroll management, or the [native format reference](docs/SCROLL-FORMAT.md) for storage and recovery details.

## Development

Use a Node.js version with `node:sqlite` support. Install dependencies with `npm ci`, run locally with `npm start`, and check changes with `npm run preflight`. UI tests run in hidden windows with temporary data.

The drawing model is separate from the desktop shell. `npm run build:win` creates the unsigned Windows installer in `dist/`, `npm run build:win:dir` an unpacked app, and `npm run release:win` a verified installer with its SHA-256 checksum. See [distribution](docs/SIGNING.md) for the notarized macOS build, the Windows installer workflow, and publishing a release.
