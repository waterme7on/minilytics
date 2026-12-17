import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { User } from '../src/worker/auth';
import type { Env } from '../src/worker/env';
import { pkceChallenge } from '../src/worker/lib/crypto';
import { callTool, dailyDates, DIMENSIONS, handleRpc, humanize, rateLimited, TOOLS } from '../src/worker/mcp';
import { allowedRedirect } from '../src/worker/oauth';

const env = {} as Env;
const user = { id: 'admin', admin: true, paid: true } as User;
const rpc = (method: string, params?: unknown) => handleRpc(env, user, { jsonrpc: '2.0', id: 1, method, params }, 'test');

describe('MCP protocol', () => {
  it('negotiates the protocol version and describes the server', async () => {
    const r: any = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(r.result.protocolVersion).toBe('2025-03-26');
    expect(r.result.serverInfo.name).toBe('minilytics');
    expect(r.result.capabilities.tools).toBeDefined();
    const unknown: any = await rpc('initialize', { protocolVersion: '1999-01-01' });
    expect(unknown.result.protocolVersion).toBe('2025-06-18');
  });
  it('lists read-only tools with valid schemas', async () => {
    const r: any = await rpc('tools/list');
    expect(r.result.tools.map((t: any) => t.name)).toContain('get_overview');
    for (const t of r.result.tools) {
      expect(t.inputSchema.type).toBe('object');
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.description.length).toBeGreaterThan(20);
    }
  });
  it('does not answer notifications and rejects unknown methods/tools', async () => {
    expect(await handleRpc(env, user, { jsonrpc: '2.0', method: 'notifications/initialized' }, 'test')).toBeNull();
    expect(((await rpc('nope')) as any).error.code).toBe(-32601);
    expect(((await rpc('tools/call', { name: 'drop_tables' })) as any).error.code).toBe(-32602);
    expect(((await handleRpc(env, user, { id: 1 } as any, 'test')) as any).error.code).toBe(-32600);
  });
  it('turns bad tool input into a readable tool error', async () => {
    const r: any = await rpc('tools/call', { name: 'get_overview', arguments: {} });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toMatch(/list_sites/);
  });
  it('offers every dashboard breakdown dimension in the schema', () => {
    const schema = TOOLS.find((t) => t.name === 'get_breakdown')!.inputSchema as any;
    expect(schema.properties.dimension.enum).toEqual(DIMENSIONS);
  });
  it('gates Search Console by the agent token scope', async () => {
    const analyticsOnly: any = await handleRpc(env, user, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'k', ['analytics:read']);
    expect(analyticsOnly.result.tools.map((t: any) => t.name)).not.toContain('get_search_console');
    const withGsc: any = await handleRpc(env, user, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'k', ['analytics:read', 'gsc:read']);
    expect(withGsc.result.tools.map((t: any) => t.name)).toContain('get_search_console');
    const denied: any = await handleRpc(env, user, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_search_console', arguments: {} } }, 'k', ['analytics:read']);
    expect(denied.result.isError).toBe(true);
    expect(denied.result.content[0].text).toMatch(/gsc:read/);
  });
  it('keeps Search Console available to unscoped OAuth and Connect AI tokens', async () => {
    const r: any = await handleRpc(env, user, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'k');
    expect(r.result.tools.map((t: any) => t.name)).toContain('get_search_console');
  });
});

describe('results for AI', () => {
  it('uses major currency units, seconds and ISO dates, and drops secrets', () => {
    const out = humanize({ amount: 1999, spent: 500, avgDuration: 42_000, ts: 0, api_key: 'ml_x', lat: 1, props: '{"plan":"pro"}', name: null }, 2);
    expect(out).toEqual({ amount: 19.99, spent: 5, avgDuration: 42, ts: '1970-01-01T00:00:00.000Z', props: { plan: 'pro' } });
    expect(humanize({ revenue: 1500 }, 0)).toEqual({ revenue: 1500 }); // JPY has no minor unit
  });
});

describe('OAuth', () => {
  it('computes the PKCE S256 challenge (unpadded base64url SHA-256)', async () => {
    for (const v of ['x'.repeat(43), 'dBjftJeZ4CVP-1B0FzmJO58ZNh5yBqNGd8GhEnNoxXs', 'a~b.c_d-e'.repeat(10)]) {
      expect(await pkceChallenge(v)).toBe(createHash('sha256').update(v).digest('base64url'));
    }
  });
  it('only allows safe redirect URIs', () => {
    expect(allowedRedirect('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(allowedRedirect('http://localhost:6274/oauth/callback')).toBe(true);
    expect(allowedRedirect('http://127.0.0.1:33418/callback')).toBe(true);
    expect(allowedRedirect('cursor://anysphere.cursor-retrieval/oauth/callback')).toBe(true);
    expect(allowedRedirect('http://evil.com/cb')).toBe(false);
    expect(allowedRedirect('javascript:alert(1)')).toBe(false);
    expect(allowedRedirect('https://ok.com/cb#frag')).toBe(false);
    expect(allowedRedirect('not a url')).toBe(false);
  });
});

describe('rate limit', () => {
  it('allows 150 calls per window per token', () => {
    const now = 1_000_000;
    for (let i = 0; i < 150; i++) expect(rateLimited('k', now)).toBe(false);
    expect(rateLimited('k', now)).toBe(true);
    expect(rateLimited('other', now)).toBe(false);
    expect(rateLimited('k', now + 5 * 60_000 + 1)).toBe(false);
  });
});

describe('daily reports', () => {
  it('uses the site local completed calendar day and equal seven-day windows', () => {
    expect(dailyDates('Asia/Shanghai', undefined, new Date('2026-12-16T16:30:00Z'))).toEqual({
      D:'2026-12-16', W:{from:'2026-12-10',to:'2026-12-16'}, P:{from:'2026-12-03',to:'2026-12-09'}
    });
    expect(dailyDates('America/Los_Angeles', undefined, new Date('2026-12-16T16:30:00Z')).D).toBe('2026-12-15');
    expect(() => dailyDates('UTC','2026-02-30',new Date('2026-12-17T00:00:00Z'))).toThrow();
    expect(() => dailyDates('UTC','2026-12-17',new Date('2026-12-17T00:00:00Z'))).toThrow();
  });
  it('exposes analytics tools without granting access to daily GSC', async () => {
    const listed:any = await handleRpc(env,user,{jsonrpc:'2.0',id:1,method:'tools/list'},'daily-scope',['analytics:read']);
    const names=listed.result.tools.map((t:any)=>t.name);
    expect(names).toContain('get_daily_report');
    expect(names).toContain('get_daily_visitor_journeys');
    expect(names).not.toContain('get_daily_seo_report');
    const denied:any=await handleRpc(env,user,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_daily_seo_report',arguments:{}}},'daily-scope',['analytics:read']);
    expect(denied.result.isError).toBe(true);
  });
});

describe('daily visitor journey SQL', () => {
  it('paginates anonymous visitors, filters yesterday events and retains return history', async () => {
    const sqlite=new DatabaseSync(':memory:');
    try {
      sqlite.exec(readFileSync(new URL('../migrations/0001_init.sql',import.meta.url),'utf8'));
      const day='2026-12-16';
      const ts=Date.parse(day+'T12:00:00Z');
      sqlite.prepare("INSERT INTO sites (id,name,domain,timezone,currency,api_key,created_at) VALUES ('s','Test','example.test','UTC','USD','secret',0)").run();
      const insertVisitor=sqlite.prepare('INSERT INTO visitors (site_id,id,first_seen,name,email) VALUES (?,?,?,?,?)');
      insertVisitor.run('s','a',ts-86400000,'Alice','alice@example.test');
      insertVisitor.run('s','b',ts,'Bob','bob@example.test');
      const insertSession=sqlite.prepare("INSERT INTO sessions (site_id,id,visitor_id,started_at,last_seen_at,source,channel,entry_page,exit_page,duration,pageviews) VALUES ('s',?,?,?,?,'Google','Organic Search','/home','/cart',60000,2)");
      insertSession.run('old','a',ts-86400000,ts-86400000+60000);
      insertSession.run('today-a','a',ts,ts+60000);
      insertSession.run('today-b','b',ts+1,ts+60001);
      const insertEvent=sqlite.prepare("INSERT INTO events (site_id,session_id,visitor_id,ts,type,name,path,props) VALUES ('s',?,?,?,?,?,?,?)");
      insertEvent.run('old','a',ts-86400000,'pageview',null,'/old',null);
      insertEvent.run('today-a','a',ts,'pageview',null,'/home?email=alice@example.test',null);
      insertEvent.run('today-a','a',ts+1000,'goal','cart','/cart','{"email":"alice@example.test"}');
      insertEvent.run('today-a','a',ts+86400000,'goal','tomorrow','/cart',null);
      insertEvent.run('today-b','b',ts+1,'pageview',null,'/home',null);
      const insertPayment=sqlite.prepare("INSERT INTO payments (id,site_id,provider,ts,amount,currency,visitor_id,session_id,email) VALUES ('pay','s','api',?,499,'USD','a','today-a','alice@example.test')");
      insertPayment.run(ts+2000);
      const db={
        prepare(sql:string) {
          const stmt=(args:unknown[])=>({first:async()=>sqlite.prepare(sql).get(...args as never[])??null,all:async()=>({results:sqlite.prepare(sql).all(...args as never[])})});
          return {...stmt([]),bind:(...args:unknown[])=>stmt(args)};
        },
        batch:(stmts:Array<{all:()=>Promise<unknown>}>)=>Promise.all(stmts.map(s=>s.all()))
      };
      const reportEnv={DB:db} as unknown as Env;
      const first:any=await callTool(reportEnv,user,'get_daily_visitor_journeys',{site:'s',date:day,visitor_limit:1});
      const page=first.sites[0].evidence.journeys.data;
      expect(page.total).toBe(2);
      expect(page.next_visitor_offset).toBe(1);
      expect(page.journeys[0]).toMatchObject({visitor:'V1',prior_visits:1,events:[{path:'/home',session:'S1'},{name:'cart',session:'S1'}],payments:[{amount:4.99,session:'S1'}]});
      expect(JSON.stringify(first)).not.toMatch(/alice|Alice|today-a|tomorrow|\/old/);
      const second:any=await callTool(reportEnv,user,'get_daily_visitor_journeys',{site:'s',date:day,visitor_limit:1,visitor_offset:1});
      expect(second.sites[0].evidence.journeys.data).toMatchObject({total:2,next_visitor_offset:null,journeys:[{visitor:'V2',prior_visits:0}]});
    } finally { sqlite.close(); }
  });
});
