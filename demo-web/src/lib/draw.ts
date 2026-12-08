// NVL drawing: builds nodes and relationships from the snapshot, and applies only what changed.
import { NVL } from '@neo4j-nvl/base';
import type { Node, Relationship } from '@neo4j-nvl/base';
import { ClickInteraction, PanInteraction, ZoomInteraction } from '@neo4j-nvl/interaction-handlers';
import type { Issue, Snapshot } from './server';
import { Layout } from './layout';
// NVL's canvas renderer scales node sizes by devicePixelRatio but not our fixed positions: scale positions to match,
// so a Retina screen (ratio 2) keeps the same spacing as a ratio-1 screen.
const PR = window.devicePixelRatio || 1;

export const AGENT_COLORS: Record<string, string> = {
  agent1: '#4f9cf9',
  agent2: '#f2a93b',
  agent3: '#3ecf8e',
  agent4: '#e15b8c',
};
export const PERSON_COLOR = '#b48cff';
export const OPEN_COLOR = '#56627f';
export const DONE_COLOR = '#2a3242';
export const EPIC_COLOR = '#1d2740';
export const PATH_COLOR = '#ffd84d';
export const IMPACT_COLOR = '#ff5d8f';

export function agentColor(actor: string | null | undefined): string {
  if (!actor) return OPEN_COLOR;
  const k = actor.toLowerCase().replace(/[^a-z0-9]/g, '');
  return AGENT_COLORS[k] ?? PERSON_COLOR;
}

export interface Highlight {
  path: string[]; // critical path, in order
  impactOf: string | null;
  impact: string[];
  selected: string | null;
  focus?: string[]; // key moment: these nodes pulse
}

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function shortTitle(t: string, n = 20): string {
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function nodeColor(i: Issue): string {
  if (i.status === 'closed') return DONE_COLOR;
  if (i.status === 'in_progress') return agentColor(i.owner);
  return OPEN_COLOR;
}

export class Drawing {
  nvl: NVL;
  layout = new Layout();
  private last = new Map<string, string>(); // element id -> JSON of what we last sent
  private labels = new Map<string, HTMLDivElement>();

  /** An HTML label drawn by NVL on top of the node (readable at stream size, unlike canvas captions). */
  private label(id: string, head: string, sub: string, cls: string): HTMLDivElement {
    let el = this.labels.get(id);
    if (!el) {
      el = document.createElement('div');
      this.labels.set(id, el);
    }
    const html = `<div class="nl ${cls}"><b>${esc(head)}</b><span>${esc(sub)}</span></div>`;
    if (el.innerHTML !== html) el.innerHTML = html;
    return el;
  }
  private fitted = false;
  private pulseIds: string[] = [];
  private pulseOn = false;
  private pulseTimer: number | null = null;

  /** Key moment: the focused nodes grow and shrink (and keep a white ring) until the focus changes. */
  private setPulse(ids: string[]) {
    if (ids.join(',') === this.pulseIds.join(',')) return;
    this.pulseIds = ids;
    if (this.pulseTimer !== null) clearInterval(this.pulseTimer);
    this.pulseTimer = null;
    if (!ids.length) return;
    this.pulseTimer = window.setInterval(() => {
      this.pulseOn = !this.pulseOn;
      const live = new Set(this.nvl.getNodes().map((n) => n.id));
      const nodes = this.pulseIds.filter((id) => live.has(id)).map((id) => ({ id, size: this.pulseOn ? 72 : 56 }));
      if (nodes.length) this.nvl.updateElementsInGraph(nodes, []);
    }, 600);
  }

  constructor(container: HTMLElement, onClick: (id: string | null) => void) {
    this.nvl = new NVL(container, [], [], {
      layout: 'free',
      renderer: 'canvas',
      initialZoom: 0.5,
      minZoom: 0.02,
      maxZoom: 3,
      disableTelemetry: true,
      disableWebWorkers: false,
      styling: { selectedBorderColor: '#ffffff', defaultRelationshipColor: '#55617d', disabledItemColor: '#1a2030', disabledItemFontColor: '#3b4459' },
    });
    const click = new ClickInteraction(this.nvl, { selectOnClick: false });
    click.updateCallback('onNodeClick', (...args: unknown[]) => { const n = args[0] as Node; onClick(n.id.startsWith('epic:') ? null : n.id); });
    click.updateCallback('onCanvasClick', () => onClick(null));
    new PanInteraction(this.nvl);
    new ZoomInteraction(this.nvl);
  }

  /** Returns the time spent (ms) building and applying the update. */
  draw(s: Snapshot, h: Highlight): number {
    const t0 = performance.now();
    const before = this.layout.pos.size;
    this.layout.update(s.issues, s.links);
    const grew = this.fitted && this.layout.pos.size > before;
    const pathSet = new Set(h.path);
    const pathEdges = new Set(h.path.slice(1).map((b, k) => `${h.path[k]}>${b}`));
    const impactSet = new Set(h.impact);
    const asking = h.path.length > 0 || h.impactOf !== null;
    const focusSet = new Set(h.focus ?? []);
    const inAnswer = (id: string) => pathSet.has(id) || impactSet.has(id) || id === h.impactOf;

    const nodes: Node[] = [];
    const epics = s.issues.filter((i) => i.type === 'epic');
    const work = s.issues.filter((i) => i.type !== 'epic');
    const byEpic = new Map<string, Issue[]>();
    const byId = new Map(s.issues.map((i) => [i.id, i]));
    const found = new Map(s.links.filter((l) => l.type === 'DISCOVERED_FROM').map((l) => [l.a, l.b]));
    for (const i of work) {
      const e = Layout.epicOf(i, byId, found);
      (byEpic.get(e) ?? byEpic.set(e, []).get(e)!).push(i);
    }
    const epicIds = [...epics.map((e) => e.id), ...(byEpic.has('(none)') ? ['(none)'] : [])];
    for (const e of epicIds) {
      const p = this.layout.pos.get(`epic:${e}`);
      if (!p) continue;
      const list = byEpic.get(e) ?? [];
      const done = list.filter((i) => i.status === 'closed').length;
      const title = e === '(none)' ? 'Other' : byId.get(e)?.title ?? e;
      nodes.push({
        id: `epic:${e}`,
        x: p.x * PR,
        y: p.y * PR,
        size: 66,
        color: EPIC_COLOR,
        html: this.label(`epic:${e}`, title.toUpperCase(), `${done}/${list.length} done`, asking ? 'epic dim' : 'epic'),
        disabled: asking,
      });
    }
    for (const i of work) {
      const p = this.layout.pos.get(i.id)!;
      const isFound = found.has(i.id);
      nodes.push({
        id: i.id,
        x: p.x * PR,
        y: p.y * PR,
        size: i.id === h.impactOf || focusSet.has(i.id) ? 58 : 50,
        color: nodeColor(i),
        selected: i.id === h.selected || i.id === h.impactOf || focusSet.has(i.id),
        disabled: asking && !inAnswer(i.id),
        html: this.label(i.id, `${i.id}${i.type === 'bug' ? ' ●' : ''}${isFound ? ' ✚' : ''}${i.priority <= 1 ? ` · P${i.priority}` : ''}`, shortTitle(i.title, 22),
          [i.status === 'closed' ? 'done' : asking && !inAnswer(i.id) ? 'dim' : '', focusSet.has(i.id) ? 'focus' : ''].join(' ').trim()),
      });
    }
    const rels: Relationship[] = [];
    for (const l of s.links) {
      if (!byId.has(l.a) || !byId.has(l.b)) continue;
      const key = `${l.a}>${l.b}`;
      const onPath = l.type === 'BLOCKS' && pathEdges.has(key);
      const onImpact = l.type === 'BLOCKS' && h.impactOf !== null && (l.a === h.impactOf || impactSet.has(l.a)) && impactSet.has(l.b);
      rels.push({
        id: `${l.type}:${key}`,
        from: l.a,
        to: l.b,
        color: onPath ? PATH_COLOR : onImpact ? IMPACT_COLOR : l.type === 'BLOCKS' ? '#6b7899' : '#4a5470',
        width: onPath || onImpact ? 6 : l.type === 'BLOCKS' ? 2 : 1,
        disabled: asking && !onPath && !onImpact,
        captions: l.type === 'DISCOVERED_FROM' ? [{ value: 'found during' }] : undefined,
      });
    }
    this.apply(nodes, rels);
    this.setPulse([...focusSet].filter((id) => byId.has(id)));
    if (grew) setTimeout(() => this.fit(), 150); // a filed issue went to the bottom of its column: keep it in view
    if (!this.fitted && nodes.length) {
      this.fitted = true;
      requestAnimationFrame(() => this.fit());
    }
    return performance.now() - t0;
  }

  /** Forget positions (switching between live and replay). */
  resetLayout() {
    this.layout = new Layout();
    this.fitted = false;
  }

  fit() {
    this.nvl.fit(this.nvl.getNodes().map((n) => n.id), { animated: false });
    // leave room for the answer bar at the bottom of the graph
    setTimeout(() => this.nvl.setZoom(this.nvl.getScale() * 0.88), 60);
  }

  private apply(nodes: Node[], rels: Relationship[]) {
    const seen = new Set<string>();
    const changedNodes: Node[] = [];
    const changedRels: Relationship[] = [];
    for (const n of nodes) {
      const k = `n:${n.id}`;
      seen.add(k);
      const j = JSON.stringify({ ...n, html: n.html?.innerHTML });
      if (this.last.get(k) !== j) {
        changedNodes.push(n);
        this.last.set(k, j);
      }
    }
    for (const r of rels) {
      const k = `r:${r.id}`;
      seen.add(k);
      const j = JSON.stringify(r);
      if (this.last.get(k) !== j) {
        changedRels.push(r);
        this.last.set(k, j);
      }
    }
    const goneNodes: string[] = [];
    const goneRels: string[] = [];
    for (const k of [...this.last.keys()]) {
      if (seen.has(k)) continue;
      this.last.delete(k);
      (k.startsWith('n:') ? goneNodes : goneRels).push(k.slice(2));
    }
    if (goneRels.length) this.nvl.removeRelationshipsWithIds(goneRels);
    if (goneNodes.length) this.nvl.removeNodesWithIds(goneNodes);
    if (changedNodes.length || changedRels.length) this.nvl.addAndUpdateElementsInGraph(changedNodes, changedRels);
  }

  destroy() {
    this.setPulse([]);
    this.nvl.destroy();
  }
}
