/**
 * sales-reference.js — "What a sale is worth" and the discount codes, from
 * the B2C Sales app.
 *
 * Reads GET /api/training-feed/sales-reference with the shared key, so the
 * price list here shows exactly what the B2C Sales app shows, Shannon's and
 * Poppy's edits included. Kept in memory for five minutes.
 *
 * If the B2C Sales app can't be reached (or hasn't got the feed yet), the copy
 * taken on 7 Dec 2026 is shown instead, marked as a copy, so the screen is
 * never empty. Stars only: no £ per star or bonus figures come across.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CACHE_MS = 5 * 60 * 1000;
const SNAPSHOT = JSON.parse(readFileSync(fileURLToPath(new URL('./sales-reference-snapshot.json', import.meta.url)), 'utf8'));

export function snapshotReference() {
  return { ...SNAPSHOT, live: false };
}

export function salesReference(config, { fetchImpl = fetch } = {}) {
  let hit = null;

  return async function reference() {
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
    if (!config.ready) return snapshotReference();
    try {
      const res = await fetchImpl(`${config.b2cUrl}/api/training-feed/sales-reference`, {
        headers: { Authorization: `Bearer ${config.key}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const body = await res.json();
      const data = {
        live: true,
        services: Array.isArray(body.services) ? body.services : [],
        multipliers: body.multipliers || SNAPSHOT.multipliers,
        updatedAt: body.updatedAt || null,
        discounts: Array.isArray(body.discounts) ? body.discounts : [],
      };
      hit = { at: Date.now(), data };
      return data;
    } catch {
      return snapshotReference();
    }
  };
}
