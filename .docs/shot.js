import { chromium } from 'playwright';
import path from 'path';
import fs from 'fs';

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) process.env[key] = val;
  }
}

const scriptDir = path.dirname(new URL(import.meta.url).pathname);
loadEnv(path.join(scriptDir, '.env.default'));
loadEnv(path.join(scriptDir, '.env'));

const BASE = (process.env.SHOT_BASE_URL || '').replace(/\/+$/, '');
const OUT = process.env.SHOT_OUT_DIR || './screenshots';
const VIEWPORT = { width: 1300, height: 1000 };
const ZOOM = '1.0';
const THEMES = (process.env.SHOT_THEMES || 'light,dark').split(',').map((s) => s.trim()).filter(Boolean);
const IMAGES_QUERY = process.env.SHOT_IMAGES_QUERY || 'Heizkreis';

const log = (...a) => console.log('[shot]', ...a);

async function goto(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
}

async function scrollToTop(page) {
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = 'auto';
    window.scrollTo(0, 0);
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  });
  await page.waitForTimeout(150);
}

async function newThemedContext(browser, theme) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  await context.addInitScript(({ zoom, theme: forcedTheme }) => {
    const apply = () => {
      document.documentElement.style.zoom = zoom;
      document.documentElement.dataset.theme = forcedTheme;
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply);
    else apply();
  }, { zoom: ZOOM, theme });
  return context;
}

async function shot(page, file) {
  await scrollToTop(page);
  await page.screenshot({ path: file, fullPage: true });
  log(file);
}

// Screenshot ohne fullPage: für an den Viewport geklebte Overlays (fixed),
// deren Position sonst beim fullPage-Capture verrutscht (Tooltip, Lightbox).
async function shotViewport(page, file) {
  await page.screenshot({ path: file });
  log(file);
}

// Wartet auf die nächste GET-/api/images/list-Antwort (Such-Debounce bzw.
// Filter-Refetch) + kurze Stabilisierung für das React-Rendering.
async function waitImagesListResponse(page) {
  try {
    await page.waitForResponse(
      (r) => r.url().includes('/api/images/list') && r.request().method() === 'GET',
      { timeout: 15000 }
    );
  } catch {
    // Kein Refetch gesehen → Stabilisierungswartezeit reicht als Fallback.
  }
  await page.waitForTimeout(400);
}

const CATEGORY_SLUG_FROM_URL = (url) => {
  try {
    const match = new URL(url).pathname.match(/^\/settings\/([^/]+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
};

async function captureSettings(page, theme) {
  await goto(page, BASE + '/settings/server');
  await page.waitForSelector('.settings__tabs', { timeout: 15000 });
  await page.waitForSelector('.settings__panel, .settings__loading', { timeout: 15000 });

  const tabs = await page.$$('.settings__tab');
  if (tabs.length === 0) throw new Error('No settings tabs found');

  const seen = new Set();
  for (const tab of tabs) {
    await tab.click();
    await page.waitForSelector('.settings__panel, .settings__tools, .settings__instructions-panel, .settings__loading', { timeout: 15000 });
    await page.waitForTimeout(400);
    const slug = CATEGORY_SLUG_FROM_URL(page.url());
    if (!slug) throw new Error(`Could not resolve settings category from URL: ${page.url()}`);
    if (seen.has(slug)) continue;
    seen.add(slug);

    await shot(page, path.join(OUT, `settings-${slug}-${theme}.png`));

    // A category with a sub-navigation gets one extra screenshot per subsection.
    // Re-query the buttons before every click: React may re-render the list.
    const subnavCount = (await page.$$('.settings__subnav-item')).length;
    for (let i = 0; i < subnavCount; i++) {
      const buttons = await page.$$('.settings__subnav-item');
      if (!buttons[i]) continue;
      await buttons[i].click();
      await page.waitForSelector('.settings__panel, .settings__tools, .settings__instructions-panel, .settings__loading', { timeout: 15000 });
      await page.waitForTimeout(400);
      const subMatch = new URL(page.url()).pathname.match(/^\/settings\/[^/]+\/([^/]+)/);
      if (!subMatch) continue;
      await shot(page, path.join(OUT, `settings-${slug}-${subMatch[1]}-${theme}.png`));
    }
  }
}

// Images-Seite: Suche + "Tables only"-Filter + Lightbox (Bild und Tabelle).
// Die Durchlauf-Reihenfolge entspricht: Stichwort eingeben → Tabellen-Filter →
// Mouse-Over auf das dritte Bild → Klick auf das Bild (Lightbox) → "Show table".
async function captureImages(page, theme) {
  await goto(page, BASE + '/images');
  await page.waitForSelector('#images-filter-q', { timeout: 15000 });

  // Galerie-Ansicht aktivieren: "das dritte von links in der ersten Zeile" ist
  // dort die 3. Galerie-Karte (in der Listenansicht hat jede Zeile nur ein Bild).
  const viewButtons = await page.$$('.images__view-toggle button');
  if (viewButtons.length < 2) throw new Error('No image view toggle found');
  await viewButtons[1].click();
  await page.waitForSelector('.images__gallery-grid, .files__grid-state, .files__empty', { timeout: 15000 });
  await page.waitForTimeout(400);

  // 1) Stichwort eingeben (Suche ist entprellt → Refetch abwarten).
  await page.fill('#images-filter-q', IMAGES_QUERY);
  await waitImagesListResponse(page);
  await shot(page, path.join(OUT, `images-search-${theme}.png`));

  // 2) "Tables only"-Chip klicken (2. Option der Tabellen-Filtergruppe;
  //    positionsbasiert, damit es unabhängig von der UI-Sprache funktioniert).
  const tableChips = await page.$$('.files__filter-field--event .files__filter-chips button');
  if (tableChips.length < 2) throw new Error('No table filter chips found');
  await tableChips[1].click();
  await waitImagesListResponse(page);
  await shot(page, path.join(OUT, `images-search-tables-${theme}.png`));

  // 3) Mouse-Over auf das dritte Bild von links (erste Zeile) → Beschreibung-Bubble.
  const cards = await page.$$('.images__gallery-card');
  if (cards.length === 0) throw new Error(`No gallery cards found for query "${IMAGES_QUERY}"`);
  const targetCard = cards[Math.min(2, cards.length - 1)];
  const openButton = await targetCard.$('.images__gallery-open');
  if (!openButton) throw new Error('No open button found in gallery card');
  await openButton.hover();
  await page.waitForSelector('.bubble-help', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(300);
  await shotViewport(page, path.join(OUT, `images-hover-${theme}.png`));

  // 4) Das Bild klicken → Lightbox. Die Bubble hat einen höheren z-index als
  //    die Lightbox und einen eigenen Mouse-Enter-Handler → die Maus muss an
  //    eine gemessene Stelle außerhalb der Bubble bewegt werden, sonst bleibt
  //    sie über der Lightbox offen.
  await openButton.click();
  await page.waitForSelector('.images__lightbox', { timeout: 10000 });
  const bubbleEl = await page.$('.bubble-help');
  const bubbleRect = bubbleEl ? await bubbleEl.boundingBox() : null;
  const margin = 12;
  const onBubble = (x, y) =>
    bubbleRect &&
    x >= bubbleRect.x - margin &&
    x <= bubbleRect.x + bubbleRect.width + margin &&
    y >= bubbleRect.y - margin &&
    y <= bubbleRect.y + bubbleRect.height + margin;
  const moveTargets = [
    { x: VIEWPORT.width - 24, y: VIEWPORT.height - 24 },
    { x: VIEWPORT.width / 2, y: VIEWPORT.height - 24 },
    { x: 24, y: VIEWPORT.height - 24 },
    { x: VIEWPORT.width / 2, y: 24 },
    { x: VIEWPORT.width - 24, y: 24 },
    { x: 24, y: 24 },
  ];
  const moveTarget = moveTargets.find((p) => !onBubble(p.x, p.y)) || moveTargets[0];
  await page.mouse.move(moveTarget.x, moveTarget.y);
  await page.waitForSelector('.bubble-help', { state: 'detached', timeout: 2000 }).catch(() => {});
  await page.waitForSelector('.images__lightbox-img', { timeout: 10000 });
  await page.waitForSelector('.images__lightbox-loading', { state: 'detached', timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(300);
  await shotViewport(page, path.join(OUT, `images-lightbox-${theme}.png`));

  // 5) In der Lightbox auf "Show table" wechseln → gerenderte Tabelle.
  const tableToggle = await page.$('.images__lightbox-view-toggle');
  if (!tableToggle) throw new Error('No lightbox table toggle found (image has no table?)');
  await tableToggle.click();
  await page.waitForSelector('.images__lightbox-table', { timeout: 10000 });
  await page.waitForTimeout(400);
  await shotViewport(page, path.join(OUT, `images-lightbox-table-${theme}.png`));
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const launchOptions = { headless: true, args: ['--no-sandbox', '--disable-cache'] };
  if (process.env.SHOT_CHROME_PATH) launchOptions.executablePath = process.env.SHOT_CHROME_PATH;
  const browser = await chromium.launch(launchOptions);

  for (const theme of THEMES) {
    const context = await newThemedContext(browser, theme);
    const page = await context.newPage();

    // 1) Dashboard (default route "/")
    await goto(page, BASE + '/dashboard');
    await page.waitForSelector('.dash__grid, .dash__status', { timeout: 15000 });
    await page.waitForTimeout(900);
    await shot(page, path.join(OUT, `dashboard-${theme}.png`));

    // 2) Settings: one screenshot per category tab (auto-discovered from the live tab bar)
    await captureSettings(page, theme);

    // 3) Files
    await goto(page, BASE + '/files');
    await page.waitForSelector('.files, .files__loading', { timeout: 15000 });
    await page.waitForTimeout(900);
    await shot(page, path.join(OUT, `files-${theme}.png`));

    // 4) Images: Suche "Heizkreis" + "Tables only" + Lightbox (Bild/Tabelle)
    await captureImages(page, theme);

    // 5) Logs
    await goto(page, BASE + '/logs');
    await page.waitForSelector('.logviewer, .logviewer__state', { timeout: 15000 });
    await page.waitForTimeout(900);
    await shot(page, path.join(OUT, `logs-${theme}.png`));

    // 6) About
    await goto(page, BASE + '/about');
    await page.waitForSelector('.about__hero', { timeout: 15000 });
    await page.waitForTimeout(400);
    await shot(page, path.join(OUT, `about-${theme}.png`));

    await context.close();
  }

  await browser.close();
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
