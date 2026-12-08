# AGENTS.md — Cross-Platform Hakimi Core (`feat/cross-platform-core-daemon`)

Minimal inverted-pyramid rules for the standalone cross-OS telemetry core.

## Core Invariants
1. **Zero external dependencies, zero Electron, zero macOS-only assumptions**: Node.js `>=18` built-ins only (`fs`, `path`, `os`, `http`, `crypto`, `perf_hooks`, `node:test`). All paths go through `src/core/storage.js:resolveDataDirs()`.
2. **Read-only on `~/.gemini`**: Never write inside `~/.gemini/antigravity*`. Store index & quota state strictly in `stateDir` (`HAKIMI_STATE_DIR` or platform default) via `atomicWriteJsonSync()`.
3. **Zero binary patching or official-app modification**: No ASAR injection, no codesigning, no Mach-O/ELF binary patching, no region-unlock code.
4. **Pure Token Accounting**: Never introduce USD pricing tables or billing estimates; track exact input/output/cache tokens, cache hit rate, speed medians, and quota-cycle shares.
5. **Streaming & Incremental Discipline**: Never load full `transcript.jsonl` files into strings; preserve 64 KiB streaming reads, partial-line EOF safety, and persistent per-file byte-offset indexing.

## Layout
- `src/core/storage.js`: Cross-OS dir resolution, crash-safe atomic JSON write + `.bak` recovery.
- `src/core/primitives.js`: Zero-import pure functions (date keys, model normalization, cache/speed metrics, quota bucket selection).
- `src/core/collector.js`: Streaming byte-offset `IncrementalCollector` + 52-week heatmap.
- `src/core/quota-cycle.js`: Live/transcript deduplication, cross-device drop isolation, reset state machine.
- `src/core/server.js`: Loopback HTTP + SSE daemon with singleflight refresh coalescing and localhost CSRF protection.
- `src/core/web-ui.js`: Self-contained offline dark-mode HTML dashboard.
- `bin/hakimi-meter.js`: Cross-OS CLI (`status`, `heatmap`, `quota`, `serve`).

## Verification Gate
```bash
npm test && npm run bench:ci
```
Every change to core parsing, persistence, or quota attribution must add or tighten a deterministic property-based invariant in `test/invariants.property.test.js`.
