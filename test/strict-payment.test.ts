import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Site } from '../src/worker/env';
import { handlePaymentApi, rematchPayments } from '../src/worker/payments';

function openDb() {
  const db = new DatabaseSync(':memory:');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
    if (name.endsWith('.sql')) db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  return db;
}

function asD1(db: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            first: async () => db.prepare(sql).get(...(args as never[])) ?? null,
            all: async () => ({ results: db.prepare(sql).all(...(args as never[])) }),
            run: async () => db.prepare(sql).run(...(args as never[])),
          };
        },
      };
    },
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      for (const statement of statements) await statement.run();
    },
  };
}

const site = {
  id: 'site-1',
  name: 'Floop',
  domain: 'heyfloop.com',
  timezone: 'UTC',
  currency: 'USD',
  api_key: 'test-key',
  dodo_webhook_secret: null,
  created_at: 0,
} satisfies Site;

function api(db: ReturnType<typeof asD1>, body: Record<string, unknown>) {
  return handlePaymentApi({
    env: { DB: db },
    req: {
      header: (name: string) => (name.toLowerCase() === 'authorization' ? 'Bearer test-key' : null),
      json: async () => body,
    },
    json: (data: unknown, status = 200) => Response.json(data, { status }),
  } as never);
}

describe('strict payment attribution', () => {
  it('records a no-id payment once and does not attach an unrelated checkout, even on rematch or retry', async () => {
    const sqlite = openDb();
    const db = asD1(sqlite);
    const paidAt = Date.parse('2026-12-14T22:05:00Z');
    sqlite.prepare('INSERT INTO sites (id, name, domain, currency, api_key, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(site.id, site.name, site.domain, site.currency, site.api_key, 0);
    sqlite.prepare('INSERT INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').run(site.id, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', paidAt - 60_000);
    sqlite.prepare(`INSERT INTO sessions (site_id, id, visitor_id, started_at, last_seen_at, source, channel) VALUES (?, ?, ?, ?, ?, 'x', 'Organic Social')`).run(site.id, 'sess-other', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', paidAt - 60_000, paidAt);
    sqlite.prepare(`INSERT INTO events (site_id, session_id, visitor_id, ts, type, name, path) VALUES (?, ?, ?, ?, 'goal', 'begin_checkout', '/cart/')`).run(site.id, 'sess-other', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', paidAt - 30_000);

    const loose = await api(db, { transaction_id: 'loose-1', amount: 10, currency: 'USD', timestamp: '2026-12-14T22:05:00Z' });
    expect(loose.status).toBe(200);
    expect(((await loose.json()) as { visitor_id: string }).visitor_id).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

    const first = await api(db, { transaction_id: 'shopify:shop:123', amount: 49, currency: 'USD', timestamp: '2026-12-14T22:05:00Z', attribution: 'strict', visitor_id: 'not-a-uuid' });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, attributed: false, visitor_id: null });

    await rematchPayments(db as never, site);
    const retry = await api(db, { transaction_id: 'shopify:shop:123', amount: 49, currency: 'USD', timestamp: '2026-12-15T03:00:00Z', attribution: 'strict' });
    expect(retry.status).toBe(200);

    const rows = sqlite.prepare("SELECT id, amount, ts, visitor_id, matched_by FROM payments WHERE id LIKE '%shopify:shop:123'").all() as Array<{ id: string; amount: number; ts: number; visitor_id: string | null; matched_by: string }>;
    expect(rows).toEqual([{ id: 'site-1:shopify:shop:123', amount: 4900, ts: paidAt, visitor_id: null, matched_by: 'strict' }]);
  });

  it('accepts only a session owned by the supplied visitor', async () => {
    const sqlite = openDb();
    const db = asD1(sqlite);
    const paidAt = Date.parse('2026-12-14T22:05:00Z');
    const buyer = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const other = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const owned = '11111111-1111-4111-8111-111111111111';
    const foreign = '22222222-2222-4222-8222-222222222222';
    const missing = '33333333-3333-4333-8333-333333333333';
    sqlite.prepare('INSERT INTO sites (id, name, domain, currency, api_key, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(site.id, site.name, site.domain, site.currency, site.api_key, 0);
    sqlite.prepare('INSERT INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').run(site.id, buyer, paidAt);
    sqlite.prepare('INSERT INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').run(site.id, other, paidAt);
    sqlite.prepare(`INSERT INTO sessions (site_id, id, visitor_id, started_at, last_seen_at, source, channel) VALUES (?, ?, ?, ?, ?, 'x', 'Organic Social')`).run(site.id, owned, buyer, paidAt, paidAt);
    sqlite.prepare(`INSERT INTO sessions (site_id, id, visitor_id, started_at, last_seen_at, source, channel) VALUES (?, ?, ?, ?, ?, 'x', 'Organic Social')`).run(site.id, foreign, other, paidAt, paidAt);

    const good = await api(db, { transaction_id: 'owned', amount: 49, currency: 'USD', timestamp: '2026-12-14T22:05:00Z', attribution: 'strict', visitor_id: buyer, session_id: owned });
    expect(await good.json()).toMatchObject({ ok: true, visitor_id: buyer });
    const mismatch = await api(db, { transaction_id: 'mismatch', amount: 49, currency: 'USD', timestamp: '2026-12-14T22:05:00Z', attribution: 'strict', visitor_id: buyer, session_id: foreign });
    expect(await mismatch.json()).toMatchObject({ ok: true, attributed: false, visitor_id: null });
    const absent = await api(db, { transaction_id: 'missing-session', amount: 49, currency: 'USD', timestamp: '2026-12-14T22:05:00Z', attribution: 'strict', visitor_id: buyer, session_id: missing });
    expect(await absent.json()).toMatchObject({ ok: true, attributed: false, visitor_id: null });
    const malformed = await api(db, { transaction_id: 'malformed-session', amount: 49, currency: 'USD', timestamp: '2026-12-14T22:05:00Z', attribution: 'strict', visitor_id: buyer, session_id: 'not-a-uuid' });
    expect(await malformed.json()).toMatchObject({ ok: true, attributed: false, visitor_id: null });
    const visitorOnly = await api(db, { transaction_id: 'visitor-only', amount: 49, currency: 'USD', timestamp: '2026-12-14T22:05:00Z', attribution: 'strict', visitor_id: buyer });
    expect(await visitorOnly.json()).toMatchObject({ ok: true, attributed: false, visitor_id: buyer });

    const rows = sqlite.prepare('SELECT id, visitor_id, session_id, matched_by FROM payments ORDER BY id').all();
    expect(rows).toEqual([
      { id: 'site-1:malformed-session', visitor_id: null, session_id: null, matched_by: 'strict' },
      { id: 'site-1:mismatch', visitor_id: null, session_id: null, matched_by: 'strict' },
      { id: 'site-1:missing-session', visitor_id: null, session_id: null, matched_by: 'strict' },
      { id: 'site-1:owned', visitor_id: buyer, session_id: owned, matched_by: 'metadata' },
      { id: 'site-1:visitor-only', visitor_id: buyer, session_id: null, matched_by: 'metadata' },
    ]);
  });

  it('does not let a later non-strict replay attach a strict unlinked payment', async () => {
    const sqlite = openDb();
    const db = asD1(sqlite);
    const paidAt = Date.parse('2026-12-14T22:05:00Z');
    const other = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    sqlite.prepare('INSERT INTO sites (id, name, domain, currency, api_key, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(site.id, site.name, site.domain, site.currency, site.api_key, 0);
    sqlite.prepare('INSERT INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').run(site.id, other, paidAt - 60_000);
    sqlite.prepare(`INSERT INTO sessions (site_id, id, visitor_id, started_at, last_seen_at, source, channel) VALUES (?, ?, ?, ?, ?, 'x', 'Organic Social')`).run(site.id, 'sess-other', other, paidAt - 60_000, paidAt);
    sqlite.prepare(`INSERT INTO events (site_id, session_id, visitor_id, ts, type, name, path) VALUES (?, ?, ?, ?, 'goal', 'begin_checkout', '/cart/')`).run(site.id, 'sess-other', other, paidAt - 30_000);

    await api(db, { transaction_id: 'shopify:shop:9', amount: 49, currency: 'USD', timestamp: '2026-12-14T22:05:00Z', attribution: 'strict' });
    const replay = await api(db, { transaction_id: 'shopify:shop:9', amount: 49, currency: 'USD', timestamp: '2026-12-14T22:05:00Z' });
    expect(((await replay.json()) as { visitor_id: string | null }).visitor_id).toBeNull();
    const row = sqlite.prepare('SELECT amount, visitor_id, session_id, matched_by FROM payments WHERE id = ?').get('site-1:shopify:shop:9');
    expect(row).toEqual({ amount: 4900, visitor_id: null, session_id: null, matched_by: 'strict' });
  });

  it('keeps a strict visitor/session decision when the transaction is replayed', async () => {
    const sqlite = openDb();
    const db = asD1(sqlite);
    const paidAt = Date.parse('2026-12-14T22:05:00Z');
    const buyer = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const other = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const owned = '11111111-1111-4111-8111-111111111111';
    sqlite.prepare('INSERT INTO sites (id, name, domain, currency, api_key, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(site.id, site.name, site.domain, site.currency, site.api_key, 0);
    sqlite.prepare('INSERT INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').run(site.id, buyer, paidAt);
    sqlite.prepare('INSERT INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').run(site.id, other, paidAt);
    sqlite.prepare(`INSERT INTO sessions (site_id, id, visitor_id, started_at, last_seen_at, source, channel) VALUES (?, ?, ?, ?, ?, 'x', 'Organic Social')`).run(site.id, owned, buyer, paidAt, paidAt);

    await api(db, { transaction_id: 'strict-owned', amount: 49, currency: 'USD', timestamp: '2026-12-14T22:05:00Z', attribution: 'strict', visitor_id: buyer, session_id: owned });
    await api(db, { transaction_id: 'strict-owned', amount: 49, currency: 'USD', timestamp: '2026-12-15T03:00:00Z', visitor_id: other });
    await api(db, { transaction_id: 'strict-owned', amount: 49, currency: 'USD', timestamp: '2026-12-15T04:00:00Z', attribution: 'strict', visitor_id: other });

    const row = sqlite.prepare('SELECT amount, ts, visitor_id, session_id, matched_by, strict FROM payments WHERE id = ?').get('site-1:strict-owned');
    expect(row).toEqual({ amount: 4900, ts: paidAt, visitor_id: buyer, session_id: owned, matched_by: 'metadata', strict: 1 });
  });
});
