# Session Git storage: local benchmark

The prototype retains the complete session and stores the existing compressed archive on a dedicated Git branch. This benchmark measures that path with synthetic data and local Git. It does **not** measure GitHub Actions artifact latency, GitHub network throughput, or GitHub's garbage-collection schedule.

## Reproduce

Run from the repository root with Bun, Git, Bash, tar, curl and jq installed:

```sh
bun scripts/bench-session-git.ts > session-git-benchmark.json
bun scripts/bench-session-git.ts --git-compression=default > session-git-baseline.json
bun scripts/bench-session-git.ts --sizes=100 --profiles=mixed --repeats=3 --updates=1 --git-compression=0 > session-git-zero.json
bun scripts/bench-session-git.ts --sizes=100 --profiles=mixed --repeats=3 --updates=1 --git-compression=default > session-git-default.json
```

Omitting `--git-compression` uses the implementation's current configuration. The selected implementation sets `core.compression=0` and `pack.compression=0` in its isolated client repository: the archives have already been gzip-compressed, and may also be encrypted. An explicit `default` removes these two overrides for comparison. The server's configuration is unchanged in the A/B experiment. Explicit overrides initialize the client configuration outside the timer; the original full matrix included that one-time helper setup.

The first full matrix below was collected before selecting compression level 0. Its smaller-size latency figures are **Git-default baselines**, not measurements of the final optimization. The final setting was verified with the separate 100 MiB A/B experiment below.

## Workload and measurement

- Environment: Linux 6.18.57, AMD EPYC 9V74 80-Core Processor, Bun 1.4.5, Git 2.56.1.
- Transport: `file://` to a private bare repository, with partial-clone filtering enabled. The encryption key service and OIDC endpoint are synthetic loopback fixtures. No production session or credential is used.
- `mixed`: each tool output combines equal JavaScript string lengths of repeated command/grep text and independent deterministic PRNG base64. UTF-8 text includes Chinese and emoji. This is a controlled entropy mixture, not a production compression estimate.
- `repetitive`: mostly repeated command/grep output, deliberately providing a compression lower bound. It should not be used to predict real session storage.
- Both workloads contain complete JSONL records, historic reasoning, a compaction checkpoint, a parent/child history reference, mixed LF/CRLF line endings, a last-thread ID, check history, and publication/delivery receipts. The generator finishes the last record, so actual raw sizes slightly exceed the nominal targets.
- Each latency case publishes three generations: the first save and two replacements, appending one small tool-result record before each save. Every restore uses a fresh Git object cache. OS filesystem caches are warm. Source generation and SHA-256 verification are outside the timer.
- Save time is `snapshot.sh save` (tar/gzip and optional encryption) plus `session-git.sh save` (including durable-state verification). Restore time is `session-git.sh load` plus `snapshot.sh load`. These figures exclude CI queueing, runtime installation and source checkout.
- Every successful round trip compares the full relative-file list, byte lengths and SHA-256 hashes of every source/restored file. All 36 full-matrix and all 12 A/B round trips passed.
- Tables report the median of three samples, followed by the observed minimum–maximum range. Three samples are descriptive; they do not establish p95 or statistical confidence. Per-phase medians need not sum to the median total.

## Full matrix before the compression optimization

Times are milliseconds. Raw and archive sizes describe the third saved generation; 1 MiB = 1,048,576 bytes.

| Profile | Raw MiB | Archive format | Archive MiB | Save median (range), ms | Restore median (range), ms |
| --- | ---: | --- | ---: | ---: | ---: |
| mixed | 1.023 | Plaintext | 0.36173 | 145.48 (141.47–159.40) | 106.99 (97.64–123.10) |
| mixed | 1.023 | AES-256-GCM | 0.36176 | 167.10 (163.36–249.81) | 126.30 (126.10–156.47) |
| mixed | 10.013 | Plaintext | 3.53354 | 723.77 (616.15–738.70) | 318.85 (314.14–371.42) |
| mixed | 10.013 | AES-256-GCM | 3.53357 | 642.78 (596.32–673.34) | 306.88 (285.23–336.08) |
| mixed | 100.007 | Plaintext | 35.28433 | 7,351.88 (5,839.51–7,869.17) | 2,723.70 (2,570.08–2,797.76) |
| mixed | 100.007 | AES-256-GCM | 35.28435 | 7,888.06 (5,466.57–8,140.57) | 2,085.09 (2,078.92–2,349.04) |
| repetitive | 1.008 | Plaintext | 0.00536 | 87.18 (84.80–175.76) | 84.81 (83.09–178.71) |
| repetitive | 1.008 | AES-256-GCM | 0.00539 | 113.28 (108.35–127.19) | 114.37 (112.56–116.13) |
| repetitive | 10.005 | Plaintext | 0.04220 | 141.65 (116.40–155.05) | 124.61 (119.87–128.25) |
| repetitive | 10.005 | AES-256-GCM | 0.04223 | 190.97 (179.92–195.71) | 161.81 (149.41–406.23) |
| repetitive | 100.013 | Plaintext | 0.40854 | 580.21 (559.97–713.89) | 494.58 (444.13–577.45) |
| repetitive | 100.013 | AES-256-GCM | 0.40857 | 637.60 (613.60–684.13) | 558.18 (489.66–570.69) |

The 100 MiB mixed archive is about 35.28 MiB and exercises the 32 MiB chunk boundary. The complete uncompressed session is retained; the size reduction comes from gzip alone.

## Compression A/B and selected setting

These runs repeated the 100 MiB mixed workload with three samples per format/setting. The order was level 0 first, then Git default; it was not randomized. Both use warm OS caches and cold Git object caches. For explicit overrides, client configuration is initialized outside the timer, then all client objects are removed before the timed call. Thus these A/B numbers should be compared with each other, rather than treating differences from the preceding matrix as additional improvement.

| Archive format | Client Git compression | Git save median (range), ms | Total save median (range), ms | Total restore median (range), ms |
| --- | --- | ---: | ---: | ---: |
| Plaintext | Git default | 4,753.43 (3,325.76–4,994.97) | 6,855.56 (5,583.04–7,073.57) | 2,710.43 (2,671.24–2,746.99) |
| Plaintext | 0 (selected) | 3,215.30 (1,720.36–3,786.99) | 5,506.25 (4,195.54–6,135.13) | 2,768.16 (2,455.38–2,876.97) |
| AES-256-GCM | Git default | 4,173.17 (3,015.71–4,293.45) | 6,357.84 (5,546.82–6,532.85) | 2,116.93 (2,000.42–2,274.34) |
| AES-256-GCM | 0 (selected) | 2,560.44 (1,450.67–2,841.81) | 4,761.27 (3,627.37–5,031.68) | 2,079.42 (2,006.96–2,082.77) |

Plaintext: Git save fell **32.4%**; total save fell **19.7%**. AES-256-GCM: Git save fell **38.6%**; total save fell **25.1%**. Restore medians moved only about 2%; this experiment does not establish a restore-speed improvement.

The single-generation 10 MiB control cases used the same default-configured local server. Remote object-file totals differed by only 44 bytes (plaintext) and 1 byte (encrypted) between the two client settings. This compares stored object files, not transferred network bytes. This is a Git storage setting; snapshot compression/encryption and the 32 MiB chunk boundary are unchanged.

The selected setting's individual total-save samples were 4,195.54 / 5,506.25 / 6,135.13 ms for plaintext and 3,627.37 / 4,761.27 / 5,031.68 ms for encrypted snapshots. The first sample creates a session; the next two replace it. They should not be read as three identical empty-repository uploads.

## Repeated saves and garbage collection

The following full-matrix control used a 10 MiB mixed session, ten small appended updates and Git's default compression. Automatic server GC was disabled so the accumulation could be measured. “Object files” sums regular files' `stat.size` under the bare remote's `objects/`; it is **not** filesystem allocated-block usage. “Reachable bytes” sums Git's uncompressed object sizes reachable from refs.

| Archive format | Saves | Reachable commits | Reachable object bytes | Object-file bytes before GC | Object-file bytes after local GC | GC time, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Plaintext | 10 | 1 | 3,705,887 | 36,791,004 | 3,680,160 | 227.04 |
| AES-256-GCM | 10 | 1 | 3,705,924 | 37,069,177 | 3,709,749 | 124.22 |

After ten encrypted saves, current reachable state remains one commit and about 3.53 MiB of objects, but object files occupy about 35.35 MiB before collection. A local `git reflog expire --expire=now --all` followed by `git gc --prune=now` reduces that to about 3.54 MiB. Replacing the parentless branch limits **reachable history**; it does not make old encrypted objects disappear immediately. GitHub's retention and GC timing were not measured and are not promised by this prototype.

The raw JSON also records every intermediate object-file total and save time. This is why an ordinary parent-linked commit history is avoided for the store: each newly encrypted archive changes completely even when the logical update is small.

## Fetch isolation

The baseline isolation fixture stored an encrypted 1 MiB mixed session alongside an encrypted 100 MiB mixed session:

- Requested archive: **379,223 bytes**.
- Unrelated large archive: **36,998,215 bytes**.
- Cold reader's object-file total after loading the small session: **383,744 bytes**.
- Local Git load time: **117.30 ms**.

The cold fetch retained the target's archive plus tree/manifest/pack overhead, without downloading the unrelated large archive. Object-cache inspection used filesystem sizes and did not lazily fetch missing objects just to count them. This measures the session helper; workflow checkout filtering is covered separately by the recovery tests.

## Interpretation

This provides a measured local storage and CPU/I/O baseline, plus evidence that archives are restored byte for byte and unrelated session blobs are excluded from a cold restore. It does not establish how much faster or slower this will be than Actions artifacts over a real network. GitHub latency, permission/ruleset enforcement and server-side cleanup still require a live integration run.
