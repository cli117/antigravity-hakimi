# Hakimi Meter — Cross-OS Antigravity Telemetry Daemon & CLI (`v2.0.0`)

Standalone, zero-dependency, cross-OS (**Linux / macOS / Windows**, Node.js `>= 18`) telemetry core extracted from `cli117/antigravity-hakimi` without Electron bundling, ASAR injection, macOS codesigning, or binary patching.

## Highlights
- **100% App-Independent & Cross-OS**: Runs identically on Ubuntu/Linux, macOS, and Windows via Node.js built-ins only (`0` npm dependencies). Strictly read-only on `~/.gemini`.
- **Radical Code Compression**: Pruned from `94,196` repo LOC (`26,946` core+renderer LOC) down to **`1,820` production LOC** across 7 modules (`-98.07%` vs repo, `-93.25%` vs core+renderer).
- **100x+ Incremental Performance & >10x Memory Reduction**: Replaces 1,000-slot FIFO cache thrashing and whole-file `JSON.parse` with a 64 KiB streaming buffer, SIMD needle pre-filter, and persistent byte-offset index (`hakimi_index_v1.json`).
- **Offline Web Dashboard + Terminal CLI + HTTP/SSE API**: 52-week pure-token activity heatmap, model breakdown, cache hit rate, weekly/5h quota-cycle attribution (with cross-device drop filtering & live/transcript deduplication), and real-time SSE streaming.
- **Property-Based Invariant Proofs**: Verified by seeded generative tests covering crash recovery, arbitrary mid-UTF8/>64 KiB chunk splits, deduplication idempotency, and quota-cycle attribution bounds.

## Quick Start

```bash
# Terminal summary (incremental, ~75 ms on 9,200+ transcripts)
node bin/hakimi-meter.js status
node bin/hakimi-meter.js status --json

# Terminal ASCII activity heatmap (last 12 weeks)
node bin/hakimi-meter.js heatmap --weeks 12

# Quota-cycle summary
node bin/hakimi-meter.js quota --json

# Start headless loopback daemon + offline Web Dashboard (http://127.0.0.1:18797/)
node bin/hakimi-meter.js serve --host 127.0.0.1 --port 18797 --interval 15
```

## HTTP + SSE API (`127.0.0.1:18797`)
- `GET /` — Offline dark-mode Web Dashboard (zero CDN calls)
- `GET /api/v1/health` — Daemon uptime, RSS, platform, SSE clients, scan stats
- `GET /api/v1/metrics` — Instant cached snapshot (`?refresh=1` incremental, `?full=1` full rescan; singleflight coalesced)
- `GET /api/v1/events` — Server-Sent Events stream (`metrics` + `quota` push, 25s heartbeat)
- `GET /api/v1/quota-cycles` — Quota-cycle & local-share attribution summary
- `POST /api/v1/quota-cycles/{observe,config,reset}` — Requires `Content-Type: application/json` and loopback `Origin`

## Verification & Benchmarks

```bash
npm test          # 18/18 suites (behavior + 830+ randomized property fuzz cases)
npm run bench:ci  # Synthetic 12 MiB / 10k-step deterministic benchmark
npm run bench     # Full benchmark including real ~/.gemini comparison -> benchmarks/baselines/cross_os_core.json
```

See `benchmarks/baselines/old_baseline.json` and `benchmarks/baselines/cross_os_core.json` for exact reproducible `old vs new` measurements.
