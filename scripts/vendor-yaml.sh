#!/usr/bin/env bash
set -euo pipefail

# The browser parser skips environment checks and debug output on stdout.
version=2.9.1
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir "$tmp/pkg"
bun add --ignore-scripts --cwd "$tmp/pkg" "yaml@$version"
printf 'export { Parser } from "./pkg/node_modules/yaml/browser/dist/parse/parser.js";\n' > "$tmp/entry.mjs"
bun build "$tmp/entry.mjs" --target=bun --minify --outfile="$(dirname "$0")/vendor/yaml.mjs" \
  --banner="/*! yaml@$version · bun $(bun --version) · bash scripts/vendor-yaml.sh
$(<"$tmp/pkg/node_modules/yaml/LICENSE")
*/"
