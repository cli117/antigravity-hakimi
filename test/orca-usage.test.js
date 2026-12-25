'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const collectorPath = path.join(ROOT, 'payload', 'dist', 'meter-collector.js');

function loadFreshCollector() {
  delete require.cache[require.resolve(collectorPath)];
  return require(collectorPath);
}

function writeTranscript(baseDir, convId, events, { withConvStub = true } = {}) {
  const logDir = path.join(baseDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    events.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf8'
  );
  if (withConvStub) {
    const convDir = path.join(baseDir, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    fs.writeFileSync(path.join(convDir, `${convId}.pb`), 'stub', 'utf8');
  }
}

test('resolveDefaultOrcaAgySessionsDir resolves platform paths and env override', () => {
  const collector = loadFreshCollector();
  assert.equal(
    collector.resolveDefaultOrcaAgySessionsDir('/Users/demo', 'darwin', {}),
    path.join('/Users/demo', 'Library', 'Application Support', 'orca', 'agy-sessions')
  );
  assert.equal(
    collector.resolveDefaultOrcaAgySessionsDir('C:\\Users\\demo', 'win32', { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }),
    path.join('C:\\Users\\demo\\AppData\\Roaming', 'orca', 'agy-sessions')
  );
  assert.equal(
    collector.resolveDefaultOrcaAgySessionsDir('/home/demo', 'linux', { XDG_CONFIG_HOME: '/home/demo/.cfg' }),
    path.join('/home/demo/.cfg', 'orca', 'agy-sessions')
  );
  assert.equal(
    collector.resolveDefaultOrcaAgySessionsDir('/Users/demo', 'darwin', { ORCA_AGY_SESSIONS_DIR: '/custom/orca/sessions' }),
    '/custom/orca/sessions'
  );
});

test('discoverOrcaAgySessionDirs discovers session dirs with brain or conversations while skipping unrelated entries', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-orca-discover-'));
  try {
    const collector = loadFreshCollector();
    const sess1 = path.join(tmp, 'session-1');
    const sess2 = path.join(tmp, 'session-2');
    const emptyDir = path.join(tmp, 'empty-dir');
    fs.mkdirSync(path.join(sess1, 'brain'), { recursive: true });
    fs.mkdirSync(path.join(sess2, 'conversations'), { recursive: true });
    fs.mkdirSync(emptyDir, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'state.json'), '{}', 'utf8');

    const found = collector.discoverOrcaAgySessionDirs(tmp).sort();
    assert.deepEqual(found, [sess1, sess2].sort());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('collectTokenHistoryAsync includes Orca agy-sessions transcripts in local CLI usage and quota cycle', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-orca-usage-'));
  try {
    const collector = loadFreshCollector();
    const agDir = path.join(tmp, 'antigravity');
    const agCliDir = path.join(tmp, 'antigravity-cli');
    const orcaSessions = path.join(tmp, 'orca', 'agy-sessions');
    const sessA = path.join(orcaSessions, 'sess-a');
    const sessB = path.join(orcaSessions, 'sess-b');

    // Desktop: 1,000 tokens
    writeTranscript(agDir, 'conv-desktop-1', [
      {
        step_index: 1,
        created_at: '2026-12-24T06:00:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 700,
        output_tokens: 200,
        cache_read_tokens: 100,
      },
    ]);

    // Orca session A (with brain + conversations): 3,000 tokens
    writeTranscript(sessA, 'conv-orca-1', [
      {
        step_index: 1,
        created_at: '2026-12-24T06:20:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 1800,
        output_tokens: 400,
        cache_read_tokens: 800,
      },
    ]);

    // Orca session B (brain only, no conversations stub): 2,500 tokens
    writeTranscript(
      sessB,
      'conv-orca-2',
      [
        {
          step_index: 1,
          created_at: '2026-12-24T06:40:00Z',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 1500,
          output_tokens: 500,
          cache_read_tokens: 500,
        },
      ],
      { withConvStub: false }
    );

    const res = await collector.collectTokenHistoryAsync({
      agDir,
      agCliDir,
      orcaSessionsDir: orcaSessions,
      force: true,
      now: Date.parse('2026-12-24T07:00:00Z'),
      userStatus: { userStatus: { email: 'orca@example.com', userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } } },
      quotaSummary: {
        response: {
          groups: [
            { displayName: 'Gemini Models', buckets: [{ window: 'weekly', remainingFraction: 0.92, resetTime: '2026-12-30T00:00:00Z' }] },
          ],
        },
      },
    });

    assert.equal(res.summary.grandTotalTokens, 6500);
    assert.equal(res.dailyMapBySource.desktop['2026-12-24'].total, 1000);
    assert.equal(res.dailyMapBySource.cli['2026-12-24'].total, 5500);
    assert.equal(res.sources.desktop.conversationsCount, 1);
    assert.equal(res.sources.cli.transcriptsCount, 2);

    const ledger = collector.loadPricingLedger(agDir);
    const orcaCalls = Object.values(ledger.calls || {}).filter((c) => c.cascadeId.startsWith('conv-orca-'));
    assert.equal(orcaCalls.length, 2);
    assert.ok(orcaCalls.every((c) => c.source === 'cli' && c.accountEmail === 'orca@example.com'));
  } finally {
    delete require.cache[require.resolve(collectorPath)];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
