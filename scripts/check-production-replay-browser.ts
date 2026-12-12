import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { REPLAY_ENGINE_ARCHIVES } from '../src/application/replayEngineArchives';
import { PUBLIC_REPLAY_ENGINE_VERSION } from '../src/application/replaySavePrototype';
import { chromium, firefox, webkit, type Page } from '@playwright/test';
import { prepareScenarioSession } from '../src/application/scenarioSession';
import { SimulationController } from '../src/application/simulationController';
import { createPlayerSessionState, closePlayerSessionMonth } from '../src/application/playerSession';
import { encodePlayerSessionState, canonicalBankStateHash } from '../src/application/sessionCodec';
import { createReplaySave, captureSparseMonth, compressReplaySave, type SparseMonth } from '../src/application/replaySavePrototype';
import { compactBrowserSession } from '../src/application/publicSaveFormat';

const origin = 'http://127.0.0.1:4174';
const url = origin + '/banksim/';
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', '4174', '--strictPort'], { stdio: 'inherit' });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url)).ok) return; } catch {}
    await sleep(200);
  }
  throw new Error('Preview server unavailable');
}

async function seedDatabase(page: Page, data: string | number[], count = 121) {
  await page.route('**/legacy-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Fixture</title>' }));
  await page.goto(url + 'legacy-fixture');
  await page.evaluate(({ data, count }) => new Promise<void>((resolve, reject) => {
    const legacy = typeof data === 'string';
    const req = indexedDB.open('banksim-browser-saves', legacy ? 1 : 2);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('games');
      if (!legacy) req.result.createObjectStore('history');
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('games', 'readwrite');
      const store = tx.objectStore('games');
      if (typeof data === 'string') store.put(data, 'active');
      else {
        store.put(new Uint8Array(data).buffer, 'replay');
        store.put({ format: 2, replay: true, commit: 'production-fixture', count }, 'active');
      }
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }), { data, count });
}

async function storedReplay(page: Page) {
  return page.evaluate(() => new Promise<{ size: number; replay: boolean; history: number }>((resolve, reject) => {
    const req = indexedDB.open('banksim-browser-saves', 2);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(['games', 'history'], 'readonly');
      const head = tx.objectStore('games').get('active');
      const bytes = tx.objectStore('games').get('replay');
      const history = tx.objectStore('history').count();
      tx.oncomplete = () => { db.close(); resolve({ size: bytes.result?.byteLength ?? 0, replay: head.result?.replay === true, history: history.result }); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }));
}
async function confirmSaved(page: Page, month: number, requireReplay = true) {
  if (await page.locator('.settings-menu').getAttribute('open', {timeout:120000}) === null) await page.getByText('Settings', { exact: true }).click({ timeout: 120000 });
  await page.getByRole('status', { name: 'Browser autosave' }).waitFor({ state: 'visible' });
  await page.waitForFunction(month => {
    const text = document.querySelector('[aria-label="Browser autosave"]')?.textContent;
    return text?.startsWith('Game autosaved in this browser. Last committed: month ' + month + ' (');
  }, month, { timeout: 120000 });
  const stored = await storedReplay(page);
  if (requireReplay) assert(stored.replay && stored.size > 0 && stored.size < 8192 && stored.history === 0, JSON.stringify(stored));
  else assert(stored.replay ? stored.size > 0 : stored.history === month + 1, JSON.stringify(stored));
  return stored;
}

try {
  await waitForServer();
  const prepared = prepareScenarioSession(null, { seed: 123456789, startDate: '2025-12-31T00:00:00.000Z' });
  const controller = new SimulationController(prepared.config);
  const initial = createPlayerSessionState({ prepared, controller, scenarioId: null, runId: 'production-cross-runtime', safetyPause: false });
  const first = closePlayerSessionMonth(initial, controller);
  assert(first.accepted);
  first.session.actionForm.retailCurrentAccountRate = '2.35%';
  let portable: Buffer | undefined;
  const legacyBrowser = await chromium.launch();
  try {
    // Reconstruct a journal from each previous engine, then
    // continue with the new rules and verify the mixed history after reload.
    for (const [version, archive] of Object.entries(REPLAY_ENGINE_ARCHIVES)) {
      if (version === PUBLIC_REPLAY_ENGINE_VERSION) continue;
      const previous = await import(pathToFileURL(resolve('dist/replay-engines', archive.file)).href);
      const oldPrepared = previous.prepareScenarioSession('wholesale-funding-reliance', { seed: 42 });
      const oldController = new previous.SimulationController(oldPrepared.config);
      const oldStart = previous.createPlayerSessionState({
        prepared: oldPrepared, controller: oldController, scenarioId: 'wholesale-funding-reliance',
        runId: 'prior-engine', safetyPause: false,
      });
      const oldClose = previous.closePlayerSessionMonth(oldStart, oldController);
      assert(oldClose.accepted);
      const oldSave = await previous.createReplaySave(oldClose.session, [
        await previous.canonicalBankStateHash(oldStart.bankState),
        await previous.canonicalBankStateHash(oldClose.session.bankState),
      ]);
      const archivedPage = await legacyBrowser.newPage();
      await seedDatabase(archivedPage, Array.from(new Uint8Array(await previous.compressReplaySave(oldSave))), 2);
      await archivedPage.goto(url);
      await confirmSaved(archivedPage, 1, false);
      await archivedPage.getByLabel('Advance time').selectOption('month');
      await archivedPage.getByRole('button', { name: '▶ Run', exact: true }).click();
      await confirmSaved(archivedPage, 2, false);
      await archivedPage.reload();
      console.log('ARCHIVED_CONTINUATION ' + version + ' ' + JSON.stringify(await confirmSaved(archivedPage, 2, false)));
      await archivedPage.close();
    }

    const page = await legacyBrowser.newPage();
    page.on('console', m => { if (m.text().includes('Replay save verification')) console.log('BROWSER_DEBUG ' + m.text()); });
    await seedDatabase(page, encodePlayerSessionState(first.session));
    await page.goto(url);
    console.log('LEGACY_MIGRATION ' + JSON.stringify(await confirmSaved(page, 1, false)));
    await page.reload();
    await confirmSaved(page, 1, false);
    await page.getByRole('navigation', { name: 'Bank areas' }).getByRole('button', { name: 'Deposits', exact: true }).click();
    assert.equal(await page.getByRole('region', { name: 'Retail current accounts' }).locator('input').inputValue(), '2.35');
    page.once('dialog', d => d.accept());
    await page.getByRole('button', { name: 'New game', exact: true }).click();
    await page.getByLabel('Advance time').selectOption('month');
    await page.getByRole('button', { name: '▶ Run', exact: true }).click();
    // A department view hides the Boardroom post-close links. Wait for the
    // actual committed month before editing a policy (which pauses the clock).
    await confirmSaved(page, 1);
    await page.getByRole('navigation', { name: 'Bank areas' }).getByRole('button', { name: 'Deposits', exact: true }).click();
    await page.getByRole('region', { name: 'Retail current accounts' }).locator('input').fill('2.35');
    if (await page.locator('.settings-menu').getAttribute('open') === null) await page.getByText('Settings', { exact: true }).click();
    const fresh = await confirmSaved(page, 1);
    assert(fresh.replay && fresh.size < 8192, JSON.stringify(fresh));
    await page.route('**/api/public-saves/v1/saves', async route => {
      portable = route.request().postDataBuffer() ?? undefined;
      await route.fulfill({ status: 201, json: { code: 'BS-0123-4567-89AB-CDEF-GHJK' } });
    });
    await page.getByRole('button', { name: 'Generate save code', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Generate save code' });
    await dialog.getByRole('button', { name: 'Generate code' }).click();
    await dialog.getByLabel('Save code').waitFor({ timeout: 120000 });
    assert(portable && portable.length < 8192, 'Portable payload is not small');
    await page.reload();
    await confirmSaved(page, 1);
  } finally { await legacyBrowser.close(); }

  const archive = await import(pathToFileURL(resolve('dist/replay-engines', REPLAY_ENGINE_ARCHIVES[PUBLIC_REPLAY_ENGINE_VERSION].file)).href);
  const publicPrepared = archive.prepareScenarioSession(null, { seed: 123456789, startDate: '2025-12-31T00:00:00.000Z' });
  const publicController = new archive.SimulationController(publicPrepared.config);
  let session = archive.compactBrowserSession(archive.createPlayerSessionState({ prepared: publicPrepared, controller: publicController, scenarioId: null, runId: 'portable-120-month', safetyPause: false }));
  const hashes = [await archive.canonicalBankStateHash(session.bankState)];
  const sparse: SparseMonth[] = [];
  for (let i = 0; i < 120; i++) {
    const before = i % 24 === 12 ? { ...session, actionForm: { ...session.actionForm, mortgageRate: 'spread:10' } } : session;
    const close = archive.closePlayerSessionMonth(before, publicController);
    assert(close.accepted);
    sparse.push(archive.captureSparseMonth(session, before));
    session = archive.compactBrowserSession(close.session);
    hashes.push(await archive.canonicalBankStateHash(session.bankState));
  }
  const bytes = await archive.compressReplaySave(await archive.createReplaySave(session, hashes, sparse));
  console.log('ARCHIVED_PORTABLE_BYTES ' + bytes.byteLength);
  const results: unknown[] = [];
  for (const [name, type] of [['chromium', chromium], ['firefox', firefox], ['webkit', webkit]] as const) {
    const browser = await type.launch();
    try {
      // Test the production Worker, archive URL, exact monthly hash validation,
      // resume path and native IndexedDB in each actual browser engine.
      const page = await browser.newPage();
      page.on('pageerror', error => console.error(name, error.message));
      page.on('console', m => { if (m.text().includes('Replay save verification')) console.log(name + ' ' + m.text()); });
      // Verify the archived engine's ability to reconstruct the same journal.
      await seedDatabase(page, Array.from(new Uint8Array(bytes)));
      const start = performance.now();
      await page.goto(url);
      const result = await confirmSaved(page, 120);
      const restoreMs = Math.round(performance.now() - start);
      results.push({ name, ...result, restoreMs });
      console.log('PRODUCTION_REPLAY ' + JSON.stringify(results.at(-1)));
      // A generated code from Chromium must also load into a different browser.
      const other = await browser.newPage();
      await other.route('**/api/public-saves/v1/saves/load', route =>
        route.fulfill({ status: 200, contentType: 'application/octet-stream', body: portable! }));
      await other.goto(url);
      await confirmSaved(other, 0);
      await other.getByRole('button', { name: 'Load save code', exact: true }).click();
      const dialog = other.getByRole('dialog', { name: 'Load save code' });
      await dialog.getByLabel('Save code').fill('BS-0123-4567-89AB-CDEF-GHJK');
      other.once('dialog', d => d.accept());
      await dialog.getByRole('button', { name: 'Load game' }).click();
      await dialog.waitFor({ state: 'hidden', timeout: 120000 });
      await confirmSaved(other, 1);
      await other.getByRole('navigation', { name: 'Bank areas' }).getByRole('button', { name: 'Deposits', exact: true }).click();
      assert.equal(await other.getByRole('region', { name: 'Retail current accounts' }).locator('input').inputValue(), '2.35');
      console.log('CROSS_BROWSER_CODE ' + name + ' passed');
    } finally { await browser.close(); }
  }
  console.log('All production replay browser checks passed');
} finally {
  server.kill('SIGTERM');
}
