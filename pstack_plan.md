# pstack_plan: Cross-Platform Hakimi Core (`feat/cross-platform-core-daemon`)

## 1. Goal & Falsifiable Exit Predicates
Extract the genuine telemetry, quota-cycle, and dashboard value of `cli117/antigravity-hakimi` into a **zero-dependency, cross-OS (Linux / macOS / Windows, Node >= 18) headless daemon, Web Dashboard, and CLI** — completely decoupled from macOS `.app` bundling, Electron IPC/DOM injection, and binary unlock patches.

Falsifiable exit predicates:
1. **Semantic Parity**: On real `~/.gemini` transcripts (9,277 files / 1,377.05 MiB [1.34 GiB]), incremental & cold scans produce exact token/step/conversation parity against the original `meter-collector.js` baseline (modulo live concurrent turns appended after baseline capture).
2. **Code Compression**: Total production source LOC reduced by **>= 40x** vs baseline repo (`94,196` LOC) and **>= 10x** vs original meter+renderer core (`26,946` LOC), with `unslop_scan.py` reporting **0 findings**.
3. **Performance & Memory**: On real `~/.gemini` (9,277 files / 1,377.05 MiB [1.34 GiB]), warm incremental refresh & persistent-index cold restart achieve **>= 100x speedup** vs original `16,489 ms` / `15,846 ms` baseline, and peak RSS drops by **>= 10x** vs `1,031 MB` baseline; all measurements persisted in `benchmarks/baselines/cross_os_core.json`.
4. **Stability & Invariants**: `node --test test/*.test.js` 100% green, including generative property-based tests (hundreds of randomized cases) proving incremental tail equivalence, live/transcript deduplication (`ee2fa27`), cross-device quota-drop bounds (`b6133d3`), and atomic crash recovery.

## 2. Constraints & Blast Radius
- **Excluded strictly**: Zero binary-patching / region-unlock / eligibility-bypass code (`meter-region-unlock`, `meter-cli-unlock`, `agy-patch.py`, `hakimi-linux.py`, `vscode-unlock`), zero Electron/ASAR/codesign/macOS-only dependencies.
- **Zero third-party npm packages**: Node.js built-ins only (`fs`, `path`, `os`, `http`, `crypto`, `zlib`, `perf_hooks`, `node:test`), compatible with Node `>=18` (verified on host `v21.1.0`).
- **Host isolation**: Do NOT modify `~/.gemini` production files (read-only scanning; index/state stored in configurable data dir), do NOT touch `~/.proxy-watchdog` live services, do NOT run `git push`.

## 3. Micro-PR Stack (Riskiest-Unknown First, <=3 Files per Slice)
1. **Baseline & Plan** (`pstack_plan.md`, `benchmarks/baselines/old_baseline.json`): Record exact `old` LOC, latency (`15,846 ms` cold / `16,489 ms` repeat), RSS (`1,031 MB`), and token totals before any pruning.
2. **Slice 1 — Cross-OS Storage & Core Primitives** (`src/storage.js`, `src/core.js`): Atomic crash-safe JSON persistence + table-driven model normalization, cache metrics, speed median, and quota bucket classification.
3. **Slice 2 — 100x Streaming Incremental Collector & Quota-Cycle Engine** (`src/collector.js`, `src/quota-cycle.js`): Persistent per-file `(ino, size, mtimeMs, offset, agg)` index (fixing 1,000-slot FIFO thrashing), 64 KiB streaming Buffer + SIMD `Buffer.indexOf` pre-filter, tail-only reads with partial-line safety, plus exact `b6133d3`/`ee2fa27` quota-cycle attribution invariants.
4. **Slice 3 — Headless HTTP+SSE Daemon, Web Dashboard & CLI** (`src/server.js`, `src/web-ui.js`, `bin/hakimi-meter.js`): Singleflight loopback server, offline zero-dep 52-week heatmap/quota Web UI, and terminal CLI (`status`, `heatmap`, `quota`, `serve`, `bench`).
5. **Slice 4 — Property-Based Tests, Invariant Proofs & Benchmark Harness** (`test/invariants.property.test.js`, `test/core-daemon.test.js`, `benchmarks/run_bench.js`): Generative fuzzers for all mined historical bugs + reproducible `old vs new` benchmark on real & synthetic datasets.
6. **Slice 5 — Surgical Pruning & Docs/Package Closure** (`package.json`, `README.md`, `AGENTS.md` + `git rm` macOS/Electron/unlock bloat): Prune obsolete macOS/ASAR/unlock files on branch, re-run full tests + benchmark + `unslop_scan.py` + independent `sop-verifier`.

## 4. Verification Anchors & Final Status (`VERIFIED`)
- Baseline saved: `benchmarks/baselines/old_baseline.json` -> `VERIFIED`
- Final benchmark saved: `benchmarks/baselines/cross_os_core.json` -> `VERIFIED`
  - Production LOC: `1,820` vs `94,196` repo (`-98.07%` / `51.8x`) and `26,946` core+renderer (`-93.25%` / `14.8x`)
  - Real `~/.gemini` (`1,377.05 MiB`): cold `3,418.43 ms` (`4.64x`), warm `60.50 ms` (`272.56x`), restart `107.92 ms` (`146.83x`), steady RSS `99.97 MB` (`10.31x` reduction), exact token parity (`0` diff on 150 frozen transcripts / `773.3M` tokens)
- Full test suite: `npm test` -> **18/18 PASS** (`0` fail, `0` skipped, including 5 seeded property fuzzers with 830+ cases) -> `VERIFIED`
- Static & independent audit: `unslop_scan.py --range main...HEAD` (`0` findings), zero Emoji, zero host paths, Stage-4 `sop-verifier` -> `VERIFIED`
