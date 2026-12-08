"""Seed the Linkshelf backlog (3 epics, 25 issues) into wt on Relate.
   python3 seed_toy.py [N] [idmap.json]     (WT_URI, WT_PASS set; run where `wt` is on PATH)
N limits the backlog to the first N issues of ORDER (default all 25); links to dropped issues are dropped too.
ORDER is topological, so any prefix is a valid backlog: N=2 gives S1 -> S2 (one ready, one it unblocks)."""
import json, subprocess, sys

EPICS = {"S": "Storage (Python back end)", "P": "Page (the web page)", "R": "Release"}
FOLLOW = ("When you are done: file ONE follow-up with `wt create \"{t}\" -t bug -p 3 --discovered-from <the id of this issue> "
          "--parent <this issue's parent epic, from `wt show`> -d \"{d}\"`. Do not do the follow-up yourself.")
PIN = " Follow `STYLE.md` for the look. Mark every element you add with `data-issue=\"{k}\"` (shown as small tags only in pins mode, see P1)."

# key: (title, priority, type, blocked_by, description)
T = {
"S1": ("Bookmark model", 1, "task", [],
 "Create `bookmark.py` with a dataclass `Bookmark(id, url, title, tags, created)` (id: str, tags: list of str, created: Unix seconds float), "
 "`Bookmark.new(url, title=\"\", tags=())` (id = first 8 hex chars of uuid4, created = time.time(), title defaults to the url, tags stripped, lowercased, de-duplicated, empty ones dropped), "
 "`to_dict()` and `Bookmark.from_dict(d)`. Add `test_bookmark.py` covering `new`, tag cleaning and a to_dict/from_dict round trip. About 40 lines."),
"S2": ("JSON file store", 1, "task", ["S1"],
 "Create `store.py` with `class Store(path)`: `list()` (newest first), `get(id)` (None if missing), `add(bookmark)` (returns it), `delete(id)` (True if it existed). "
 "Data is a JSON list of `Bookmark.to_dict()` in the file at `path`; a missing file means an empty store. Write atomically (temp file in the same directory, then `os.replace`). "
 "Reload from disk on every call so two Store objects on one path agree. Do not write the full store tests: S8 does that. Check by hand with a short script. About 40 lines."),
"S3": ("HTTP API: list, add, delete", 1, "task", ["S2"],
 "Extend `app.py` (keep serving static files; keep reading env `HOST` and `PORT` in the `__main__` block, the serve script relies on them). `make_server(host, port, data_path=None)`; data file = `data_path`, else env `LINKSHELF_DATA`, else `bookmarks.json` next to app.py. "
 "Routes, all JSON: `GET /api/bookmarks` (list; each item is `to_dict()` plus `\"ago\"` from `humanize.ago(created)`), "
 "`POST /api/bookmarks` with `{\"url\", \"title\", \"tags\"}` (201 and the bookmark; 400 `{\"error\": ...}` if url is empty; if `store.py` defines `DuplicateError`, answer 409), "
 "`DELETE /api/bookmarks/<id>` (204, or 404). Add `test_api.py` that starts the server on port 0 in a thread with a temp data file and checks list, add, delete, 400 and 404. About 60 lines. "
 + FOLLOW.format(t="Writes to the bookmarks file can collide when two server processes run", d="Two processes writing bookmarks.json at once can lose an update. Add a file lock (fcntl.flock on a .lock file) around Store writes, and a test.")),
"S4": ("Tag index", 2, "task", ["S1"],
 "Create `tags.py` with `tag_counts(bookmarks)` -> dict tag -> count (sorted by count desc, then name) and `with_tag(bookmarks, tag)` -> the bookmarks carrying that tag. "
 "Add `test_tags.py` with a small hand-made list of `Bookmark.new(...)` objects. About 25 lines."),
"S5": ("URL normalization", 2, "task", [],
 "Create `urlnorm.py` with `normalize(url)` using `urllib.parse`: lowercase scheme and host, drop default ports (80 for http, 443 for https), drop the fragment, "
 "remove a trailing slash from non-root paths, drop `utm_*` query parameters and sort the rest. Add `test_urlnorm.py` with at least six cases, including `HTTP://Example.com:80/a/?utm_source=x&b=2&a=1#top` -> `http://example.com/a?a=1&b=2`. About 35 lines."),
"S6": ("Reject duplicates", 2, "task", ["S2", "S5"],
 "In `store.py` add `class DuplicateError(Exception)` and make `Store.add` raise it when a stored bookmark has the same `urlnorm.normalize(url)`. "
 "If `app.py` already handles `POST /api/bookmarks`, make it answer 409 `{\"error\": \"duplicate\"}`; if it does not yet, leave `app.py` alone (S3 handles `DuplicateError` when it exists). "
 "Add `test_duplicates.py` for the store (same URL twice, and two spellings of one URL). About 20 lines."),
"S7": ("Import a browser's bookmarks file", 2, "task", ["S2"],
 "Create `importer.py` with `parse_bookmarks_html(text)` -> list of `Bookmark` for the Netscape bookmarks format browsers export (`<A HREF=\"...\" ADD_DATE=\"unix\" TAGS=\"a,b\">Title</A>`), using `html.parser.HTMLParser`, "
 "and `import_file(path, store)` -> number added. Add `test_importer.py` with a small sample file written to a temp dir. About 50 lines. "
 + FOLLOW.format(t="Importer: handle a malformed bookmarks file", d="parse_bookmarks_html assumes well-formed input. A truncated file, a missing HREF or a bad ADD_DATE should be skipped with a count of skipped items, not crash. Add tests.")),
"S8": ("Store tests", 2, "task", ["S2"],
 "Create `test_store.py` for `store.py`: empty store when the file is missing, add then list (newest first), get and delete (existing and missing ids), persistence across two `Store` objects on one path, "
 "no `.tmp` file left behind, and a corrupt-file case you describe in a comment if it is not handled. Use `tempfile.TemporaryDirectory`. Do not change `store.py` unless you find a real bug. About 50 lines."),
"P1": ("Page shell (header, empty list)", 1, "task", [],
 "Replace the \"coming soon\" placeholder: `static/index.html` gets a header with the title \"Linkshelf\" and a subtitle line, an empty `<ul id=\"list\">` with a visible \"No bookmarks yet\" message, "
 "and links to `static/style.css` and `static/app.js` (create both; `app.js` can be nearly empty for now). The text \"coming soon\" must be gone. "
 "In `style.css` set up the base look from `STYLE.md` (colour variables, fonts, the centred column, the header, the empty state) and define the demo tags: `body.pins [data-issue]::after { content: attr(data-issue); ... }` as a small yellow badge, shown only in pins mode; in `app.js` add class `pins` to `body` when the page URL contains `?pins`. "
 "Add `test_page.py` that serves `/` (use `app.make_server` on port 0) and checks the header, `id=\"list\"`, no \"coming soon\", and that `/style.css` and `/app.js` answer 200. About 50 lines." + PIN.format(k="P1")),
"P2": ("Add form", 2, "task", ["P1", "S3"],
 "In `static/index.html` add a form `id=\"add-form\"` with a URL input, a tags input (comma separated) and an Add button. In `static/app.js` submit it with `fetch` to `POST /api/bookmarks`, clear the inputs, "
 "show the error text from a 400 or 409 reply in an element `id=\"form-error\"`, and refresh the list with `window.loadList()` if it exists. Add `test_add_form.py` that checks the served page has the form and inputs, "
 "and that `POST /api/bookmarks` with the same payload the script sends returns 201. About 40 lines." + PIN.format(k="P2")),
"P3": ("List view", 1, "task", ["P1", "S3"],
 "In `static/app.js` define `window.loadList()`: `fetch('/api/bookmarks')` and fill `#list` with one `<li>` per bookmark showing the title as a link (opens in a new tab), the host of the url, the tags as `<span class=\"tag\">`, "
 "and the `ago` text; show the empty message when there are none; call it on page load. Style `.tag` in `style.css`. Keep the latest list in `window.bookmarks` for later features. "
 "Add `test_list_view.py` that adds two bookmarks through the API and checks `/app.js` defines `loadList` and the API returns what it would render (`ago` present). About 40 lines." + PIN.format(k="P3")),
"P4": ("Search box", 3, "task", ["P3"],
 "Add `<input id=\"search\" placeholder=\"Search titles and tags...\">` above the list. In `app.js` filter `window.bookmarks` as the user types (the `input` event): keep a bookmark when the typed text is a plain substring of its title or one of its tags, then re-render. "
 "Keep it simple: use a plain substring test, do not lowercase anything. Add `test_search.py` checking the served page has `#search` and `app.js` listens for `input`. About 30 lines. "
 "While testing you will notice the search is case-sensitive. " + FOLLOW.format(t="Search should be case-insensitive", d="Typing 'graph' does not find a bookmark titled 'Graph Academy'. Lowercase both sides of the comparison in app.js and add a test.") + PIN.format(k="P4")),
"P5": ("Tag filter chips", 2, "task", ["P3", "S4"],
 "Add `GET /api/tags` to `app.py` returning `tags.tag_counts` of the stored bookmarks as a JSON object. In the page add `<div id=\"chips\">` with an \"all\" chip and one chip per tag (with count); clicking a chip filters the list to that tag, the active chip is highlighted. "
 "Add `test_chips.py` for the endpoint (add two bookmarks with tags through the API, check counts) and for `#chips` in the served page. About 50 lines." + PIN.format(k="P5")),
"P6": ("Delete button", 2, "task", ["P3"],
 "Give each row in the list a delete button (`class=\"del\"`, text \"x\") that calls `DELETE /api/bookmarks/<id>` and then `loadList()`. Style it in `style.css`. "
 "Add `test_delete_button.py` checking `app.js` references `DELETE` and that deleting through the API removes the item from the list. About 25 lines." + PIN.format(k="P6")),
"P7": ("Edit tags", 2, "task", ["P3"],
 "Add `PATCH /api/bookmarks/<id>` to `app.py` accepting `{\"tags\": [...]}` (cleaned like `Bookmark.new` does) and returning the bookmark, 404 if missing; add `Store.set_tags(id, tags)` to `store.py` for it. "
 "In the page add an edit button (`class=\"edit\"`) per row that asks for the tags with `prompt()`, sends the PATCH and reloads the list. Add `test_edit_tags.py` for the PATCH (success and 404). About 50 lines." + PIN.format(k="P7")),
"P8": ("Export as Markdown", 2, "task", ["P3"],
 "Create `export.py` with `to_markdown(bookmarks)` returning one line per bookmark: `- [title](url) #tag1 #tag2` (no tags, no trailing space). Add `GET /api/export.md` to `app.py` (`text/markdown`, a download header) "
 "and an `Export Markdown` link `id=\"export\"` in the page. Add `test_export.py` for `to_markdown` and the endpoint. About 40 lines." + PIN.format(k="P8")),
"P9": ("Dark mode", 2, "task", ["P1"],
 "In `style.css` use CSS variables for colours with a dark set under `@media (prefers-color-scheme: dark)` and under `body.dark`; add a button `id=\"theme\"` in the header that toggles `body.dark` and remembers it in `localStorage`. "
 "Add `test_dark_mode.py` checking the CSS contains `prefers-color-scheme` and `body.dark` and the page has `#theme`. About 30 lines." + PIN.format(k="P9")),
"P10": ("Page tests", 2, "task", ["P2", "P3"],
 "Create `test_page_flow.py`: start the server on port 0 with a temp data file and walk the page's flow over HTTP the way `app.js` does: `GET /` has the form, list and search; `POST` a bookmark; `GET /api/bookmarks` shows it with an `ago` field; "
 "`DELETE` it; list is empty again. Also check every `src=` and `href=` of local files in `index.html` answers 200. About 50 lines."),
"R1": ("Bug: flaky \"2 days ago\" test", 2, "bug", [],
 "`python3 -m unittest test_humanize` fails some hours of the day: `humanize.ago` reads the wall clock (and counts calendar days), and `test_two_days_ago` uses \"44 hours ago\", which is 1 or 2 calendar days depending on the time of day. "
 "Fix it properly: give `ago(ts, now=None)` a `now` parameter (default `time.time()`) and make the tests pass fixed `now` values, including one just before and one just after midnight. Keep existing behaviour for callers that pass only `ts`. "
 "Check it passes at any hour by running the tests with `now` values around midnight. About 25 lines."),
"R2": ("All tests green", 2, "task", ["R1", "S8", "P10"],
 "Run `python3 -m unittest` three times. Fix any failing or erroring test (fix the cause, never delete a test or skip it). If a failure is in code another open issue owns, fix the minimum. Report in the close reason the number of tests run."),
"R3": ("README with usage examples", 2, "task", ["P2", "P3", "P4"],
 "Rewrite `README.md`: what Linkshelf is, how to run it (`./run.sh`), the features that exist now (read `app.py` and `static/`), the API with `curl` examples that you have actually run against a server you start in the background (stop it afterwards), "
 "how to run the tests, and the file layout. Remove the \"just started\" status line. No screenshots. About 60 lines of Markdown."),
"R4": ("Tests for every module", 2, "task", ["R1"],
 "List the `*.py` modules in the repo that are not tests. For each one with no `test_<module>.py` (or only a token test), add tests that exercise its public functions, including `app.py` (start it on port 0). "
 "Use only `unittest`. Do not edit modules unless you find a real bug. Say in the close reason which modules you covered."),
"R5": ("One-command run script", 2, "task", ["S3"],
 "Turn `run.sh` into the one-command run script: `./run.sh` runs `python3 -m unittest` first and starts the server only if the tests pass; `./run.sh --no-test` skips the tests; env `PORT` and `HOST` are passed to the app; "
 "print the URL it serves. It must `exec` python so Ctrl-C stops it. Add `test_run_script.py` that runs `sh -n run.sh` and checks the option and variable names appear. About 25 lines."),
"R6": ("Changelog", 2, "task", ["R3"],
 "Create `CHANGELOG.md` in Keep a Changelog style with a `0.1.0` section grouped Added / Fixed, written from what is really in the repo: use `git log --oneline` and `wt list --status closed`. One line per user-visible feature or fix. Link it from the README."),
"R7": ("Release v0.1.0", 2, "task", ["R2", "R4", "R5", "R6"],
 "Create `version.py` with `__version__ = \"0.1.0\"` and add `GET /api/version` to `app.py` returning it as JSON. Add `test_version.py`. Run the whole suite, then commit and create the git tag `v0.1.0` (`git tag v0.1.0`). "
 "Close with the tag and test count in the reason."),
}
ORDER = ["S1","S2","R1","S5","P1","S3","S4","S6","S7","S8","P3","P2","P4","P5","P6","P7","P8","P9","P10","R2","R4","R5","R3","R6","R7"]


def wt(*a):
    r = subprocess.run(["wt", *a], capture_output=True, text=True)
    if r.returncode: sys.exit(f"wt {a[:2]} failed: {r.stderr}")
    return json.loads(r.stdout)


def main():
    n = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else len(ORDER)
    out = sys.argv[2] if len(sys.argv) > 2 else None
    keys = ORDER[:n]; ids = {}
    wt("init")
    for k in "SPR":
        if any(x[0] == k for x in keys): ids[k] = wt("create", EPICS[k], "-t", "epic")["id"]
    for k in keys:
        title, pri, typ, blockers, desc = T[k]
        a = ["create", f"{k}: {title}", "-t", typ, "-p", str(pri), "-d", desc, "--parent", ids[k[0]]]
        bl = [ids[b] for b in blockers if b in ids]
        if bl: a += ["--blocked-by", ",".join(bl)]
        ids[k] = wt(*a)["id"]
    if out: json.dump(ids, open(out, "w"), indent=1)
    print(f"seeded {len(keys)} issues, {sum(1 for k in ids if len(k) == 1)} epics")


if __name__ == "__main__":
    assert sorted(ORDER) == sorted(T) and len(T) == 25
    main()
