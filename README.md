# ScrollMind

An infinite scroll, or grid, for drawing in with a Wacom. Full-screen handwriting for pen displays: write with a pressure-sensitive pen, then arrange your work with a mouse and keyboard.

![ScrollMind: a handwritten wiring diagram of a desk setup on dark grid paper](docs/screenshots/handwritten-diagram.webp)

## Quick start / Install

Download the [latest release](https://github.com/chere005/ScrollMind/releases/latest): the universal ZIP for macOS, or `ScrollMind-Setup-<version>.exe` for Windows. It updates itself.

The Mac app is signed and notarized. The Windows installer is not code signed; if SmartScreen blocks it, choose **More info**, then **Run anyway**.

## Platforms

- macOS 13 or later (Apple silicon and Intel)
- Windows 10 or later (x64)

## Key features

- Five inks: Pen, Pencil, Fountain, Marker and Highlighter, in any colour.
- An endless vertical scroll, or a grid that grows as you draw past its edge.
- Select, move, resize, fill, copy and undo.
- Shapes, and flowcharts with arrows that route themselves.
- Plain, dotted, ruled or squared paper in four colours.
- Saves by itself as local files; exports `.sm`, SVG and PDF. No account.

## Tech stack

- Electron with plain JavaScript; no framework.
- A drawing model kept separate from the desktop shell, stored with Node's built-in SQLite.
- A small native helper for the pen.
- electron-builder for packaging, electron-updater for updates.
- Tests on Node's test runner and Playwright.

## Building

Needs a Node.js version with `node:sqlite`.

```sh
npm ci
npm start             # run from source
npm run preflight     # all tests
npm run build:mac     # or build:win
```

Signed and notarized releases are in [docs/SIGNING.md](docs/SIGNING.md).

## Documentation

- [docs/GUIDE.md](docs/GUIDE.md): installing, updating, tools and saving in detail.
- [docs/CONTROLS.md](docs/CONTROLS.md): keyboard shortcuts and scroll management.
- [docs/PEN-BUTTONS.md](docs/PEN-BUTTONS.md): what each side button of the pen does.
- [docs/SCROLL-FORMAT.md](docs/SCROLL-FORMAT.md): the file format and recovery.

## Contributing

[BSD Zero Clause License](LICENSE.txt). Third-party components keep their own licenses, listed in the [copyright notice](COPYRIGHT.txt).
