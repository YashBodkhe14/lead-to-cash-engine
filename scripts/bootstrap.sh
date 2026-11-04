#!/bin/sh
# Runs inside the n8n container: import the workflows once, publish them, start n8n.
# Set FORCE_REIMPORT=1 to overwrite the workflows in n8n with the files in /workflows
# (this discards edits you made in the n8n editor, so export them first).
set -e
N8N_BIN="${N8N_BIN:-n8n}"
WF_DIR="${WF_DIR:-/workflows}"
MARK="${N8N_USER_FOLDER:-/home/node/.n8n}/.l2c_imported"

if [ ! -f "$MARK" ] || [ "${FORCE_REIMPORT:-0}" = "1" ]; then
  echo "[bootstrap] importing workflows from $WF_DIR"
  "$N8N_BIN" import:workflow --separate --input="$WF_DIR"
  for f in "$WF_DIR"/*.json; do
    id=$(sed -n 's/^  "id": "\(.*\)",$/\1/p' "$f" | head -1)
    echo "[bootstrap] publishing $id"
    "$N8N_BIN" publish:workflow --id="$id" || echo "[bootstrap] could not publish $id"
  done
  touch "$MARK"
else
  echo "[bootstrap] workflows already imported (set FORCE_REIMPORT=1 to redo)"
fi
exec "$N8N_BIN" start
