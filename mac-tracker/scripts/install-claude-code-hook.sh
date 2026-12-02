#!/bin/sh
# Installs (or removes) the Claude Code hooks that tell the WorkTracker Mac
# tracker "Claude Code is being used right now".
#
# The hooks only touch a file, ~/Library/Application Support/WorkTracker/claude-code-heartbeat;
# the tracker reads its modification time. They read nothing from the session
# and make no network calls. They go into the user-level Claude Code settings,
# so they apply to the CLI, the IDE extensions and the Claude desktop app's
# Code tab alike.
#
# Usage:
#   sh install-claude-code-hook.sh              install (safe to re-run)
#   sh install-claude-code-hook.sh --dry-run    show what would change, write nothing
#   sh install-claude-code-hook.sh --uninstall  remove exactly these hooks again
#   sh install-claude-code-hook.sh --settings FILE   use FILE instead of ~/.claude/settings.json
#
# Existing settings and hooks are kept. A changed settings file is backed up
# first (settings.json.bak-<timestamp>). Needs python3 (part of the Xcode
# command line tools).
set -eu

MODE=install
DRY=0
SETTINGS="${HOME}/.claude/settings.json"

while [ $# -gt 0 ]; do
  case "$1" in
    --uninstall) MODE=uninstall ;;
    --dry-run) DRY=1 ;;
    --settings)
      [ $# -ge 2 ] || { echo "--settings needs a file" >&2; exit 2; }
      SETTINGS="$2"
      shift
      ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
  shift
done

command -v python3 >/dev/null 2>&1 || { echo "python3 not found; install the Xcode command line tools (xcode-select --install) or add the hooks by hand, see mac-tracker/README.md" >&2; exit 1; }

exec python3 -I - "$MODE" "$DRY" "$SETTINGS" <<'PY'
import json
import os
import shutil
import sys
import time

mode, dry, path = sys.argv[1], sys.argv[2] == "1", sys.argv[3]

# Kept in sync with README.md and test/scripts/claudeCodeHook.test.ts. Quoted
# for the shell because of the space in "Application Support"; `|| true` so a
# hook problem can never disturb a Claude Code session.
HEARTBEAT_DIR = '"$HOME/Library/Application Support/WorkTracker"'
COMMAND = f'mkdir -p {HEARTBEAT_DIR} && touch "$HOME/Library/Application Support/WorkTracker/claude-code-heartbeat" || true'
EVENTS = ["UserPromptSubmit", "PreToolUse", "Stop"]


def fail(message):
    sys.exit(f"{message}\nNothing was changed.")


try:
    with open(path, encoding="utf-8") as f:
        settings = json.load(f)
except FileNotFoundError:
    settings = {}
except ValueError as error:
    fail(f"{path} is not valid JSON ({error}); fix it first.")
if not isinstance(settings, dict):
    fail(f"{path} doesn't hold a JSON object.")

hooks = settings.get("hooks", {})
if not isinstance(hooks, dict):
    fail(f'"hooks" in {path} is not an object.')

changes = []


def is_ours(hook):
    return isinstance(hook, dict) and hook.get("command") == COMMAND


for event in EVENTS:
    groups = hooks.get(event, [])
    if not isinstance(groups, list):
        fail(f'"hooks.{event}" in {path} is not a list.')
    present = any(isinstance(g, dict) and any(is_ours(h) for h in g.get("hooks", [])) for g in groups)

    if mode == "install" and not present:
        groups.append({"matcher": "", "hooks": [{"type": "command", "command": COMMAND}]})
        hooks[event] = groups
        changes.append(f"add the heartbeat hook to {event}")
    elif mode == "uninstall" and present:
        kept = []
        for group in groups:
            if isinstance(group, dict) and isinstance(group.get("hooks"), list):
                group = {**group, "hooks": [h for h in group["hooks"] if not is_ours(h)]}
                if not group["hooks"]:
                    continue
            kept.append(group)
        if kept:
            hooks[event] = kept
        else:
            del hooks[event]
        changes.append(f"remove the heartbeat hook from {event}")

if not changes:
    print("Already installed, nothing to do." if mode == "install" else "Not installed, nothing to do.")
    sys.exit(0)

if hooks:
    settings["hooks"] = hooks
else:
    settings.pop("hooks", None)

for change in changes:
    print(f"Would {change}" if dry else change[0].upper() + change[1:])
if dry:
    print(f"Dry run: {path} was not written.")
    sys.exit(0)

if os.path.exists(path):
    backup = f"{path}.bak-{time.strftime('%Y%m%d-%H%M%S')}"
    shutil.copy2(path, backup)
    print(f"Backed up the old settings to {backup}")
os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
temporary = f"{path}.tmp-{os.getpid()}"
with open(temporary, "w", encoding="utf-8") as f:
    json.dump(settings, f, indent=2, ensure_ascii=False)
    f.write("\n")
os.replace(temporary, path)
print(f"Wrote {path}. Restart running Claude Code sessions so they pick the hooks up.")
PY
