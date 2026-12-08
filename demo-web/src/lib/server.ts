// Talks to `relate serve --http` (Query API v2) directly from the browser, and to the local helper (feed.py).
// The server address and Authorization header come from the helper's /api/config (from page.env or
// .local/dev.env); they are never shown on screen.

export interface PageConfig {
  server: string;
  authorization: string;
  actor: string;
  source: string;
  run: string | null;
  replay: string | null;
}

export const HELPER = new URLSearchParams(location.search).get('helper') ?? 'http://127.0.0.1:5175';

export async function loadConfig(): Promise<PageConfig> {
  const res = await fetch(`${HELPER}/api/config`);
  if (!res.ok) throw new Error(`helper /api/config: ${res.status}`);
  const cfg = (await res.json()) as PageConfig;
  const override = new URLSearchParams(location.search).get('server');
  if (override) cfg.server = override;
  return cfg;
}

export type Row = Record<string, unknown>;

export class Server {
  constructor(private cfg: PageConfig) {}

  get address() {
    return this.cfg.server;
  }

  async query(statement: string, parameters: Record<string, unknown> = {}): Promise<Row[]> {
    const res = await fetch(`${this.cfg.server}/db/neo4j/query/v2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.cfg.authorization },
      body: JSON.stringify({ statement, parameters }),
    });
    const body = await res.json();
    if (!res.ok || body.errors?.length) {
      const msg = body.errors?.[0]?.message ?? `HTTP ${res.status}`;
      throw new Error(`server: ${msg}`);
    }
    const fields: string[] = body.data.fields;
    return (body.data.values as unknown[][]).map((v) => Object.fromEntries(fields.map((f, i) => [f, v[i]])));
  }
}

// ---- what the page reads from the server every refresh (three read-only statements, run in parallel)

export interface Issue {
  id: string;
  title: string;
  type: string;
  status: string;
  priority: number;
  owner: string | null;
  epic: string | null;
  created_at: number | null;
}
export interface Link {
  a: string;
  b: string;
  type: 'BLOCKS' | 'DISCOVERED_FROM';
}
export interface WtEvent {
  at: number;
  actor: string;
  kind: string;
  detail: string | null;
  issue: string;
}
export interface Snapshot {
  issues: Issue[];
  links: Link[];
  events: WtEvent[];
}

export const Q_ISSUES = `MATCH (i:Issue) OPTIONAL MATCH (i)-[:CHILD_OF]->(e:Issue)
RETURN i.id AS id, i.title AS title, i.type AS type, i.status AS status, i.priority AS priority,
       i.owner AS owner, e.id AS epic, i.created_at AS created_at`;
export const Q_LINKS = `MATCH (a:Issue)-[r:BLOCKS|DISCOVERED_FROM]->(b:Issue) RETURN a.id AS a, b.id AS b, type(r) AS type`;
// Every event (they are small); the page derives the live list, claims and double-claim count from them.
export const Q_EVENTS = `MATCH (e:Event)-[:ON]->(i:Issue)
RETURN e.at AS at, e.actor AS actor, e.kind AS kind, e.detail AS detail, i.id AS issue ORDER BY e.at`;

export async function fetchSnapshot(server: Server): Promise<Snapshot> {
  const [issues, links, events] = await Promise.all([server.query(Q_ISSUES), server.query(Q_LINKS), server.query(Q_EVENTS)]);
  return {
    issues: issues as unknown as Issue[],
    links: links as unknown as Link[],
    events: events as unknown as WtEvent[],
  };
}

// ---- the person stepping in: one write, plus an Event node, the same shape `wt update -p` writes
export const Q_SET_PRIORITY = `MATCH (i:Issue {id: $id}) SET i += $sets
WITH i CREATE (:Event {actor: $actor, kind: 'update', at: $now, detail: $detail})-[:ON]->(i)
RETURN i.id AS id, i.priority AS priority`;

export async function setPriority(server: Server, actor: string, id: string, priority: number) {
  const sets = { priority };
  // wt writes json.dumps(sets) as the detail
  const detail = `{"priority": ${priority}}`;
  return server.query(Q_SET_PRIORITY, { id, sets, actor, now: Date.now() / 1000, detail });
}

// ---- command feed from the helper
export interface FeedItem {
  key: string;
  seq: number;
  agent: string;
  ts: number | null;
  tool: string;
  command: string;
  output: string | null;
  error: boolean;
  wt: boolean;
  ops?: Array<{ op: 'ready-claim' | 'close' | 'create' | 'create-discovered'; arg: string | null }>; // from feed.py
  calls?: string[]; // wt calls after the 400-character cut (feed.py)
  done_ts: number | null;
}

export async function fetchFeed(since: number): Promise<{ run: string | null; seq: number; items: FeedItem[] }> {
  const res = await fetch(`${HELPER}/api/feed?since=${since}`);
  if (!res.ok) throw new Error(`helper /api/feed: ${res.status}`);
  return res.json();
}

export async function fetchReplay(): Promise<{ snapshot: Snapshot; feed: FeedItem[]; run: string | null }> {
  const [s, f] = await Promise.all([fetch(`${HELPER}/api/replay/snapshot`), fetch(`${HELPER}/api/replay/feed`)]);
  if (!s.ok) throw new Error(`no replay snapshot (helper: ${s.status})`);
  const feed = await f.json();
  return { snapshot: await s.json(), feed: feed.items, run: feed.run };
}

export interface RunCost {
  cost_usd: number | null;
  source: 'run.json' | 'transcripts' | null;
}
/** The run's cost from the helper; null if the helper has none (older helper, no run.json, transcripts incomplete). */
export async function fetchCost(scope: 'live' | 'replay'): Promise<RunCost | null> {
  try {
    const res = await fetch(`${HELPER}/api/cost?scope=${scope}`);
    return res.ok ? ((await res.json()) as RunCost) : null;
  } catch {
    return null;
  }
}
