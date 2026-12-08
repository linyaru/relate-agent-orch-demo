// The page's narration: a plain-English caption for every event, and the key moments the replay pauses at.
// Everything is derived from the Event nodes and links the page already has, in replay and in live mode alike.
import type { Snapshot, WtEvent } from './server';

export type MomentKind = 'first-claims' | 'priority-set' | 'priority-pickup' | 'discovered' | 'release' | 'event';

export interface StoryItem {
  at: number;
  kind: MomentKind;
  caption: string;
  key: boolean; // a key moment: spotlight on, and the caption is held for a few seconds
  pause: boolean; // replay auto-pause stops here
  focus: string[]; // issue ids that pulse in the graph
  actors: string[]; // agents whose commands are involved (their feed rows are highlighted)
}

export interface Story {
  items: StoryItem[];
  pauses: number[]; // times the replay auto-pause stops at
  intro: string;
  agents: string[]; // agents seen claiming work
}

const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const word = (n: number) => WORDS[n] ?? String(n);
const plural = (n: number, s: string, p = `${s}s`) => `${n} ${n === 1 ? s : p}`;
const isAgent = (a: string) => /^agent\d+$/i.test(a);
export const agentName = (a: string) => a.replace(/^agent-?(\d+)$/i, 'Agent $1');

/** The backlog key (S1, P4) from the title ("P4: Search box"), else the wt id. */
export function keyOf(id: string, title: string | undefined): string {
  const m = /^([A-Z]{1,3}\d{1,3}):/.exec(title ?? '');
  return m ? m[1] : id;
}
/** The title without its key. */
export function bareTitle(title: string | undefined): string {
  return (title ?? '').replace(/^[A-Z]{1,3}\d{1,3}:\s*/, '');
}

export function buildStory(s: Snapshot, me: string): Story {
  const byId = new Map(s.issues.map((i) => [i.id, i]));
  const name = (id: string) => keyOf(id, byId.get(id)?.title);
  const named = (id: string) => {
    const k = name(id);
    const t = bareTitle(byId.get(id)?.title);
    return k === id ? `${id} (“${t}”)` : `${k} (${t})`;
  };
  const who = (a: string) => (a === me ? 'You' : isAgent(a) ? agentName(a) : a);
  const whoLower = (a: string) => (a === me ? 'you' : isAgent(a) ? agentName(a) : a);
  const isEpic = (id: string) => byId.get(id)?.type === 'epic';

  const blockers = new Map<string, string[]>();
  const blocks = new Map<string, string[]>();
  for (const l of s.links) {
    if (l.type !== 'BLOCKS') continue;
    (blockers.get(l.b) ?? blockers.set(l.b, []).get(l.b)!).push(l.a);
    (blocks.get(l.a) ?? blocks.set(l.a, []).get(l.a)!).push(l.b);
  }
  const found = new Map(s.links.filter((l) => l.type === 'DISCOVERED_FROM').map((l) => [l.a, l.b]));

  const status = new Map<string, string>();
  const holder = new Map<string, string>();
  const closedAt = new Map<string, number>();
  const unblocked = (id: string) => (blockers.get(id) ?? []).every((b) => status.get(b) === 'closed' || !status.has(b));
  const ready = () => [...status].filter(([id, st]) => st === 'open' && !isEpic(id) && unblocked(id)).map(([id]) => id);

  const firstClaim = s.events.find((e) => e.kind === 'claim');
  const runStart = firstClaim?.at ?? Infinity;
  const items: StoryItem[] = [];
  const urgent = new Map<string, WtEvent>(); // issue -> the person's priority update, until an agent claims it
  let doubleClaims = 0;

  // first round of claims: each agent's first claim, before anything is closed
  const round: WtEvent[] = [];
  let roundOpen = true;

  for (const e of s.events) {
    const it = e.issue;
    const base = { at: e.at, focus: [it], actors: isAgent(e.actor) ? [e.actor] : [] };
    if (e.kind === 'create') {
      status.set(it, 'open');
      if (e.at < runStart) continue; // seeding
      const from = found.get(it);
      if (from) {
        items.push({
          ...base, kind: 'discovered', key: true, pause: true, focus: [it, from],
          caption: `${who(e.actor)} found a new problem while working on ${name(from)} and filed it: “${bareTitle(byId.get(it)?.title)}”.`,
        });
      } else {
        items.push({ ...base, kind: 'event', key: false, pause: false, caption: `${who(e.actor)} filed ${named(it)}.` });
      }
    } else if (e.kind === 'claim') {
      const others = ready().filter((x) => x !== it);
      const h = holder.get(it);
      if (h && h !== e.actor) doubleClaims++;
      status.set(it, 'in_progress');
      holder.set(it, e.actor);
      const u = urgent.get(it);
      if (roundOpen && isAgent(e.actor) && !round.some((r) => r.actor === e.actor)) round.push(e);
      if (u) {
        urgent.delete(it);
        const opener = (blockers.get(it) ?? []).filter((b) => closedAt.has(b)).sort((a, b) => closedAt.get(b)! - closedAt.get(a)!)[0];
        const gap = opener ? e.at - closedAt.get(opener)! : null;
        const made = Number(JSON.parse(u.detail ?? '{}').priority) === 0 ? 'made urgent' : 'raised';
        const when = opener && gap !== null && gap < 5 ? `, ${gap.toFixed(1)} s after ${name(opener)} closed` : '';
        const ahead = others.length ? `: it went ahead of ${plural(others.length, 'other ready issue')}` : '';
        items.push({
          ...base, kind: 'priority-pickup', key: true, pause: true, focus: [it],
          caption: `${who(e.actor)} took ${name(it)}, the issue ${whoLower(u.actor)} ${made}${when}${ahead}.`,
        });
      } else {
        items.push({ ...base, kind: 'event', key: false, pause: false, caption: `${who(e.actor)} took ${named(it)}${others.length ? `, the top of ${plural(others.length + 1, 'ready issue')}` : ''}.` });
      }
    } else if (e.kind === 'close') {
      roundOpen = false;
      status.set(it, 'closed');
      holder.delete(it);
      closedAt.set(it, e.at);
      const nowReady = (blocks.get(it) ?? []).filter((x) => status.get(x) === 'open' && unblocked(x));
      const work = [...status.keys()].filter((x) => !isEpic(x));
      const allDone = work.length > 0 && work.every((x) => status.get(x) === 'closed');
      const isRelease = /^R\d+:\s*Release\b/i.test(byId.get(it)?.title ?? '');
      if (isRelease || allDone) {
        const nFound = work.filter((x) => found.has(x)).length;
        const tail = allDone
          ? `: all ${work.length} issues are done (${nFound} found by agents), with ${doubleClaims ? plural(doubleClaims, 'double claim') : 'no double claims'}.`
          : '.';
        items.push({ ...base, kind: 'release', key: true, pause: true, caption: `${who(e.actor)} closed ${name(it)}, the release${tail}` });
      } else {
        const nr = nowReady.length ? ` That made ${nowReady.map(name).join(', ')} ready.` : '';
        items.push({ ...base, kind: 'event', key: false, pause: false, focus: [it, ...nowReady], caption: `${who(e.actor)} closed ${named(it)}.${nr}` });
      }
    } else if (e.kind === 'release') {
      status.set(it, 'open');
      holder.delete(it);
      items.push({ ...base, kind: 'event', key: false, pause: false, caption: `${who(e.actor)} released ${name(it)}; it is open for another agent.` });
    } else if (e.kind === 'update') {
      let p: number | null = null;
      try {
        const d = JSON.parse(e.detail ?? '{}');
        if (typeof d.priority === 'number') p = d.priority;
      } catch {
        /* not JSON */
      }
      if (p !== null && !isAgent(e.actor)) {
        urgent.set(it, e);
        const open = (blockers.get(it) ?? []).filter((b) => status.has(b) && status.get(b) !== 'closed');
        const next = open.length
          ? ` It waits for ${open.map(name).join(', ')}; the first agent to ask after that gets it.`
          : ' The next agent to ask for work gets it.';
        items.push({
          ...base, kind: 'priority-set', key: true, pause: false,
          caption: `${who(e.actor)} ${p === 0 ? 'made' : 'set'} ${name(it)} ${p === 0 ? 'urgent (priority 0)' : `to priority ${p}`}.${next}`,
        });
      } else {
        items.push({ ...base, kind: 'event', key: false, pause: false, caption: `${who(e.actor)} updated ${name(it)}${p !== null ? ` to priority ${p}` : ''}.` });
      }
    } else if (e.kind === 'dep') {
      items.push({ ...base, kind: 'event', key: false, pause: false, caption: `${who(e.actor)} added a link: ${e.detail ?? it}.` });
    } else {
      items.push({ ...base, kind: 'event', key: false, pause: false, caption: `${who(e.actor)}: ${e.kind} ${name(it)}.` });
    }
  }

  if (round.length) {
    const last = round[round.length - 1];
    const span = last.at - round[0].at;
    const issues = round.map((r) => r.issue);
    const collisions = new Set(issues).size < issues.length;
    const subject = round.length === 1 ? agentName(round[0].actor) : round.length === 2 ? 'Both agents' : `All ${word(round.length)} agents`;
    const within = round.length === 1 ? '' : span < 1 ? ' within a second' : ` within ${Math.ceil(span)} seconds`;
    const item: StoryItem = {
      at: last.at, kind: 'first-claims', key: true, pause: true, focus: issues, actors: round.map((r) => r.actor),
      caption: `${subject} claimed work${within}, ${collisions ? 'and two took the same issue' : 'with no collisions'}: ${issues.map(name).join(', ')}.`,
    };
    // replaces the plain caption of the last claim in the round
    const k = items.findIndex((x) => x.at === last.at && x.kind === 'event' && x.focus[0] === last.issue);
    if (k >= 0) items[k] = item;
    else if (!items.some((x) => x.at === last.at && x.kind !== 'event')) items.push(item);
    items.sort((a, b) => a.at - b.at);
  }

  const agents = [...new Set(s.events.filter((e) => e.kind === 'claim' && isAgent(e.actor)).map((e) => e.actor))].sort();
  const work = s.issues.filter((i) => i.type !== 'epic' && (s.events.find((e) => e.kind === 'create' && e.issue === i.id)?.at ?? 0) < runStart);
  const epics = s.issues.filter((i) => i.type === 'epic').length;
  const intro = work.length
    ? `The backlog is seeded: ${plural(work.length, 'issue')} in ${plural(epics, 'epic')}. ${agents.length ? `${word(agents.length)[0].toUpperCase()}${word(agents.length).slice(1)} agents are about to ask wt for work.` : 'Waiting for agents to ask wt for work.'}`
    : 'Waiting for the backlog and the agents.';
  const pauses = items.filter((i) => i.pause).map((i) => i.at);
  const end = summarize(s)?.endAt; // the end card is a key moment too
  if (end !== undefined && !pauses.some((p) => Math.abs(p - end) < 1e-6)) pauses.push(end);
  return { items, pauses: pauses.sort((a, b) => a - b), intro, agents };
}

export interface RunSummary {
  closed: number;
  planned: number;
  found: number;
  agents: number;
  doubleClaims: number;
  wallS: number; // first claim to last close
  endAt: number; // time of the last close event
}

/** The end-of-run summary, or null while any work issue is open or in progress (epics don't count). From the Event nodes and links. */
export function summarize(s: Snapshot): RunSummary | null {
  const work = s.issues.filter((i) => i.type !== 'epic');
  if (!work.length || work.some((i) => i.status !== 'closed')) return null;
  const claims = s.events.filter((e) => e.kind === 'claim');
  const closes = s.events.filter((e) => e.kind === 'close');
  if (!claims.length || !closes.length) return null;
  const endAt = Math.max(...closes.map((e) => e.at));
  const start = Math.min(...claims.map((e) => e.at));
  const foundIds = new Set(s.links.filter((l) => l.type === 'DISCOVERED_FROM').map((l) => l.a));
  const found = work.filter((i) => foundIds.has(i.id)).length;
  const holder = new Map<string, string>();
  let doubleClaims = 0;
  for (const e of s.events) {
    if (e.kind === 'claim') {
      const h = holder.get(e.issue);
      if (h && h !== e.actor) doubleClaims++;
      holder.set(e.issue, e.actor);
    } else if (e.kind === 'close' || e.kind === 'release') holder.delete(e.issue);
  }
  const agents = new Set([...claims, ...closes].map((e) => e.actor).filter(isAgent)).size;
  return { closed: work.length, planned: work.length - found, found, agents, doubleClaims, wallS: endAt - start, endAt };
}

export function fmtDuration(sec: number): string {
  const n = Math.round(sec);
  return n >= 60 ? `${Math.floor(n / 60)} min ${n % 60} s` : `${n} s`;
}

/** The caption for time t: the latest key moment while it is held, otherwise the latest event. */
export function captionAt(story: Story, t: number, hold: number): StoryItem | null {
  let lastAny: StoryItem | null = null;
  let lastKey: StoryItem | null = null;
  for (const it of story.items) {
    if (it.at > t + 1e-6) break;
    lastAny = it;
    if (it.key) lastKey = it;
  }
  if (lastKey && t - lastKey.at <= hold) return lastKey;
  return lastAny;
}

// ---- what wt sends to Relate, simplified from wt.py (READY + ready(), close(), create())

export const CY_READY_CLAIM = `MATCH (i:Issue)
WHERE i.status = 'open'
  AND NOT EXISTS {
    MATCH (b:Issue)-[:BLOCKS]->(i)
    WHERE b.status <> 'closed' }
WITH i ORDER BY i.priority, i.created_at
LIMIT 1
SET i.status = 'in_progress',
    i.owner = $agent`;

export const CY_CLOSE = `MATCH (i:Issue {id: $id})
WHERE i.status <> 'closed'
SET i.status = 'closed', i.reason = $reason
CREATE (:Event {kind: 'close', actor: $agent})
       -[:ON]->(i)

// same transaction: what became ready (now_ready)
MATCH (:Issue {id: $id})-[:BLOCKS]->(n:Issue)
WHERE n.status = 'open'
  AND NOT EXISTS {
    MATCH (b:Issue)-[:BLOCKS]->(n)
    WHERE b.status <> 'closed' }
RETURN n.id, n.title`;

export const CY_CREATE = `MATCH (s:Seq {name: 'issue'}) SET s.n = s.n + 1
CREATE (i:Issue {id: 'wt-' + s.n, title: $title,
                 status: 'open', priority: $p})
CREATE (:Event {kind: 'create', actor: $agent})
       -[:ON]->(i)`;

export const CY_DISCOVERED = `${CY_CREATE}

// --discovered-from: link it to the issue
// the agent was working on
MATCH (o:Issue {id: $from})
MATCH (i:Issue {id: $new})
CREATE (i)-[:DISCOVERED_FROM]->(o)`;

export interface WtOp {
  op: 'ready-claim' | 'close' | 'create' | 'create-discovered';
  arg: string | null;
}

/** The wt calls in a shell command that change the graph and have a Cypher card (ready --claim, close, create). */
export function detectOps(cmd: string): WtOp[] {
  const ops: WtOp[] = [];
  const rx = /(?:^|[;&|(\n]\s*|\$\(\s*|\b(?:then|do)\s+)wt\s+([a-z]+)/g;
  const hits = [...cmd.matchAll(rx)];
  hits.forEach((m, k) => {
    const end = k + 1 < hits.length ? hits[k + 1].index! : cmd.length;
    const seg = cmd.slice(m.index!, end);
    const sub = m[1];
    if (sub === 'ready' && /--claim\b/.test(seg)) ops.push({ op: 'ready-claim', arg: null });
    else if (sub === 'close') ops.push({ op: 'close', arg: /close\s+([\w-]+)/.exec(seg)?.[1] ?? null });
    else if (sub === 'create') {
      const f = /--discovered-from[ =]([\w-]+)/.exec(seg);
      ops.push(f ? { op: 'create-discovered', arg: f[1] } : { op: 'create', arg: null });
    }
  });
  return ops;
}

export const OP_CARD: Record<WtOp['op'], { title: string; cypher: string; note: string }> = {
  'ready-claim': {
    title: 'wt ready --claim',
    cypher: CY_READY_CLAIM,
    note: 'One transaction: find the top ready issue and claim it, so two agents can never take the same issue.',
  },
  close: {
    title: 'wt close',
    cypher: CY_CLOSE,
    note: 'Closes the issue, writes an Event, and returns what became ready (the now_ready query), in one transaction.',
  },
  create: {
    title: 'wt create',
    cypher: CY_CREATE,
    note: 'One transaction: a new id, the issue and its Event.',
  },
  'create-discovered': {
    title: 'wt create --discovered-from',
    cypher: CY_DISCOVERED,
    note: 'One transaction: a new id, the issue, its Event, and a DISCOVERED_FROM link to the issue the agent was working on.',
  },
};
