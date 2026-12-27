# Session ref storage: local cost and compatibility

Measured on 2026-12-01. This compares PR #206 at
`7d9d99e14feed037ab7a4d3559f36c64648a4fb0` with the job-local object cache
and optional encrypted Git encoding added on top of it.

The agent still reads and writes ordinary Codex session files. Ref names,
manifests, chunks, ciphertext and Git metadata belong to the action's storage
implementation. The benchmark verifies the complete restored file list and
SHA-256 of every file, including all historical tool output.

## Method

- Linux 6.18.64 x86-64, AMD EPYC 9V74, Bun 1.4.4, Git 2.56.1.
- Isolated local bare repositories reached through `file://`; encrypted runs use
  a loopback mock of the existing OIDC/broker key exchange and a synthetic key.
  No production session or GitHub data ref is used.
- One 1, 10 or 100 MiB rollout, plus an empty JSONL file, `last-thread-id` and
  a CRLF-terminated `check-runs.jsonl`. Each 4 KiB rollout record contains a
  Unicode prefix, deterministic pseudo-random base64 and repeated tool output.
- Each sample starts with an empty job object cache, restores a snapshot,
  appends 64 KiB and saves against the commit actually restored. The modified
  implementations share that sample's object cache between restore and save;
  the baseline creates separate temporary object databases.
- Three restore/save pairs per case. The 10 MiB case continues to ten appends,
  so it retains **eleven snapshots**, including the initial save. The 1 and
  100 MiB cases retain four snapshots. A final cold restore verifies each case
  again: **36 byte-exact restores** in total.
- Initial save is one observation. Restore/save tables give the median and
  observed range, in seconds. OS caches are warm; implementations run serially,
  with their order rotated across input sizes. These are descriptive local
  measurements, not estimates of GitHub network latency or billing.
- Remote object storage is the sum of file lengths under the bare repository's
  `objects` directory, including packs and indexes. It excludes temporary
  staging and job caches. Both the observed total and a total after explicit
  local `git gc --prune=now` are shown. The latter does not assume GitHub runs
  GC on the same schedule. Neither number is filesystem allocated blocks or
  network traffic. CPU time and peak memory were not collected on this host.

## Save and restore time

| Initial rollout | Implementation | Initial save | Restore: median (range) | Append save: median (range) |
| --- | --- | ---: | ---: | ---: |
| 1 MiB | Baseline plaintext | 0.250 | 0.133 (0.128–0.149) | 0.193 (0.184–0.236) |
| 1 MiB | Cached plaintext | 0.218 | 0.138 (0.133–0.165) | 0.181 (0.172–0.188) |
| 1 MiB | Cached encrypted | 0.322 | 0.149 (0.143–0.156) | 0.290 (0.244–0.292) |
| 10 MiB | Baseline plaintext | 1.133 | 0.219 (0.213–0.226) | 0.470 (0.400–0.484) |
| 10 MiB | Cached plaintext | 1.110 | 0.240 (0.235–0.338) | 0.407 (0.390–0.412) |
| 10 MiB | Cached encrypted | 1.401 | 0.435 (0.423–0.440) | 0.664 (0.651–0.776) |
| 100 MiB | Baseline plaintext | 9.250 | 1.450 (1.388–1.605) | 3.037 (2.715–3.051) |
| 100 MiB | Cached plaintext | 8.128 | 1.435 (1.204–1.520) | 2.119 (2.105–2.157) |
| 100 MiB | Cached encrypted | 10.500 | 2.690 (2.538–2.875) | 4.000 (3.937–4.244) |

All 27 measured pairs performed one fetch during restore. The baseline also
fetched during all nine saves; both modified implementations performed **zero
save-time fetches** in their eighteen saves. Each operation still queries the
remote ref. The cache never supplies an expected tip or replaces the push lease.

For the 100 MiB plaintext case, median append-save time fell from 3.037 to
2.119 seconds, about 30%. Cold restore was effectively unchanged. Initial-save
variation is not an object-cache benefit: there is no previous snapshot to fetch.
The more direct result is elimination of the redundant fetch; local filesystem
timings should not be extrapolated to a particular GitHub runner or network.

## Retained object storage

MiB means 1,048,576 bytes. Every retained commit remains reachable.

| Initial rollout | Implementation | Snapshots | Before local GC, MiB | After local GC, MiB | Reachable objects |
| --- | --- | ---: | ---: | ---: | ---: |
| 1 MiB | Baseline plaintext | 4 | 0.485 | 0.462 | 328 |
| 1 MiB | Cached plaintext | 4 | 0.485 | 0.462 | 328 |
| 1 MiB | Cached encrypted | 4 | 0.665 | 0.616 | 323 |
| 10 MiB | Baseline plaintext | 11 | 4.714 | 4.096 | 2,779 |
| 10 MiB | Cached plaintext | 11 | 4.714 | 4.096 | 2,779 |
| 10 MiB | Cached encrypted | 11 | 8.539 | 6.883 | 2,767 |
| 100 MiB | Baseline plaintext | 4 | 40.255 | 38.563 | 25,672 |
| 100 MiB | Cached plaintext | 4 | 40.254 | 38.563 | 25,672 |
| 100 MiB | Cached encrypted | 4 | 56.679 | 51.930 | 25,667 |

The cache does not change the plaintext storage representation. The tiny byte
differences between plaintext runs come from independently created commits and
packs, not reduced session contents.

Each measured series appends to one session. Git can also delta-compress
similar plaintext blobs across refs when packing, even if the commits have no
common parent. The benchmark does not measure packed sizes across forks.

Within a session, unchanged chunks at the same path keep their original
ciphertext. A fork encrypts inherited chunks again on its first save, so
they occupy separate Git objects. Changed chunks and the complete changed
manifest receive fresh randomized encryption. In the 10 MiB, eleven-snapshot
case, encrypted objects occupy 6.883 MiB after local GC versus 4.096 MiB for plaintext. At
100 MiB and four snapshots, the corresponding totals are 51.930 and 38.563 MiB.
Ciphertext does not retain plaintext's cross-object compression opportunities,
and each changed encrypted manifest remains in history.

Saving still scans and rebuilds the complete session tree. Incremental object
reuse does not make this an O(appended bytes) encoder. The encrypted manifest
also grows with the number of chunks. A persistent hierarchical manifest or
larger chunk target could be evaluated separately if small records or long
histories dominate production costs; this change preserves the existing
line-based format and keeps that tuning outside the prototype.

## Correctness and compatibility checks

The accompanying tests exercise real local Git operations, not a mocked push:

- Two writers restored from one tip: only one advances that session; the loser
  reports `saved=false`. Four independent session keys save concurrently.
- A successful push with a lost acknowledgement is recognized without a second
  push. Removed or incomplete object caches recover through a fresh fetch.
- JSONL with Unicode, CRLF, unknown records, an unfinished last record and
  arbitrary bytes restores exactly. Storage metadata never appears in the
  agent's restored directory.
- A 100 MiB + 17 byte record without a newline restores exactly in plaintext
  and encrypted modes; its pieces and all stored blobs stay below 100 MiB.
  This boundary fixture is separate from the timing workload above.
- Git formats v1 and v2 remain readable; v2 can migrate to encrypted v3. Frozen
  independently generated `CRSNP0` and `CRSNP1` archives still restore through
  the shared encryption helpers. Restore selects decryption from the stored
  format even when new encryption is disabled.
- A wrong key, wrong session identity or corrupted encrypted object publishes
  no partial session. Unchanged encrypted snapshots reuse both ciphertext and
  manifest and do not append a commit.
- Workflow checks cover ordinary and fork recovery, persistence before Draft
  readiness, plaintext visibility checks and final cache cleanup.

These local tests do not reproduce GitHub's workflow event delivery. The ref
namespace remains `refs/<prefix>/<hash>`, with `heads` and `tags` rejected; this
change does not switch storage to branches. The pre-existing PR records a
temporary-repository custom-ref event smoke test, but this benchmark makes no
new claim of a live GitHub recursion test.

Encryption protects new snapshots. Previously committed plaintext remains in
Git history. History retention and any future garbage-collection policy remain
separate from byte-exact recovery.

## Reproduce

Run from the implementation checkout, with Bun, Git, jq and the shell utilities
used by the action on `PATH`:

```sh
git worktree add --detach ../code-review-baseline 7d9d99e14feed037ab7a4d3559f36c64648a4fb0
bun scripts/bench-session-ref.ts --baseline=../code-review-baseline --sizes=1,10,100 --repeats=3 --updates=10 --output=/tmp/session-ref-benchmark.json
bun test scripts
```

The benchmark writes individual timings, object byte counts, fetch counts,
environment details and source fingerprints as JSON. Encryption uses fresh
nonces, so ciphertext hashes and exact packed byte counts vary between runs.

The current script also records `chunk_count` at the final commit and times
two cold restores of that same commit in `final_restore`. Compare `before_gc`
with `after_gc` because Git can unpack small pushes into loose objects that
the remote must repack during fetch. Both timings include the fetch.

Measured source SHA-256 values, recorded by the run at
`62d8d2ba43e5d75dcd9e311b7f344f92338faa0e`. The branch has advanced past that
commit, so these identify the measured source rather than the branch head.

| File | SHA-256 |
| --- | --- |
| `scripts/session-ref.sh` | `1189955f910e85d735f26c945a463bf11b161a24af9679596e6e7af181849612` |
| `scripts/session-ref-crypto.ts` | `9927aa28b1d48efedd84b3317bf6c9db137a7c320d7537715588af52c246a64d` |
| `scripts/snapshot-crypto.ts` | `683cbb6d83ff15dabebf24edf5f23cad2bd2ba77e0e3f32e6a527ba7fc7a95a0` |
