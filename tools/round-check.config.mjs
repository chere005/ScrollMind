// Scenes for the rounded-corner check (AgentSuite tools/round-check): every kind of rounded control in
// ScrollMind's window, in each state, on light and night paper. Run it with npm run test:round.
// The page runs from src/ around an invented bridge; nothing is saved and no request leaves the page.
// A new rounded control is added to a scene here in the same change.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src');
const SITE = 'https://scroll.test/';
const TYPES = { html: 'text/html', css: 'text/css', mjs: 'text/javascript' };
const settle = page => page.waitForTimeout(200);

function bridge({ tone, grid, platform }) {
  const line = (id, x, y) => ({ id, color: '#215b9c', width: 3, penType: 'pen', points: [0, 40, 80, 120].map(d => ({ x: x + d, y: y + d / 2, p: .6 })) });
  const document = {
    version: 1, strokes: [line('a', 560, 420), line('b', 700, 440)],
    markers: grid ? [] : [{ id: 'm1', y: 300, label: 'Ideas', kind: 'section' }, { id: 'm2', y: 420, label: 'Marker', kind: 'marker' }, { id: 'm3', y: 600, label: 'Page break', kind: 'page-break' }],
    settings: { color: '#b94d49', width: 3, paper: 'dots', paperTone: tone, penType: 'fountain', ...(grid ? { mode: 'grid', grid: { cellRows: 12, cellColumns: 16, blockRows: 2, blockColumns: 2, paperTone: tone } } : {}) },
  };
  const workspace = { kind: grid ? 'grid' : 'scroll', activeId: 's1', scrolls: [{ id: 's1', name: 'Scroll', open: true, active: true }, { id: 's2', name: 'A second scroll with a long name', open: true }, { id: 's3', name: 'Closed scroll', open: false }] };
  const nothing = async () => {};
  window.scrollmind = new Proxy({
    platform,
    load: async () => ({ document, recovered: false, workspace }),
    getAppInfo: async () => ({ version: '0.0.0', testMode: true, standalone: true, updatesInSidebar: true }),
    getDisplays: async () => [{ id: '1', label: 'Writing screen', selected: true }],
    readClipboard: async () => '', onCommand: use => { window.command = use; }, onNativePen() {}, onBeforeClose() {}, penLog() {},
  }, { get: (known, name) => known[name] ?? nothing });
}

async function open(page, options) {
  await page.addInitScript(bridge, { platform: 'win32', ...options });
  await page.route('**/*', route => {
    const u = new URL(route.request().url()), file = path.join(src, u.pathname === '/' ? 'renderer/index.html' : u.pathname);
    if (u.origin + '/' !== SITE || !file.startsWith(src + path.sep) || !fs.existsSync(file)) return route.abort();
    return route.fulfill({ body: fs.readFileSync(file), contentType: TYPES[path.extname(file).slice(1)] || 'application/octet-stream' });
  });
  await page.goto(SITE + 'renderer/index.html');
  await page.waitForFunction(() => window.scrollmindDebug);
  await settle(page);
}
// The toolbar opens under the pointer and closes behind it.
const toolbar = async page => {
  if (await page.locator('#toolbar').isHidden()) { await page.mouse.move(2, 400); await page.locator('#pen-controls-toggle').hover(); }
  await page.locator('#toolbar').waitFor(); await settle(page);
};
const sidebar = async (page, show) => { if (await page.locator('#sidebar').isVisible() !== show) await page.click(show ? '#sidebar-toggle' : '#sidebar-close'); await settle(page); };
const down = async (page, on) => { await page.locator(on).scrollIntoViewIfNeeded(); await settle(page); };
const ring = async (page, on) => { await page.locator(on).focus(); await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab'); await settle(page); };

const scenes = tone => [
  {
    name: `scroll ${tone}`, url: 'about:blank',
    prepare: page => open(page, { tone }),
    steps: [
      async page => { await toolbar(page); },                                                   // tools, one chosen; swatches; sizes
      async page => { await page.click('#color-wheel-toggle'); await settle(page); },           // the wheel, hex field and palette editor
      async page => { await ring(page, '#color-hex'); },
      async page => { await ring(page, '#palette-save'); },
      async page => { await toolbar(page); await page.click('#nib-toggle'); await settle(page); },   // the nib panel and its preview
      async page => { await page.focus('#overlay'); await page.mouse.move(400, 700); await page.keyboard.press('v'); await page.keyboard.press('Control+a'); await settle(page); },   // the selection and its handles
      async page => { await sidebar(page, true); },
      async page => { await ring(page, '#grid-mode'); },
      async page => { await page.locator('.scroll-rename').first().click(); await settle(page); },   // a name being changed
      async page => { await page.keyboard.press('Escape'); await page.locator('#closed-scrolls summary').click(); await down(page, '#add-page-break'); },
      async page => { await page.locator('.marker-row input').first().focus(); await settle(page); },
      async page => { await down(page, '#export-pdf'); await ring(page, '#paper-tone'); },
      async page => { await down(page, '#version'); await ring(page, '#clear-scroll'); },
      async page => { await sidebar(page, false); await page.evaluate(() => { const a = document.getElementById('save-alert'); a.hidden = false; a.textContent = 'Could not save'; const m = document.getElementById('context-menu'); m.hidden = false; m.style.cssText = 'left:200px;top:200px'; }); await settle(page); },
      async page => { await page.evaluate(() => { document.getElementById('context-menu').hidden = true; document.getElementById('help').showModal(); }); await settle(page); },
      async page => { await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab'); await settle(page); },
    ],
  },
  {
    name: `grid ${tone}`, url: 'about:blank',
    prepare: page => open(page, { tone, grid: true }),
    steps: [
      async page => { await toolbar(page); },                                                   // the flowchart shape control
      async page => { await page.click('#diagram-shape'); await page.mouse.move(620, 380); await page.mouse.down(); await page.mouse.move(780, 480, { steps: 4 }); await page.mouse.up(); await settle(page); },   // a shape, its handles and ports
      async page => { await sidebar(page, true); await down(page, '#block-columns'); },
      async page => { await page.focus('#block-rows'); await page.keyboard.press('Tab'); await settle(page); },
    ],
  },
];

export default { scenes: ['ivory', 'night'].flatMap(scenes), ignore: [] };
