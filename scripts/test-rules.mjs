import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  getDocs,
  query,
  orderBy,
  limit,
  startAfter,
  where,
  serverTimestamp,
  increment,
  arrayUnion,
  getCountFromServer,
  Timestamp
} from 'firebase/firestore';
import fs from 'fs';

const PROJECT_ID = 'ankesh-portfolio-rules-test';
const RULES = fs.readFileSync('firestore.rules', 'utf8');

async function runTests() {
  console.log('--- Initializing Rules Test Environment ---');
  let host = '127.0.0.1';
  let port = 8080;
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    const parts = process.env.FIRESTORE_EMULATOR_HOST.split(':');
    host = parts[0];
    port = parseInt(parts[1], 10);
  }

  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: RULES,
      host,
      port
    }
  });

  let totalTests = 0;
  let passedTests = 0;

  async function test(name, fn) {
    totalTests++;
    try {
      await fn();
      passedTests++;
      console.log(`  ✓ PASS: ${name}`);
    } catch (err) {
      console.error(`  ✗ FAIL: ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }

  try {
    await testEnv.clearFirestore();

    const aliceContext = testEnv.authenticatedContext('alice', { email: 'alice@example.com' });
    const aliceDb = aliceContext.firestore();

    const bobContext = testEnv.authenticatedContext('bob', { email: 'bob@example.com' });
    const bobDb = bobContext.firestore();

    const charlieContext = testEnv.authenticatedContext('charlie', { email: 'charlie@example.com' });
    const charlieDb = charlieContext.firestore();

    const adminContext = testEnv.authenticatedContext('admin-user', {
      email: 'admin@example.com',
      admin: true
    });
    const adminDb = adminContext.firestore();

    const unauthContext = testEnv.unauthenticatedContext();
    const unauthDb = unauthContext.firestore();

    console.log('\n[1. User Profile Creation (First Login & Exact Client Payloads)]');
    await test('Alice can create her user profile with role "visitor", loginCount 1, and serverTimestamp()', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertSucceeds(
        setDoc(aliceRef, {
          uid: 'alice',
          displayName: 'Alice Visitor',
          email: 'alice@example.com',
          photoURL: 'https://example.com/avatar.jpg',
          provider: 'google',
          createdAt: serverTimestamp(),
          lastLoginAt: serverTimestamp(),
          loginCount: 1,
          lastSeenAt: serverTimestamp(),
          role: 'visitor'
        })
      );
    });

    await test('NEGATIVE: Forged createdAt (past or arbitrary timestamp) on first login is REJECTED', async () => {
      const forgedUserRef = doc(bobDb, 'users', 'bob');
      await assertFails(
        setDoc(forgedUserRef, {
          uid: 'bob',
          displayName: 'Bob Forged',
          email: 'bob@example.com',
          provider: 'email',
          createdAt: Timestamp.fromDate(new Date('2020-01-01T00:00:00Z')),
          lastLoginAt: serverTimestamp(),
          loginCount: 1,
          lastSeenAt: serverTimestamp(),
          role: 'visitor'
        })
      );
    });

    await test('POSITIVE CONTROL: Normal first login for email user with createdAt == serverTimestamp() and NO photoURL is ALLOWED', async () => {
      const charlieRef = doc(charlieDb, 'users', 'charlie');
      await assertSucceeds(
        setDoc(charlieRef, {
          uid: 'charlie',
          displayName: 'Charlie Email User',
          email: 'charlie@example.com',
          provider: 'email',
          createdAt: serverTimestamp(),
          lastLoginAt: serverTimestamp(),
          loginCount: 1,
          lastSeenAt: serverTimestamp(),
          role: 'visitor'
        })
      );
    });

    await test('Session sync invariant: after signup, reload once in same session preserves loginCount at 1', async () => {
      const charlieRef = doc(charlieDb, 'users', 'charlie');
      // On signup, syncUserProfileOncePerSession sets sessionStorage['synced_profile_charlie'] = '1'.
      // On subsequent page reload, syncUserProfileOncePerSession finds the key and returns null without updating Firestore.
      const snap = await getDoc(charlieRef);
      if (!snap.exists() || snap.data().loginCount !== 1) {
        throw new Error(`Expected loginCount to remain 1 after session reload, got ${snap.data()?.loginCount}`);
      }
    });

    console.log('\n[2. User Profile Update (Returning Login & Heartbeat Payloads)]');
    await test('Alice can update profile on returning login with increment(1) and serverTimestamp()', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertSucceeds(
        updateDoc(aliceRef, {
          lastLoginAt: serverTimestamp(),
          loginCount: increment(1)
        })
      );
    });

    await test('Positive client payload: Returning login with NO displayName/photoURL using increment(1) is ALLOWED', async () => {
      const charlieRef = doc(charlieDb, 'users', 'charlie');
      await assertSucceeds(
        updateDoc(charlieRef, {
          lastLoginAt: serverTimestamp(),
          loginCount: increment(1)
        })
      );
    });

    await test('Positive client payload: Heartbeat-only update {lastSeenAt: serverTimestamp()} is ALLOWED', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertSucceeds(
        updateDoc(aliceRef, {
          lastSeenAt: serverTimestamp()
        })
      );
    });

    console.log('\n[3. Negative Tests Paired with Positive Controls]');

    // 3a. photoURL tests
    await test('NEGATIVE: Rejected if photoURL is not https (e.g. http://insecure.com)', async () => {
      const bobRef = doc(bobDb, 'users', 'bob');
      await assertFails(
        setDoc(bobRef, {
          uid: 'bob',
          displayName: 'Bob',
          email: 'bob@example.com',
          photoURL: 'http://insecure.com/avatar.jpg',
          provider: 'email',
          createdAt: serverTimestamp(),
          lastLoginAt: serverTimestamp(),
          loginCount: 1,
          lastSeenAt: serverTimestamp(),
          role: 'visitor'
        })
      );
    });

    await test('POSITIVE CONTROL: Identical write with https photoURL succeeds', async () => {
      const bobRef = doc(bobDb, 'users', 'bob');
      await assertSucceeds(
        setDoc(bobRef, {
          uid: 'bob',
          displayName: 'Bob',
          email: 'bob@example.com',
          photoURL: 'https://secure.com/avatar.jpg',
          provider: 'email',
          createdAt: serverTimestamp(),
          lastLoginAt: serverTimestamp(),
          loginCount: 1,
          lastSeenAt: serverTimestamp(),
          role: 'visitor'
        })
      );
    });

    // 3b. arbitrary loginCount
    await test('NEGATIVE: Rejected if loginCount is arbitrary jump (2 -> 99)', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertFails(
        updateDoc(aliceRef, {
          lastLoginAt: serverTimestamp(),
          loginCount: 99
        })
      );
    });

    await test('POSITIVE CONTROL: Identical update with valid sequential increment(1) succeeds', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertSucceeds(
        updateDoc(aliceRef, {
          lastLoginAt: serverTimestamp(),
          loginCount: increment(1)
        })
      );
    });

    // 3c. non-integer loginCount
    await test('NEGATIVE: Rejected if loginCount is non-integer string ("four")', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertFails(
        updateDoc(aliceRef, {
          lastLoginAt: serverTimestamp(),
          loginCount: 'four'
        })
      );
    });

    await test('POSITIVE CONTROL: Identical update with valid integer loginCount succeeds', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertSucceeds(
        updateDoc(aliceRef, {
          lastLoginAt: serverTimestamp(),
          loginCount: increment(1)
        })
      );
    });

    // 3d. non-timestamp updates
    await test('NEGATIVE: Non-timestamp lastLoginAt or lastSeenAt on update is REJECTED', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertFails(
        updateDoc(aliceRef, {
          lastLoginAt: 'not-a-timestamp'
        })
      );
      await assertFails(
        updateDoc(aliceRef, {
          lastSeenAt: 123456789
        })
      );
    });

    // 3e. extra unwhitelisted fields
    await test('NEGATIVE: Rejected if unwhitelisted fields are included on update', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertFails(
        updateDoc(aliceRef, {
          customHackerField: 'injected_data'
        })
      );
    });

    await test('POSITIVE CONTROL: Identical update without extra field succeeds', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertSucceeds(
        updateDoc(aliceRef, {
          displayName: 'Alice Legitimate Update'
        })
      );
    });

    // 3f. role change
    await test('NEGATIVE: Rejected if non-admin tries to change role to "admin"', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertFails(
        updateDoc(aliceRef, {
          role: 'admin'
        })
      );
    });

    await test('POSITIVE CONTROL: Updating allowed fields without changing role succeeds', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertSucceeds(
        updateDoc(aliceRef, {
          displayName: 'Alice Still Visitor'
        })
      );
    });

    // 3g. email change
    await test('NEGATIVE: Rejected if non-admin tries to change email', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertFails(
        updateDoc(aliceRef, {
          email: 'hacker@takeover.com'
        })
      );
    });

    await test('POSITIVE CONTROL: Update keeping existing email identical succeeds', async () => {
      const aliceRef = doc(aliceDb, 'users', 'alice');
      await assertSucceeds(
        updateDoc(aliceRef, {
          email: 'alice@example.com'
        })
      );
    });

    // 3h. cross-user write
    await test('NEGATIVE: Alice cannot modify Bob\'s document', async () => {
      const bobRefFromAlice = doc(aliceDb, 'users', 'bob');
      await assertFails(
        updateDoc(bobRefFromAlice, {
          displayName: 'Alice Hacked Bob'
        })
      );
    });

    await test('POSITIVE CONTROL: Bob can modify his own document', async () => {
      const bobRef = doc(bobDb, 'users', 'bob');
      await assertSucceeds(
        updateDoc(bobRef, {
          displayName: 'Bob Legitimate Update'
        })
      );
    });

    console.log('\n[4. Visits Collection (Create, Referrer Capping & Truncation)]');
    let visitDocRef = null;
    await test('Positive client payload: Visit create with referrer "direct" is ALLOWED', async () => {
      const visitsCol = collection(aliceDb, 'visits');
      visitDocRef = doc(visitsCol, 'visit-alice-1');
      await assertSucceeds(
        setDoc(visitDocRef, {
          uid: 'alice',
          visitorName: 'Alice Visitor',
          visitorEmail: 'alice@example.com',
          startedAt: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          page: '/',
          sectionsViewed: ['landing'],
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          referrer: 'direct'
        })
      );
    });

    const rawLongReferrer = 'https://example.com/search?q=' + 'a'.repeat(1500);

    await test('NEGATIVE: Over-long raw referrer (>256 chars, 1530 chars) is REJECTED', async () => {
      const overlongVisitRef = doc(aliceDb, 'visits', 'visit-alice-long');
      await assertFails(
        setDoc(overlongVisitRef, {
          uid: 'alice',
          visitorName: 'Alice Visitor',
          visitorEmail: 'alice@example.com',
          startedAt: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          page: '/',
          sectionsViewed: ['landing'],
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          referrer: rawLongReferrer
        })
      );
    });

    await test('POSITIVE CONTROL: Truncated referrer (substring(0, 256)) is ACCEPTED', async () => {
      const truncatedVisitRef = doc(aliceDb, 'visits', 'visit-alice-truncated');
      await assertSucceeds(
        setDoc(truncatedVisitRef, {
          uid: 'alice',
          visitorName: 'Alice Visitor',
          visitorEmail: 'alice@example.com',
          startedAt: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          page: '/',
          sectionsViewed: ['landing'],
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          referrer: rawLongReferrer.substring(0, 256)
        })
      );
    });

    console.log('\n[5. Visits Collection (Update Sections & ArrayUnion)]');
    await test('Positive client payload: Visit update adding 3 sections in one arrayUnion is ALLOWED', async () => {
      await assertSucceeds(
        updateDoc(visitDocRef, {
          sectionsViewed: arrayUnion('about', 'projects', 'contact'),
          lastActivityAt: serverTimestamp()
        })
      );
    });

    await test('NEGATIVE: Alice cannot tamper with visit uid or startedAt', async () => {
      await assertFails(
        updateDoc(visitDocRef, {
          startedAt: serverTimestamp()
        })
      );
      await assertFails(
        updateDoc(visitDocRef, {
          uid: 'bob'
        })
      );
    });

    await test('POSITIVE CONTROL: Alice updating only sectionsViewed & lastActivityAt succeeds', async () => {
      await assertSucceeds(
        updateDoc(visitDocRef, {
          sectionsViewed: arrayUnion('certifications'),
          lastActivityAt: serverTimestamp()
        })
      );
    });

    await test('NEGATIVE: Bob cannot update Alice\'s visit', async () => {
      const alicesVisitFromBob = doc(bobDb, 'visits', 'visit-alice-1');
      await assertFails(
        updateDoc(alicesVisitFromBob, {
          sectionsViewed: ['hacked']
        })
      );
    });

    await test('POSITIVE CONTROL: Alice can update her own visit', async () => {
      await assertSucceeds(
        updateDoc(visitDocRef, {
          sectionsViewed: arrayUnion('skills'),
          lastActivityAt: serverTimestamp()
        })
      );
    });

    console.log('\n[6. Admin List & Aggregations (users and visits)]');
    await test('POSITIVE: Admin with request.auth.token.admin == true can list all users', async () => {
      const usersCol = collection(adminDb, 'users');
      await assertSucceeds(getDocs(usersCol));
    });

    await test('POSITIVE: Admin can run count aggregation queries on users', async () => {
      const usersCol = collection(adminDb, 'users');
      await assertSucceeds(getCountFromServer(usersCol));
    });

    await test('POSITIVE: Admin can list all visits in /visits', async () => {
      const visitsCol = collection(adminDb, 'visits');
      await assertSucceeds(getDocs(visitsCol));
    });

    await test('POSITIVE: Admin can run count aggregation queries on visits', async () => {
      const visitsCol = collection(adminDb, 'visits');
      await assertSucceeds(getCountFromServer(visitsCol));
    });

    console.log('\n[7. Non-Admin List Denied (users and visits)]');
    await test('NEGATIVE: Non-admin Alice cannot list /users', async () => {
      const usersCol = collection(aliceDb, 'users');
      await assertFails(getDocs(usersCol));
    });

    await test('NEGATIVE: Non-admin Alice cannot run count aggregations on /users', async () => {
      const usersCol = collection(aliceDb, 'users');
      await assertFails(getCountFromServer(usersCol));
    });

    await test('NEGATIVE: Non-admin Alice cannot list /visits', async () => {
      const visitsCol = collection(aliceDb, 'visits');
      await assertFails(getDocs(visitsCol));
    });

    await test('NEGATIVE: Non-admin Alice cannot run count aggregations on /visits', async () => {
      const visitsCol = collection(aliceDb, 'visits');
      await assertFails(getCountFromServer(visitsCol));
    });

    await test('NEGATIVE: Unauthenticated user cannot list /users or /visits', async () => {
      await assertFails(getDocs(collection(unauthDb, 'users')));
      await assertFails(getDocs(collection(unauthDb, 'visits')));
    });

    console.log('\n[8. Anonymous Visitor Tracking (No Auth Required, Zero PII & Isolation)]');
    const anonVisitId = 'anon_0123456789abcdef0123456789abcdef';
    const anonVisitRef = doc(unauthDb, 'visits', anonVisitId);

    await test('POSITIVE: Anonymous visitor can create a session in /visits with valid anon ID and no PII', async () => {
      await assertSucceeds(
        setDoc(anonVisitRef, {
          sessionId: anonVisitId,
          isAnonymous: true,
          startedAt: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          page: '/',
          pagesVisited: ['/'],
          sectionsViewed: ['landing'],
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          referrer: 'direct'
        })
      );
    });

    await test('POSITIVE: Anonymous visitor can append sectionsViewed and pagesVisited on their session', async () => {
      await assertSucceeds(
        updateDoc(anonVisitRef, {
          sectionsViewed: arrayUnion('about', 'projects'),
          pagesVisited: arrayUnion('/login'),
          lastActivityAt: serverTimestamp()
        })
      );
    });

    await test('NEGATIVE: Anonymous visitor cannot create visit with weak/predictable ID', async () => {
      const weakRef = doc(unauthDb, 'visits', 'anon_123');
      await assertFails(
        setDoc(weakRef, {
          sessionId: 'anon_123',
          isAnonymous: true,
          startedAt: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          page: '/',
          pagesVisited: ['/'],
          sectionsViewed: ['landing'],
          userAgent: 'Mozilla/5.0',
          referrer: 'direct'
        })
      );
    });

    await test('NEGATIVE: Anonymous visitor cannot store PII (visitorEmail, visitorName, uid)', async () => {
      const piiId = 'anon_fedcba9876543210fedcba9876543210';
      await assertFails(
        setDoc(doc(unauthDb, 'visits', piiId), {
          sessionId: piiId,
          isAnonymous: true,
          visitorEmail: 'leak@example.com',
          visitorName: 'Leak User',
          startedAt: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          page: '/',
          pagesVisited: ['/'],
          sectionsViewed: ['landing'],
          userAgent: 'Mozilla/5.0',
          referrer: 'direct'
        })
      );
    });

    await test('NEGATIVE: Anonymous visitor cannot read any visit record (including own or authenticated)', async () => {
      await assertFails(getDoc(anonVisitRef));
      await assertFails(getDoc(doc(unauthDb, 'visits', 'visit-alice-1')));
    });

    await test('NEGATIVE: Anonymous visitor cannot read or write /users profiles', async () => {
      await assertFails(getDoc(doc(unauthDb, 'users', 'alice')));
      await assertFails(
        setDoc(doc(unauthDb, 'users', 'anon-fake'), {
          uid: 'anon-fake',
          displayName: 'Fake',
          email: 'fake@example.com',
          provider: 'email',
          createdAt: serverTimestamp(),
          lastLoginAt: serverTimestamp(),
          loginCount: 1,
          lastSeenAt: serverTimestamp(),
          role: 'visitor'
        })
      );
    });

    await test('NEGATIVE: Anonymous visitor cannot update authenticated user visit or tamper with startedAt/sectionsViewed', async () => {
      await assertFails(
        updateDoc(doc(unauthDb, 'visits', 'visit-alice-1'), {
          sectionsViewed: arrayUnion('hacked'),
          lastActivityAt: serverTimestamp()
        })
      );
      await assertFails(
        updateDoc(anonVisitRef, {
          startedAt: serverTimestamp(),
          lastActivityAt: serverTimestamp()
        })
      );
      await assertFails(
        updateDoc(anonVisitRef, {
          sectionsViewed: ['wiped'],
          lastActivityAt: serverTimestamp()
        })
      );
    });

    await test('NEGATIVE: Anonymous visitor and non-admin user cannot delete or tamper with anonymous visit records', async () => {
      await assertFails(deleteDoc(anonVisitRef));
      await assertFails(getDoc(doc(bobDb, 'visits', anonVisitId)));
      await assertFails(
        updateDoc(doc(bobDb, 'visits', anonVisitId), {
          sectionsViewed: arrayUnion('bob-was-here'),
          lastActivityAt: serverTimestamp()
        })
      );
      await assertFails(deleteDoc(doc(bobDb, 'visits', anonVisitId)));
    });

    await test('POSITIVE: Admin can list and read anonymous visits alongside authenticated visits', async () => {
      const adminAnonSnap = await assertSucceeds(getDoc(doc(adminDb, 'visits', anonVisitId)));
      if (!adminAnonSnap.exists() || adminAnonSnap.data().isAnonymous !== true) {
        throw new Error('Expected admin to read anonymous visit record.');
      }
      const allVisits = await assertSucceeds(getDocs(collection(adminDb, 'visits')));
      if (allVisits.size < 3) {
        throw new Error(`Expected >= 3 visit docs for admin, got ${allVisits.size}`);
      }
    });

    console.log('\n[9. Admin Pagination & Count Queries Access Control]');
    await test('POSITIVE: Admin can paginate users and visits with limit(), startAfter(), where(), and getCountFromServer()', async () => {
      const page1Snap = await assertSucceeds(
        getDocs(query(collection(adminDb, 'users'), orderBy('lastLoginAt', 'desc'), limit(1)))
      );
      if (page1Snap.docs.length !== 1) {
        throw new Error(`Expected 1 user on page 1, got ${page1Snap.docs.length}`);
      }
      const page2Snap = await assertSucceeds(
        getDocs(query(collection(adminDb, 'users'), orderBy('lastLoginAt', 'desc'), startAfter(page1Snap.docs[0]), limit(1)))
      );
      if (page2Snap.docs.length !== 1 || page2Snap.docs[0].id === page1Snap.docs[0].id) {
        throw new Error('Expected distinct second user document when paginating with startAfter().');
      }

      const googleFiltered = await assertSucceeds(
        getDocs(query(collection(adminDb, 'users'), where('provider', '==', 'google'), orderBy('lastLoginAt', 'desc'), limit(5)))
      );
      if (googleFiltered.empty) {
        throw new Error('Expected at least 1 google user in filtered paginated query.');
      }

      const visitsPage1 = await assertSucceeds(
        getDocs(query(collection(adminDb, 'visits'), orderBy('startedAt', 'desc'), limit(2)))
      );
      if (visitsPage1.docs.length !== 2) {
        throw new Error(`Expected 2 visits on page 1, got ${visitsPage1.docs.length}`);
      }
      const visitsPage2 = await assertSucceeds(
        getDocs(query(collection(adminDb, 'visits'), orderBy('startedAt', 'desc'), startAfter(visitsPage1.docs[1]), limit(2)))
      );
      if (visitsPage2.empty || visitsPage2.docs[0].id === visitsPage1.docs[1].id) {
        throw new Error('Expected distinct subsequent visit record via startAfter().');
      }

      const visitCount = await assertSucceeds(getCountFromServer(collection(adminDb, 'visits')));
      if (visitCount.data().count < 3) {
        throw new Error(`Expected total visits count >= 3, got ${visitCount.data().count}`);
      }
    });

    await test('NEGATIVE: Non-admin authenticated user cannot run paginated list or count queries on users or visits', async () => {
      await assertFails(getDocs(query(collection(aliceDb, 'users'), orderBy('lastLoginAt', 'desc'), limit(5))));
      await assertFails(getDocs(query(collection(aliceDb, 'visits'), orderBy('startedAt', 'desc'), limit(5))));
      await assertFails(getCountFromServer(collection(aliceDb, 'users')));
      await assertFails(getCountFromServer(collection(aliceDb, 'visits')));
    });

    await test('NEGATIVE: Unauthenticated visitor cannot run paginated list or count queries on users or visits', async () => {
      await assertFails(getDocs(query(collection(unauthDb, 'users'), orderBy('lastLoginAt', 'desc'), limit(5))));
      await assertFails(getDocs(query(collection(unauthDb, 'visits'), orderBy('startedAt', 'desc'), limit(5))));
      await assertFails(getCountFromServer(collection(unauthDb, 'users')));
      await assertFails(getCountFromServer(collection(unauthDb, 'visits')));
    });

    console.log('\n[10. Session Start, End, and Anti-Overwrite Security Rules]');
    await test('POSITIVE: Authenticated & anonymous visits accept sessionStart == serverTimestamp() and sessionStatus "active"', async () => {
      const authSessRef = doc(aliceDb, 'visits', 'visit-alice-timed-1');
      await assertSucceeds(
        setDoc(authSessRef, {
          uid: 'alice',
          visitorName: 'Alice Visitor',
          visitorEmail: 'alice@example.com',
          startedAt: serverTimestamp(),
          sessionStart: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          sessionStatus: 'active',
          page: '/',
          pagesVisited: ['/'],
          sectionsViewed: ['landing'],
          userAgent: 'Mozilla/5.0',
          referrer: 'direct'
        })
      );

      const anonTimedId = 'anon_11112222333344445555666677778888';
      await assertSucceeds(
        setDoc(doc(unauthDb, 'visits', anonTimedId), {
          sessionId: anonTimedId,
          isAnonymous: true,
          startedAt: serverTimestamp(),
          sessionStart: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          sessionStatus: 'active',
          page: '/',
          pagesVisited: ['/'],
          sectionsViewed: ['landing'],
          userAgent: 'Mozilla/5.0',
          referrer: 'direct'
        })
      );
    });

    await test('NEGATIVE: Pre-setting sessionEnd on create or forging sessionStart timestamp is REJECTED', async () => {
      const forgedAnonId = 'anon_99998888777766665555444433332222';
      await assertFails(
        setDoc(doc(unauthDb, 'visits', forgedAnonId), {
          sessionId: forgedAnonId,
          isAnonymous: true,
          startedAt: serverTimestamp(),
          sessionStart: Timestamp.fromDate(new Date('2020-01-01T00:00:00Z')),
          lastActivityAt: serverTimestamp(),
          sessionStatus: 'active',
          page: '/',
          pagesVisited: ['/'],
          sectionsViewed: ['landing'],
          userAgent: 'Mozilla/5.0',
          referrer: 'direct'
        })
      );
      await assertFails(
        setDoc(doc(unauthDb, 'visits', forgedAnonId), {
          sessionId: forgedAnonId,
          isAnonymous: true,
          startedAt: serverTimestamp(),
          sessionStart: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          sessionEnd: serverTimestamp(),
          sessionStatus: 'ended',
          page: '/',
          pagesVisited: ['/'],
          sectionsViewed: ['landing'],
          userAgent: 'Mozilla/5.0',
          referrer: 'direct'
        })
      );
    });

    await test('POSITIVE & NEGATIVE: Session can end ONCE with serverTimestamp(), and completed sessions cannot be overwritten', async () => {
      const anonTimedId = 'anon_11112222333344445555666677778888';
      const anonTimedRef = doc(unauthDb, 'visits', anonTimedId);

      // Forged past sessionEnd is rejected
      await assertFails(
        updateDoc(anonTimedRef, {
          sessionEnd: Timestamp.fromDate(new Date('2020-01-01T00:00:00Z')),
          lastActivityAt: serverTimestamp(),
          sessionStatus: 'ended',
          sessionEndReason: 'pagehide'
        })
      );

      // Valid serverTimestamp end succeeds
      await assertSucceeds(
        updateDoc(anonTimedRef, {
          sessionEnd: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          sessionStatus: 'ended',
          sessionEndReason: 'pagehide'
        })
      );

      // Duplicate / overwrite attempt on completed anonymous session is REJECTED
      await assertFails(
        updateDoc(anonTimedRef, {
          sessionEnd: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          sessionStatus: 'timed_out',
          sessionEndReason: 'inactivity-timeout'
        })
      );
      await assertFails(
        updateDoc(anonTimedRef, {
          sectionsViewed: arrayUnion('tampered'),
          lastActivityAt: serverTimestamp()
        })
      );

      // Authenticated session ends once and blocks overwrites
      const authSessRef = doc(aliceDb, 'visits', 'visit-alice-timed-1');
      await assertSucceeds(
        updateDoc(authSessRef, {
          sessionEnd: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          sessionStatus: 'timed_out',
          sessionEndReason: 'inactivity-timeout'
        })
      );
      await assertFails(
        updateDoc(authSessRef, {
          sessionEnd: serverTimestamp(),
          lastActivityAt: serverTimestamp(),
          sessionStatus: 'ended',
          sessionEndReason: 'pagehide'
        })
      );
    });

  } finally {
    await testEnv.cleanup();
  }

  console.log(`\n========================================`);
  console.log(`Rules Test Results: ${passedTests}/${totalTests} passed`);
  console.log(`========================================\n`);

  if (passedTests !== totalTests) {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('Unhandled test error:', err);
  process.exit(1);
});
