/**
 * content-refresh.js — bringing pages already in the database up to date from
 * the files, once, when Shannon asks for it.
 *
 * content.js only ever adds new pages, because the database copy is the real
 * one once John, Lucy, Shannon or Poppy can edit it. Now and then the source
 * changes underneath it (new policy docs, new prices, a renamed exam board),
 * and the files are updated to match. Each such update is a file in updates/
 * naming exactly what it changes, applied once on start-up and remembered in
 * content_refreshes:
 *
 *   {
 *     "key": "2026-12-07-policies-prices",
 *     "note": "Updated from the policy docs and websites (7 Dec 2026)",
 *     "pages": ["pfs-prices", ...],          pages to replace from their files
 *     "questions": ["pfs-level-2", ...],     quiz questions to replace from their files
 *     "courseItems": ["pfs-part-1-12", ...], course items to replace from their files
 *     "rename": [{ "from": "TQUK", "to": "VQA" }]   in every page, question and course item
 *   }
 *
 * Nothing is lost: a page's version before the update is kept in its history,
 * and it shows as not checked again so John or Lucy read it. A quiz question
 * whose wording changed goes back to draft, as it would if edited in the app.
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentFiles, parsePageFile, CONTENT_DIR } from './content.js';
import { quizFiles, TRAINING_DIR } from './training-content.js';

const here = dirname(fileURLToPath(import.meta.url));
export const UPDATES_DIR = resolve(here, '..', 'updates');

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/**
 * "TQUK" becomes "VQA (formerly TQUK)" the first time in a piece of text and
 * "VQA" after that. Lower-case "tquk" (email addresses, web addresses) is left
 * alone. Text that already says "VQA (formerly TQUK)" only has its other
 * mentions changed.
 */
export function renameBoard(text, { from, to }) {
  if (!text || !text.includes(from)) return text;
  const formerly = `${to} (formerly ${from})`;
  let out = text.split(`${to} (${from})`).join(formerly);
  let seen = out.includes(formerly);
  const parts = out.split(formerly);
  out = parts.map((part) => part.replace(new RegExp(`(?<!formerly )\\b${from}\\b`, 'g'), () => {
    if (seen) return to;
    seen = true;
    return formerly;
  })).join(formerly);
  return out;
}

const renameAll = (text, renames) => renames.reduce((t, r) => renameBoard(t, r), text);

export function applyContentRefreshes(db, { updatesDir = UPDATES_DIR, contentDir = CONTENT_DIR, trainingDir = TRAINING_DIR } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS content_refreshes (
    key TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')), summary TEXT)`);
  if (!existsSync(updatesDir)) return [];
  const done = db.prepare('SELECT 1 FROM content_refreshes WHERE key = ?');
  const applied = [];

  for (const file of readdirSync(updatesDir).filter((f) => f.endsWith('.json')).sort()) {
    const u = readJson(join(updatesDir, file));
    if (!u.key || done.get(u.key)) continue;
    db.exec('BEGIN');
    try {
      const summary = applyOne(db, u, { contentDir, trainingDir });
      db.prepare('INSERT INTO content_refreshes (key, summary) VALUES (?, ?)').run(u.key, JSON.stringify(summary));
      db.prepare("INSERT INTO audit_log (action, detail) VALUES ('content_refresh', ?)").run(JSON.stringify({ key: u.key, ...summary }));
      db.exec('COMMIT');
      applied.push({ key: u.key, ...summary });
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return applied;
}

function applyOne(db, u, { contentDir, trainingDir }) {
  const note = u.note || `Updated (${u.key})`;
  const renames = u.rename || [];
  const summary = { pages: 0, pagesEditedInApp: [], renamedPages: 0, questions: 0, questionsBackToDraft: 0, courseItems: 0, renamedItems: 0 };

  /* Pages named in the update, from their files. */
  const files = new Map(contentFiles(contentDir).map((f) => {
    const p = parsePageFile(readFileSync(f, 'utf8').replace(/\r\n/g, '\n'));
    return [p.slug, p];
  }));
  const getPage = db.prepare('SELECT id, title, body, updated_by FROM kb_pages WHERE slug = ?');
  const keep = db.prepare('INSERT INTO kb_versions (page_id, title, body, note) VALUES (?, ?, ?, ?)');
  const setPage = db.prepare(`UPDATE kb_pages SET title = ?, body = ?, source = ?, position = ?,
    updated_at = datetime('now'), updated_by = NULL, checked_at = NULL, checked_by = NULL WHERE id = ?`);
  for (const slug of u.pages || []) {
    const page = files.get(slug);
    const row = getPage.get(slug);
    if (!page || !row) continue;
    if (row.body === page.body && row.title === page.title) continue;
    if (row.updated_by) summary.pagesEditedInApp.push(slug);
    keep.run(row.id, row.title, row.body, `Before: ${note}`);
    setPage.run(page.title, page.body, page.source, page.position, row.id);
    keep.run(row.id, page.title, page.body, note);
    summary.pages++;
  }

  /* The rename, everywhere else. */
  if (renames.length) {
    const pages = db.prepare('SELECT id, title, body FROM kb_pages').all();
    const setBody = db.prepare("UPDATE kb_pages SET title = ?, body = ?, updated_at = datetime('now') WHERE id = ?");
    for (const p of pages) {
      const title = renameAll(p.title, renames);
      const body = renameAll(p.body, renames);
      if (title === p.title && body === p.body) continue;
      keep.run(p.id, p.title, p.body, `Before: ${note}`);
      setBody.run(title, body, p.id);
      summary.renamedPages++;
    }
  }

  /* Quiz questions named in the update, from their files; then the rename. */
  const fromFiles = new Map();
  for (const f of quizFiles(trainingDir)) {
    const quiz = readJson(f);
    quiz.questions.forEach((q) => fromFiles.set(`${quiz.key}-${q.key}`, q));
  }
  const getQ = db.prepare('SELECT id, question, options, answer, explanation, status FROM quiz_questions WHERE key = ?');
  const setQ = db.prepare(`UPDATE quiz_questions SET question = ?, options = ?, answer = ?, explanation = ?, kb_slug = COALESCE(?, kb_slug),
    status = ?, approved_by = CASE WHEN ? = 'draft' THEN NULL ELSE approved_by END,
    approved_at = CASE WHEN ? = 'draft' THEN NULL ELSE approved_at END, updated_at = datetime('now'), updated_by = NULL WHERE id = ?`);
  for (const key of u.questions || []) {
    const q = fromFiles.get(key);
    const row = getQ.get(key);
    if (!q || !row) continue;
    const options = JSON.stringify(q.options);
    if (row.question === q.question && row.options === options && row.answer === q.answer && row.explanation === (q.explanation || '')) continue;
    const status = row.status === 'retired' ? 'retired' : 'draft';
    if (row.status === 'approved') summary.questionsBackToDraft++;
    setQ.run(q.question, options, q.answer, q.explanation || '', q.page || null, status, status, status, row.id);
    summary.questions++;
  }
  if (renames.length) {
    const setText = db.prepare('UPDATE quiz_questions SET question = ?, options = ?, explanation = ? WHERE id = ?');
    for (const r of db.prepare('SELECT id, question, options, explanation FROM quiz_questions').all()) {
      const next = [renameAll(r.question, renames), JSON.stringify(JSON.parse(r.options).map((o) => renameAll(o, renames))), renameAll(r.explanation, renames)];
      if (next[0] !== r.question || next[1] !== r.options || next[2] !== r.explanation) {
        setText.run(...next, r.id);
        summary.renamedItems++;
      }
    }
  }

  /* Course items named in the update, from their files; then the rename. */
  const cdir = join(trainingDir, 'courses');
  const items = new Map();
  if (existsSync(cdir)) {
    for (const f of readdirSync(cdir).filter((x) => x.endsWith('.json'))) {
      const c = readJson(join(cdir, f));
      c.items.forEach((it, i) => items.set(`${c.key}-${i + 1}`, it));
    }
  }
  const setItem = db.prepare('UPDATE course_items SET title = ?, body = ?, question = ?, options = ?, answer = ?, feedback = ? WHERE key = ?');
  for (const key of u.courseItems || []) {
    const it = items.get(key);
    if (!it) continue;
    summary.courseItems += setItem.run(it.title || '', it.body || '', it.question || null,
      it.options ? JSON.stringify(it.options) : null, it.answer ?? null, it.feedback || '', key).changes;
  }
  if (renames.length) {
    const setText = db.prepare('UPDATE course_items SET title = ?, body = ?, question = ?, options = ?, feedback = ? WHERE id = ?');
    for (const r of db.prepare('SELECT id, title, body, question, options, feedback FROM course_items').all()) {
      const next = [
        renameAll(r.title, renames), renameAll(r.body, renames), r.question == null ? null : renameAll(r.question, renames),
        r.options == null ? null : JSON.stringify(JSON.parse(r.options).map((o) => renameAll(o, renames))), renameAll(r.feedback, renames),
      ];
      if (next.some((v, i) => v !== [r.title, r.body, r.question, r.options, r.feedback][i])) {
        setText.run(...next, r.id);
        summary.renamedItems++;
      }
    }
  }

  return summary;
}
