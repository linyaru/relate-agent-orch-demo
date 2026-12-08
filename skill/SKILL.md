---
name: wt
description: Shared work tracker for coding agents (issues, blockers, ready work, claims) on one Relate graph. Use at the start of every session, whenever you pick up, finish or discover work, and to ask what blocks what.
---

# wt: shared work tracker

Several agents and people work from one live graph of issues. `wt` is how you find work, take it, and record what you did and found. Every command prints JSON.

## Every session

1. `wt ready` shows open issues with nothing open blocking them, most important first.
2. `wt ready --claim` atomically takes the top one and prints it, with its description. If another agent takes the same issue at the same instant, you get the next one. Two agents never get the same issue. If it prints `"claimed": null`, there is no ready work: stop, or check `wt list --status in_progress` to see who is working on what.
3. Work on the issue you claimed, and only that one.
4. When it's done: `wt close <id> --reason "what you did"`. The output lists issues that just became ready.
5. Go back to step 2.

If you need longer than 15 minutes on one issue, run `wt heartbeat <id>` now and then. An expired claim goes back to the pool. If you can't finish an issue, run `wt release <id>` and say why in a new issue.

## Recording work you discover

- Follow-up work found while doing X: `wt create "Title" -t bug|task|feature|chore --discovered-from X [-p 0-4] [-d "details"]`.
- If the new work must finish before something else can start, also run `wt dep add <new> --blocks <other>`. `dep add` refuses links that would make a cycle.
- Group work under an epic with `--parent <epic-id>`. Epics only group work: agents never claim or close them, and an open epic is not open work.
- Priority: 0 is most urgent, 2 is the default, 4 is "someday".

Don't keep private to-do lists. If it matters after this session, it goes in `wt`.

## Asking the graph

| Question | Command |
|---|---|
| What does X hold up (everything downstream that's still open)? | `wt impact X` |
| What still has to close before X can start? | `wt blockers X` |
| What's the critical path (the longest chain of open, blocked work)? | `wt path [--epic E]` |
| One issue with its links and history | `wt show X` |
| Filtered lists | `wt list [--status open\|in_progress\|closed] [-t type] [--owner name] [--parent E]` |
| Anything else | `wt query "CYPHER"` (read-only, always rolled back) |

**Graph model for `wt query`:**
- Nodes: `(:Issue {id, title, type, status, priority, owner, lease_until, created_at, closed_at, reason})`.
- Links: `(:Issue)-[:BLOCKS]->(:Issue)`, `(:Issue)-[:CHILD_OF]->(:Issue)` (the epic), `(:Issue)-[:DISCOVERED_FROM]->(:Issue)`, and `(:Event {actor, kind, at, detail})-[:ON]->(:Issue)` (the audit trail).
- Times are Unix seconds.

**Writing Cypher that stays fast:**
- **Look up keyed nodes in their own `MATCH`, then walk from them:** `MATCH (x:Issue {id: 'wt-7'}) MATCH (x)-[:BLOCKS*1..]->(d:Issue) ...`.
- **For "is there any path", use `shortestPath`** instead of an unbounded pattern you then filter.
- **Never ask for the longest path with one unbounded pattern** like `MATCH p=(a)-[:BLOCKS*]->(b) WHERE all(...) RETURN max(length(p))`. It lists every path and runs out of memory on large graphs. Use `wt path`.
- **Filter early:** put `WHERE i.status <> 'closed'` right after the `MATCH` that introduces `i`.

Example questions:

```bash
# Who closed the most issues today?
wt query "MATCH (e:Event {kind:'close'}) WHERE e.at > timestamp()/1000 - 86400 RETURN e.actor AS who, count(*) AS n ORDER BY n DESC"
# Open bugs discovered while working on the API epic
wt query "MATCH (ep:Issue {id:'wt-1'}) MATCH (x:Issue)-[:CHILD_OF]->(ep) MATCH (b:Issue {type:'bug'})-[:DISCOVERED_FROM]->(x) WHERE b.status <> 'closed' RETURN b.id, b.title"
```
