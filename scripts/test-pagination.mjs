import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeTestEnvironment, assertFails } from '@firebase/rules-unit-testing';
import { doc, setDoc, Timestamp } from 'firebase/firestore';
import {
  getAdminDashboardStats,
  fetchPaginatedUsers,
  fetchPaginatedVisits,
  getAdminVisitorData
} from '../src/firebase/firestore.js';
import {
  formatPaginationInfo,
  renderPaginationControls,
  filterVisitorsBySearch
} from '../src/admin/admin-ui.js';

const PROJECT_ID = 'ankesh-portfolio-pagination-test';
const RULES = fs.readFileSync('firestore.rules', 'utf8');

const TOTAL_SEEDED_USERS = 215;
const TOTAL_SEEDED_VISITS = 65;
const PAGE_SIZE = 25;

async function runTests() {
  console.log('--- Initializing Pagination & Security Integration Tests ---');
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

    const adminContext = testEnv.authenticatedContext('admin-user', {
      email: 'admin@example.com',
      admin: true
    });
    const adminDb = adminContext.firestore();

    const regularContext = testEnv.authenticatedContext('alice', {
      email: 'alice@example.com'
    });
    const regularDb = regularContext.firestore();

    const unauthContext = testEnv.unauthenticatedContext();
    const unauthDb = unauthContext.firestore();

    console.log('\n[1. Empty Database Edge Case]');
    await test('Empty collections return 0 items, hasNext=false, and totalCount=0', async () => {
      const usersEmpty = await fetchPaginatedUsers({ db: adminDb, pageSize: PAGE_SIZE, includeTotal: true });
      assert.equal(usersEmpty.items.length, 0);
      assert.equal(usersEmpty.hasNext, false);
      assert.equal(usersEmpty.lastVisible, null);
      assert.equal(usersEmpty.totalCount, 0);

      const visitsEmpty = await fetchPaginatedVisits({ db: adminDb, pageSize: PAGE_SIZE, includeTotal: true });
      assert.equal(visitsEmpty.items.length, 0);
      assert.equal(visitsEmpty.hasNext, false);
      assert.equal(visitsEmpty.lastVisible, null);
      assert.equal(visitsEmpty.totalCount, 0);
    });

    console.log(`\n[2. Seeding ${TOTAL_SEEDED_USERS} Users (>200) and ${TOTAL_SEEDED_VISITS} Visits (>50)]`);
    const providers = ['google', 'github', 'email'];
    const expectedProviderCounts = { google: 0, github: 0, email: 0 };

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const seedDb = ctx.firestore();
      const baseMs = Date.UTC(2026, 0, 1, 12, 0, 0);
      const writes = [];

      for (let i = 0; i < TOTAL_SEEDED_USERS; i++) {
        const padded = String(i).padStart(3, '0');
        const provider = providers[i % providers.length];
        expectedProviderCounts[provider]++;

        // Deliberately introduce timestamp ties every 10 records to test cursor stability
        const tsGroup = Math.floor(i / 2) * 2;
        const ts = Timestamp.fromMillis(baseMs + tsGroup * 60000);
        const uid = `user_${padded}`;

        writes.push(
          setDoc(doc(seedDb, 'users', uid), {
            uid,
            displayName: `Visitor ${padded}`,
            email: `visitor${padded}@example.com`,
            provider,
            createdAt: ts,
            lastLoginAt: ts,
            lastSeenAt: ts,
            loginCount: (i % 7) + 1,
            role: 'visitor'
          })
        );
      }

      for (let i = 0; i < TOTAL_SEEDED_VISITS; i++) {
        const padded = String(i).padStart(3, '0');
        const isAnon = i % 2 === 0;
        const tsGroup = Math.floor(i / 2) * 2;
        const ts = Timestamp.fromMillis(baseMs + tsGroup * 60000);
        const visitId = isAnon
          ? `anon_${padded.padStart(32, 'a')}`
          : `auth_visit_${padded}`;

        const payload = isAnon
          ? {
              sessionId: visitId,
              isAnonymous: true,
              startedAt: ts,
              lastActivityAt: ts,
              page: '/',
              pagesVisited: ['/'],
              sectionsViewed: ['landing'],
              userAgent: 'TestAgent/1.0',
              referrer: 'direct'
            }
          : {
              uid: `user_${String(i).padStart(3, '0')}`,
              visitorName: `Visitor ${padded}`,
              visitorEmail: `visitor${padded}@example.com`,
              startedAt: ts,
              lastActivityAt: ts,
              page: '/',
              pagesVisited: ['/', '/admin'],
              sectionsViewed: ['landing', 'projects'],
              userAgent: 'TestAgent/1.0',
              referrer: 'direct'
            };

        writes.push(setDoc(doc(seedDb, 'visits', visitId), payload));
      }

      await Promise.all(writes);
    });
    console.log(`  Seeded ${TOTAL_SEEDED_USERS} users and ${TOTAL_SEEDED_VISITS} visits.`);

    console.log('\n[3. Initial Dashboard Load & Users Pagination (>200 records, Next/Previous)]');
    await test('getAdminVisitorData loads page 1 only (25 users, 25 visits) with exact totals', async () => {
      const data = await getAdminVisitorData({
        db: adminDb,
        usersPageSize: PAGE_SIZE,
        visitsPageSize: PAGE_SIZE
      });
      assert.equal(data.visitors.length, PAGE_SIZE);
      assert.equal(data.visits.length, PAGE_SIZE);
      assert.equal(data.usersPage.hasNext, true);
      assert.equal(data.visitsPage.hasNext, true);
      assert.equal(data.usersPage.totalCount, TOTAL_SEEDED_USERS);
      assert.equal(data.visitsPage.totalCount, TOTAL_SEEDED_VISITS);
      assert.equal(data.stats.totalVisitors, TOTAL_SEEDED_USERS);
      assert.equal(data.stats.totalVisits, TOTAL_SEEDED_VISITS);
    });

    await test('Users forward & backward pagination traverses all 215 users with 0 skips and 0 duplicates', async () => {
      const pageSnapshots = [];
      const pageCursors = [null];
      const allSeenIds = [];

      let cursor = null;
      let page = 1;
      while (true) {
        const res = await fetchPaginatedUsers({
          db: adminDb,
          pageSize: PAGE_SIZE,
          cursor,
          sortBy: 'lastVisitDesc'
        });

        pageSnapshots.push(res.items.map(item => item.id));
        allSeenIds.push(...res.items.map(item => item.id));

        if (!res.hasNext) {
          assert.equal(res.items.length, TOTAL_SEEDED_USERS % PAGE_SIZE || PAGE_SIZE);
          break;
        }
        assert.equal(res.items.length, PAGE_SIZE);
        assert.ok(res.lastVisible, `Page ${page} must return a DocumentSnapshot cursor`);
        pageCursors[page] = res.lastVisible;
        cursor = res.lastVisible;
        page++;
      }

      assert.equal(page, Math.ceil(TOTAL_SEEDED_USERS / PAGE_SIZE));
      assert.equal(allSeenIds.length, TOTAL_SEEDED_USERS);
      assert.equal(new Set(allSeenIds).size, TOTAL_SEEDED_USERS, 'Duplicate user detected across pages');

      // Walk backwards using Previous cursors and confirm exact match for every page
      for (let p = page - 1; p >= 1; p--) {
        const prevRes = await fetchPaginatedUsers({
          db: adminDb,
          pageSize: PAGE_SIZE,
          cursor: pageCursors[p - 1],
          sortBy: 'lastVisitDesc'
        });
        assert.deepEqual(
          prevRes.items.map(i => i.id),
          pageSnapshots[p - 1],
          `Previous navigation mismatch at page ${p}`
        );
      }
    });

    console.log('\n[4. Visits Pagination (>50 records, Next/Previous)]');
    await test('Visits forward & backward pagination traverses all 65 visits with 0 skips and 0 duplicates', async () => {
      const pageSnapshots = [];
      const pageCursors = [null];
      const allVisitIds = [];

      let cursor = null;
      let page = 1;
      while (true) {
        const res = await fetchPaginatedVisits({
          db: adminDb,
          pageSize: PAGE_SIZE,
          cursor
        });
        pageSnapshots.push(res.items.map(i => i.id));
        allVisitIds.push(...res.items.map(i => i.id));

        if (!res.hasNext) {
          assert.equal(res.items.length, TOTAL_SEEDED_VISITS % PAGE_SIZE || PAGE_SIZE);
          break;
        }
        assert.equal(res.items.length, PAGE_SIZE);
        pageCursors[page] = res.lastVisible;
        cursor = res.lastVisible;
        page++;
      }

      assert.equal(page, Math.ceil(TOTAL_SEEDED_VISITS / PAGE_SIZE));
      assert.equal(allVisitIds.length, TOTAL_SEEDED_VISITS);
      assert.equal(new Set(allVisitIds).size, TOTAL_SEEDED_VISITS, 'Duplicate visit detected across pages');

      for (let p = page - 1; p >= 1; p--) {
        const prevRes = await fetchPaginatedVisits({
          db: adminDb,
          pageSize: PAGE_SIZE,
          cursor: pageCursors[p - 1]
        });
        assert.deepEqual(
          prevRes.items.map(i => i.id),
          pageSnapshots[p - 1],
          `Visits Previous mismatch at page ${p}`
        );
      }
    });

    console.log('\n[5. Sorting & Filtering Preserved Across Pagination]');
    await test('Sorting by nameAsc traverses all 215 users in alphabetical order', async () => {
      const names = [];
      let cursor = null;
      while (true) {
        const res = await fetchPaginatedUsers({
          db: adminDb,
          pageSize: PAGE_SIZE,
          cursor,
          sortBy: 'nameAsc'
        });
        names.push(...res.items.map(u => u.displayName));
        if (!res.hasNext) break;
        cursor = res.lastVisible;
      }
      assert.equal(names.length, TOTAL_SEEDED_USERS);
      for (let i = 1; i < names.length; i++) {
        assert.ok(names[i - 1] <= names[i], `Out-of-order name at index ${i}: ${names[i - 1]} > ${names[i]}`);
      }
    });

    await test('Filtering by provider="github" paginates matching subset with accurate totalCount', async () => {
      const githubIds = [];
      let cursor = null;
      let totalFromServer = null;

      while (true) {
        const res = await fetchPaginatedUsers({
          db: adminDb,
          pageSize: PAGE_SIZE,
          cursor,
          provider: 'github',
          sortBy: 'loginCountDesc',
          includeTotal: totalFromServer === null
        });
        if (totalFromServer === null) totalFromServer = res.totalCount;
        for (const u of res.items) {
          assert.equal(u.provider, 'github');
          githubIds.push(u.id);
        }
        if (!res.hasNext) break;
        cursor = res.lastVisible;
      }

      assert.equal(totalFromServer, expectedProviderCounts.github);
      assert.equal(githubIds.length, expectedProviderCounts.github);
      assert.equal(new Set(githubIds).size, expectedProviderCounts.github);
    });

    console.log('\n[6. Unauthorized Access Prevention]');
    await test('Non-admin authenticated user and unauthenticated visitor are rejected on paginated queries', async () => {
      await assertFails(fetchPaginatedUsers({ db: regularDb, pageSize: PAGE_SIZE }));
      await assertFails(fetchPaginatedVisits({ db: regularDb, pageSize: PAGE_SIZE }));
      await assertFails(getAdminDashboardStats({ db: regularDb }));

      await assertFails(fetchPaginatedUsers({ db: unauthDb, pageSize: PAGE_SIZE }));
      await assertFails(fetchPaginatedVisits({ db: unauthDb, pageSize: PAGE_SIZE }));
      await assertFails(getAdminDashboardStats({ db: unauthDb }));
    });

    console.log('\n[7. UI Pagination Formatting, Controls & Search Helper]');
    await test('formatPaginationInfo handles known totals, unavailable totals, empty results, and loading state', () => {
      assert.equal(
        formatPaginationInfo({ page: 2, pageSize: 25, itemCount: 25, totalCount: 215 }),
        'Page 2 of 9 · Showing 26–50 of 215 total'
      );
      assert.equal(
        formatPaginationInfo({ page: 1, pageSize: 25, itemCount: 0, totalCount: 0 }),
        'Page 1 of 1 · 0 total records'
      );
      assert.equal(
        formatPaginationInfo({ page: 3, pageSize: 25, itemCount: 25, totalCount: null }),
        'Page 3 · Showing 25 records'
      );
      assert.equal(
        formatPaginationInfo({ page: 1, pageSize: 25, itemCount: 10, totalCount: 10, isLoading: true }),
        'Page 1 of 1 · Showing 1–10 of 10 total · Loading...'
      );
    });

    await test('renderPaginationControls disables Previous on page 1, Next when hasNext=false, and both when loading', () => {
      const page1Html = renderPaginationControls({
        prefix: 'users',
        label: 'registered visitors',
        page: 1,
        pageSize: 25,
        itemCount: 25,
        totalCount: 215,
        hasNext: true,
        isLoading: false
      });
      assert.match(page1Html, /id="admin-users-prev-btn"[\s\S]*disabled/);
      assert.doesNotMatch(page1Html, /id="admin-users-next-btn"[\s\S]*disabled/);

      const lastPageHtml = renderPaginationControls({
        prefix: 'visits',
        label: 'recent visits',
        page: 3,
        pageSize: 25,
        itemCount: 15,
        totalCount: 65,
        hasNext: false,
        isLoading: false
      });
      assert.doesNotMatch(lastPageHtml, /id="admin-visits-prev-btn"[\s\S]*disabled[\s\S]*id="admin-visits-next-btn"/);
      assert.match(lastPageHtml, /id="admin-visits-next-btn"[\s\S]*disabled/);

      const loadingHtml = renderPaginationControls({
        prefix: 'users',
        label: 'registered visitors',
        page: 2,
        pageSize: 25,
        itemCount: 25,
        totalCount: 215,
        hasNext: true,
        isLoading: true
      });
      assert.match(loadingHtml, /id="admin-users-prev-btn"[\s\S]*disabled/);
      assert.match(loadingHtml, /id="admin-users-next-btn"[\s\S]*disabled/);
      assert.match(loadingHtml, /Loading\.\.\./);
    });

    await test('filterVisitorsBySearch filters active page by name or email cleanly', () => {
      const sample = [
        { displayName: 'Alice One', email: 'alice@example.com' },
        { displayName: 'Bob Two', email: 'bob@github.com' }
      ];
      assert.equal(filterVisitorsBySearch(sample, 'github').length, 1);
      assert.equal(filterVisitorsBySearch(sample, 'alice').length, 1);
      assert.equal(filterVisitorsBySearch(sample, '').length, 2);
    });

  } finally {
    await testEnv.cleanup();
  }

  console.log(`\n========================================`);
  console.log(`Pagination Test Results: ${passed}/${total} passed`);
  console.log(`========================================\n`);

  if (passed !== total) {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('Unhandled pagination test error:', err);
  process.exit(1);
});
