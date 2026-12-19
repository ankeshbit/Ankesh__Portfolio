import assert from 'node:assert/strict';
import {
  ANON_SESSION_ID_PATTERN,
  generateAnonymousSessionId,
  buildAnonymousVisitPayload,
  buildAuthenticatedVisitPayload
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

let passed = 0;
let total = 0;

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
  console.log('--- Running Anonymous & Authenticated Visitor Tracking Tests ---');

  await test('generateAnonymousSessionId generates unique cryptographically random IDs', () => {
    const id1 = generateAnonymousSessionId();
    const id2 = generateAnonymousSessionId();
    assert.match(id1, ANON_SESSION_ID_PATTERN);
    assert.match(id2, ANON_SESSION_ID_PATTERN);
    assert.notEqual(id1, id2);
  });

  await test('buildAnonymousVisitPayload stores only analytics fields and zero PII', () => {
    const id = generateAnonymousSessionId();
    const payload = buildAnonymousVisitPayload(id, { page: '/', sections: ['landing'] });
    assert.equal(payload.sessionId, id);
    assert.equal(payload.isAnonymous, true);
    assert.equal(payload.page, '/');
    assert.deepEqual(payload.pagesVisited, ['/']);
    assert.deepEqual(payload.sectionsViewed, ['landing']);
    assert.equal('uid' in payload, false);
    assert.equal('visitorName' in payload, false);
    assert.equal('visitorEmail' in payload, false);
    assert.equal('email' in payload, false);
    assert.equal('name' in payload, false);
  });

  await test('buildAuthenticatedVisitPayload preserves user metadata for authenticated visits', () => {
    const user = { uid: 'u_123', displayName: 'Alice', email: 'alice@example.com' };
    const payload = buildAuthenticatedVisitPayload(user, { page: '/' });
    assert.equal(payload.uid, 'u_123');
    assert.equal(payload.visitorName, 'Alice');
    assert.equal(payload.visitorEmail, 'alice@example.com');
    assert.equal('isAnonymous' in payload, false);
  });

  await test('startVisitorTracking(null) creates one anonymous session and deduplicates concurrent/repeat calls', async () => {
    const storage = createMemoryStorage();
    let createCalls = 0;
    const updates = [];

    const tracker = createVisitorTracker({
      getStorage: () => storage,
      createVisitRecord: async (user, opts) => {
        createCalls++;
        assert.equal(user, null);
        return opts.sessionId;
      },
      updateVisitActivity: async (visitId, activity) => {
        updates.push({ visitId, activity });
        return { ok: true };
      },
      updateLastSeen: async () => {
        throw new Error('updateLastSeen must not be called for anonymous visitors');
      }
    });

    const [idA, idB] = await Promise.all([
      tracker.startVisitorTracking(null, '/'),
      tracker.startVisitorTracking(null, '/')
    ]);

    assert.equal(createCalls, 1);
    assert.equal(idA, idB);
    assert.match(idA, ANON_SESSION_ID_PATTERN);

    const session = tracker.getActiveTrackingSession();
    assert.equal(session.isAnonymous, true);
    assert.equal(session.visitId, idA);
    assert.deepEqual(session.visitedPages, ['/']);

    // Navigating to /login records page visit on the SAME session without creating a new one
    await tracker.startVisitorTracking(null, '/login');
    await tracker.flushPendingSections();
    assert.equal(createCalls, 1);
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].activity.pages, ['/login']);

    tracker.stopVisitorTracking();
  });

  await test('Page reload in same browser tab reuses anonymous sessionId from sessionStorage without duplicate create', async () => {
    const sharedStorage = createMemoryStorage();
    let createCalls = 0;

    const tracker1 = createVisitorTracker({
      getStorage: () => sharedStorage,
      createVisitRecord: async (_u, opts) => {
        createCalls++;
        return opts.sessionId;
      },
      updateVisitActivity: async () => ({ ok: true })
    });

    const firstId = await tracker1.startVisitorTracking(null, '/');
    assert.equal(createCalls, 1);
    tracker1.stopVisitorTracking();

    // Simulate reload with a fresh tracker instance reading same sessionStorage
    const tracker2 = createVisitorTracker({
      getStorage: () => sharedStorage,
      createVisitRecord: async () => {
        createCalls++;
        throw new Error('Should not create duplicate visit record on reload');
      },
      updateVisitActivity: async () => ({ ok: true })
    });

    const reloadedId = await tracker2.startVisitorTracking(null, '/');
    assert.equal(reloadedId, firstId);
    assert.equal(createCalls, 1);
    tracker2.stopVisitorTracking();
  });

  await test('Network failures during anonymous create or update fail gracefully without throwing', async () => {
    const storage = createMemoryStorage();
    const tracker = createVisitorTracker({
      getStorage: () => storage,
      createVisitRecord: async () => {
        throw new Error('Simulated network outage');
      },
      updateVisitActivity: async () => {
        throw new Error('Simulated write error');
      }
    });

    const visitId = await tracker.startVisitorTracking(null, '/');
    assert.equal(visitId, null);
    await tracker.flushPendingSections();
    tracker.stopVisitorTracking();
  });

  await test('Transitioning from anonymous visitor to authenticated user starts authenticated tracking cleanly', async () => {
    const storage = createMemoryStorage();
    const calls = [];

    const tracker = createVisitorTracker({
      getStorage: () => storage,
      createVisitRecord: async (user, opts) => {
        calls.push({ isAuth: Boolean(user), uid: user?.uid || null, sessionId: opts.sessionId || null });
        return user ? `auth-doc-${user.uid}` : opts.sessionId;
      },
      updateVisitActivity: async () => ({ ok: true }),
      updateLastSeen: async () => {}
    });

    const anonId = await tracker.startVisitorTracking(null, '/');
    assert.match(anonId, ANON_SESSION_ID_PATTERN);

    const authVisitId = await tracker.startVisitorTracking({ uid: 'user_abc' }, '/');
    assert.equal(authVisitId, 'auth-doc-user_abc');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].isAuth, false);
    assert.equal(calls[1].isAuth, true);
    assert.equal(calls[1].uid, 'user_abc');

    const session = tracker.getActiveTrackingSession();
    assert.equal(session.isAnonymous, false);
    assert.equal(session.uid, 'user_abc');
    tracker.stopVisitorTracking();
  });

  await test('Duplicate lifecycle listeners are prevented across repeated startVisitorTracking calls', async () => {
    const storage = createMemoryStorage();
    let docListenerAdds = 0;
    let winListenerAdds = 0;

    const origDoc = globalThis.document;
    const origWin = globalThis.window;

    globalThis.document = {
      visibilityState: 'visible',
      addEventListener: () => { docListenerAdds++; },
      getElementById: () => null,
      querySelectorAll: () => []
    };
    globalThis.window = {
      location: { pathname: '/' },
      addEventListener: () => { winListenerAdds++; }
    };

    try {
      const tracker = createVisitorTracker({
        getStorage: () => storage,
        createVisitRecord: async (_u, opts) => opts.sessionId,
        updateVisitActivity: async () => ({ ok: true })
      });

      await tracker.startVisitorTracking(null, '/');
      await tracker.startVisitorTracking(null, '/login');
      await tracker.startVisitorTracking({ uid: 'user_1' }, '/');

      assert.equal(docListenerAdds, 1);
      assert.equal(winListenerAdds, 1);
      tracker.stopVisitorTracking();
    } finally {
      globalThis.document = origDoc;
      globalThis.window = origWin;
    }
  });

  await test('Admin recent visits table renders anonymous visits safely without PII or XSS', () => {
    const html = renderRecentVisitsTableContent([
      {
        isAnonymous: true,
        page: '/',
        pagesVisited: ['/', '/about<script>alert(1)</script>'],
        sectionsViewed: ['landing', 'projects'],
        startedAt: { toMillis: () => Date.now() }
      }
    ]);
    assert.equal(html.includes('Anonymous Visitor'), true);
    assert.equal(html.includes('Unauthenticated session'), true);
    assert.equal(html.includes('<script>'), false);
    assert.equal(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true);
  });

  console.log(`\n========================================`);
  console.log(`Tracker Test Results: ${passed}/${total} passed`);
  console.log(`========================================\n`);
  if (passed !== total) process.exit(1);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
