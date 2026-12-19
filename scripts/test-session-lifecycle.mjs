import assert from 'node:assert/strict';
import {
  buildAnonymousVisitPayload,
  buildAuthenticatedVisitPayload,
  computeSessionTiming,
  formatDurationMs
} from '../src/firebase/firestore.js';
import { createVisitorTracker } from '../src/tracking/tracker.js';
import { renderRecentVisitsTableContent } from '../src/admin/admin-ui.js';

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); }
  };
}

function createFakeDomEnv() {
  const docListeners = new Map();
  const winListeners = new Map();
  const origDoc = globalThis.document;
  const origWin = globalThis.window;

  const fakeDoc = {
    visibilityState: 'visible',
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    getElementById: () => null,
    querySelectorAll: () => [],
    dispatchVisibility: (state) => {
      fakeDoc.visibilityState = state;
      const list = docListeners.get('visibilitychange') || [];
      list.forEach(fn => fn());
    }
  };

  const fakeWin = {
    location: { pathname: '/' },
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchPageHide: (event = { persisted: false }) => {
      const list = winListeners.get('pagehide') || [];
      list.forEach(fn => fn(event));
    }
  };

  globalThis.document = fakeDoc;
  globalThis.window = fakeWin;

  return {
    fakeDoc,
    fakeWin,
    restore: () => {
      globalThis.document = origDoc;
      globalThis.window = origWin;
    }
  };
}

let total = 0;
let passed = 0;

async function test(name, fn) {
  total++;
  try {
    await fn();
    passed++;
    console.log(`  ✓ PASS: ${name}`);
  } catch (err) {
    console.error(`  ✗ FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

async function run() {
  console.log('--- Running Session Lifecycle & Duration Tests ---');

  await test('Visit payloads include sessionStart and active sessionStatus for anonymous and authenticated users', () => {
    const anonPayload = buildAnonymousVisitPayload('anon_0123456789abcdef0123456789abcdef');
    assert.ok('sessionStart' in anonPayload);
    assert.equal(anonPayload.sessionStatus, 'active');
    assert.equal('sessionEnd' in anonPayload, false);

    const authPayload = buildAuthenticatedVisitPayload({ uid: 'u1', displayName: 'Alice', email: 'a@test.com' });
    assert.ok('sessionStart' in authPayload);
    assert.equal(authPayload.sessionStatus, 'active');
    assert.equal('sessionEnd' in authPayload, false);
  });

  await test('Normal SPA navigation records visited pages without ending the active session', async () => {
    const dom = createFakeDomEnv();
    try {
      const storage = createMemoryStorage();
      const activityCalls = [];
      const endCalls = [];

      const tracker = createVisitorTracker({
        getStorage: () => storage,
        inactivityTimeoutMs: 5000,
        activityWriteIntervalMs: 10,
        createVisitRecord: async (_u, opts) => opts.sessionId,
        updateVisitActivity: async (id, act) => {
          activityCalls.push({ id, act });
          return { ok: true };
        },
        endVisitRecord: async (id, opts) => {
          endCalls.push({ id, opts });
          return { ok: true };
        }
      });

      const id = await tracker.startVisitorTracking(null, '/');
      await tracker.startVisitorTracking(null, '/projects');
      await tracker.flushPendingSections();

      const session = tracker.getActiveTrackingSession();
      assert.equal(session.visitId, id);
      assert.equal(session.sessionEnded, false);
      assert.deepEqual(session.visitedPages, ['/', '/projects']);
      assert.equal(endCalls.length, 0);
      assert.ok(activityCalls.some(c => c.act.pages.includes('/projects')));

      tracker.stopVisitorTracking();
    } finally {
      dom.restore();
    }
  });

  await test('Closing tab (pagehide) ends session once with keepalive and ignores duplicate events', async () => {
    const dom = createFakeDomEnv();
    try {
      const storage = createMemoryStorage();
      const endCalls = [];
      let activityWritesAfterEnd = 0;
      let ended = false;

      const tracker = createVisitorTracker({
        getStorage: () => storage,
        inactivityTimeoutMs: 10000,
        createVisitRecord: async (_u, opts) => opts.sessionId,
        updateVisitActivity: async () => {
          if (ended) activityWritesAfterEnd++;
          return { ok: true };
        },
        endVisitRecord: async (id, opts) => {
          ended = true;
          endCalls.push({ id, opts });
          return { ok: true };
        }
      });

      const visitId = await tracker.startVisitorTracking(null, '/');

      // bfcache persisted=true must NOT end session
      dom.fakeWin.dispatchPageHide({ persisted: true });
      assert.equal(endCalls.length, 0);

      // Actual tab close / navigation away triggers end once with keepalive
      dom.fakeWin.dispatchPageHide({ persisted: false });
      dom.fakeWin.dispatchPageHide({ persisted: false });
      dom.fakeDoc.dispatchVisibility('hidden');
      await tracker.stopVisitorTracking({ endSession: true, reason: 'navigation' });

      assert.equal(endCalls.length, 1);
      assert.equal(endCalls[0].id, visitId);
      assert.equal(endCalls[0].opts.reason, 'pagehide');
      assert.equal(endCalls[0].opts.keepalive, true);
      assert.equal(activityWritesAfterEnd, 0);
    } finally {
      dom.restore();
    }
  });

  await test('Inactivity timeout ends idle session once and prevents overwriting completed session', async () => {
    const dom = createFakeDomEnv();
    try {
      const storage = createMemoryStorage();
      const endCalls = [];
      const activityCalls = [];

      const tracker = createVisitorTracker({
        getStorage: () => storage,
        inactivityTimeoutMs: 40,
        createVisitRecord: async () => 'auth-visit-1',
        updateVisitActivity: async (_id, act) => {
          activityCalls.push(act);
          return { ok: true };
        },
        endVisitRecord: async (id, opts) => {
          endCalls.push({ id, opts });
          return { ok: true };
        }
      });

      await tracker.startVisitorTracking({ uid: 'alice' }, '/');

      await new Promise((resolve) => setTimeout(resolve, 110));

      assert.equal(endCalls.length, 1);
      assert.equal(endCalls[0].id, 'auth-visit-1');
      assert.equal(endCalls[0].opts.reason, 'inactivity-timeout');
      assert.equal(tracker.getActiveTrackingSession().sessionEnded, true);

      // Subsequent activity or returning to visibility must not overwrite completed session
      const beforeActCount = activityCalls.length;
      tracker.recordInteraction();
      dom.fakeDoc.dispatchVisibility('visible');
      dom.fakeWin.dispatchPageHide({ persisted: false });
      await tracker.flushPendingSections();

      assert.equal(endCalls.length, 1);
      assert.equal(activityCalls.length, beforeActCount);
      await tracker.stopVisitorTracking();
    } finally {
      dom.restore();
    }
  });

  await test('Returning to an active session before timeout resumes without ending; expired hidden tab closes cleanly', async () => {
    const dom = createFakeDomEnv();
    try {
      const storage = createMemoryStorage();
      const endCalls = [];
      let nowMs = 10000;

      const tracker = createVisitorTracker({
        getStorage: () => storage,
        inactivityTimeoutMs: 5000,
        now: () => nowMs,
        createVisitRecord: async (_u, opts) => opts.sessionId,
        updateVisitActivity: async () => ({ ok: true }),
        endVisitRecord: async (id, opts) => {
          endCalls.push({ id, opts });
          return { ok: true };
        }
      });

      const id = await tracker.startVisitorTracking(null, '/');

      // Tab hidden briefly (2 seconds < 5 seconds timeout), then visible again
      nowMs += 2000;
      dom.fakeDoc.dispatchVisibility('hidden');
      nowMs += 1500;
      dom.fakeDoc.dispatchVisibility('visible');

      assert.equal(endCalls.length, 0);
      assert.equal(tracker.getActiveTrackingSession().visitId, id);
      assert.equal(tracker.getActiveTrackingSession().sessionEnded, false);

      // Now tab hidden for longer than timeout (6 seconds >= 5 seconds) -> ends once on return
      nowMs += 6000;
      dom.fakeDoc.dispatchVisibility('visible');
      await Promise.resolve();

      assert.equal(endCalls.length, 1);
      assert.equal(endCalls[0].opts.reason, 'inactivity-timeout');
      await tracker.stopVisitorTracking();
    } finally {
      dom.restore();
    }
  });

  await test('computeSessionTiming and formatDurationMs handle ended, timed_out, active, and end_unavailable accurately', () => {
    const base = Date.UTC(2026, 0, 1, 12, 0, 0);

    // 1. Exact ended session (2m 15s)
    const ended = computeSessionTiming({
      sessionStart: { toMillis: () => base },
      lastActivityAt: { toMillis: () => base + 120000 },
      sessionEnd: { toMillis: () => base + 135000 },
      sessionStatus: 'ended',
      sessionEndReason: 'pagehide'
    }, { nowMs: base + 500000, inactivityTimeoutMs: 900000 });
    assert.equal(ended.state, 'ended');
    assert.equal(ended.isExact, true);
    assert.equal(ended.durationMs, 135000);
    assert.equal(formatDurationMs(ended.durationMs), '2m 15s');

    // 2. Idle timeout session (does not count idle window as exact active duration)
    const timedOut = computeSessionTiming({
      sessionStart: { toMillis: () => base },
      lastActivityAt: { toMillis: () => base + 45000 },
      sessionEnd: { toMillis: () => base + 945000 },
      sessionStatus: 'timed_out',
      sessionEndReason: 'inactivity-timeout'
    }, { nowMs: base + 1000000, inactivityTimeoutMs: 900000 });
    assert.equal(timedOut.state, 'timed_out');
    assert.equal(timedOut.isExact, false);
    assert.equal(timedOut.durationMs, 45000);
    assert.equal(formatDurationMs(timedOut.durationMs), '45s');

    // 3. Active session
    const active = computeSessionTiming({
      sessionStart: { toMillis: () => base },
      lastActivityAt: { toMillis: () => base + 60000 },
      sessionStatus: 'active'
    }, { nowMs: base + 120000, inactivityTimeoutMs: 900000 });
    assert.equal(active.state, 'active');
    assert.equal(active.isExact, false);
    assert.equal(active.endMs, null);

    // 4. Tab closed without sessionEnd completing (past timeout, no sessionEnd)
    const unavailable = computeSessionTiming({
      sessionStart: { toMillis: () => base },
      lastActivityAt: { toMillis: () => base }
    }, { nowMs: base + 1000000, inactivityTimeoutMs: 900000 });
    assert.equal(unavailable.state, 'end_unavailable');
    assert.equal(unavailable.isExact, false);
    assert.equal(unavailable.durationMs, null);
  });

  await test('Admin visits table renders Session Start, Session End, and Duration for all session states', () => {
    const base = Date.UTC(2026, 0, 1, 12, 0, 0);
    const html = renderRecentVisitsTableContent([
      {
        isAnonymous: true,
        page: '/',
        pagesVisited: ['/'],
        sectionsViewed: ['landing'],
        sessionStart: { toMillis: () => base },
        lastActivityAt: { toMillis: () => base + 65000 },
        sessionEnd: { toMillis: () => base + 65000 },
        sessionStatus: 'ended',
        sessionEndReason: 'pagehide'
      },
      {
        uid: 'u1',
        visitorName: 'Alice',
        visitorEmail: 'alice@example.com',
        page: '/',
        pagesVisited: ['/'],
        sectionsViewed: ['landing'],
        sessionStart: { toMillis: () => base },
        lastActivityAt: { toMillis: () => base + 30000 },
        sessionStatus: 'active'
      },
      {
        isAnonymous: true,
        page: '/',
        pagesVisited: ['/'],
        sectionsViewed: ['landing'],
        sessionStart: { toMillis: () => base - 2000000 },
        lastActivityAt: { toMillis: () => base - 2000000 }
      }
    ], { nowMs: base + 60000, inactivityTimeoutMs: 900000 });

    assert.match(html, /<th>Session Start<\/th>/);
    assert.match(html, /<th>Session End<\/th>/);
    assert.match(html, /<th>Duration<\/th>/);
    assert.match(html, /1m 5s/);
    assert.match(html, /Tab closed \/ exit/);
    assert.match(html, /Active/);
    assert.match(html, /End unavailable/);
    assert.match(html, /Unavailable/);
  });

  console.log(`\n========================================`);
  console.log(`Session Lifecycle Test Results: ${passed}/${total} passed`);
  console.log(`========================================\n`);

  if (passed !== total) {
    process.exit(1);
  }
}

run().catch(err => {
  console.error('Unhandled session test failure:', err);
  process.exit(1);
});
