// The page's own copy of the work graph, in Relate running in the browser (WebAssembly), and the two questions.
import { engine } from './engine';
import type { CLValue } from './wire';
import type { Issue, Link, Snapshot, WtEvent } from './server';

// ---- load: reset the in-browser database and load the snapshot (one script: index, issues, links)
const LOAD_SCRIPT = `CREATE INDEX issue_id IF NOT EXISTS FOR (i:Issue) ON (i.id);
UNWIND $issues AS r CREATE (i:Issue) SET i = r;
UNWIND $blocks AS l MATCH (a:Issue {id: l.a}) MATCH (b:Issue {id: l.b}) CREATE (a)-[:BLOCKS]->(b);
UNWIND $found AS l MATCH (a:Issue {id: l.a}) MATCH (b:Issue {id: l.b}) CREATE (a)-[:DISCOVERED_FROM]->(b);
UNWIND $child AS l MATCH (a:Issue {id: l.a}) MATCH (b:Issue {id: l.b}) CREATE (a)-[:CHILD_OF]->(b)`;

export async function loadIntoEngine(s: Snapshot): Promise<void> {
  await engine.reset();
  const issues = s.issues.map((i) => {
    const r: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(i)) if (v !== null && v !== undefined) r[k] = v;
    return r;
  });
  const params = {
    issues,
    blocks: s.links.filter((l) => l.type === 'BLOCKS').map(({ a, b }) => ({ a, b })),
    found: s.links.filter((l) => l.type === 'DISCOVERED_FROM').map(({ a, b }) => ({ a, b })),
    child: s.issues.filter((i) => i.epic).map((i) => ({ a: i.id, b: i.epic })),
  };
  const run = await engine.runScript(LOAD_SCRIPT, JSON.stringify(params));
  if (run?.last.error) throw new Error(`browser engine load: ${run.last.error}`);
}

async function rows(query: string, params: Record<string, unknown> = {}): Promise<Array<Record<string, CLValue>>> {
  const r = await engine.execute(query, JSON.stringify(params));
  if (r.error) throw new Error(`browser engine: ${r.error}`);
  return r.rows;
}

// ---- question 1: what does this hold up? (the same Cypher as `wt impact`)
export const Q_IMPACT = `MATCH (x:Issue {id: $id})
MATCH (x)-[:BLOCKS*1..]->(i:Issue)
WHERE i.status <> 'closed'
RETURN DISTINCT i.id AS id`;

export async function impact(id: string): Promise<string[]> {
  return (await rows(Q_IMPACT, { id })).map((r) => r.id as string);
}

// ---- question 2: the critical path, computed the way `wt path` does it: read the open issues and their
// blocks links (two filtered reads), then the longest chain in code. One unbounded Cypher pattern for the
// longest path runs out of memory at 10K issues, so neither wt nor the page uses it.
export const Q_PATH_NODES = `MATCH (i:Issue) WHERE i.status <> 'closed' AND i.type <> 'epic' RETURN i.id AS id`;
export const Q_PATH_EDGES = `MATCH (x:Issue)-[:BLOCKS]->(y:Issue)
WHERE x.status <> 'closed' AND y.status <> 'closed'
RETURN x.id AS a, y.id AS b`;

export async function criticalPath(): Promise<string[]> {
  const nodes = (await rows(Q_PATH_NODES)).map((r) => r.id as string);
  const edges = (await rows(Q_PATH_EDGES)).map((r) => [r.a as string, r.b as string] as const);
  return longestChain(nodes, edges);
}

/** Port of wt.py `path`: Kahn order (stack), then longest chain; ties go to the larger id, as in Python. */
export function longestChain(nodes: string[], edges: ReadonlyArray<readonly [string, string]>): string[] {
  const set = new Set(nodes);
  const succ = new Map<string, string[]>(nodes.map((n) => [n, []]));
  const indeg = new Map<string, number>(nodes.map((n) => [n, 0]));
  for (const [x, y] of edges) {
    if (!set.has(x) || !set.has(y)) continue;
    succ.get(x)!.push(y);
    indeg.set(y, indeg.get(y)! + 1);
  }
  const order: string[] = [];
  const q = nodes.filter((n) => indeg.get(n) === 0);
  while (q.length) {
    const n = q.pop()!;
    order.push(n);
    for (const m of succ.get(n)!) {
      indeg.set(m, indeg.get(m)! - 1);
      if (indeg.get(m) === 0) q.push(m);
    }
  }
  const best = new Map<string, number>();
  const nxt = new Map<string, string | null>();
  for (const n of [...order].reverse()) {
    best.set(n, 1);
    nxt.set(n, null);
    for (const m of succ.get(n)!) {
      if (best.get(m)! + 1 > best.get(n)!) {
        best.set(n, best.get(m)! + 1);
        nxt.set(n, m);
      }
    }
  }
  if (best.size === 0) return [];
  let top: string | null = null;
  for (const [k, v] of best) {
    if (top === null || v > best.get(top)! || (v === best.get(top)! && k > top)) top = k;
  }
  const chain: string[] = [];
  while (top) {
    chain.push(top);
    top = nxt.get(top) ?? null;
  }
  return chain;
}

// ---- ready list (the same filter as `wt ready`), timed for the stats bar
export const Q_READY = `MATCH (i:Issue) WHERE i.type <> 'epic' AND i.status = 'open'
AND NOT EXISTS { MATCH (b:Issue)-[:BLOCKS]->(i) WHERE b.status <> 'closed' }
RETURN i.id AS id ORDER BY i.priority, i.created_at LIMIT 10`;

export async function readyList(): Promise<string[]> {
  return (await rows(Q_READY)).map((r) => r.id as string);
}

// ---- derived from the event log
export interface Derived {
  doubleClaims: number;
  runStart: number | null; // first claim
}

export function deriveFromEvents(events: WtEvent[]): Derived {
  const holder = new Map<string, string>();
  let doubleClaims = 0;
  let runStart: number | null = null;
  for (const e of events) {
    if (e.kind === 'claim') {
      runStart ??= e.at;
      const h = holder.get(e.issue);
      if (h && h !== e.actor) doubleClaims++;
      holder.set(e.issue, e.actor);
    } else if (e.kind === 'close' || e.kind === 'release') {
      holder.delete(e.issue);
    }
  }
  return { doubleClaims, runStart };
}

// ---- replay: the state of a finished run at time t, rebuilt from its snapshot and Event nodes
export function stateAt(s: Snapshot, t: number): Snapshot {
  const created = new Map<string, number>();
  for (const e of s.events) if (e.kind === 'create' && !created.has(e.issue)) created.set(e.issue, e.at);
  const issues = new Map<string, Issue>();
  for (const i of s.issues) {
    const c = created.get(i.id) ?? i.created_at ?? 0;
    if (c <= t) issues.set(i.id, { ...i, status: 'open', owner: null });
  }
  const events = s.events.filter((e) => e.at <= t);
  for (const e of events) {
    const i = issues.get(e.issue);
    if (!i) continue;
    if (e.kind === 'claim') Object.assign(i, { status: 'in_progress', owner: e.actor });
    else if (e.kind === 'close') i.status = 'closed';
    else if (e.kind === 'release') Object.assign(i, { status: 'open', owner: null });
    else if (e.kind === 'update' && e.detail) {
      try {
        const d = JSON.parse(e.detail);
        if (typeof d.priority === 'number') i.priority = d.priority;
      } catch {
        /* not JSON */
      }
    }
  }
  const links = s.links.filter((l: Link) => issues.has(l.a) && issues.has(l.b));
  return { issues: [...issues.values()], links, events };
}
