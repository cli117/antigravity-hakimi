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

function writeTranscript(baseDir, convId, events, { withConvDb = true } = {}) {
  const logDir = path.join(baseDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    events.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf8'
  );
  if (withConvDb) {
    const convDir = path.join(baseDir, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    fs.writeFileSync(path.join(convDir, `${convId}.db`), 'stub', 'utf8');
  }
}

test('resolveDefaultOrcaAgySessionsDir resolves platform paths and env override', () => {
  const collector = loadFreshCollector();
  assert.equal(
    collector.resolveDefaultOrcaAgySessionsDir('/Users/tester', 'darwin', {}),
    path.join('/Users/tester', 'Library', 'Application Support', 'orca', 'agy-sessions')
  );
  assert.equal(
    collector.resolveDefaultOrcaAgySessionsDir('/home/tester', 'linux', {}),
    path.join('/home/tester', '.config', 'orca', 'agy-sessions')
  );
  assert.equal(
    collector.resolveDefaultOrcaAgySessionsDir('/home/tester', 'linux', { XDG_CONFIG_HOME: '/custom/xdg' }),
    path.join('/custom/xdg', 'orca', 'agy-sessions')
  );
  assert.equal(
    collector.resolveDefaultOrcaAgySessionsDir('C:\\Users\\tester', 'win32', { APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' }),
    path.join('C:\\Users\\tester\\AppData\\Roaming', 'orca', 'agy-sessions')
  );
  assert.equal(
    collector.resolveDefaultOrcaAgySessionsDir('/Users/tester', 'darwin', { ORCA_AGY_SESSIONS_DIR: '/custom/orca-agy' }),
    '/custom/orca-agy'
  );
});

test('discoverOrcaAntigravityDirs finds Orca agy-sessions directories with brain or conversations', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-orca-discover-'));
  try {
    const collector = loadFreshCollector();
    const sess1 = path.join(tmp, 'session-a');
    const sess2 = path.join(tmp, 'session-b');
    const unrelatedDir = path.join(tmp, 'empty-dir');
    fs.mkdirSync(path.join(sess1, 'brain'), { recursive: true });
    fs.mkdirSync(path.join(sess2, 'conversations'), { recursive: true });
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'marker.txt'), 'ignore', 'utf8');

    const found = collector.discoverOrcaAntigravityDirs(tmp).sort();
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
    const orcaSessionsDir = path.join(tmp, 'orca', 'agy-sessions');
    const orcaSession1 = path.join(orcaSessionsDir, 'bea0540c44c6871e9d01f72460581ce0');

    // Desktop: 1,000 tokens
    writeTranscript(agDir, 'conv-desktop-1', [
      {
        step_index: 1,
        created_at: '2026-12-24T06:00:00Z',
        model: 'gemini-4-neon-medium',
        input_tokens: 700,
        output_tokens: 200,
        cache_read_tokens: 100,
      },
    ]);

    // Native agy CLI: 2,000 tokens
    writeTranscript(agCliDir, 'conv-cli-1', [
      {
        step_index: 1,
        created_at: '2026-12-24T06:10:00Z',
        model: 'gemini-4-neon-medium',
        input_tokens: 1200,
        output_tokens: 300,
        cache_read_tokens: 500,
      },
    ]);

    // Orca agy-sessions: 5,000 tokens (Orca sessions typically have brain transcripts without conversations/*.db)
    writeTranscript(
      orcaSession1,
      'conv-orca-1',
      [
        {
          step_index: 1,
          created_at: '2026-12-24T06:45:41Z',
          model: 'gemini-4-neon-medium',
          input_tokens: 3000,
          output_tokens: 500,
          cache_read_tokens: 1500,
        },
      ],
      { withConvDb: false }
    );

    const res = await collector.collectTokenHistoryAsync({
      agDir,
      agCliDir,
      orcaSessionsDir,
      force: true,
      now: Date.parse('2026-12-24T07:00:00Z'),
      userStatus: { userStatus: { email: 'orcauser@example.com', userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } } },
      quotaSummary: {
        response: {
          groups: [
            { displayName: 'Gemini Models', buckets: [{ window: 'weekly', remainingFraction: 0.95, resetTime: '2026-12-30T00:00:00Z' }] },
          ],
        },
      },
    });

    assert.equal(res.summary.grandTotalTokens, 8000);
    assert.equal(res.dailyMapBySource.desktop['2026-12-24'].total, 1000);
    assert.equal(res.dailyMapBySource.cli['2026-12-24'].total, 7000);
    assert.equal(res.sources.cli.transcriptsCount, 2);

    // Orca calls are recorded as cli calls in the ledger for quota attribution
    const ledger = collector.loadPricingLedger(agDir);
    const orcaCalls = Object.values(ledger.calls || {}).filter((c) => c.cascadeId === 'conv-orca-1');
    assert.equal(orcaCalls.length, 1);
    assert.equal(orcaCalls[0].source, 'cli');
    assert.equal(orcaCalls[0].totalTokens, 5000);
    assert.equal(orcaCalls[0].accountEmail, 'orcauser@example.com');
  } finally {
    delete require.cache[require.resolve(collectorPath)];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
