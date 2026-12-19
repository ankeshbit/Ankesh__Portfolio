import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  collection,
  addDoc,
  serverTimestamp,
  increment,
  query,
  orderBy,
  limit,
  getDocs,
  arrayUnion,
  getCountFromServer,
  where,
  Timestamp
} from 'firebase/firestore';
import { db, isFirebaseConfigured } from './config.js';

/**
 * Identify authentication provider name dynamically (whitelisted to 'google' | 'github' | 'email')
 */
export function getProviderName(user) {
  if (!user || !user.providerData || user.providerData.length === 0) {
    return 'email';
  }
  const providerId = user.providerData[0].providerId || '';
  if (providerId.includes('google')) return 'google';
  if (providerId.includes('github')) return 'github';
  return 'email';
}

/**
 * Record user profile in Firestore `users/{uid}` on successful authentication.
 * Tracks first visit, updates last visit, and increments login count.
 */
export async function syncUserProfile(user) {
  if (!db || !isFirebaseConfigured() || !user) return null;

  try {
    const userRef = doc(db, 'users', user.uid);
    const userSnap = await getDoc(userRef);
    const provider = getProviderName(user);

    const displayName = (user.displayName || user.email?.split('@')[0] || 'Visitor').substring(0, 256);
    const email = (user.email || '').substring(0, 256);
    const hasHttpsPhoto = typeof user.photoURL === 'string' && user.photoURL.startsWith('https://');

    if (!userSnap.exists()) {
      // First visit - create user document
      const initialData = {
        uid: user.uid,
        displayName,
        email,
        provider,
        createdAt: serverTimestamp(),
        lastLoginAt: serverTimestamp(),
        loginCount: 1,
        lastSeenAt: serverTimestamp(),
        role: 'visitor'
      };

      if (hasHttpsPhoto && user.photoURL.length <= 2048) {
        initialData.photoURL = user.photoURL;
      }

      await setDoc(userRef, initialData);
      return initialData;
    } else {
      // Returning visitor - update existing document
      const updateData = {
        lastLoginAt: serverTimestamp(),
        lastSeenAt: serverTimestamp(),
        loginCount: increment(1)
      };

      if (user.displayName) {
        updateData.displayName = user.displayName.substring(0, 256);
      }
      if (hasHttpsPhoto && user.photoURL.length <= 2048) {
        updateData.photoURL = user.photoURL;
      }

      await updateDoc(userRef, updateData);
      return { ...userSnap.data(), ...updateData };
    }
  } catch (error) {
    console.error('Error syncing user profile to Firestore:', error);
    return null;
  }
}

const inFlightSyncs = new Map();

/**
 * Guarded profile sync to ensure syncUserProfile runs at most once per browser session per uid.
 * Returns the same promise to concurrent callers for the same uid.
 */
export async function syncUserProfileOncePerSession(user) {
  if (!user || !user.uid) return null;
  const sessionKey = `synced_profile_${user.uid}`;
  try {
    if (sessionStorage.getItem(sessionKey)) {
      return null;
    }
  } catch (_) {
    // sessionStorage unavailable
  }

  if (inFlightSyncs.has(user.uid)) {
    return inFlightSyncs.get(user.uid);
  }

  const syncPromise = (async () => {
    try {
      const result = await syncUserProfile(user);
      if (result) {
        try {
          sessionStorage.setItem(sessionKey, '1');
        } catch (_) {}
      }
      return result;
    } finally {
      inFlightSyncs.delete(user.uid);
    }
  })();

  inFlightSyncs.set(user.uid, syncPromise);
  return syncPromise;
}

/**
 * Update user's lastSeenAt timestamp
 */
export async function updateLastSeen(uid) {
  if (!db || !isFirebaseConfigured() || !uid) return;
  try {
    const userRef = doc(db, 'users', uid);
    await updateDoc(userRef, {
      lastSeenAt: serverTimestamp()
    });
  } catch (err) {
    // Non-critical, ignore
  }
}

export const ANON_SESSION_ID_PATTERN = /^anon_[a-f0-9]{32,64}$/;

/**
 * Generate a cryptographically random anonymous session ID
 */
export function generateAnonymousSessionId() {
  const bytes = new Uint8Array(16);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    throw new Error('Cryptographically secure random generator is unavailable.');
  }
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `anon_${hex}`;
}

function getSafePage(explicitPage) {
  const raw = typeof explicitPage === 'string' && explicitPage.trim()
    ? explicitPage.trim()
    : (typeof window !== 'undefined' && window.location?.pathname ? window.location.pathname : '/');
  return raw.substring(0, 256);
}

function getSafeUserAgent() {
  return (typeof navigator !== 'undefined' && navigator.userAgent ? navigator.userAgent : '').substring(0, 150);
}

function getSafeReferrer() {
  return (typeof document !== 'undefined' && document.referrer ? document.referrer : 'direct').substring(0, 256);
}

function sanitizeStringList(items, maxLen = 64, maxItems = 20) {
  const arr = Array.isArray(items) ? items : (typeof items === 'string' ? [items] : []);
  const unique = [];
  const seen = new Set();
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().substring(0, maxLen);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    unique.push(cleaned);
    if (unique.length >= maxItems) break;
  }
  return unique;
}

/**
 * Build Firestore document payload for an authenticated visitor session
 */
export function buildAuthenticatedVisitPayload(user, options = {}) {
  const page = getSafePage(options.page);
  const sectionsViewed = sanitizeStringList(options.sections ?? ['landing'], 64, 20);
  const pagesVisited = sanitizeStringList(options.pages ?? [page], 256, 20);

  return {
    uid: user.uid,
    visitorName: (user.displayName || user.email?.split('@')[0] || 'Visitor').substring(0, 256),
    visitorEmail: (user.email || '').substring(0, 256),
    startedAt: serverTimestamp(),
    lastActivityAt: serverTimestamp(),
    page,
    pagesVisited: pagesVisited.length ? pagesVisited : [page],
    sectionsViewed: sectionsViewed.length ? sectionsViewed : ['landing'],
    userAgent: getSafeUserAgent(),
    referrer: getSafeReferrer()
  };
}

/**
 * Build Firestore document payload for an anonymous visitor session (strictly no PII)
 */
export function buildAnonymousVisitPayload(sessionId, options = {}) {
  if (typeof sessionId !== 'string' || !ANON_SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error('Invalid anonymous session ID format.');
  }
  const page = getSafePage(options.page);
  const sectionsViewed = sanitizeStringList(options.sections ?? ['landing'], 64, 20);
  const pagesVisited = sanitizeStringList(options.pages ?? [page], 256, 20);

  return {
    sessionId,
    isAnonymous: true,
    startedAt: serverTimestamp(),
    lastActivityAt: serverTimestamp(),
    page,
    pagesVisited: pagesVisited.length ? pagesVisited : [page],
    sectionsViewed,
    userAgent: getSafeUserAgent(),
    referrer: getSafeReferrer()
  };
}

/**
 * Create a new visit session record in `visits/{visitId}` for either
 * authenticated users or anonymous visitors (without requiring Firebase Auth).
 */
export async function createVisitRecord(user = null, options = {}) {
  if (!db || !isFirebaseConfigured()) return null;

  try {
    if (user && user.uid) {
      const visitsCol = collection(db, 'visits');
      const payload = buildAuthenticatedVisitPayload(user, options);
      const visitDoc = await addDoc(visitsCol, payload);
      return visitDoc.id;
    }

    const sessionId = (typeof options.sessionId === 'string' && ANON_SESSION_ID_PATTERN.test(options.sessionId))
      ? options.sessionId
      : generateAnonymousSessionId();

    const visitRef = doc(db, 'visits', sessionId);
    const payload = buildAnonymousVisitPayload(sessionId, options);
    await setDoc(visitRef, payload);
    return sessionId;
  } catch (error) {
    console.warn('Error creating visit record:', error?.message || error);
    return null;
  }
}

/**
 * Record activity (section views and/or visited pages) for an active visit session.
 * Accepts an array/string of sections or an object `{ sections, pages }`.
 */
export async function updateVisitActivity(visitId, activity) {
  if (!db || !isFirebaseConfigured() || !visitId || !activity) {
    return { ok: false, skipped: true };
  }

  let sectionsInput = [];
  let pagesInput = [];

  if (Array.isArray(activity) || typeof activity === 'string') {
    sectionsInput = activity;
  } else if (typeof activity === 'object') {
    sectionsInput = activity.sections || [];
    pagesInput = activity.pages || [];
  }

  const sectionsArray = sanitizeStringList(sectionsInput, 64, 20);
  const pagesArray = sanitizeStringList(pagesInput, 256, 20);

  if (!sectionsArray.length && !pagesArray.length) {
    return { ok: false, skipped: true };
  }

  const updateData = {
    lastActivityAt: serverTimestamp()
  };

  if (sectionsArray.length) {
    updateData.sectionsViewed = arrayUnion(...sectionsArray);
  }
  if (pagesArray.length) {
    updateData.pagesVisited = arrayUnion(...pagesArray);
  }

  try {
    const visitRef = doc(db, 'visits', visitId);
    await updateDoc(visitRef, updateData);
    return { ok: true };
  } catch (error) {
    console.warn('Error updating visit activity:', error?.message || error);
    return { ok: false, code: error?.code || 'unknown' };
  }
}

/**
 * Fetch all visitors and visits for the Admin Dashboard
 */
export async function getAdminVisitorData() {
  if (!db || !isFirebaseConfigured()) {
    throw new Error('Firebase is not configured.');
  }

  const usersCol = collection(db, 'users');
  const visitsCol = collection(db, 'visits');

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  /**
   * Note on Firestore Composite Indexes:
   * The count queries below use single-field filters:
   * - where('createdAt', '>=', Timestamp.fromDate(sevenDaysAgo))
   * - where('loginCount', '>', 1)
   * - where('startedAt', '>=', Timestamp.fromDate(startOfToday))
   * These utilize Firestore's automatic single-field indexes without needing composite indexes.
   * If any query combines multiple inequality filters or combines where() with an orderBy()
   * on a different field, composite indexes would be required.
   */
  const [
    totalUsersSnap,
    newUsersSnap,
    returningUsersSnap,
    visitsTodaySnap,
    usersSnap,
    visitsSnap
  ] = await Promise.all([
    getCountFromServer(usersCol),
    getCountFromServer(query(usersCol, where('createdAt', '>=', Timestamp.fromDate(sevenDaysAgo)))),
    getCountFromServer(query(usersCol, where('loginCount', '>', 1))),
    getCountFromServer(query(visitsCol, where('startedAt', '>=', Timestamp.fromDate(startOfToday)))),
    getDocs(query(usersCol, orderBy('lastLoginAt', 'desc'), limit(200))),
    getDocs(query(visitsCol, orderBy('startedAt', 'desc'), limit(50))).catch(err => {
      console.warn('Visits query notice:', err.message);
      return { forEach: () => {} };
    })
  ]);

  const visitors = [];
  usersSnap.forEach(docSnap => {
    visitors.push({ id: docSnap.id, ...docSnap.data() });
  });

  const visits = [];
  visitsSnap.forEach(docSnap => {
    visits.push({ id: docSnap.id, ...docSnap.data() });
  });

  return {
    visitors,
    visits,
    stats: {
      totalVisitors: totalUsersSnap.data().count,
      newVisitors: newUsersSnap.data().count,
      visitsToday: visitsTodaySnap.data().count,
      returningVisitors: returningUsersSnap.data().count
    }
  };
}
