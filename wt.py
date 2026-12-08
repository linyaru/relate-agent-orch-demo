#!/usr/bin/env python3
"""wt: a dependency-aware work tracker for coding agents on one shared Relate graph (ECO-16 prototype).

Every agent and person talks to one `relate serve --bolt` process. Writes are transactions; on a write-write
conflict Relate aborts the later committer and the driver's managed transaction retries, so a claim is atomic.

Environment: WT_URI (default bolt://localhost:7687), WT_USER (neo4j), WT_PASS, WT_ACTOR (who is acting),
WT_PREFIX (id prefix, default wt), WT_LEASE (lease seconds, default 900). Output is JSON.
"""
import argparse, json, os, sys, time
from neo4j import GraphDatabase, READ_ACCESS

URI = os.environ.get("WT_URI", "bolt://localhost:7687")
AUTH = (os.environ.get("WT_USER", "neo4j"), os.environ.get("WT_PASS", ""))
ACTOR = os.environ.get("WT_ACTOR") or os.environ.get("USER") or "unknown"
PREFIX = os.environ.get("WT_PREFIX", "wt")
LEASE = float(os.environ.get("WT_LEASE", 900))
TYPES = ["task", "bug", "feature", "epic", "chore"]

FIELDS = "i.id AS id, i.title AS title, i.type AS type, i.status AS status, i.priority AS priority, i.owner AS owner"
# open, or in progress with an expired lease; never an epic; nothing open blocks it
READY = """MATCH (i:Issue) WHERE i.type <> 'epic'
  AND (i.status = 'open' OR (i.status = 'in_progress' AND i.lease_until < $now))
  AND NOT EXISTS { MATCH (b:Issue)-[:BLOCKS]->(i) WHERE b.status <> 'closed' }"""
EVENT = "CREATE (:Event {actor: $actor, kind: $kind, at: $now, detail: $detail})-[:ON]->(i)"


def out(x):
    print(json.dumps(x, indent=1, default=str))


def fail(msg, **k):
    print(json.dumps({"error": msg, **k}), file=sys.stderr)
    sys.exit(1)


def rows(tx, q, **p):
    return [r.data() for r in tx.run(q, now=time.time(), actor=ACTOR, **p)]


class WT:
    def __init__(self):
        self.d = GraphDatabase.driver(URI, auth=AUTH)

    def write(self, fn):
        with self.d.session() as s:
            return s.execute_write(fn)

    def read(self, fn):
        with self.d.session(default_access_mode=READ_ACCESS) as s:
            return s.execute_read(fn)

    # ---- setup
    def init(self, a):
        with self.d.session() as s:
            for q in ["CREATE CONSTRAINT issue_id IF NOT EXISTS FOR (i:Issue) REQUIRE i.id IS UNIQUE",
                      "CREATE INDEX issue_status IF NOT EXISTS FOR (i:Issue) ON (i.status)",
                      "CREATE INDEX issue_owner IF NOT EXISTS FOR (i:Issue) ON (i.owner)",
                      "MERGE (s:Seq {name: 'issue'}) ON CREATE SET s.n = 0"]:
                s.run(q).consume()
        out({"ok": True, "uri": URI})

    # ---- create and link
    def create(self, a):
        if a.type not in TYPES: fail(f"type must be one of {TYPES}")
        blocked = [x for x in (a.blocked_by or "").split(",") if x]
        def tx(t):
            n = t.run("MATCH (s:Seq {name: 'issue'}) SET s.n = s.n + 1 RETURN s.n AS n").single()
            if n is None: fail("store not initialised: run `wt init`")
            iid = f"{PREFIX}-{n['n']}"
            t.run("""CREATE (i:Issue {id: $id, title: $title, type: $type, status: 'open', priority: $p,
                     description: $desc, created_at: $now, created_by: $actor}) WITH i """ + EVENT,
                  id=iid, title=a.title, type=a.type, p=a.priority, desc=a.description or "", now=time.time(),
                  actor=ACTOR, kind="create", detail=a.title).consume()
            # keyed lookups get their own MATCH: inside a relationship pattern a row-derived key loses its index
            for b in blocked:
                if not rows(t, "MATCH (b:Issue {id: $b}) MATCH (i:Issue {id: $i}) CREATE (b)-[:BLOCKS]->(i) RETURN 1 AS ok", b=b, i=iid):
                    fail(f"no such issue {b}")
            for rel, other in (("CHILD_OF", a.parent), ("DISCOVERED_FROM", a.discovered_from)):
                if other and not rows(t, f"MATCH (o:Issue {{id: $o}}) MATCH (i:Issue {{id: $i}}) CREATE (i)-[:{rel}]->(o) RETURN 1 AS ok", o=other, i=iid):
                    fail(f"no such issue {other}")
            return iid
        out({"id": self.write(tx)})

    def dep(self, a):
        def tx(t):
            ab = rows(t, "MATCH (x:Issue {id: $a}) MATCH (y:Issue {id: $b}) RETURN x.id AS a, y.id AS b", a=a.a, b=a.b)
            if not ab: fail("no such issue", a=a.a, b=a.b)
            if a.op == "rm":
                rows(t, "MATCH (x:Issue {id: $a}) MATCH (y:Issue {id: $b}) MATCH (x)-[r:BLOCKS]->(y) DELETE r", a=a.a, b=a.b)
                return {"removed": f"{a.a} blocks {a.b}"}
            if a.a == a.b or rows(t, """MATCH (y:Issue {id: $b}) MATCH (x:Issue {id: $a})
                                       MATCH p = shortestPath((y)-[:BLOCKS*]->(x)) RETURN length(p) AS n""", a=a.a, b=a.b):
                fail(f"refused: {a.b} already leads to {a.a}, so this link would make a cycle")
            rows(t, "MATCH (x:Issue {id: $a}) MATCH (y:Issue {id: $b}) MERGE (x)-[:BLOCKS]->(y) WITH y AS i " + EVENT,
                 a=a.a, b=a.b, kind="dep", detail=f"{a.a} blocks {a.b}")
            return {"added": f"{a.a} blocks {a.b}"}
        out(self.write(tx))

    # ---- find and claim work
    def ready(self, a):
        q = READY + f" RETURN {FIELDS}, i.created_at AS created ORDER BY i.priority, i.created_at LIMIT $n"
        if not a.claim:
            return out(self.read(lambda t: rows(t, q, n=a.n)))
        def tx(t):
            r = rows(t, READY + """ WITH i ORDER BY i.priority, i.created_at LIMIT 1
                     SET i.status = 'in_progress', i.owner = $actor, i.lease_until = $now + $lease, i.claimed_at = $now
                     WITH i """ + EVENT + f" RETURN {FIELDS}, i.description AS description", lease=LEASE, kind="claim", detail="")
            return r[0] if r else None
        out(self.write(tx) or {"claimed": None, "note": "no ready work"})

    def claim(self, a):
        def tx(t):
            r = rows(t, """MATCH (i:Issue {id: $id}) WHERE i.type <> 'epic'
                   AND (i.status = 'open' OR (i.status = 'in_progress' AND (i.owner = $actor OR i.lease_until < $now)))
                   AND NOT EXISTS { MATCH (b:Issue)-[:BLOCKS]->(i) WHERE b.status <> 'closed' }
                   SET i.status = 'in_progress', i.owner = $actor, i.lease_until = $now + $lease, i.claimed_at = $now
                   WITH i """ + EVENT + f" RETURN {FIELDS}, i.description AS description", id=a.id, lease=LEASE, kind="claim", detail="")
            if r: return r[0]
            cur = rows(t, f"MATCH (i:Issue {{id: $id}}) RETURN {FIELDS}, i.lease_until AS lease_until", id=a.id)
            bl = rows(t, "MATCH (i:Issue {id: $id}) MATCH (b:Issue)-[:BLOCKS]->(i) WHERE b.status <> 'closed' RETURN b.id AS id", id=a.id)
            if bl: fail("blocked: close the blocking issues first", blocked_by=[b["id"] for b in bl], current=cur[0])
            fail("not claimable" if cur else "no such issue", current=cur[0] if cur else None)
        out(self.write(tx))

    def heartbeat(self, a):
        out(self.write(lambda t: rows(t, """MATCH (i:Issue {id: $id}) WHERE i.owner = $actor AND i.status = 'in_progress'
            SET i.lease_until = $now + $lease RETURN i.id AS id, i.lease_until AS lease_until""", id=a.id, lease=LEASE)))

    def release(self, a):
        out(self.write(lambda t: rows(t, """MATCH (i:Issue {id: $id}) WHERE i.owner = $actor AND i.status = 'in_progress'
            SET i.status = 'open', i.owner = null, i.lease_until = null WITH i """ + EVENT + " RETURN i.id AS id",
            id=a.id, kind="release", detail="")))

    def close(self, a):
        def tx(t):
            r = rows(t, """MATCH (i:Issue {id: $id}) WHERE i.status <> 'closed'
                   SET i.status = 'closed', i.closed_at = $now, i.reason = $reason, i.lease_until = null
                   WITH i """ + EVENT + " RETURN i.id AS id", id=a.id, reason=a.reason or "", kind="close", detail=a.reason or "")
            if not r: fail("no such open issue", id=a.id)
            now_ready = rows(t, """MATCH (x:Issue {id: $id}) MATCH (x)-[:BLOCKS]->(i:Issue) WHERE i.status = 'open'
                   AND NOT EXISTS { MATCH (b:Issue)-[:BLOCKS]->(i) WHERE b.status <> 'closed' } RETURN i.id AS id, i.title AS title""", id=a.id)
            return {"closed": a.id, "now_ready": now_ready}
        out(self.write(tx))

    def update(self, a):
        sets = {k: v for k, v in (("title", a.title), ("priority", a.priority), ("description", a.description)) if v is not None}
        if not sets: fail("nothing to update")
        out(self.write(lambda t: rows(t, "MATCH (i:Issue {id: $id}) SET i += $sets WITH i " + EVENT + f" RETURN {FIELDS}",
                                      id=a.id, sets=sets, kind="update", detail=json.dumps(sets))))

    # ---- read
    def show(self, a):
        def tx(t):
            i = rows(t, "MATCH (i:Issue {id: $id}) RETURN properties(i) AS p", id=a.id)
            if not i: fail("no such issue", id=a.id)
            rel = lambda q: [r["id"] for r in rows(t, q, id=a.id)]
            return {**i[0]["p"],
                    "blocked_by": rel("MATCH (i:Issue {id: $id}) MATCH (b:Issue)-[:BLOCKS]->(i) RETURN b.id AS id"),
                    "blocks": rel("MATCH (i:Issue {id: $id}) MATCH (i)-[:BLOCKS]->(b:Issue) RETURN b.id AS id"),
                    "parent": rel("MATCH (i:Issue {id: $id}) MATCH (i)-[:CHILD_OF]->(p:Issue) RETURN p.id AS id"),
                    "children": rel("MATCH (i:Issue {id: $id}) MATCH (c:Issue)-[:CHILD_OF]->(i) RETURN c.id AS id"),
                    "discovered_from": rel("MATCH (i:Issue {id: $id}) MATCH (i)-[:DISCOVERED_FROM]->(o:Issue) RETURN o.id AS id"),
                    "history": rows(t, """MATCH (i:Issue {id: $id}) MATCH (e:Event)-[:ON]->(i)
                                        RETURN e.at AS at, e.actor AS actor, e.kind AS kind, e.detail AS detail ORDER BY e.at""", id=a.id)}
        out(self.read(tx))

    def list(self, a):
        w = ["($status IS NULL OR i.status = $status)", "($type IS NULL OR i.type = $type)", "($owner IS NULL OR i.owner = $owner)"]
        q = "MATCH (i:Issue) WHERE " + " AND ".join(w)
        if a.parent:
            q = "MATCH (p:Issue {id: $parent}) MATCH (i:Issue)-[:CHILD_OF]->(p) WHERE " + " AND ".join(w)
        out(self.read(lambda t: rows(t, q + f" RETURN {FIELDS} ORDER BY i.priority, i.created_at",
                                     status=a.status, type=a.type, owner=a.owner, parent=a.parent)))

    def impact(self, a):
        out(self.read(lambda t: rows(t, f"""MATCH (x:Issue {{id: $id}}) MATCH (x)-[:BLOCKS*1..]->(i:Issue)
            WHERE i.status <> 'closed' WITH DISTINCT i RETURN {FIELDS} ORDER BY i.priority""", id=a.id)))

    def blockers(self, a):
        out(self.read(lambda t: rows(t, f"""MATCH (x:Issue {{id: $id}}) MATCH (i:Issue)-[:BLOCKS*1..]->(x)
            WHERE i.status <> 'closed' WITH DISTINCT i RETURN {FIELDS} ORDER BY i.priority""", id=a.id)))

    def path(self, a):
        """Critical path: longest chain of not-closed issues linked by BLOCKS.
        Filter first, then walk: one unbounded pattern over the whole graph enumerates every path and runs out of
        memory at 10K issues. Here we read the open links once and do a longest-path pass over the open subgraph
        (it has no cycles: `dep add` refuses them)."""
        scope = "MATCH (e:Issue {id: $epic}) MATCH (i:Issue)-[:CHILD_OF]->(e) WITH i " if a.epic else "MATCH (i:Issue) WITH i "
        def tx(t):
            nodes = {r["id"]: r for r in rows(t, scope + f"WHERE i.status <> 'closed' AND i.type <> 'epic' RETURN {FIELDS}", epic=a.epic)}
            edges = rows(t, """MATCH (x:Issue)-[:BLOCKS]->(y:Issue) WHERE x.status <> 'closed' AND y.status <> 'closed'
                              RETURN x.id AS a, y.id AS b""")
            return nodes, [(e["a"], e["b"]) for e in edges if e["a"] in nodes and e["b"] in nodes]
        nodes, edges = self.read(tx)
        succ, indeg = {n: [] for n in nodes}, {n: 0 for n in nodes}
        for x, y in edges: succ[x].append(y); indeg[y] += 1
        order, q = [], [n for n in nodes if indeg[n] == 0]
        while q:
            n = q.pop(); order.append(n)
            for m in succ[n]:
                indeg[m] -= 1
                if indeg[m] == 0: q.append(m)
        best, nxt = {}, {}
        for n in reversed(order):
            best[n], nxt[n] = 1, None
            for m in succ[n]:
                if best[m] + 1 > best[n]: best[n], nxt[n] = best[m] + 1, m
        if not best: return out({"length": 0, "path": []})
        n = max(best, key=lambda k: (best[k], k)); chain = []
        while n: chain.append(nodes[n]); n = nxt[n]
        out({"length": len(chain), "path": chain})

    def query(self, a):
        # Always rolled back: relate serve does not enforce the driver's read access mode (a CREATE inside
        # execute_read commits), so read-only is guaranteed here by never committing.
        with self.d.session() as s:
            t = s.begin_transaction()
            try:
                res = t.run(a.cypher)
                data = [r.data() for r in res]
                c = res.consume().counters
            finally:
                t.rollback()
        if c.contains_updates:
            fail("wt query is read-only; the statement tried to write and was rolled back")
        out(data)


def main():
    p = argparse.ArgumentParser(prog="wt", description=__doc__.split("\n")[0])
    sp = p.add_subparsers(dest="cmd", required=True)
    sp.add_parser("init")
    c = sp.add_parser("create"); c.add_argument("title"); c.add_argument("-t", "--type", default="task")
    c.add_argument("-p", "--priority", type=int, default=2); c.add_argument("-d", "--description")
    c.add_argument("--parent"); c.add_argument("--blocked-by"); c.add_argument("--discovered-from")
    d = sp.add_parser("dep"); d.add_argument("op", choices=["add", "rm"]); d.add_argument("a")
    d.add_argument("--blocks", dest="b", required=True)
    r = sp.add_parser("ready"); r.add_argument("--claim", action="store_true"); r.add_argument("-n", type=int, default=10)
    for name in ("claim", "heartbeat", "release", "show", "impact", "blockers"):
        sp.add_parser(name).add_argument("id")
    c = sp.add_parser("close"); c.add_argument("id"); c.add_argument("--reason")
    u = sp.add_parser("update"); u.add_argument("id"); u.add_argument("--title"); u.add_argument("-p", "--priority", type=int)
    u.add_argument("-d", "--description")
    l = sp.add_parser("list"); l.add_argument("--status"); l.add_argument("-t", "--type"); l.add_argument("--owner")
    l.add_argument("--parent")
    sp.add_parser("path").add_argument("--epic")
    sp.add_parser("query").add_argument("cypher")
    a = p.parse_args()
    w = WT()
    try:
        getattr(w, a.cmd)(a)
    finally:
        w.d.close()


if __name__ == "__main__":
    main()
