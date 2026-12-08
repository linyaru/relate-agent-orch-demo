import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { engine } from './lib/engine';
import { Drawing, agentColor, AGENT_COLORS, OPEN_COLOR, DONE_COLOR, PATH_COLOR, IMPACT_COLOR, PERSON_COLOR } from './lib/draw';
import type { Highlight } from './lib/draw';
import { criticalPath, deriveFromEvents, impact, loadIntoEngine, readyList, stateAt } from './lib/graph';
import { fetchCost, fetchFeed, fetchReplay, fetchSnapshot, loadConfig, Server } from './lib/server';
import type { FeedItem, Issue, RunCost, PageConfig, Snapshot, WtEvent } from './lib/server';
import { natural } from './lib/layout';
import { buildStory, captionAt, detectOps, fmtDuration, keyOf, summarize, OP_CARD } from './lib/story';
import type { StoryItem, WtOp } from './lib/story';

type Mode = 'live' | 'replay';
interface Timing {
  fetch: number;
  load: number;
  questions: number;
  draw: number;
  total: number;
  issues: number;
}
declare global {
  interface Window {
    __bench?: { init_ms: number; issues: number; cycles: Timing[] };
    __ready?: boolean;
  }
}

const params = new URLSearchParams(location.search);
const BENCH = Number(params.get('bench') ?? 0);
const REFRESH_MS = 2000;
const SPEEDS = [0.25, 0.5, 1, 2, 4, 10, 30];
const HOLD_REPLAY_S = 3; // a key moment's caption stays this many seconds of replay time
const HOLD_LIVE_S = 8; // and this many seconds of wall time in live mode
const fmtMs = (ms: number | null | undefined) => (ms === null || ms === undefined ? '…' : ms < 1 ? 'under 1 ms' : `${ms.toFixed(0)} ms`);

const fmtTime = (t: number | null | undefined) =>
  t ? new Date(t * 1000).toLocaleTimeString('en-GB', { hour12: false }) : '';
const agentLabel = (a: string) => a.replace(/^agent(\d)$/, 'agent-$1');

function describe(e0: WtEvent, found: Map<string, string>, byId: Map<string, Issue>): string {
  const k = (id: string) => keyOf(id, byId.get(id)?.title);
  const e = { ...e0, issue: k(e0.issue) };
  const who = agentLabel(e.actor);
  switch (e.kind) {
    case 'claim':
      return `${who} claimed ${e.issue}`;
    case 'close':
      return `${who} closed ${e.issue}`;
    case 'create':
      return found.has(e0.issue) ? `${who} filed ${e.issue} (found during ${k(found.get(e0.issue)!)})` : `${who} filed ${e.issue}`;
    case 'update': {
      try {
        const d = JSON.parse(e.detail ?? '{}');
        if ('priority' in d) return `${who} set ${e.issue} priority ${d.priority}`;
      } catch {
        /* fall through */
      }
      return `${who} updated ${e.issue}`;
    }
    case 'release':
      return `${who} released ${e.issue}`;
    case 'dep':
      return `${who} linked ${e.detail ?? e.issue}`;
    default:
      return `${who} ${e.kind} ${e.issue}`;
  }
}

export function App() {
  const graphEl = useRef<HTMLDivElement>(null);
  const drawing = useRef<Drawing | null>(null);
  const server = useRef<Server | null>(null);
  const [cfg, setCfg] = useState<PageConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(params.get('mode') === 'replay' ? 'replay' : 'live');
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [timing, setTiming] = useState<Timing | null>(null);
  const [readyMs, setReadyMs] = useState<number | null>(null);
  const [lastRefresh, setLastRefresh] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());

  // questions
  // questions are asked on a slide now; ?path=1 / ?impact=<id> still highlight them
  const [pathOn] = useState(params.get('path') === '1');
  const [impactOf] = useState<string | null>(params.get('impact'));
  const [selected, setSelected] = useState<string | null>(params.get('select'));
  const [answer, setAnswer] = useState<{ path: string[]; impact: string[]; pathMs: number | null; impactMs: number | null }>({ path: [], impact: [], pathMs: null, impactMs: null });


  // feed
  const [feed, setFeed] = useState<Map<string, FeedItem>>(new Map());
  const [wtOnly, setWtOnly] = useState(params.get('wt') !== '0');
  const [openOut, setOpenOut] = useState<Set<string>>(new Set()); // feed rows whose output is expanded
  const [openCy, setOpenCy] = useState<string | null>(params.get('cy')); // feed row whose Cypher is shown ('first' = the first tagged row)
  const toggle = (set: Set<string>, k: string) => {
    const n = new Set(set);
    if (n.has(k)) n.delete(k);
    else n.add(k);
    return n;
  };
  const [feedRun, setFeedRun] = useState<string | null>(null);

  // replay
  const replayData = useRef<{ snapshot: Snapshot; feed: FeedItem[]; run: string | null } | null>(null);
  const [replayInfo, setReplayInfo] = useState<{ start: number; end: number; run: string | null; times: number[] } | null>(null);
  const [clock, setClock] = useState<number>(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(SPEEDS.includes(Number(params.get('speed'))) ? Number(params.get('speed')) : 0.5);
  const [autoPause, setAutoPause] = useState(params.get('autopause') !== '0');
  const [pausedAt, setPausedAt] = useState<number | null>(null); // the key moment the replay auto-paused at
  const autoPauseRef = useRef(autoPause);
  autoPauseRef.current = autoPause;
  const pausesRef = useRef<number[]>([]);

  // refs the refresh loop reads (avoids stale closures)
  const live = useRef({ pathOn, impactOf, selected, mode, clock, focus: [] as string[] });
  live.current = { ...live.current, pathOn, impactOf, selected, mode, clock };
  const busy = useRef(false);

  // ---- one refresh: fetch (server or replay clock) -> load into the browser engine -> questions -> draw
  const cycle = useCallback(async (refetch = true): Promise<Timing | null> => {
    if (busy.current || !drawing.current) return null;
    busy.current = true;
    try {
      const t0 = performance.now();
      let s: Snapshot | null = null;
      const L = live.current;
      if (L.mode === 'live') {
        if (!server.current) return null;
        s = refetch ? await fetchSnapshot(server.current) : snapRef.current;
      } else if (replayData.current) {
        s = stateAt(replayData.current.snapshot, L.clock);
      }
      if (!s) return null;
      const t1 = performance.now();
      if (refetch || L.mode === 'replay') await loadIntoEngine(s);
      const t2 = performance.now();
      const q0 = performance.now();
      const path = L.pathOn ? await criticalPath() : [];
      const q1 = performance.now();
      const imp = L.impactOf ? await impact(L.impactOf) : [];
      const q2 = performance.now();
      const r0 = performance.now();
      await readyList();
      setReadyMs(performance.now() - r0);
      const t3 = performance.now();
      const h: Highlight = { path, impactOf: L.impactOf, impact: imp, selected: L.selected, focus: L.focus };
      drawing.current.draw(s, h);
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      const t4 = performance.now();
      const tm = { fetch: t1 - t0, load: t2 - t1, questions: t3 - t2, draw: t4 - t3, total: t4 - t0, issues: s.issues.length };
      snapRef.current = s;
      setSnap(s);
      setAnswer({ path, impact: imp, pathMs: L.pathOn ? q1 - q0 : null, impactMs: L.impactOf ? q2 - q1 : null });
      setTiming(tm);
      setLastRefresh(Date.now());
      setError(null);
      return tm;
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
      return null;
    } finally {
      busy.current = false;
    }
  }, []);
  const snapRef = useRef<Snapshot | null>(null);

  // ---- start: config, engine, NVL
  useEffect(() => {
    let stop = false;
    drawing.current = new Drawing(graphEl.current!, (id) => setSelected(id));
    (async () => {
      try {
        const c = await loadConfig();
        setCfg(c);
        server.current = new Server(c);
        const e0 = performance.now();
        await engine.ready();
        void e0;
        const initMs = performance.now(); // ms from navigation start until the wasm engine is open
        if (BENCH > 0) {
          const cycles: Timing[] = [];
          for (let k = 0; k < BENCH && !stop; k++) {
            const t = await cycle(true);
            if (t) cycles.push(t);
          }
          window.__bench = { init_ms: initMs, issues: cycles[0]?.issues ?? 0, cycles };
        }
        window.__ready = true;
      } catch (e) {
        setError(String(e instanceof Error ? e.message : e));
      }
    })();
    return () => {
      stop = true;
      drawing.current?.destroy();
      drawing.current = null;
    };
  }, [cycle]);

  // ---- live refresh every 2 s (waits for the previous one to finish)
  useEffect(() => {
    if (mode !== 'live' || !cfg || BENCH) return;
    let alive = true;
    let timer: number;
    const tick = async () => {
      await cycle(true);
      if (alive) timer = window.setTimeout(tick, REFRESH_MS);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [mode, cfg, cycle]);

  // re-run questions immediately when the person asks (no refetch)
  useEffect(() => {
    if (!cfg) return;
    cycle(mode === 'replay');
  }, [pathOn, impactOf, selected, cfg, cycle, mode]);

  // clock for "refreshed N s ago"
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);

  // ---- command feed (live): poll the helper every second
  const feedSeq = useRef(0);
  useEffect(() => {
    if (mode !== 'live' || !cfg) return;
    let alive = true;
    let timer: number;
    const poll = async () => {
      try {
        const r = await fetchFeed(feedSeq.current);
        if (r.run !== feedRun) setFeedRun(r.run);
        if (r.seq < feedSeq.current) {
          feedSeq.current = 0; // helper restarted or the run changed
          setFeed(new Map());
        } else if (r.items.length) {
          feedSeq.current = r.seq;
          setFeed((m) => {
            const n = new Map(m);
            for (const it of r.items) n.set(it.key, it);
            return n;
          });
        } else feedSeq.current = r.seq;
      } catch {
        /* helper down: keep the old rows */
      }
      if (alive) timer = window.setTimeout(poll, 1000);
    };
    poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [mode, cfg, feedRun]);

  // ---- replay: load the finished run once
  useEffect(() => {
    if (mode !== 'replay' || !cfg) return;
    (async () => {
      try {
        if (!replayData.current) replayData.current = await fetchReplay();
        const s = replayData.current.snapshot;
        const d = deriveFromEvents(s.events);
        const times = s.events.filter((e) => d.runStart === null || e.at >= d.runStart).map((e) => e.at);
        const start = (d.runStart ?? s.events[0]?.at ?? 0) - 1;
        const end = Math.max(...times, start + 1) + 1;
        setReplayInfo({ start, end, run: replayData.current.run, times });
        setClock(Number(params.get('t')) ? start + Number(params.get('t')) : start);
        setFeed(new Map(replayData.current.feed.map((f) => [f.key, f])));
      } catch (e) {
        setError(String(e instanceof Error ? e.message : e));
      }
    })();
  }, [mode, cfg]);

  // replay clock
  useEffect(() => {
    if (mode !== 'replay' || !playing || !replayInfo) return;
    const t = window.setInterval(() => {
      setClock((c) => {
        const n = c + (0.25 * speed);
        if (autoPauseRef.current) {
          const m = pausesRef.current.find((p) => p > c + 1e-6 && p <= n);
          if (m !== undefined) {
            setPlaying(false);
            setPausedAt(m);
            return m;
          }
        }
        if (n >= replayInfo.end) {
          setPlaying(false);
          return replayInfo.end;
        }
        return n;
      });
    }, 250);
    return () => clearInterval(t);
  }, [mode, playing, speed, replayInfo]);

  // redraw the replay when the clock moves (at most every 250 ms)
  useEffect(() => {
    if (mode === 'replay' && replayInfo) cycle(false);
  }, [clock, mode, replayInfo, cycle]);

  const switchMode = (m: Mode) => {
    setPlaying(false);
    setFeed(new Map());
    feedSeq.current = 0;
    drawing.current?.resetLayout();
    setMode(m);
  };

  // ---- derived view state
  const view = useMemo(() => {
    if (!snap) return null;
    const work = snap.issues.filter((i) => i.type !== 'epic');
    const found = new Map(snap.links.filter((l) => l.type === 'DISCOVERED_FROM').map((l) => [l.a, l.b]));
    const d = deriveFromEvents(snap.events);
    const recent = snap.events
      .filter((e) => !(e.kind === 'create' && e.at < (d.runStart ?? Infinity)));
    const byId = new Map(snap.issues.map((i) => [i.id, i]));
    const bug = work.filter((i) => i.status !== 'closed').sort((a, b) => natural(a.id, b.id)).find((i) => i.type === 'bug' || /flaky/i.test(i.title));
    return {
      work,
      byId,
      found,
      recent,
      done: work.filter((i) => i.status === 'closed').length,
      inProgress: work.filter((i) => i.status === 'in_progress').length,
      foundCount: found.size,
      doubleClaims: d.doubleClaims,
      defaultSubject: bug?.id ?? work[0]?.id ?? null,
      agents: [...new Set(work.map((i) => i.owner).filter(Boolean) as string[])].sort(),
    };
  }, [snap]);

  // ---- narration: captions and key moments (replay: the whole recorded run; live: what has happened so far)
  const me = cfg?.actor ?? 'booth-staff';
  const story = useMemo(() => {
    const s = mode === 'replay' ? (replayInfo ? replayData.current?.snapshot ?? null : null) : snap;
    return s ? buildStory(s, me) : null;
  }, [mode, replayInfo, snap, me]);
  pausesRef.current = story?.pauses ?? [];
  const nowS = now / 1000;
  const caption: StoryItem | null = story
    ? mode === 'replay'
      ? captionAt(story, clock, HOLD_REPLAY_S)
      : (() => {
          const key = [...story.items].reverse().find((i) => i.key);
          return key && nowS - key.at <= HOLD_LIVE_S ? key : story.items[story.items.length - 1] ?? null;
        })()
    : null;
  const atPause = mode === 'replay' && !playing && pausedAt !== null && Math.abs(clock - pausedAt) < 1e-6;
  const spotlight = !!caption?.key && (mode === 'live' || atPause || clock - caption.at <= HOLD_REPLAY_S);
  const focus = spotlight && caption ? caption.focus : [];
  live.current.focus = focus;
  const focusKey = focus.join(',');
  useEffect(() => {
    if (mode === 'live' && cfg) cycle(false);
  }, [focusKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const agentCount = story?.agents.length ?? 0;

  // ---- end card: when no open or in-progress work remains (replay: when the clock reaches the last close)
  const summary = useMemo(() => {
    const s = mode === 'replay' ? (replayInfo ? replayData.current?.snapshot ?? null : null) : snap;
    return s ? summarize(s) : null;
  }, [mode, replayInfo, snap]);
  const finished = !!summary && (mode === 'live' || clock >= summary.endAt - 1e-6);
  const [cost, setCost] = useState<RunCost | null>(null);
  const [cardClosed, setCardClosed] = useState(false);
  useEffect(() => {
    if (!finished) {
      setCardClosed(false);
      return;
    }
    let stop = false;
    let timer = 0;
    const load = async () => {
      const c = await fetchCost(mode);
      if (stop) return;
      if (c) setCost(c);
      if (!c || c.source !== 'run.json') timer = window.setTimeout(load, 3000); // live: run.json lands when the run script ends
    };
    setCost(null);
    load();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [finished, mode]);


  const feedRows = useMemo(() => {
    let rows = [...feed.values()];
    if (mode === 'replay') rows = rows.filter((r) => (r.ts ?? 0) <= clock);
    if (wtOnly) rows = rows.filter((r) => r.wt);
    rows.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0) || b.seq - a.seq);
    return rows.slice(0, 40);
  }, [feed, wtOnly, mode, clock]);
  // the right pane: agents' commands and the Relate events they caused, newest first
  type TimelineItem = { kind: 'cmd'; key: string; at: number; r: FeedItem } | { kind: 'event'; key: string; at: number; e: WtEvent };
  const timeline = useMemo(() => {
    const items: TimelineItem[] = feedRows.map((r) => ({ kind: 'cmd', key: r.key, at: r.ts ?? 0, r }));
    (view?.recent ?? []).forEach((e, k) => items.push({ kind: 'event', key: `ev-${k}-${e.at}`, at: e.at, e }));
    // newest first; at the same moment the event (the result) sits above the command that caused it
    items.sort((a, b) => b.at - a.at || (a.kind === b.kind ? 0 : a.kind === 'event' ? -1 : 1));
    return items.slice(0, 60);
  }, [feedRows, view]);
  const opsOf = (r: FeedItem): WtOp[] => (r.tool === 'Bash' ? r.ops ?? detectOps(r.command) : []);
  // during a key moment: the feed rows that caused it (each involved agent's latest graph-changing wt call)
  const focusRows = useMemo(() => {
    const keys = new Set<string>();
    if (!spotlight || !caption) return keys;
    for (const a of caption.actors) {
      const rows = [...feed.values()]
        .filter((r) => r.agent === a && (r.ts ?? 0) <= caption.at + 0.5 && opsOf(r).length > 0)
        .sort((x, y) => (y.ts ?? 0) - (x.ts ?? 0));
      if (rows[0]) keys.add(rows[0].key);
    }
    return keys;
  }, [spotlight, caption, feed]); // eslint-disable-line react-hooks/exhaustive-deps
  const firstTagged = feedRows.find((r) => opsOf(r).length > 0)?.key ?? null;
  const cyRow = openCy === 'first' ? firstTagged : openCy;

  const ago = lastRefresh ? Math.max(0, Math.round((now - lastRefresh) / 1000)) : null;
  const pathLabel = answer.path.join(' → ');

  const graphSize = view ? `${view.work.length} issues` : '';

  return (
    <div className={`page ${spotlight ? 'spot' : ''}`}>
      <header>
        <h1>Linkshelf v0.1 · shared work graph</h1>
        {mode === 'live' ? (
          <span className={`live ${error ? 'bad' : ''}`}>● live · {ago === null ? 'connecting…' : `refreshed ${ago} s ago`}</span>
        ) : (
          <span className="live replay">⟲ replay{replayInfo?.run ? ` · ${replayInfo.run}` : ''}</span>
        )}
        {!params.has('booth') && (
          <div className="modes">
            <button className={mode === 'live' ? 'on' : ''} onClick={() => switchMode('live')}>Live</button>
            <button className={mode === 'replay' ? 'on' : ''} onClick={() => switchMode('replay')}>Replay a finished run</button>
          </div>
        )}
        <div className="legend">
          {Object.entries(AGENT_COLORS).map(([a, c]) => (
            <span key={a}><i className="sw" style={{ background: c }} />{agentLabel(a)}</span>
          ))}
          <span><i className="sw" style={{ background: PERSON_COLOR }} />person</span>
          <span><i className="sw" style={{ background: OPEN_COLOR }} />open</span>
          <span><i className="sw" style={{ background: DONE_COLOR, border: '1px solid #667' }} />done</span>
          <span><i className="ln" style={{ background: PATH_COLOR }} />critical path</span>
          <span><i className="ln" style={{ background: IMPACT_COLOR }} />held up</span>
          <span>● bug ✚ found by an agent</span>
        </div>
      </header>

      <div className="strip">
        <div className="box agents">{agentCount ? `${agentCount} agents` : 'Agents'} (Claude Code, in Docker)</div>
        <div className="arrow">run <code>wt</code> (work tracker) commands; wt runs Cypher →</div>
        <div className="box relate"><code>relate serve</code>: one shared graph on this laptop</div>
        <div className="arrow">{mode === 'live' ? 'HTTP Query API, every 2 s →' : 'recorded run, rebuilt from its Events →'}</div>
        <div className="box relate">this page: Relate again, inside the browser (WebAssembly)</div>
      </div>

      {mode === 'replay' && replayInfo && (
        <div className="replaybar">
          <button onClick={() => setPlaying((p) => !p)}>{playing ? '❚❚ Pause' : '▶ Play'}</button>
          <button onClick={() => {
            const next = replayInfo.times.find((t) => t > clock + 1e-6);
            if (next) {
              setClock(next);
              if (story?.pauses.includes(next)) setPausedAt(next);
            }
          }}>Next event ⏭</button>
          <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="speed">
            {SPEEDS.map((s) => <option key={s} value={s}>{s}×</option>)}
          </select>
          <label className="ap"><input type="checkbox" checked={autoPause} onChange={(e) => setAutoPause(e.target.checked)} /> pause at key moments</label>
          <input type="range" min={replayInfo.start} max={replayInfo.end} step={0.1} value={clock}
            onChange={(e) => { setPlaying(false); setClock(Number(e.target.value)); }} />
          <span className="clock">+{Math.max(0, clock - replayInfo.start).toFixed(0)} s of {(replayInfo.end - replayInfo.start).toFixed(0)} s · {fmtTime(clock)}</span>
        </div>
      )}

      <div className={`caption ${spotlight ? 'key' : ''}`}>
        <span className="ctext">{caption?.caption ?? story?.intro ?? (mode === 'live' ? 'Waiting for the agents’ graph…' : 'Loading the recorded run…')}</span>
        {atPause && <span className="paused">paused at a key moment · Play or Next event continues</span>}
      </div>

      {finished && summary && !cardClosed && (
        <div className="endcard-wrap">
          <div className="endcard">
            <button className="x" onClick={() => setCardClosed(true)} aria-label="Close">×</button>
            <div className="tick">✓ Run finished</div>
            <h2>
              Linkshelf built: {summary.closed} issues closed ({summary.planned} planned + {summary.found} found by agents) by {summary.agents} agents in {fmtDuration(summary.wallS)}
              {cost?.cost_usd != null ? `, $${cost.cost_usd.toFixed(2)}` : ''}, {summary.doubleClaims === 0 ? '0 double claims' : `${summary.doubleClaims} double ${summary.doubleClaims === 1 ? 'claim' : 'claims'}`}
            </h2>
            <div className="fine">
              Time is from the first claim to the last close.
              {cost?.cost_usd != null && ` Cost is ${cost.source === 'run.json' ? "from the run's run.json" : "the sum of the agents' reported costs"}.`}
            </div>
            <a className="open" href="http://127.0.0.1:8000" target="_blank" rel="noreferrer">Open Linkshelf, the app the agents built →</a>
          </div>
        </div>
      )}

      <main>
        <section className="graph">
          <div ref={graphEl} className="nvl" />
          <div className="graphlabel">
            <b>Relate, running in this tab</b> (WebAssembly)
            <span>{mode === 'live'
              ? `holds a live copy of the agents' graph, reloaded from relate serve every 2 s${graphSize ? ` · ${graphSize}` : ''}`
              : `holds the agents' graph as it was at +${replayInfo ? Math.max(0, clock - replayInfo.start).toFixed(0) : 0} s of the recorded run${graphSize ? ` · ${graphSize}` : ''}`}</span>
          </div>
          {(pathOn || impactOf) && (
            <div className="answer">
              {pathOn && <div className="pathline">━ critical path ({answer.path.length}): {pathLabel || 'no open chain'} <span className="ms">· answered by Relate in this tab in {fmtMs(answer.pathMs)}</span></div>}
              {impactOf && <div className="impactline">▢ {impactOf} holds up {answer.impact.length}: {answer.impact.join(', ') || 'nothing open'} <span className="ms">· answered by Relate in this tab in {fmtMs(answer.impactMs)}</span></div>}
            </div>
          )}
          <button className="fit" onClick={() => drawing.current?.fit()}>Fit</button>
          {error && <div className="error">{error}</div>}
        </section>

        <aside className="feed">
          <div className="feedhead">
            <h3>Agents' commands and Relate events</h3>
            <label><input type="checkbox" checked={wtOnly} onChange={(e) => setWtOnly(e.target.checked)} /> wt (work tracker) commands only</label>
          </div>
          <div className="feedsrc">{mode === 'live' ? (feedRun ? `run ${feedRun}` : 'waiting for a run…') : `replay ${replayInfo?.run ?? ''}`} · click output to expand, click <span className="cytag">Cypher</span> to see what wt sends</div>
          <div className="rows">
            {timeline.map((item) => {
              if (item.kind === 'event') {
                const e = item.e;
                return (
                  <div key={item.key} className="evrow">
                    <span className="t">{fmtTime(e.at)}</span> <span className="evtag">Relate</span>{' '}
                    <span style={{ color: e.actor === me ? undefined : agentColor(e.actor) }}>●</span> {describe(e, view!.found, view!.byId)}
                  </div>
                );
              }
              const r = item.r;
              const ops = opsOf(r);
              const showOut = r.output && (mode === 'live' || (r.done_ts ?? 0) <= clock);
              const expanded = openOut.has(r.key);
              return (
                <div key={r.key} className={`row ${focusRows.has(r.key) ? 'focus' : spotlight && focusRows.size ? 'dimrow' : ''}`} style={{ borderLeftColor: agentColor(r.agent) }}>
                  <div className="meta">
                    <span className="t">{fmtTime(r.ts)}</span> <b style={{ color: agentColor(r.agent) }}>{agentLabel(r.agent)}</b>{r.tool !== 'Bash' ? <span className="tool"> · {r.tool}</span> : null}
                    {ops.length > 0 && (
                      <button className={`cytag ${cyRow === r.key ? 'on' : ''}`} onClick={() => setOpenCy(cyRow === r.key ? null : r.key)}>Cypher {cyRow === r.key ? '▾' : '▸'}</button>
                    )}
                  </div>
                  <div className="cmd">{r.tool === 'Bash' ? '$ ' : ''}{r.command}</div>
                  {r.calls && r.calls.length > 0 && <div className="wtcalls">… then {r.calls.map((c, k) => <code key={k}>{c}</code>)}</div>}
                  {showOut && (
                    <div className={`out ${r.error ? 'err' : ''} ${expanded ? '' : 'clamp'}`} onClick={() => setOpenOut((o) => toggle(o, r.key))}>
                      {expanded ? '▾ ' : '▸ '}{r.output}
                    </div>
                  )}
                  {cyRow === r.key && ops.map((o, k) => (
                    <div key={k} className="cyop">
                      <div className="cyhead">{OP_CARD[o.op].title}{o.arg ? ` ${o.arg}` : ''} <span>· simplified from wt.py</span></div>
                      <div className="cy">{OP_CARD[o.op].cypher}</div>
                      <div className="note">{OP_CARD[o.op].note}</div>
                    </div>
                  ))}
                </div>
              );
            })}
            {timeline.length === 0 && <div className="note big">No commands yet.</div>}
          </div>
        </aside>
      </main>

      <footer>
        <span><b>{view?.done ?? 0}</b> / {view?.work.length ?? 0} done</span>
        <span><b>{view?.inProgress ?? 0}</b> in progress</span>
        <span><b>{view?.foundCount ?? 0}</b> found by agents</span>
        <span><b>{view?.doubleClaims ?? 0}</b> double claims</span>
        <span>ready-list query <b>{readyMs === null ? '…' : `${readyMs.toFixed(0)} ms`}</b> in the browser</span>
        {timing && (
          <span className="timing">
            refresh: fetch {timing.fetch.toFixed(0)} ms · engine load {timing.load.toFixed(0)} ms · questions {timing.questions.toFixed(0)} ms · draw {timing.draw.toFixed(0)} ms
          </span>
        )}
      </footer>
    </div>
  );
}
