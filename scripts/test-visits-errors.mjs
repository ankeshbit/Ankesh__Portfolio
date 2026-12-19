import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc, Timestamp } from 'firebase/firestore';
import {
  FirestoreServiceError,
  classifyFirestoreError,
  fetchPaginatedVisits,
  getAdminVisitorData
} from '../src/firebase/firestore.js';
import {
  renderVisitsSectionBody,
  formatPaginationInfo
} from '../src/admin/admin-ui.js';

const PROJECT_ID = 'ankesh-portfolio-visits-err-test';
const RULES = fs.readFileSync('firestore.rules', 'utf8');

async function runTests() {
  console.log('--- Running Visit Fetching & Error Handling Tests ---');

  let host = '127.0.0.1';
  let port = 8080;
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    const parts = process.env.FIRESTORE_EMULATOR_HOST.split(':');
    host = parts[0];
    port = parseInt(parts[1], 10);
  }

  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: RULES, host, port }
  });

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

  try {
    await testEnv.clearFirestore();

    const adminDb = testEnv.authenticatedContext('admin-user', {
      email: 'admin@example.com',
      admin: true
    }).firestore();

    const aliceDb = testEnv.authenticatedContext('alice', {
      email: 'alice@example.com'
    }).firestore();

    const unauthDb = testEnv.unauthenticatedContext().firestore();

    console.log('\n[1. Error Classification & Non-Sensitive Messages]');
    await test('classifyFirestoreError distinguishes permission, network, missing-index, and unexpected errors', () => {
      const permErr = classifyFirestoreError({ code: 'permission-denied', message: 'Missing or insufficient permissions.' }, 'visit records');
      assert.ok(permErr instanceof FirestoreServiceError);
      assert.equal(permErr.kind, 'permission-denied');
      assert.match(permErr.message, /permission/i);

      const netErr = classifyFirestoreError({ code: 'unavailable', message: 'Could not reach Cloud Firestore backend.' }, 'visit records');
      assert.equal(netErr.kind, 'network-error');
      assert.match(netErr.message, /network/i);

      const fetchNetErr = classifyFirestoreError(new Error('TypeError: Failed to fetch'), 'visit records');
      assert.equal(fetchNetErr.kind, 'network-error');

      const indexErr = classifyFirestoreError({
        code: 'failed-precondition',
        message: 'The query requires an index. You can create it here: https://console.firebase.google.com/v1/r/project/secret-proj/firestore/indexes'
      }, 'visit records');
      assert.equal(indexErr.kind, 'missing-index');
      assert.match(indexErr.message, /index/i);
      assert.doesNotMatch(indexErr.message, /console\.firebase\.google\.com|secret-proj/);

      const unknownErr = classifyFirestoreError({ code: 'internal', message: 'Internal failure on /projects/secret' }, 'visit records');
      assert.equal(unknownErr.kind, 'unexpected-error');
      assert.doesNotMatch(unknownErr.message, /secret/);
    });

    console.log('\n[2. Firestore Emulator Visit Queries (Empty, Populated, Permission Denied)]');
    await test('Successful query with zero visit records returns empty items without error', async () => {
      const res = await fetchPaginatedVisits({ db: adminDb, includeTotal: true });
      assert.deepEqual(res.items, []);
      assert.equal(res.hasNext, false);
      assert.equal(res.totalCount, 0);

      const html = renderVisitsSectionBody({
        items: res.items,
        hasLoadedOnce: true,
        error: null,
        isLoading: false
      });
      assert.match(html, /No recent session activity recorded\./);
      assert.doesNotMatch(html, /admin-visits-retry-btn/);
    });

    await test('Unauthorized user triggers real Firestore permission-denied error (not empty array)', async () => {
      let caught = null;
      try {
        await fetchPaginatedVisits({ db: aliceDb });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof FirestoreServiceError);
      assert.equal(caught.kind, 'permission-denied');
      assert.equal(caught.code, 'permission-denied');

      let unauthCaught = null;
      try {
        await fetchPaginatedVisits({ db: unauthDb });
      } catch (err) {
        unauthCaught = err;
      }
      assert.ok(unauthCaught instanceof FirestoreServiceError);
      assert.equal(unauthCaught.kind, 'permission-denied');
    });

    await test('Successful query with visit records renders activity table rows', async () => {
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const seedDb = ctx.firestore();
        const ts = Timestamp.now();
        await setDoc(doc(seedDb, 'users', 'u1'), {
          uid: 'u1',
          displayName: 'Test User',
          email: 'test@example.com',
          provider: 'google',
          createdAt: ts,
          lastLoginAt: ts,
          lastSeenAt: ts,
          loginCount: 2,
          role: 'visitor'
        });
        await setDoc(doc(seedDb, 'visits', 'anon_0123456789abcdef0123456789abcdef'), {
          sessionId: 'anon_0123456789abcdef0123456789abcdef',
          isAnonymous: true,
          startedAt: ts,
          lastActivityAt: ts,
          page: '/',
          pagesVisited: ['/'],
          sectionsViewed: ['landing', 'projects'],
          userAgent: 'TestBrowser/1.0',
          referrer: 'direct'
        });
      });

      const res = await fetchPaginatedVisits({ db: adminDb, includeTotal: true });
      assert.equal(res.items.length, 1);
      assert.equal(res.totalCount, 1);

      const html = renderVisitsSectionBody({
        items: res.items,
        hasLoadedOnce: true,
        error: null,
        isLoading: false
      });
      assert.match(html, /<table class="admin-table">/);
      assert.match(html, /Anonymous Visitor/);
    });

    console.log('\n[3. Dashboard Isolation & UI Error/Retry States]');
    await test('Visit query network failure does not crash getAdminVisitorData or block users table', async () => {
      const data = await getAdminVisitorData({
        db: adminDb,
        fetchVisitsFn: async () => {
          throw classifyFirestoreError({ code: 'unavailable', message: 'Network offline' }, 'visit records', 'fetchPaginatedVisits');
        }
      });

      assert.equal(data.visitors.length, 1, 'Users table data must still load');
      assert.equal(data.usersPage.items.length, 1);
      assert.equal(data.visits, null);
      assert.equal(data.visitsPage, null);
      assert.ok(data.visitsError instanceof FirestoreServiceError);
      assert.equal(data.visitsError.kind, 'network-error');
    });

    await test('Initial visit error renders classified message + Retry button without false empty state', () => {
      const permHtml = renderVisitsSectionBody({
        items: [],
        hasLoadedOnce: false,
        error: classifyFirestoreError({ code: 'permission-denied' }, 'visit records'),
        isLoading: false
      });
      assert.match(permHtml, /Permission Denied/);
      assert.match(permHtml, /id="admin-visits-retry-btn"/);
      assert.doesNotMatch(permHtml, /No recent session activity recorded\./);

      const netHtml = renderVisitsSectionBody({
        items: [],
        hasLoadedOnce: false,
        error: classifyFirestoreError({ code: 'unavailable' }, 'visit records'),
        isLoading: false
      });
      assert.match(netHtml, /Network Error/);
      assert.match(netHtml, /id="admin-visits-retry-btn"/);
      assert.doesNotMatch(netHtml, /No recent session activity recorded\./);

      const indexHtml = renderVisitsSectionBody({
        items: [],
        hasLoadedOnce: false,
        error: classifyFirestoreError({ code: 'failed-precondition', message: 'Requires an index' }, 'visit records'),
        isLoading: false
      });
      assert.match(indexHtml, /Index Required/);
      assert.match(indexHtml, /id="admin-visits-retry-btn"/);

      assert.equal(
        formatPaginationInfo({ page: 1, pageSize: 25, itemCount: 0, totalCount: null, hasError: true }),
        'Page 1 · Unavailable due to error'
      );
    });

    await test('Pagination failure keeps existing activity table visible alongside error banner and Retry', () => {
      const existingVisit = {
        id: 'v1',
        isAnonymous: true,
        page: '/',
        pagesVisited: ['/'],
        sectionsViewed: ['landing'],
        startedAt: { toMillis: () => Date.now() }
      };
      const html = renderVisitsSectionBody({
        items: [existingVisit],
        hasLoadedOnce: true,
        error: classifyFirestoreError({ code: 'unavailable' }, 'visit records'),
        isLoading: false
      });
      assert.match(html, /admin-table-error-banner/);
      assert.match(html, /Network Error/);
      assert.match(html, /id="admin-visits-retry-btn"/);
      assert.match(html, /<table class="admin-table">/);
      assert.match(html, /Anonymous Visitor/);
    });

  } finally {
    await testEnv.cleanup();
  }

  console.log(`\n========================================`);
  console.log(`Visits Error Test Results: ${passed}/${total} passed`);
  console.log(`========================================\n`);

  if (passed !== total) {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('Unhandled visits error test failure:', err);
  process.exit(1);
});
