#!/bin/sh
# Assembles the built-in plugin bundles from a built monorepo:
#
#   assemble-builtins.sh <repo-root> <out-dir>
#
# Used by BOTH deploy/pluginhost.Dockerfile and deploy/orchestrator.Dockerfile,
# so the two images carry byte-identical bundles (the orchestrator boots by
# re-trusting any built-in whose bytes in its own image differ from what's
# trusted -- see packages/orchestrator/src/trust/trust-flow.ts -- and doctor
# compares its copy with the pluginhost's).
#
# Per plugin (<repo-root>/plugins/*/ with a manifest.json), <out-dir>/<id>/ gets:
#   manifest.json, config-schema.json (if present),
#   every compiled dist/*.js except the library barrel (index.js) and tests,
#   and a {"type":"module"} package.json so Node loads dist/main.js as ESM
#   without re-parsing it on every invocation.
# A rule rather than a per-file list, so a plugin that adds a module can't
# ship a bundle missing it.
set -eu

root="$1"
out="$2"

for plugin_dir in "$root"/plugins/*/; do
  [ -f "$plugin_dir/manifest.json" ] || continue
  id=$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).id" "$plugin_dir/manifest.json")
  dest="$out/$id"
  rm -rf "$dest"
  mkdir -p "$dest/dist"
  cp "$plugin_dir/manifest.json" "$dest/"
  if [ -f "$plugin_dir/config-schema.json" ]; then
    cp "$plugin_dir/config-schema.json" "$dest/"
  fi
  for f in "$plugin_dir"dist/*.js; do
    name=$(basename "$f")
    case "$name" in
      index.js | *.test.js) continue ;;
    esac
    cp "$f" "$dest/dist/"
  done
  if [ ! -f "$dest/dist/main.js" ]; then
    echo "assemble-builtins: $id has no dist/main.js -- was it built?" >&2
    exit 1
  fi
  echo '{"type":"module"}' > "$dest/package.json"
  echo "assembled built-in $id"
done
