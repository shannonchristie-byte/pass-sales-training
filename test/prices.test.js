/* The price list, "What a sale is worth", and the one-off content updates
   that bring live pages up to date (Shannon, 7 Dec 2026). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp, READY } from './helpers.js';
import { loadNewPages } from '../src/content.js';
import { loadTrainingContent } from '../src/training-content.js';
import { renameBoard, applyContentRefreshes } from '../src/content-refresh.js';
import { salesReference } from '../src/sales-reference.js';

test('the price list gathers every service’s prices page, in service order', async () => {
  const t = await startApp();
  try {
    loadNewPages(t.db);
    const exec = t.person('Exec A');
    const res = await (await t.call('/api/knowledge/all/prices', { as: exec.token })).json();
    assert.equal(res.item.name, 'Price list');
    const slugs = res.pages.map((p) => p.slug);
    assert.ok(slugs.length >= 6);
    assert.ok(slugs.every((s) => s.endsWith('-prices')));
    assert.equal(slugs[0], 'pfs-prices');
    assert.equal(res.pages[0].title, 'Pass Functional Skills', 'a page called Prices takes its service’s name');
    assert.equal((await t.call('/api/knowledge/all/prices')).status, 401);
  } finally { await t.close(); }
});

test('what a sale is worth: the copy when the B2C Sales app isn’t linked', async () => {
  const t = await startApp();
  try {
    const exec = t.person('Exec A');
    const res = await (await t.call('/api/knowledge/worth', { as: exec.token })).json();
    assert.equal(res.live, false);
    assert.ok(res.services.find((s) => s.key === 'pfs').rows.length);
    assert.ok(res.discounts.find((d) => d.site === 'PFS'));
  } finally { await t.close(); }
});

test('what a sale is worth comes live from the B2C Sales app, and falls back if it fails', async () => {
  const seen = [];
  const live = salesReference(READY, {
    fetchImpl: async (url, opts) => {
      seen.push({ url, auth: opts.headers.Authorization });
      return { ok: true, json: async () => ({ services: [{ key: 'pfs', name: 'PFS', columns: ['Bundle'], rows: [{ label: 'Full', cells: [5] }] }], multipliers: { weekend: 1.5, bankHoliday: 2 }, discounts: [] }) };
    },
  });
  const data = await live();
  assert.equal(data.live, true);
  assert.equal(data.services[0].rows[0].cells[0], 5);
  assert.equal(seen[0].url, 'https://b2c.example.test/api/training-feed/sales-reference');
  assert.equal(seen[0].auth, 'Bearer test-key');

  const down = salesReference(READY, { fetchImpl: async () => ({ ok: false, status: 404 }) });
  assert.equal((await down()).live, false);
});

test('TQUK becomes VQA (formerly TQUK) once, then VQA; addresses are left alone', () => {
  const r = { from: 'TQUK', to: 'VQA' };
  assert.equal(renameBoard('TQUK results take 1 to 6 days. TQUK is fastest.', r),
    'VQA (formerly TQUK) results take 1 to 6 days. VQA is fastest.');
  assert.equal(renameBoard('VQA (TQUK) exams, then TQUK again', r), 'VQA (formerly TQUK) exams, then VQA again');
  assert.equal(renameBoard('Email exams@tquk.org', r), 'Email exams@tquk.org');
  assert.equal(renameBoard('VQA (formerly TQUK) is fine', r), 'VQA (formerly TQUK) is fine');
  assert.equal(renameBoard('6 (VQA, formerly TQUK) days', r), '6 (VQA, formerly TQUK) days');
});

test('a content update replaces the named pages, keeps history, renames everywhere, and runs once', async () => {
  const t = await startApp();
  try {
    const dir = mkdtempSync(join(tmpdir(), 'refresh-'));
    const content = join(dir, 'content', 'pfs');
    mkdirSync(content, { recursive: true });
    const page = (body) => `slug: pfs-test\ntitle: Test\nservice: pfs\nposition: 5\nsource: first\n---\n${body}\n`;
    writeFileSync(join(content, 'a.md'), page('Old TQUK text.'));
    writeFileSync(join(dir, 'content', 'pfs', 'b.md'), 'slug: pfs-other\ntitle: Other\nservice: pfs\nposition: 6\n---\nBook with TQUK.\n');
    loadNewPages(t.db, join(dir, 'content'));
    loadTrainingContent(t.db);

    const trainer = t.person('Trainer A', 'trainer');
    await t.call('/api/knowledge/pages/pfs-test/checked', { as: trainer.token, method: 'POST' });

    writeFileSync(join(content, 'a.md'), page('New text with three ways to buy.'));
    const updates = join(dir, 'updates');
    mkdirSync(updates);
    writeFileSync(join(updates, '1.json'), JSON.stringify({
      key: 'test-1', note: 'Test update', pages: ['pfs-test'], rename: [{ from: 'TQUK', to: 'VQA' }],
    }));

    const [r] = applyContentRefreshes(t.db, { updatesDir: updates, contentDir: join(dir, 'content') });
    assert.equal(r.pages, 1);
    const a = t.db.prepare("SELECT id, body, checked_at FROM kb_pages WHERE slug = 'pfs-test'").get();
    assert.match(a.body, /three ways to buy/);
    assert.equal(a.checked_at, null, 'changed pages need checking again');
    const versions = t.db.prepare('SELECT body FROM kb_versions WHERE page_id = ? ORDER BY id').all(a.id).map((v) => v.body);
    assert.ok(versions.some((b) => /Old/.test(b)), 'the old version is kept');
    assert.equal(t.db.prepare("SELECT body FROM kb_pages WHERE slug = 'pfs-other'").get().body, 'Book with VQA (formerly TQUK).\n');

    const q = t.db.prepare("SELECT question FROM quiz_questions WHERE question LIKE '%VQA%' OR question LIKE '%TQUK%'").all();
    assert.ok(q.every((x) => !/(?<!formerly )TQUK/.test(x.question)));

    assert.deepEqual(applyContentRefreshes(t.db, { updatesDir: updates, contentDir: join(dir, 'content') }), [], 'once only');
  } finally { await t.close(); }
});

test('the update shipped with the app applies cleanly to a fresh database', async () => {
  const t = await startApp();
  try {
    loadNewPages(t.db);
    loadTrainingContent(t.db);
    applyContentRefreshes(t.db);
    const left = t.db.prepare("SELECT slug FROM kb_pages WHERE body GLOB '*TQUK*' AND body NOT GLOB '*VQA (formerly TQUK)*'").all();
    assert.deepEqual(left, []);
  } finally { await t.close(); }
});
