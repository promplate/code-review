# Codex Code Review

Reviews same-repository pull requests, and optionally branch pushes, with [Codex](https://github.com/openai/codex "openai/codex") as the [muspi-merol-review](https://github.com/apps/muspi-merol-review "muspi-merol-review GitHub App") GitHub App:

- a `code-review` check run per commit, with annotations while the checkout still matches the reviewed head
- `REQUEST_CHANGES` with inline threads for must-fix issues only, `APPROVE` otherwise; a finding an unresolved thread already carries is not posted again
- everything else as regular PR comments, answers to review comments in their thread
- certain fixes committed to the PR, or opened as separate PRs when out of scope; fixes touching `.github/workflows/` reported for a maintainer to apply
- out-of-scope problems it is certain of but cannot fix with certainty opened as issues
- routine PRs it is certain about merged the way the repository merged similar ones, if the head still matches the reviewed commit
- one Codex session per PR, resumed on every push
- awareness of the repository's CI, waiting for workflows that push fixes such as formatting

During a PR review, `bash "$GITHUB_ACTION_PATH/scripts/review-threads.sh" list` prints a JSON array of threads with their locations, resolution state and first comments. Use `lookup <REST comment id>` to get the thread ID for a comment or reply. The same helper accepts `resolve <threadId> [--reply <body>]` and `unresolve <threadId>` for the current PR.

## Setup

1. [Install the App](https://github.com/apps/muspi-merol-review/installations/new) on the repository.
2. Save a Codex `config.toml` as the `CODEX_CONFIG` secret. Its model provider must speak the Responses API:

   ```toml
   model = "gpt-6.1-sol"
   model_provider = "example"

   [model_providers.example]
   name = "Example"
   base_url = "https://api.example.com/v1"
   wire_api = "responses"
   requires_openai_auth = true
   ```

   ```sh
   gh secret set CODEX_CONFIG < config.toml
   ```

3. Save the provider key as the `CODEX_AUTH` secret. Its value is a one-line Codex `auth.json`: `{"OPENAI_API_KEY":"<provider key>"}`. With `requires_openai_auth = true`, Codex reads the key from that JSON and sends it to the configured `base_url`; it does not require a ChatGPT login. Do not put the key in `config.toml`. To keep the key-free config in the repository, pass its path as `with.codex-config-file` instead of supplying the `codex-config` secret.

   For a ChatGPT plan, save the credentials from a machine with a browser instead:

   ```sh
   codex login --device-auth
   # Keep it on one line: the runner masks every line of a multi-line secret, so a lone "{" or "}" redacts every brace in the logs.
   jq -c . ~/.codex/auth.json | gh secret set CODEX_AUTH
   ```

   If you call the composite action directly, you can also set `env_key` in the provider config and pass that variable from a secret on the `uses:` step. The reusable workflow does not forward caller environment variables; use `codex-auth` there.

4. Add `.github/workflows/agent.yml`:

   ```yaml
   name: agent invoke
   on:
     pull_request_target:
       types: [opened, synchronize, reopened, ready_for_review, edited]
     # Comments and reviews that start a review when none is running.
     issue_comment:
       types: [created, edited, deleted]
     pull_request_review:
       types: [submitted, edited, dismissed]
     pull_request_review_comment:
       types: [created, edited, deleted]

   permissions:
     actions: read
     id-token: write

   jobs:
     agent:
       uses: promplate/code-review/.github/workflows/review.yml@main
       with:
         # Only repository writers may wake the agent, checked before the run joins the review queue.
         authorize: true
       secrets:
         codex-config: ${{ secrets.CODEX_CONFIG }}
         codex-auth: ${{ secrets.CODEX_AUTH }}
   ```

In a public repository, an Actions event policy must allow the `pull_request_target` trigger: from December 2, 2026 GitHub's default policy will block it ([changelog](https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2/)). Allow it explicitly — Settings → Actions → Policies, an event policy whose allowed events include `pull_request_target`, `issue_comment`, `pull_request_review`, and `pull_request_review_comment` (plus any other trigger the workflow enables), scoped to this workflow file ([docs](https://docs.github.com/en/actions/how-tos/administer/control-workflow-execution)) — or reviews stop starting on pull request events while comment triggers keep working, each blocked run failing as a `startup_failure` with no jobs and an annotation that blames the workflow file. Private and internal repositories are unaffected.

The same policy through the REST API, which is what new repositories copy; `allowed_events` is a whitelist rather than a list of exceptions, so it names every trigger the workflow keeps, plus the optional ones below, so enabling one later does not trip the policy ([endpoints](https://docs.github.com/en/rest/actions/policies)):

```sh
gh api -X POST repos/OWNER/REPO/actions/policies -H 'X-GitHub-Api-Version: 2026-03-10' --input - <<'JSON'
{
  "name": "allow `pull_request_target` for agent invoke",
  "enforcement": "active",
  "conditions": { "workflow_path": { "include": [".github/workflows/agent.yml"], "exclude": [] } },
  "rules": [{ "type": "restrict_action_events", "parameters": { "allowed_events": ["pull_request_target", "issues", "issue_comment", "pull_request_review", "pull_request_review_comment", "push", "repository_dispatch", "workflow_dispatch"] } }]
}
JSON
```

The reusable workflow owns the permission check, the shared concurrency group and the review step. Pass `authorize: false` only when every trigger is trusted, such as a private repository; without the check, an unauthorized run still takes a queue slot before it exits. `service-tier` and `session-key` reach the action through the same call. `setup` runs shell on the runner before Codex is installed, for tools the review needs; add their directories to the PATH through `$GITHUB_PATH`. `instructions` appends repository rules to the prompt, after the built-in review instructions. Codex takes its config, its credentials and an optional model catalog, and each is either passed as contents or named as a file in this repository: `codex-config-file`, `codex-auth-file` and `model-catalog-file`. A file is read from the default branch rather than the change under review, since these settings shape how Codex runs, and contents win when both are given. The catalog input also takes precedence over a `model_catalog_json` the config names itself.

A catalog that only the change under review has, such as one a pull request introduces, warns and continues without the override, leaving any `model_catalog_json` in the supplied config intact. A path that neither the default branch nor that change has fails the run. Fetches retry recognized network errors, 5xx responses, bare 429s, and responses whose message identifies a secondary rate limit or abuse detection; primary rate limits and other failures stop immediately. Secondary limits start with a one-minute wait and back off to five minutes, within the same eight-attempt limit.

When the supplied config omits `project_doc_fallback_filenames`, the action imports only that key from the default branch's `.codex/config.toml`. It accepts an array of plain filenames, such as `["CLAUDE.md"]`; invalid TOML or filenames warn and are ignored. An explicit setting, including `[]`, wins. The reviewed checkout supplies the instruction files themselves, as it does for `AGENTS.md`, but cannot change this list or enable other configuration.

Comments and reviews wake a new review by starting a workflow run themselves, through the workflow's own triggers. They start runs only when the workflow exists on the **default branch** ([docs](https://docs.github.com/en/actions/reference/events-that-trigger-workflows#issue_comment)), so a workflow added on a PR branch can review that PR but cannot take comments until it reaches the default branch.

Every run sharing a session must use the same serialized concurrency group.

The initial prompt and live hooks use [the same activity IDs](scripts/activity.mjs) as queued workflows and hosted reviews. A webhook can supply context even when it would never start a run on its own. When it also triggers a workflow, that workflow can skip starting the agent if a previous run already handled the activity.

- Only people with write access and other apps' review activity can steer a review; other apps' ordinary comments are ignored, as are the App's own.
- Editing a pull request's title or description starts a review of the new text, and a running review receives it through the same stream.
- The review treats a relayed new issue or pull request as related work only when its author can write and its title or description names the reviewed subject — a bare `#7` or this repository's `owner/repo#7`. A different subject like `#71`, another repository's reference and untrusted authors never do. Side issues require an App subscribed to `issues`, at least **Issues** read access on the installation and a broker that relays those events. The default App subscribes to both `pull_request` and `issues`.
- All authorized triggers for a PR share one concurrency group. `queue: max` preserves up to 100 pending runs while the active review consumes SSE updates; unauthorized discussion events never take a queue slot, so they cannot cancel a new head's review. A run still authorizing or waiting for the group has consumed no head, so it does not make a newer run skip.
- While a review runs, its SSE subscription takes the comments live; a synchronous tool hook records them before the model's next message, and a blocked stop catches whatever arrives after the last tool call.
- Completed checks on the reviewed head wake a review that waits for CI; the review's own check runs and suites never do.
- The review decides when a pull request is safe to merge, using CI results it trusts and running the checks that matter when CI is missing or flaky. It leaves work that is still moving, such as recent pushes or an open draft, to the author. The action merges only when the verdict says so and the head has not moved since. Repositories can opt into a deterministic `merge-gate-file` under `.github/scripts/`: it is fetched from the current default-branch commit, receives the PR number, reviewed head and policy commit SHA, and must exit zero before the action merges. An unavailable or failing policy defers the merge without undoing the review. The repository should arrange a new review when its requirements become ready; the gate should not wait for CI.
  Callers of the composite action or reusable review workflow can also set `require-green-ci: true` to defer automatic merge unless the exact reviewed head has a complete latest check/status inventory and an actual successful check published by this review invocation. In addition to `actions: read`, grant the calling job `checks: read` and `statuses: read`. The inventory uses that workflow token only for reads; PR metadata uses the existing App credential. The current review job itself is allowed to be in progress only when its exact workflow attempt has a complete job inventory with no other unfinished or failed jobs. A rerequested existing check suite defers merge even if its old check remains successful; a queued GitHub Actions suite also defers before its jobs appear. Complete workflow job history is reconciled against each suite’s latest check IDs so a selective rerun retains verified successful prerequisites without accepting ambiguous or unfinished historical jobs. Completed skipped or neutral checks are accepted like ordinary GitHub checks, but an explicitly required check must actually succeed. Use `merge-ci-required-checks` (JSON array of `{"name":"check","app_id":15368,"workflow":".github/workflows/test.yml"}` entries; workflow event defaults to `pull_request`, or explicitly set `"event":"push"`; optionally pin the numeric `workflow_id` alongside the workflow path) to reject missing, ambiguous or skipped expected checks. A path-dependent repository must additionally gate all applicable workflows through its trusted policy; an inventory alone cannot prove an expected workflow was never queued. Pending or failed commit statuses, including repository bookkeeping statuses, defer merge. The opt-in does not poll or start another review, and existing consumers are unchanged. The opt-in freezes one exact PR identity (including base and head) and rechecks it on every merge attempt, so a same-head retarget during evaluation or backoff defers merge. When both gates are configured they share this identity. The generic gate validates this identity at its initial and final reads. A trusted repository policy also receives the same identity as the JSON array in `MERGE_GATE_EXPECTED_PR` (empty when the generic gate is off): `[id, number, state, draft, head.sha, head.ref, head.repo.id, head.repo.full_name, base.sha, base.ref, base.repo.id, base.repo.full_name]`. Policies should validate it against their own initial and final PR reads so a temporary retarget during policy evaluation cannot authorize a different base. CI may still change between the final read and the GitHub merge API; use GitHub required checks for an atomic server-side enforcement guarantee.

The tool and stop hooks record a receipt after delivering context to the root agent. Once all required publication steps succeed, the action saves the last 200 distinct receipts, including the trigger, with the session. The default Actions artifacts, custom git refs and Actions cache all carry this checkpoint. When no artifact exists, the action can resume from a legacy cache visible to the trigger. Forked sessions start with their own receipts.

When the App opens a follow-up PR, its queued `code-review` check identifies the parent session. If CI pushes before the first review, the action recovers the handoff from the PR's first commit and completes that placeholder as neutral. Only the new head gets the review verdict. A manual dispatch can also retire a leftover placeholder without replacing the PR's saved session.

On an open PR or branch, skipping a queued run also requires a saved publication for the current head. A closed PR can acknowledge discussion without publishing a verdict, so reopening still allows a review. The subscription's replay cursor tracks transport progress independently. Simply receiving a webhook never acknowledges it.

New session artifacts expire after 1 day by default. When using the reusable workflow, set the repository Actions variable `REVIEW_SESSION_RETENTION_DAYS` to a positive whole number of days to keep them longer. Direct action callers can set `session-retention-days`. GitHub caps the requested retention at the repository limit. Invalid values warn and fall back to 1 day.

`session-data-storage` selects where snapshots live: `workflow-artifacts` (the default) keeps Actions artifacts, `git-refs` appends them to custom Git refs, and `github-actions-cache` uses the repository’s Actions cache. `session-data-storage-prefix` optionally overrides the backend prefix; the default and the final name depend on the backend:

| `session-data-storage` | Prefix meaning | Default prefix | Final name | Validation |
| --- | --- | --- | --- | --- |
| `workflow-artifacts` | artifact name prefix | `agent-session` | `<prefix>-<hash>` | letters, digits, `.`, `_`, `-` |
| `git-refs` | ref namespace | `agent-sessions` | `refs/<prefix>/<hash>` | a valid ref path, not under `refs/`, `heads/` or `tags/` |
| `github-actions-cache` | cache key prefix | `code-review` | `<prefix>-<model>-<session>:<run>` | letters, digits, `.`, `_`, `-` |

Snapshot pruning is best-effort: superseded artifacts under a custom prefix may remain until their retention expires.

Each run links this session in the job summary: the ref’s commit history for `git-refs`, a snapshot download for `workflow-artifacts`, and the cache key for `github-actions-cache`. The line appears only when the run saved or restored a session, so a skipped review adds nothing.

Public repositories require `encrypt-snapshots: "true"` for `git-refs`. With encryption off, the action verifies that the repository is private before restoring and again before saving. Custom refs do not trigger branch `push` workflows, but anyone with read access to the repository can fetch them. Git must resolve both fetch and push to the checked repository’s HTTPS URL.

Each changed Git snapshot appends a commit containing the complete session. A fork's first snapshot continues the commit of the session it forked from, so the child ref's history reaches the parent's commits and both refs store their shared chunks once.

The writer scans the current files on every save. It keeps compatible JSONL boundaries from the parent, including older one-line chunks and `check-runs.jsonl` receipts. New chunks group whole lines up to 4 MiB and try to keep nearby tool calls and replies together. A longer line gets its own chunk. Only lines over 16 MiB span chunks. An unfinished line can be regrouped as it grows.

Unencrypted Git snapshots use plaintext v2 below 128 MiB of original files. At or above that size, v4 stores each `sessions/**/*.jsonl` chunk as an independent level-3 zstd frame and targets 8 MiB for new chunks. The suffix `.<original byte count>.zst` records each boundary. A verified restore can cache the SHA-256 of the file prefix through each of the first 65,536 compressed chunks in the snapshot. When the prefix and chunk length still match on save, the writer can reuse the compressed blob from the restored commit without recompressing it. Receipts and other metadata stay readable. Compression provides no confidentiality. Upgrade all readers of a shared ref before writing v4. Existing v1, v2 and encrypted v3 snapshots remain readable, and older commits stay intact.

Encrypted snapshots use format v3: the manifest and compressed chunks are encrypted with AES-256-GCM using the same broker-derived repository key as encrypted artifacts. An unchanged chunk at the same path in the same session reuses its previous ciphertext. The plaintext manifest envelope records the lineage identity the chunks are sealed under, and a fork keeps its source's identity, so a fork's first save reuses the ciphertext it inherited and seals only what changed; envelopes without an identity fall back to the session's own. The envelope also binds that identity to the session key with a tag only a repository key holder can produce, and the encrypted manifest records the session it was sealed for, so a snapshot moved to another session's ref — or stripped of its envelope back to the legacy path — still refuses to open. Each new encryption uses a fresh nonce. File paths and plaintext digests are inside the encrypted manifest. Git object counts, ciphertext sizes and the reuse of unchanged blobs remain visible. The next run decrypts when necessary and reassembles each file, verifying its size and SHA-256 digest before Codex resumes. Plaintext v1/v2 snapshots remain readable. The stored format determines decryption, so a private repository can still restore an encrypted snapshot after turning encryption off.

Restore reads the ref at depth 1; when the ref is absent the action falls back to an artifact, then the legacy cache. Restore and save share a job-local Git object cache outside `CODEX_HOME`, so a save can reuse objects fetched during restore. A final cleanup step removes that cache even after a failed or skipped review. Codex receives its ordinary session JSONL and metadata files; the snapshot repository, cache path and encryption settings stay in the storage steps. Nothing in Git history is pruned, so all saved tool output remains available. Enabling encryption encrypts new snapshots only: plaintext snapshots already in the ref’s history remain readable. Keep a repository with such history private. `session-retention-days` applies only to artifact snapshots. Ref history grows with every changed save; changing the prefix starts a new namespace while leaving the old refs untouched. Switching back to `workflow-artifacts` restores the latest available artifact or legacy cache, and starts fresh if both have expired. Progress saved only in the ref stays there.

[Local storage, save and restore measurements](docs/session-ref-benchmark.md) compare plaintext and encrypted snapshots under the previous one-line-per-chunk layout using synthetic 1, 10 and 100 MiB sessions, with concurrency and compatibility checks.

`session-data-storage: github-actions-cache` uses a private repository’s Actions cache allowance for session snapshots. On a cache miss, the action looks for an existing session artifact. Self-hosted runners that share a session need the same absolute `runner.temp` path because Actions includes the snapshot paths in the cache version. GitHub lets a pull-request run restore caches from the default branch and its base branch. A cache written under `refs/pull/N/merge` is visible only to runs for that PR. The action marks child drafts ready once a default-branch cache children can restore regardless of their base holds the pending list, whether that is the fresh cache this run saved and verified or one it restored that already carried it. Use a shared backend when reviews on different refs must continue the same conversation. [Cache access restrictions](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache "Restrictions for accessing a cache · GitHub Docs").

Default-branch runs triggered by `pull_request_target` or `issue_comment` have read-only cache access by default. To select the cache backend for those events, grant `cache-mode: write` on the trusted calling job. If the runner omits `ACTIONS_CACHE_MODE`, the action cannot verify that setting before the review starts. Grant this access only when the code executed by the review is trusted. [Cache access in reusable workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#cache-access-in-reusable-workflows "Cache access in reusable workflows · GitHub Docs"). `encrypt-snapshots` is supported for `workflow-artifacts` and `git-refs`; the Actions cache backend remains private-only and rejects encryption.

Each review or custom task uploads its own `agent-debug-events-<job-check-run-id>` artifact. The job summary links directly to that artifact after a successful upload. To shorten retention, set the repository Actions variable `REVIEW_DEBUG_RETENTION_DAYS` to a positive whole number of days (for example, `7`), or set `debug-retention-days` when calling the action directly. Set either value to `0` to disable debug event retention without affecting session snapshots or review publication. The summary links to the job log and, when saved, the current session snapshot; neither is a substitute for the raw per-job debug event file. An invalid value skips the debug upload.

Artifact saves clear reasoning bodies from superseded context windows in an archive-only copy. Every saved thread keeps its required compaction checkpoint, guardian state and later records, including parent history still needed by an earlier fork. The cleanup keeps record identities, byte offsets and ordinals intact by replacing removed bodies with JSON whitespace; compressed artifacts shrink while uncompressed file lengths stay the same. Histories without a proven boundary stay intact. Old reasoning is no longer available for rewind or transcript inspection after restoring a cleaned snapshot. The running session and separately archived debug events are unchanged.

Anyone with read access to the repository can download its session and debug artifacts, which contain Codex conversations and tool output. Set `encrypt-snapshots` to have the action encrypt each artifact with AES-256-GCM; it is off by default, and needs a broker that serves `/snapshot-key`. The key comes from the broker, which derives it from the repository's numeric ID and its own secret: renaming the repository, reinstalling the App, or switching the provider or the model leaves older snapshots readable, while another repository's key cannot open them. If the current session fails authentication, the run stops before extraction. Restore the original key or delete the unreadable snapshot to resume reviews. A child review can start fresh if it cannot restore the parent session. Artifact snapshots saved before encryption restore as they were, and the next save of that session replaces the plaintext artifact, which pruning then removes like any older artifact; archives under the pre-rename `code-review-session-*` name remain downloadable until retention expires. To remove one sooner, delete the plaintext artifact from its workflow run after verifying the replacement. Restores follow the archive's own marker rather than the input, so turning `encrypt-snapshots` off stops new encryption without stranding what an earlier run encrypted. [GitHub artifact access](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)

The broker must return HTTP 200 with `Content-Type: text/event-stream`. The subscription holds one connection open until it ends, then retries with jittered backoff up to 30 seconds; an HTML error page, a minute without a ping, or a timeout before response headers cannot count as a healthy stream. Stopping the subscription also stops its curl, parser and retry timer.

Before reading GitHub state, the runner sends `HEAD` to the signed events URL. It retries an interrupted response or transient error once after one second unless `Retry-After` specifies a date or a longer delay. When the broker returns `X-Review-Replay-Cursor`, the runner sends that cursor as `Last-Event-ID` on the first SSE request and its retries. This also covers webhooks accepted while the first connection is down. If `HEAD` yields no usable cursor, replay starts at the first successful subscription that advertises one.

The runner advances the cursor only after a complete frame reaches the event log. The broker replays missing events in order before continuing live delivery. The hook sees only the recovered events. If the broker cannot replay the cursor, or catch-up does not finish before the final event scan, the run fails before publication. A quiet Stop scan must finish on the same caught-up connection that publication checks. The default broker retains up to 15 minutes, 512 frames and 8 MiB per repository. Replay cannot cover activity before the baseline or webhooks GitHub never delivered.

Older brokers that do not advertise replay still reconnect live-only. Their `subscription_recovery` reminders ask the review to reconcile current GitHub state instead of assuming missed events were replayed. When a hook sees both a disconnect and a reconnect in one batch, it only sends the reconnect reminder. Neither this fallback nor replay is an exactly-once guarantee.

A head pushed after Codex exits is handled by a subsequent workflow run. When the head moves during a review, the run still publishes checks for the commits it judged; only the PR review, reactions and publication checkpoint wait for that successor. The PR API can briefly report the previous head after a push. For open PRs, queued runs read the branch tip directly, and the publisher checks it again before submitting the review. A push after that check can still race the request, so the review is pinned to the commit it judged. Publication checks the current PR head and warns when the verdict omits it. Pushes that start no workflow still need an external wake-up trigger to guarantee a follow-up review. By default, an inline run yields only to another run of the same workflow ID, not a matching display name. If separate caller workflows review the same session, set `successor-workflow-ids: '[12345, 67890]'` on the callers to list the other workflow IDs in the repository that can take over that review.

On a merged or closed PR, the App can still answer comments and reviews and open follow-up PRs. It keeps commit checks but skips the PR review and leaves existing verdict reactions alone.

When the App approves a new PR head, it submits a fresh approval even if the review text is unchanged or empty. On a rerun, it skips an identical approval only if its latest formal review still approves that head and both the commit ID and hidden marker match. A new head alone does not trigger a repeat change request or comment.

Add `repository_dispatch: { types: [code-review] }` to also let the broker start a review when a base push leaves an approved PR conflicting. The dispatch identifies the PR in `client_payload.pr`.

Add `workflow_dispatch` to start a run by hand, and give it `pr` and `issue` inputs to name the target; with neither, it reviews the ref it was dispatched on. A pull request belongs in `pr`, because sessions are grouped by the number they act on: an `issue` input rejects a number the API reports as a pull request rather than running in that PR's group.

## Pushes

To also review pushes outside PRs, such as direct commits to `main`, add a `push` trigger. The reusable workflow keys the concurrency group by ref for pushes:

```yaml
on:
  push:
    branches: [main]
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review]
```

A push gets a `code-review` check run on its head commit. Certain fixes are committed to the branch, or opened as PRs when branch protection rejects them, and Codex comments on a commit only when someone has to act. Each branch keeps one session; set the `session-key` input to group reviews differently. A push whose final tree matches a merged PR head can reuse this App's latest PR verdict only when that review is bound to the exact head. Its `APPROVED` or `CHANGES_REQUESTED` state becomes the push head's check, and the session advances without another review. A successful commit check alone is insufficient: it only says that commit introduced no blocker. Verdicts without the publisher’s reviewed-head marker, as well as stale or dismissed verdicts, leave the push to its normal review.

Set the `service-tier` input to `ultrafast` (or another tier the model advertises) to have the provider run reviews on its fastest queue; it is opt-in, so evaluation runs and cost-sensitive consumers keep the provider default.

## Issues

Add an `issues` trigger to have issue activity start a session that acts on issues instead of reviewing them:

```yaml
on:
  issues:
```

A plain issue is not a review: the agent works on the default branch, keeps one session per issue, and decides for itself whether to check the claim, answer in the thread, open a PR, or leave it alone; labelling and classifying the issue is its work too, so the trigger delivers every issue event rather than filtering out the ones a run might act on. Such a run posts no check run and no verdict. Only issues from users with write access start a session: anyone else's activity still runs the authorization step, which skips the review job. On a closed issue, the reusable workflow skips `issues` events. A writer's `issue_comment` can still start the agent.

An active issue agent receives writer comments on its own issue. A queued run skips activity acknowledged by the session even when the default branch has advanced. On both issues and PRs, a newer edit covers older edits by the same sender to the same comment. If a queued edit matches an earlier revision followed by a different one in the same second, the action checks the current text on GitHub. It runs the agent if the text matches again or the read fails.

## PR conversations

Set `exclude-bots: true` on the reusable workflow to ignore triggers sent by bots. A person can still request help on a bot-authored PR. Live reviews keep push and CI updates while ignoring new bot comments and reviews.

If an independent workflow handles issues but the reviewer still answers PR comments, set `separate-issues: true` so an issue referencing the PR goes only to its own queue.

Set `separate-discussions: true` on the reusable workflow when the caller filters comments and reviews for explicit requests. The caller decides which messages qualify. Leave `authorize: true` to require write access. Each matching PR comment, inline comment or review gets a reply task in `discussion-<number>`, or `discussion-key-<key>` with an explicit `session-key`. The task shares the caller's queue with reviews and keeps its own session. It can answer a question on a closed PR without opening a check, submitting a review or merging. Automatic reviews still receive live pushes and CI updates. Discussion and issue tasks work from their triggering delivery so a later request can queue independently.

## Custom tasks

Set `override-instructions` to give Codex a complete task on the workflow's checkout. Both the action and reusable workflow accept it:

```yaml
- uses: promplate/code-review@main
  with:
    override-instructions: |
      Summarize the changes in the latest release for the Actions run.
```

A nonempty value replaces the built-in review or issue instructions and takes precedence over `instructions`. Codex receives the checkout and event context on each run, including when resuming a session. The action skips the review schema, check runs, PR review publication, reactions, and automatic merges. The closing message appears in the Actions summary. The task can still use the tools and credentials supplied to Codex, so set permissions and task instructions for what it may do. Use `setup` for tools it needs and `session-key` to continue a task across jobs. Each task job gets a separate session by default.

Custom tasks triggered by fork pull requests require the event sender to have write access to the base repository.

## Runtime

The action reuses `bun-version` from the runner or installs it, and uses Bun for the Codex launcher, the optional Langfuse hook and the snapshot archive, which is why it is installed before the first snapshot is restored. That install now runs before `setup`, so a setup that exports proxy settings or installs Bun itself no longer applies to it. An existing `codex` binary is reused; otherwise Bun installs `codex-version`, or the latest release when it is empty, inside the job's temp directory. The reviewer's `gh` MCP server starts a `gh-mcp` that is already on `PATH`, such as one a self-hosted runner provides, and otherwise bootstraps `uvx gh-mcp`; the action installs uv when either `uv` or `uvx` is missing from the runner's `PATH`. The cache defaults to the job's temp directory. Set `shared-uv-cache: true` to reuse the runner's uv cache. Since `uvx` runs the server from that cache, enable sharing only when every cache writer is trusted with the review credential. Installed tools and managed Python interpreters use the job's temp directory in both modes. The review prompt receives the installed versions rather than hard-coded versions. No separate Node.js installation is needed. Codex 0.169.0 skips an untrusted checkout's own `.codex/config.toml`, so a pull request cannot run the MCP servers it names, and its other executable settings stay disabled. Documentation fallback names come from the supplied config or the default branch as described above. Reusing an older binary does not apply this upgrade. The SSE subscriber works with Bash 3.2. GitHub's checkout, cache and artifact actions use their own Node 24 runtime; self-hosted runners must be version 2.327.1 or newer. The live log renders through `jq`, so the runner needs `jq` 1.6 or newer (Ubuntu 22.04 ships 1.6); the filters in `scripts/` have to stay compilable on it. This repository calls its own action and workflow with `$/`, which needs github.com and runner 2.336.0 or newer and follows whatever ref the calling workflow runs at; a consumer still references them as `promplate/code-review@<ref>`.

## Options

The App needs **Contents**, **Pull requests**, **Checks** and **Issues** write access for PR reviews. **Issues** write is required for the [PR-body and issue-comment reactions](https://docs.github.com/en/rest/reactions/reactions#create-reaction-for-an-issue), as well as opening issues for problems the reviewer cannot fix. The broker asks for whichever Issues level the installation grants, but Issues read-only cannot create issues or add and remove those reactions. A denied PR-body eyes reaction fails “Mark PR as reviewing” before Codex starts, and final verdict reactions also require write access.

PR conversation comments use the issue-comment endpoints, but [creating, editing and deleting them](https://docs.github.com/en/rest/issues/comments) also accept **Pull requests** write, which the App already requires. Issues read-only therefore does not itself prevent those PR comment operations; it still cannot support the complete PR review flow above.

`id-token: write` lets the job prove which repository it runs in, in exchange for an App token limited to that repository and without the `workflows` permission. Fixes touching `.github/workflows/` are report-only in both review and issue sessions: Codex describes the required changes for a maintainer to apply, including any dependent changes in other files. `actions: read` lets the job restore session artifacts and look up workflow runs. Grant the App **Actions** write access to let the broker prune superseded snapshots. The broker keeps that credential server-side, and without it each snapshot remains available until the expiration set at upload.

Leave `token-permissions` unset for normal reviews. The default App token retains `contents: write` to push commits and `pull_requests: write` to open PRs. To narrow a custom task's token, pass a complete JSON allowlist such as `token-permissions: '{"contents":"read"}'` to the action or reusable workflow. Omitted permissions are not requested. The broker must [confirm the exact grant](docs/broker-protocol.md#exchange-credentials) on every exchange. This is not a sandbox: it does not restrict the job's OIDC authority, Actions token or snapshot access. A read-only token cannot publish reviews or save `git-refs` snapshots.

To review as your own GitHub App, deploy a [compatible broker](docs/broker-protocol.md) with that App's credentials and set `with.broker` on the action or reusable workflow to its HTTPS origin, such as `https://review-broker.example.com`. Both default to `https://api.promplate.dev`. The action learns which login it acts as from the token it mints, so workflows never name the App.

If an older workflow still uses Promplate’s `workers.dev` or `review-broker.promplate.dev` endpoint, set `broker: https://api.promplate.dev` under `with`. This also overrides an old default in a pinned action. Upgrade a pinned reusable workflow first if it predates the [`broker` input](https://github.com/promplate/code-review/pull/94). Keep custom broker URLs unchanged.

Preview deployment notifications require a `deployment_status` webhook subscription, **Deployments** read access on the installation and a broker that relays those events. The default App subscribes to `deployment_status`. A review considers only terminal statuses for its current head.

A broker may return `{ "skip": true }` from its token endpoint to skip this invocation. The action sends `X-Review-Target: pull_request` for PR reviews and `other` for custom tasks or issue and branch work, so a broker can route those independently. Routing and any external execution service belong to the broker.

Choose a broker operator you trust: the job sends it a GitHub OIDC token with the broker URL as its audience, and trusts its installation token, event stream and snapshot keys. With `encrypt-snapshots` enabled, repository readers need the key to open an artifact saved by that run. The runner encrypts and decrypts the session locally, and the broker operator can derive the same key. The key is derived from the broker's `SNAPSHOT_KEY` secret, so keep it backed up and unchanged: a new secret makes existing encrypted snapshots unreadable. Reading an encrypted artifact takes the same derivation, `HMAC-SHA256(SNAPSHOT_KEY, "snapshot-key:<repository id>")`. With `encrypt-snapshots` on, a broker that does not serve `/snapshot-key` makes the action skip both uploads instead: nothing lands in the clear, and a review can still resume from an existing legacy snapshot, but new progress is only saved once the broker supplies a key.

Set `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and `LANGFUSE_BASE_URL` in the job's `env` to trace reviews to Langfuse with [langfuse/codex-observability-plugin](https://github.com/langfuse/codex-observability-plugin "Langfuse observability plugin for Codex").

`login/` serves the same device login in a browser, for whoever cannot install Codex themselves: `bun login/index.ts`, open the page, and copy the returned `auth.json` into the secret.

## Hosted execution

`scripts/hosted-review.sh` runs the same configuration, Codex invocation, live-event hooks, publication and merge helpers that the action calls. It runs inside a prepared Linux environment, with Bash 5.1+, Bun, Codex, uv, gh, git, jq, curl and file. The default GitHub MCP server starts an installed `gh-mcp` or falls back to `uvx`. The hosting service owns authorization, a serialized queue per repository/session, installation-token renewal, sandbox cleanup and durable session storage.

Run it from a full checkout of the scheduled PR head with the default branch fetched under `refs/remotes/origin/`. Supply these environment variables:

- `GITHUB_ACTION_PATH`: an absolute path to this repository at a pinned revision.
- `GITHUB_REPOSITORY`, `PR_NUMBER`, `HEAD_SHA`, `BOT_LOGIN`: the authorized repository, pull request, scheduled commit and GitHub App login.
- `CODEX_HOME`, `RUNNER_TEMP`, `GH_CONFIG_DIR`: isolated absolute paths for the session, this attempt and the repository-scoped `gh` credential.
- `GITHUB_EVENT_PATH`, `EVENT_NAME`, `ACTIVITY_ID`, `ACTIVITY_WRITER`: the verified webhook body, event name, stable delivery identity and permission result.
- `CODEX_CONFIG_FILE`, `CODEX_AUTH_FILE`: trusted configuration and credentials, unless supplied directly through `CODEX_CONFIG` and `CODEX_AUTH`.
- `DETAILS_URL`: the authenticated run page linked from the review check. `EVENTS_URL` supplies live SSE updates in the broker's existing format.

For conversations, verify the human sender's write access and set `ACTIVITY_WRITER=true`. Leave `CHECK_ID`, `FORK_KEY` and `OVERRIDE_INSTRUCTIONS` unset. The agent saves a closing summary and delivery receipt. Use the same finish step after persistence to release draft fix PRs.

- For a plain issue, check out the scheduled default branch commit. Set `ISSUE_NUMBER` and `SESSION_KEY=issue-<number>`. Leave `PR_NUMBER` unset and supply an opening, label or comment delivery for that issue.
- `REVIEW_REQUEST_ID` defaults to the original `ACTIVITY_ID`. If a retry has a new delivery ID, pass the original ID as `REVIEW_REQUEST_ID`. Legacy 40-character hexadecimal hashes can repeat, so supply a stable, unique `REVIEW_REQUEST_ID` on every attempt when using them. Only a successful retry of an unfinished request can release its drafts.
- For a PR request, use the scheduled PR head, `PR_NUMBER` and `SESSION_KEY=discussion-<number>`. Supply the author's comment or review delivery. Serialize with reviews of the same PR and set `REVIEW_SEPARATE_DISCUSSIONS=true` on those reviews so live hooks leave the conversation to the queue.

Hosted coordinators can set `REVIEW_FIX_MODE` on automatic PR reviews. Give the sandbox a GitHub App token with read-only Contents access, including on refresh. Keep Checks and Pull requests write access for publication and Issues write access for PR reactions.

- `once` sends the proposed Git objects for the reviewed head to `$RUNNER_TEMP/publish.js` over stdin. The coordinator must enforce the expected parent and a single ref update, even across retries. A separate draft can only create a new branch.
- `verify` reviews a fix and publishes findings and checks without changing code or merging.
- `report` skips automatic fixes but can still request a merge after successful publication. Both `once` and `report` delegate that final merge to the coordinator after the existing gates pass.

The helper prints the commit SHA on success and exits nonzero on rejection. Leave this option unset for other hosts, issue conversations and explicit PR requests.

Optional `CHECK_ID` reuses a check owned by the hosting service. `REVIEW_RUN_ID` and `REVIEW_RUN_ATTEMPT` identify an attempt for subscription recovery. `DEFAULT_BRANCH`, `SERVICE_TIER`, `EXTRA_INSTRUCTIONS`, `CATALOG` and `MODEL_CATALOG` use the same meanings as the action. To fork an opening review's conversation, restore its state into `$CODEX_HOME/fork` and set `FORK_KEY` to its session key.

To index the combined process log, redirect stdout and stderr to the same file with `> "$REVIEW_OUTPUT_LOG" 2>&1` and set `REVIEW_STEP_INDEX` to a fresh file path for the attempt. Export both paths. As each step starts, the entry appends a line of the form `<step> <byte-offset> <unix-milliseconds>` to the index. The offset points to the start of that step's output in the raw log; the timestamp is captured at the runner's actual transition.

The entry writes `$RUNNER_TEMP/result.json` with `status` (`completed`, `superseded`, `skipped` or `failed`), `headSha`, `currentHead`, `checkId` and `published`. A superseded result tells the scheduler which head needs another run. It never treats receiving an event as a completed publication. Persist `sessions/`, `last-thread-id` and `check-runs.jsonl` from `CODEX_HOME`, and save any refreshed `auth.json` back to the encrypted credential store. Auth belongs to the repository credential store, separately from conversation snapshots.

Hosted reviews use the same receipt and head checks as the action. A `synchronize` for an already published head is skipped unless this is the first `once` review of that head. For a verification scheduled by head, use `ACTIVITY_ID=head:<sha>` so the runner skips it if that head already has a published verdict. A fresh comment or edit on that head still starts a review.

For an automatic PR review, the host can set `ACTIVITY_BATCH_PATH` to a file containing a bounded, ordered JSON array of additional webhooks for that session. Each entry has `event`, a unique `delivery` (`webhook:<GitHub delivery ID>`), the original JSON text in `body` and a verified boolean `writer`. Legacy hashes stay out of batches because they can repeat. The trigger stays in the prompt. The hook reads the batch before live updates and applies the same filters and deduplication to both.

After publication, `result.json` can include `coveredDeliveries` for batch entries whose receipts survived the checkpoint. Only skip those queued jobs after saving the session for the published head. Leave everything else queued, including the entire batch if the attempt failed, was superseded or skipped the review.

After persisting a successful publication, call `scripts/finish-hosted-review.sh` with the same environment to mark any fix PRs ready and perform an approved merge. Save the updated pending-draft list afterward. This ordering lets the child review restore its opening conversation before it starts and keeps the merged review's session durable. Stop the sandbox in a `finally` block, including after command failure, and inspect the command's exit code.

### Hosted metadata tracing (PoC)

A host can enable the metadata-only relay with `REVIEW_TRACE_RELAY_URL`, `REVIEW_TRACE_RELAY_TOKEN`, `REVIEW_TRACE_RUN_STARTED_AT` and `REVIEW_TRACE_RELAY_EXPIRES_AT`. Times accept ISO timestamps or Unix milliseconds. The URL must use HTTPS (HTTP is allowed only for loopback tests). The token is a short-lived capability issued for this run/attempt; Langfuse project credentials belong exclusively to the hosting server. The host must mask the relay token in process logs and exclude it from session snapshots.

`review-trace.mjs` hooks `PostToolUse` and `Stop`, with one final flush after Codex exits. It sends `{version:1, events:[...]}` batches of up to 32 events/64 KiB and accepts only HTTP 202 as acknowledgement of durable server-side receipt. Each event contains its kind (`turn`, `generation`, `tool`), pseudonymous event/session/turn/call identifiers, start/end times in milliseconds, result status, and optional model, token counts or tool name. Prompt history, reasoning, tool arguments, tool outputs, arbitrary metadata and error text are never copied into events. The server must independently validate and project the fields and choose the trace, destination and credential source from its authorized run context.

The model is the requested `turn_context.model`; a provider's internal retry/fallback count or actual serving model cannot be inferred from rollout logs. Usage comes from each observable generation's `last_token_usage`, excluding the restored session's cumulative totals. Durations cover observable rollout spans, not exact provider HTTP latency. Missing outcome information remains `unknown`. A restored transcript's byte baseline and the run start cutoff exclude previous work; a new run may continue the same session without importing its historical events.

The collector also recognizes persisted tool lifecycle items, including Code Mode commands and MCP calls without their own model-issued `function_call`. A completion-only item uses its explicit call ID and measured start/end times; matching model and lifecycle records produce one tool event. These fixtures follow [Codex 0.171's rollout policy](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/rollout/src/policy.rs) and [tool item schema](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/protocol/src/items.rs). Fresh non-ephemeral `codex exec` threads use paginated history. A restored legacy thread can omit internal command events; the collector cannot recover events Codex never persisted, and does not guess their turn identity from the differently shaped exec output stream.

Safe metadata and delivery receipts live only under `$RUNNER_TEMP/review-trace`, never in the persisted Codex session. Retries preserve event IDs, honor `Retry-After`, stop at expiry or authorization failure, and cannot block the review's result. The whole run is bounded to 4096 events, including acknowledged events. Each invocation reads at most 128 MiB across up to 512 rollout files; final flush prioritizes previously observed active transcripts, skips unchanged restored files, and seeks beyond restored history even when it exceeds 128 MiB. A 15-second final-flush budget covers lock acquisition, discovery, parsing and delivery together. Oversized records are discarded while streaming. Unique lock markers include the owner process ID; a confirmed terminated owner can be recovered immediately, while final flush waits within its budget for a live owner to release. Lock age alone never permits takeover. Unknown ownership, permission errors or a reused PID are treated conservatively and may leave metadata undelivered when the budget expires. Killing the sandbox can also lose unacknowledged telemetry; this PoC does not claim durable collection after VM loss. The relay must label sandbox telemetry as untrusted, rate-limit it, and report export failures separately from review success.

Relay mode disables the stock Langfuse plugin and recognized exporter entrypoints, forces `TRACE_TO_LANGFUSE=false`, and removes Langfuse key environment variables both during configuration and at the start of the separate run step. Unrelated hooks remain intact even when their checkout path mentions Langfuse or Codex. Other callers keep their existing opt-in plugin behavior. Run `bun test scripts/review-trace.test.ts` for simulated-receiver checks, and the hosted relay tests in `scripts/hosted-review.test.ts` for launcher integration, including fresh-shell Actions credential isolation. Deploying this mode requires a pinned runner revision containing these changes as well as the server relay; setting environment variables alone does not upgrade an older runner.
