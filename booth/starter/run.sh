#!/bin/sh
# Run stub: starts the server. R5 turns this into the one-command run script (checks, data file, port option).
cd "$(dirname "$0")" && exec python3 app.py
