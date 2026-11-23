#!/bin/sh
set -eu
case "${1:-}" in
  api) exec /usr/bin/node dist/main.js ;;
  compile|history|extract|backup) exec /usr/bin/node "dist/cli/$1-worker.js" ;;
  *) echo 'Unknown Typstoria service' >&2; exit 1 ;;
esac
