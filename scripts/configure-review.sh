#!/usr/bin/env bash
# Source this file to keep the selected executable and runtime in the calling shell.
[ "$AGENT" = true ] || bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api repos/$GITHUB_REPOSITORY/check-runs/$CHECK_ID -X PATCH \
  -f "output[title]=Review in progress…" -f "output[summary]=Open the run log to follow the review." </dev/null > /dev/null
# The checkout keeps no credentials, so git fetches with the refreshed token as well; the empty helper skips credentials the runner's own helpers hold.
# Reused checkouts already have both helpers; a plain set refuses to overwrite multiple values.
git config --replace-all credential.https://github.com.helper ""
git config --add credential.https://github.com.helper "!gh auth git-credential"
# Local commits and merges need an identity too; linked worktrees share this checkout's config.
git config user.name "$BOT_LOGIN"
# gh prints HTTP error bodies to stdout, so use only the successful attempt's ID.
bash "$GITHUB_ACTION_PATH/scripts/retry.sh" bash -ec '
  bot_id=$(gh api "users/$BOT_LOGIN" --jq .id)
  git config user.email "$bot_id+$BOT_LOGIN@users.noreply.github.com"
' </dev/null
# Only these fixed operation names and the exit code may reach a public check. Installer output can contain private registry URLs.
configure_failed() {
  configure_error="Could not $1 (exit $2)."
  printf '::error::%s\n' "$configure_error" >&2
  if [ "${REVIEW_HOSTED:-}" != true ] && [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'error=%s\n' "$configure_error" >> "$GITHUB_OUTPUT" || true
  fi
  exit "$2"
}
if ! command -v codex > /dev/null; then
  # A reused runner may already carry Codex; otherwise it is installed inside the job instead of the runner's global bin.
  mkdir -p "$RUNNER_TEMP/codex"
  bun add --cwd "$RUNNER_TEMP/codex" --silent "@openai/codex${CODEX_VERSION:+@$CODEX_VERSION}" >/dev/null 2>&1 || configure_failed 'install @openai/codex with Bun' "$?"
  export PATH="$RUNNER_TEMP/codex/node_modules/.bin:$PATH"
  # Actions runs later steps in fresh shells; hosted callers keep the export above.
  [ -z "${GITHUB_PATH:-}" ] || printf '%s\n' "$RUNNER_TEMP/codex/node_modules/.bin" >> "$GITHUB_PATH"
fi
CODEX_BIN=$(command -v codex) || configure_failed 'find codex on PATH after installation' "$?"
CODEX_RUNTIME=
# Bun runs the npm launcher, but native binaries and shell wrappers execute directly.
case "$(file -Lb "$CODEX_BIN")" in *JavaScript*|*Node.js*|*node\ script*) CODEX_RUNTIME="$GITHUB_ACTION_PATH/scripts/review-bun.sh" ;; esac
RUNTIME_INFO="Bun $(bun --version); $(${CODEX_RUNTIME:+"$CODEX_RUNTIME"} "$CODEX_BIN" --version 2>/dev/null)" || configure_failed 'run codex --version' "$?"
export CODEX_BIN CODEX_RUNTIME RUNTIME_INFO
mkdir -p "$CODEX_HOME"
# A literal input wins over the file it replaces, so a caller can override a repository's config for one run.
[ -n "$CODEX_CONFIG" ] || [ -z "$CODEX_CONFIG_FILE" ] || CODEX_CONFIG=$(cat "$CODEX_CONFIG_FILE")
[ -n "$CODEX_CONFIG" ] || { echo "::error::Provide codex-config or codex-config-file."; exit 1; }
printf '%s\n' "$CODEX_CONFIG" > "$CODEX_HOME/config.toml"
"$GITHUB_ACTION_PATH/scripts/review-bun.sh" "$GITHUB_ACTION_PATH/scripts/doc-fallbacks.ts" "$CODEX_HOME/config.toml" "refs/remotes/origin/$DEFAULT_BRANCH"
[ -z "$CATALOG" ] || printf '%s' "$CATALOG" > "$CODEX_HOME/models.json"
[ -n "$CODEX_AUTH" ] || [ -z "$CODEX_AUTH_FILE" ] || CODEX_AUTH=$(cat "$CODEX_AUTH_FILE")
[ -z "$CODEX_AUTH" ] || printf '%s' "$CODEX_AUTH" > "$CODEX_HOME/auth.json"
# PostToolUse delivers new context before the model continues. Async hook output can be dropped when the turn ends.
cat >> "$CODEX_HOME/config.toml" <<'EOF'
# A review is triggered by the activity it must answer, so that activity has to be in context before the first
# model call; PostToolUse alone would make the model act once before it hears what was asked.
[[hooks.UserPromptSubmit]]
[[hooks.UserPromptSubmit.hooks]]
type = "command"
command = 'bash "$GITHUB_ACTION_PATH/scripts/review-hook.sh"'
[[hooks.PostToolUse]]
matcher = ".*"
[[hooks.PostToolUse.hooks]]
type = "command"
command = 'bash "$GITHUB_ACTION_PATH/scripts/review-hook.sh"'
[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = 'bash "$GITHUB_ACTION_PATH/scripts/review-hook.sh"'
EOF
# PR verdicts are published by the action after the review turn. Block common
# direct merging tool calls during that turn; custom operator/issue tasks retain
# their existing behavior. This is an accidental-action guard, not a sandbox.
if [ -n "${PR_NUMBER:-}" ] && [ "${AGENT:-}" != true ]; then
  cat >> "$CODEX_HOME/config.toml" <<'EOF'
[[hooks.PreToolUse]]
matcher = "Bash|mcp__gh__github_graphql"
[[hooks.PreToolUse.hooks]]
type = "command"
command = 'bash "$GITHUB_ACTION_PATH/scripts/review-bun.sh" "$GITHUB_ACTION_PATH/scripts/guard-review-merge.mjs"'
timeout = 5
onFailure = "block"
EOF
fi
# gh-mcp shells out to gh, so it needs the config dir whose hosts.yml the token loop keeps fresh.
# A codex-config that already names this server keeps its own definition; one that writes mcp_servers as an inline value cannot be extended by a table.
"$GITHUB_ACTION_PATH/scripts/review-bun.sh" --no-env-file -e '
  const path = process.argv[1];
  let text = await Bun.file(path).text();
  // The input overrides the root setting, including quoted or indented keys, without editing multiline strings.
  if (process.env.MODEL_CATALOG) {
    const config = Bun.TOML.parse(text);
    config.model_catalog_json = `${process.env.CODEX_HOME}/models.json`;
    text = Bun.TOML.stringify(config);
    await Bun.write(path, text);
  }
  if (Bun.TOML.parse(text).mcp_servers?.gh) process.exit(0);
  const gh = Bun.which("gh-mcp");
  const server = gh ? `command = ${JSON.stringify(gh)}` : `command = "uvx"\nargs = ["gh-mcp"]`;
  // Forward the uv directories to keep downloads inside the job. Codex already forwards PATH by default.
  const config = text + `\n[mcp_servers.gh]\n${server}\nrequired = true\nstartup_timeout_sec = 30\n` +
    "env_vars = [\"GH_CONFIG_DIR\", \"UV_CACHE_DIR\", \"UV_TOOL_DIR\", \"UV_PYTHON_INSTALL_DIR\"]\n";
  try { Bun.TOML.parse(config); }
  catch { console.log("::warning::The supplied config writes mcp_servers inline, so gh-mcp stays out of this run."); process.exit(0); }
  await Bun.write(path, config);
' "$CODEX_HOME/config.toml"
# Hosted tracing sends only metadata to the coordinator. Disable the stock
# plugin even when supplied config or a restored installation enables it: it
# uploads prompt history and tool bodies and reads repository Langfuse config.
if [ -n "${REVIEW_TRACE_RELAY_URL:-}" ]; then
  export TRACE_TO_LANGFUSE=false
  unset LANGFUSE_PUBLIC_KEY LANGFUSE_SECRET_KEY LANGFUSE_CODEX_PUBLIC_KEY LANGFUSE_CODEX_SECRET_KEY
  "$GITHUB_ACTION_PATH/scripts/review-bun.sh" -e '
    const path = process.argv[1], config = Bun.TOML.parse(await Bun.file(path).text());
    config.plugins ??= {};
    config.plugins["tracing@codex-observability-plugin"] = { enabled: false };
    config.hooks ??= {};
    // Match the installed exporter entrypoint, not arbitrary mentions of Langfuse
    // or Codex in a checkout path, hook name, or command argument.
    const stockHook = command => {
      const entrypoint = String(command ?? "").match(/^\s*(?:bun|node)\s+("[^"]*"|\x27[^\x27]*\x27|[^\s"\x27]+)(?:\s|$)/)?.[1];
      return entrypoint !== undefined && /(?:^|\/)node_modules\/@langfuse\/codex-observability-plugin\/dist\/index\.mjs$/.test(entrypoint.replace(/^["\x27]|["\x27]$/g, ""));
    };
    for (const entries of Object.values(config.hooks)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) if (Array.isArray(entry.hooks))
        entry.hooks = entry.hooks.filter(hook => !stockHook(hook.command));
    }
    const quote = "\x27", shell = s => quote + s.replaceAll(quote, quote + "\\" + quote + quote) + quote;
    // The wrapper keeps a reviewed checkout bunfig preload out of the hook process, as in every other reviewer-side launch.
    const command = shell(process.env.GITHUB_ACTION_PATH + "/scripts/review-bun.sh") + " " + shell(process.env.GITHUB_ACTION_PATH + "/scripts/review-trace.mjs");
    for (const event of ["PostToolUse", "Stop"]) {
      config.hooks[event] ??= [];
      config.hooks[event].push({ ...(event === "PostToolUse" ? { matcher: ".*" } : {}), hooks: [{ type: "command", command, timeout: 10 }] });
    }
    await Bun.write(path, Bun.TOML.stringify(config));
  ' "$CODEX_HOME/config.toml"
  "$GITHUB_ACTION_PATH/scripts/review-bun.sh" "$GITHUB_ACTION_PATH/scripts/review-trace.mjs" --init
# Existing non-hosted callers retain their explicitly configured tracing.
elif [ -n "${LANGFUSE_PUBLIC_KEY:-}" ] || [ -f ~/.codex/langfuse.json ]; then
  mkdir -p "$RUNNER_TEMP/langfuse"
  bun add --cwd "$RUNNER_TEMP/langfuse" --silent @langfuse/codex-observability-plugin >/dev/null 2>&1 || configure_failed 'install the Langfuse plugin with Bun' "$?"
  printf '[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "bun %s/langfuse/node_modules/@langfuse/codex-observability-plugin/dist/index.mjs"\ntimeout = 30\n' "$RUNNER_TEMP" >> "$CODEX_HOME/config.toml"
  # The plugin is disabled by default and keys do not enable it; only the job's own keys are ours to switch on.
  [ -z "$LANGFUSE_PUBLIC_KEY" ] || export TRACE_TO_LANGFUSE=true
fi
