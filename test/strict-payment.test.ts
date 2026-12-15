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
});
