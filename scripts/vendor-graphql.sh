#!/usr/bin/env bash
set -euo pipefail

# Bundle the parser with the action so Bun never resolves it from the checkout under review.
version=16.11.0
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir "$tmp/pkg"
bun add --ignore-scripts --cwd "$tmp/pkg" "graphql@$version"
printf 'export { parse } from "./pkg/node_modules/graphql/language/parser.mjs";\nexport { visit } from "./pkg/node_modules/graphql/language/visitor.mjs";\n' > "$tmp/entry.mjs"
bun build "$tmp/entry.mjs" --target=bun --minify --define 'process.env.NODE_ENV="production"' --outfile="$(dirname "$0")/vendor/graphql.mjs" \
  --banner="/*! graphql@$version · bun $(bun --version) · bash scripts/vendor-graphql.sh
$(<"$tmp/pkg/node_modules/graphql/LICENSE")
*/"
