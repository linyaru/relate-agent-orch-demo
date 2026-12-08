// Fixed positions: one column per epic, rows by blocking depth. A node keeps its position for the whole session,
// so the 2-second refresh never makes the picture jump; issues filed later go to the bottom of their epic column.
import type { Issue, Link } from './server';

export const DX = 150;
export const DY = 125;
const EPIC_GAP = 140;

export interface Pos {
  x: number;
  y: number;
}

interface Column {
  epic: string;
  x0: number;
  cols: number;
  nextRow: number; // first free row for issues filed later
  used: Set<string>;
}

export class Layout {
  pos = new Map<string, Pos>();
  private columns = new Map<string, Column>();
  private width = 0;

  /** The epic an issue is drawn in: its parent, else the epic of the issue it was found during. */
  static epicOf(i: Issue, byId: Map<string, Issue>, found: Map<string, string>): string {
    if (i.type === 'epic') return i.id;
    if (i.epic) return i.epic;
    let cur = found.get(i.id);
    for (let k = 0; cur && k < 10; k++) {
      const p = byId.get(cur);
      if (p?.epic) return p.epic;
      cur = found.get(cur);
    }
    return '(none)';
  }

  update(issues: Issue[], links: Link[]): void {
    const byId = new Map(issues.map((i) => [i.id, i]));
    const found = new Map(links.filter((l) => l.type === 'DISCOVERED_FROM').map((l) => [l.a, l.b]));
    const fresh = issues.filter((i) => !this.pos.has(i.id));
    if (!fresh.length) return;
    const depth = depths(issues, links);
    const groups = new Map<string, Issue[]>();
    for (const i of fresh) {
      if (i.type === 'epic') continue;
      const e = Layout.epicOf(i, byId, found);
      if (!groups.has(e)) groups.set(e, []);
      groups.get(e)!.push(i);
    }
    // new epic columns (first load, or an epic created later)
    const epicOrder = [...issues.filter((i) => i.type === 'epic').map((i) => i.id), ...groups.keys()];
    for (const e of epicOrder) {
      if (this.columns.has(e)) continue;
      const n = groups.get(e)?.length ?? 0;
      if (n === 0 && e === '(none)') continue;
      const cols = Math.max(2, Math.min(14, Math.ceil(Math.sqrt(n / 1.6))));
      const col: Column = { epic: e, x0: this.width, cols, nextRow: 0, used: new Set() };
      this.width += cols * DX + EPIC_GAP;
      this.columns.set(e, col);
      this.pos.set(`epic:${e}`, { x: col.x0 + ((cols - 1) * DX) / 2, y: -DY * 1.1 });
      const first = (groups.get(e) ?? []).sort((a, b) => (depth.get(a.id) ?? 0) - (depth.get(b.id) ?? 0) || natural(a.id, b.id));
      // rows by depth: each depth band fills rows of `cols` slots, centred
      let row = 0;
      let k = 0;
      while (k < first.length) {
        const d = depth.get(first[k].id) ?? 0;
        const band = [];
        while (k < first.length && (depth.get(first[k].id) ?? 0) === d) band.push(first[k++]);
        for (let s = 0; s < band.length; s += cols) {
          const chunk = band.slice(s, s + cols);
          const off = ((cols - chunk.length) * DX) / 2;
          chunk.forEach((iss, c) => this.pos.set(iss.id, { x: col.x0 + off + c * DX, y: row * DY }));
          row++;
        }
      }
      col.nextRow = row + 0.35;
      groups.delete(e);
    }
    // anything left was filed after its epic's column was laid out: bottom of the column, left to right
    for (const [e, list] of groups) {
      const col = this.columns.get(e)!;
      for (const iss of list.sort((a, b) => natural(a.id, b.id))) {
        let slot = 0;
        while (col.used.has(`${col.nextRow}:${slot}`)) {
          slot++;
          if (slot >= col.cols) {
            slot = 0;
            col.nextRow += 1;
          }
        }
        col.used.add(`${col.nextRow}:${slot}`);
        this.pos.set(iss.id, { x: col.x0 + slot * DX, y: col.nextRow * DY });
      }
    }
  }
}

/** Longest chain of blocks links ending at each issue (closed ones included, so depth never changes). */
function depths(issues: Issue[], links: Link[]): Map<string, number> {
  const pred = new Map<string, string[]>();
  for (const l of links) if (l.type === 'BLOCKS') (pred.get(l.b) ?? pred.set(l.b, []).get(l.b)!).push(l.a);
  const memo = new Map<string, number>();
  const visit = (id: string, guard: number): number => {
    if (memo.has(id)) return memo.get(id)!;
    if (guard > 500) return 0;
    const p = pred.get(id) ?? [];
    const d = p.length ? 1 + Math.max(...p.map((x) => visit(x, guard + 1))) : 0;
    memo.set(id, d);
    return d;
  };
  for (const i of issues) visit(i.id, 0);
  return memo;
}

export function natural(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true });
}
