# Linkshelf

A small bookmarks web app: save links, tag them, search them.

Python standard library only (no packages, no build step). Back end: `app.py`
(`http.server` plus a JSON file). Front end: one page, `static/index.html`, with plain JavaScript.

## Run

    ./run.sh            # serves http://127.0.0.1:8000

## Test

    python3 -m unittest

Status: just started. The page is a placeholder and the API does not exist yet.
