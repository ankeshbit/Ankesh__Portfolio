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
  startAfter,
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

function readPositiveIntConfig(key, fallback) {
  try {
    const raw = typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env[key] : undefined;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  } catch (_) {
    // Ignore environment access issues outside Vite
  }
  return fallback;
}

export const DEFAULT_INACTIVITY_TIMEOUT_MS = readPositiveIntConfig('VITE_SESSION_INACTIVITY_TIMEOUT_MS', 15 * 60 * 1000);
export const SESSION_END_REASONS = new Set([
  'pagehide',
  'beforeunload',
  'inactivity-timeout',
  'navigation',
  'sign-out',
  'auth-transition',
  'session-end'
]);

/**
 * Safely convert Firestore Timestamp, Date, ISO string, or epoch ms to epoch milliseconds.
 */
export function toMillisSafe(ts) {
  if (!ts) return null;
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (ts instanceof Date) return Number.isFinite(ts.getTime()) ? ts.getTime() : null;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') {
    const ns = typeof ts.nanoseconds === 'number' ? ts.nanoseconds : 0;
    return ts.seconds * 1000 + Math.floor(ns / 1e6);
  }
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Format duration in milliseconds into a concise human-readable string.
 */
export function formatDurationMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return null;
  }
  if (ms === 0) return '0s';
  if (ms < 1000) return '< 1s';

  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

/**
 * Derive reliable session timing and status from Firestore server timestamps.
 * Never claims an exact duration when end time is unavailable or timed out due to idle inactivity.
 */
export function computeSessionTiming(visit, options = {}) {
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const inactivityTimeoutMs = typeof options.inactivityTimeoutMs === 'number' && options.inactivityTimeoutMs > 0
    ? options.inactivityTimeoutMs
    : DEFAULT_INACTIVITY_TIMEOUT_MS;

  const startMs = toMillisSafe(visit?.sessionStart) ?? toMillisSafe(visit?.startedAt);
  const endMs = toMillisSafe(visit?.sessionEnd);
  const lastActivityMs = toMillisSafe(visit?.lastActivityAt);
  const endReason = typeof visit?.sessionEndReason === 'string' ? visit.sessionEndReason : null;
  const status = typeof visit?.sessionStatus === 'string' ? visit.sessionStatus : null;

  if (endMs !== null) {
    if (endReason === 'inactivity-timeout' || status === 'timed_out') {
      const estActiveMs = (startMs !== null && lastActivityMs !== null)
        ? Math.max(0, lastActivityMs - startMs)
        : null;
      return {
        state: 'timed_out',
        startMs,
        endMs,
        lastActivityMs,
        durationMs: estActiveMs,
        isExact: false,
        reason: endReason || 'inactivity-timeout'
      };
    }

    const durationMs = startMs !== null ? Math.max(0, endMs - startMs) : null;
    return {
      state: 'ended',
      startMs,
      endMs,
      lastActivityMs,
      durationMs,
      isExact: durationMs !== null,
      reason: endReason || 'session-end'
    };
  }

  const refMs = lastActivityMs ?? startMs;
  const idleElapsedMs = refMs !== null ? Math.max(0, nowMs - refMs) : null;

  if (idleElapsedMs !== null && idleElapsedMs <= inactivityTimeoutMs) {
    const activeSoFarMs = (startMs !== null && lastActivityMs !== null)
      ? Math.max(0, lastActivityMs - startMs)
      : (startMs !== null ? Math.max(0, nowMs - startMs) : null);
    return {
      state: 'active',
      startMs,
      endMs: null,
      lastActivityMs,
      durationMs: activeSoFarMs,
      isExact: false,
      reason: null
    };
  }

  const estActiveMs = (startMs !== null && lastActivityMs !== null && lastActivityMs > startMs)
    ? (lastActivityMs - startMs)
    : null;
  return {
    state: 'end_unavailable',
    startMs,
    endMs: null,
    lastActivityMs,
    durationMs: estActiveMs,
    isExact: false,
    reason: 'end-unavailable'
  };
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
    sessionStart: serverTimestamp(),
    lastActivityAt: serverTimestamp(),
    sessionStatus: 'active',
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
    sessionStart: serverTimestamp(),
    lastActivityAt: serverTimestamp(),
    sessionStatus: 'active',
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
 * Record activity (section views, visited pages, or touch) for an active visit session.
 * Accepts an array/string of sections or an object `{ sections, pages, touch }`.
 */
export async function updateVisitActivity(visitId, activity) {
  if (!db || !isFirebaseConfigured() || !visitId || !activity) {
    return { ok: false, skipped: true };
  }

  let sectionsInput = [];
  let pagesInput = [];
  let touchOnly = false;

  if (Array.isArray(activity) || typeof activity === 'string') {
    sectionsInput = activity;
  } else if (typeof activity === 'object') {
    sectionsInput = activity.sections || [];
    pagesInput = activity.pages || [];
    touchOnly = Boolean(activity.touch);
  }

  const sectionsArray = sanitizeStringList(sectionsInput, 64, 20);
  const pagesArray = sanitizeStringList(pagesInput, 256, 20);

  if (!sectionsArray.length && !pagesArray.length && !touchOnly) {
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
    console.warn('Error updating visit activity:', error?.code || error?.message || error);
    return { ok: false, code: error?.code || 'unknown' };
  }
}

function getFirestoreCommitEndpoint(projectId) {
  const emulatorHost = (typeof import.meta !== 'undefined' && import.meta.env?.DEV && import.meta.env?.VITE_FIRESTORE_EMULATOR_HOST)
    ? String(import.meta.env.VITE_FIRESTORE_EMULATOR_HOST).trim()
    : '';
  const baseUrl = emulatorHost
    ? `http://${emulatorHost}`
    : 'https://firestore.googleapis.com';
  return `${baseUrl}/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:commit`;
}

/**
 * Mark an active visit session as ended with a server-authoritative `sessionEnd` timestamp.
 * Uses `fetch(..., { keepalive: true })` during tab unload when available so updates survive tab close.
 */
export async function endVisitRecord(visitId, options = {}) {
  if (!visitId || typeof visitId !== 'string') {
    return { ok: false, skipped: true };
  }

  const safeReason = SESSION_END_REASONS.has(options.reason) ? options.reason : 'session-end';
  const sessionStatus = safeReason === 'inactivity-timeout' ? 'timed_out' : 'ended';
  const isAnonVisit = ANON_SESSION_ID_PATTERN.test(visitId);
  const authToken = typeof options.authToken === 'string' && options.authToken ? options.authToken : null;

  // Keepalive REST commit fallback during pagehide/unload so request survives tab teardown
  if (options.keepalive && !options.db && typeof fetch === 'function' && isFirebaseConfigured()) {
    const projectId = typeof import.meta !== 'undefined' ? import.meta.env?.VITE_FIREBASE_PROJECT_ID : null;
    if (projectId && (isAnonVisit || authToken)) {
      try {
        const docName = `projects/${projectId}/databases/(default)/documents/visits/${visitId}`;
        const headers = { 'Content-Type': 'application/json' };
        if (authToken && !isAnonVisit) {
          headers.Authorization = `Bearer ${authToken}`;
        }
        const response = await fetch(getFirestoreCommitEndpoint(projectId), {
          method: 'POST',
          headers,
          keepalive: true,
          body: JSON.stringify({
            writes: [
              {
                update: {
                  name: docName,
                  fields: {
                    sessionStatus: { stringValue: sessionStatus },
                    sessionEndReason: { stringValue: safeReason }
                  }
                },
                updateMask: {
                  fieldPaths: ['sessionStatus', 'sessionEndReason']
                },
                currentDocument: {
                  exists: true
                },
                updateTransforms: [
                  { fieldPath: 'sessionEnd', setToServerValue: 'REQUEST_TIME' },
                  { fieldPath: 'lastActivityAt', setToServerValue: 'REQUEST_TIME' }
                ]
              }
            ]
          })
        });
        if (response && response.ok) {
          return { ok: true, via: 'keepalive', reason: safeReason, status: sessionStatus };
        }
      } catch (_) {
        // Fall through to standard updateDoc if keepalive fetch fails synchronously
      }
    }
  }

  let targetDb;
  try {
    targetDb = resolveFirestoreDb(options.db);
  } catch (_) {
    return { ok: false, skipped: true };
  }

  try {
    const visitRef = doc(targetDb, 'visits', visitId);
    await updateDoc(visitRef, {
      sessionEnd: serverTimestamp(),
      lastActivityAt: serverTimestamp(),
      sessionStatus,
      sessionEndReason: safeReason
    });
    return { ok: true, via: 'sdk', reason: safeReason, status: sessionStatus };
  } catch (error) {
    console.warn('Notice ending visit record:', error?.code || 'unknown');
    return { ok: false, code: error?.code || 'unknown' };
  }
}

export const DEFAULT_USERS_PAGE_SIZE = 25;
export const DEFAULT_VISITS_PAGE_SIZE = 25;
const ALLOWED_PROVIDER_FILTERS = new Set(['google', 'github', 'email']);

function resolveFirestoreDb(dbOverride) {
  if (dbOverride) return dbOverride;
  if (!db || !isFirebaseConfigured()) {
    throw new Error('Firebase is not configured.');
  }
  return db;
}

function normalizePageSize(pageSize, fallback) {
  const parsed = Number(pageSize);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(Math.floor(parsed), 100);
}

/**
 * Resolve admin sort key to Firestore [field, direction]
 */
export function resolveUsersSort(sortBy) {
  switch (sortBy) {
    case 'lastVisitAsc':
      return ['lastLoginAt', 'asc'];
    case 'loginCountDesc':
      return ['loginCount', 'desc'];
    case 'nameAsc':
      return ['displayName', 'asc'];
    case 'lastVisitDesc':
    default:
      return ['lastLoginAt', 'desc'];
  }
}

export class FirestoreServiceError extends Error {
  constructor({ kind, code, userMessage, operation }) {
    super(userMessage);
    this.name = 'FirestoreServiceError';
    this.kind = kind;
    this.code = code;
    this.userMessage = userMessage;
    this.operation = operation;
  }
}

/**
 * Classify Firestore errors into structured, non-sensitive error categories.
 */
export function classifyFirestoreError(error, entityLabel = 'records', operation = 'query') {
  if (error instanceof FirestoreServiceError) {
    return error;
  }

  const rawCode = String(error?.code || '').toLowerCase();
  const rawMessage = String(error?.message || '');
  const lowerMsg = rawMessage.toLowerCase();

  let kind = 'unexpected-error';
  let code = rawCode || 'unknown';
  let userMessage = `Unexpected error while loading ${entityLabel}. Please try again.`;

  if (
    rawCode === 'permission-denied' ||
    rawCode === 'unauthenticated' ||
    lowerMsg.includes('permission_denied') ||
    lowerMsg.includes('insufficient permissions')
  ) {
    kind = 'permission-denied';
    code = rawCode || 'permission-denied';
    userMessage = `Access denied: You do not have permission to view ${entityLabel}.`;
  } else if (
    rawCode === 'failed-precondition' ||
    rawCode === 'invalid-argument' ||
    /\bindex\b/.test(lowerMsg) ||
    lowerMsg.includes('requires an index')
  ) {
    kind = 'missing-index';
    code = rawCode || 'failed-precondition';
    userMessage = `Unable to query ${entityLabel}: a required Firestore index is missing or invalid.`;
  } else if (
    rawCode === 'unavailable' ||
    rawCode === 'deadline-exceeded' ||
    rawCode === 'aborted' ||
    rawCode === 'network-request-failed' ||
    (typeof navigator !== 'undefined' && navigator.onLine === false) ||
    /network|offline|failed to fetch|could not reach|timed out|timeout|unavailable/i.test(rawMessage)
  ) {
    kind = 'network-error';
    code = rawCode || 'unavailable';
    userMessage = `Network error while loading ${entityLabel}. Please check your connection and try again.`;
  }

  return new FirestoreServiceError({ kind, code, userMessage, operation });
}

function logFirestoreError(operation, classifiedError, rawError) {
  const safeDetail = typeof rawError?.message === 'string'
    ? rawError.message.replace(/https?:\/\/\S+/gi, '[redacted-url]').substring(0, 180)
    : 'Unknown error';
  console.error(`[Firestore:${operation}]`, {
    kind: classifiedError.kind,
    code: classifiedError.code,
    detail: safeDetail
  });
}

async function getOptionalCount(targetQuery) {
  try {
    const snap = await getCountFromServer(targetQuery);
    const count = snap?.data?.()?.count;
    return Number.isFinite(count) ? count : null;
  } catch (error) {
    if (error?.code === 'permission-denied') {
      throw error;
    }
    console.warn('Firestore count query unavailable:', error?.code || 'unknown');
    return null;
  }
}

function buildPaginatedResult(snap, pageSize, totalCount = null) {
  const rawDocs = Array.isArray(snap?.docs) ? snap.docs : [];
  const hasNext = rawDocs.length > pageSize;
  const pageDocs = rawDocs.slice(0, pageSize);

  const seenIds = new Set();
  const items = [];
  for (const docSnap of pageDocs) {
    if (!docSnap || seenIds.has(docSnap.id)) continue;
    seenIds.add(docSnap.id);
    items.push({ id: docSnap.id, ...docSnap.data() });
  }

  const lastVisible = pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;

  return {
    items,
    lastVisible,
    hasNext,
    pageSize,
    totalCount
  };
}

/**
 * Fetch visit summary counters independently so visit failures do not break user metrics.
 */
export async function getAdminVisitsStats(options = {}) {
  const targetDb = resolveFirestoreDb(options.db);
  const visitsCol = collection(targetDb, 'visits');
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  try {
    const [visitsTodaySnap, totalVisitsCount] = await Promise.all([
      getCountFromServer(query(visitsCol, where('startedAt', '>=', Timestamp.fromDate(startOfToday)))),
      getOptionalCount(visitsCol)
    ]);
    return {
      visitsToday: visitsTodaySnap.data().count,
      totalVisits: totalVisitsCount,
      visitsStatsError: null
    };
  } catch (error) {
    const classified = classifyFirestoreError(error, 'visit statistics', 'getAdminVisitsStats');
    logFirestoreError('getAdminVisitsStats', classified, error);
    return {
      visitsToday: null,
      totalVisits: null,
      visitsStatsError: classified
    };
  }
}

/**
 * Fetch summary counters for the Admin Dashboard using server-side aggregation.
 * Composite Index Notes:
 * - Single-field filters below use Firestore's automatic single-field indexes.
 */
export async function getAdminDashboardStats(options = {}) {
  const targetDb = resolveFirestoreDb(options.db);
  const usersCol = collection(targetDb, 'users');

  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  let userCounts;
  try {
    userCounts = await Promise.all([
      getCountFromServer(usersCol),
      getCountFromServer(query(usersCol, where('createdAt', '>=', Timestamp.fromDate(sevenDaysAgo)))),
      getCountFromServer(query(usersCol, where('loginCount', '>', 1)))
    ]);
  } catch (error) {
    const classified = classifyFirestoreError(error, 'visitor statistics', 'getAdminDashboardStats');
    logFirestoreError('getAdminDashboardStats', classified, error);
    throw classified;
  }

  const [totalUsersSnap, newUsersSnap, returningUsersSnap] = userCounts;
  const visitsStats = await getAdminVisitsStats({ db: targetDb });

  return {
    totalVisitors: totalUsersSnap.data().count,
    newVisitors: newUsersSnap.data().count,
    visitsToday: visitsStats.visitsToday,
    returningVisitors: returningUsersSnap.data().count,
    totalVisits: visitsStats.totalVisits,
    visitsStatsError: visitsStats.visitsStatsError
  };
}

/**
 * Fetch one page of registered users using Firestore cursor pagination (limit + startAfter).
 * Composite Index Notes:
 * - Filtering by `provider` + ordering by `lastLoginAt` / `loginCount` / `displayName`
 *   requires the composite indexes declared in `firestore.indexes.json`.
 */
export async function fetchPaginatedUsers(options = {}) {
  const targetDb = resolveFirestoreDb(options.db);
  const pageSize = normalizePageSize(options.pageSize, DEFAULT_USERS_PAGE_SIZE);
  const cursor = options.cursor || null;
  const provider = ALLOWED_PROVIDER_FILTERS.has(options.provider) ? options.provider : 'all';
  const [sortField, sortDir] = resolveUsersSort(options.sortBy);
  const includeTotal = Boolean(options.includeTotal);

  const usersCol = collection(targetDb, 'users');
  const baseConstraints = [];
  if (provider !== 'all') {
    baseConstraints.push(where('provider', '==', provider));
  }

  const queryConstraints = [
    ...baseConstraints,
    orderBy(sortField, sortDir)
  ];
  if (cursor) {
    queryConstraints.push(startAfter(cursor));
  }
  queryConstraints.push(limit(pageSize + 1));

  const usersQuery = query(usersCol, ...queryConstraints);
  const countQuery = baseConstraints.length > 0 ? query(usersCol, ...baseConstraints) : usersCol;

  try {
    const [snap, totalCount] = await Promise.all([
      getDocs(usersQuery),
      includeTotal ? getOptionalCount(countQuery) : Promise.resolve(null)
    ]);

    return buildPaginatedResult(snap, pageSize, totalCount);
  } catch (error) {
    const classified = classifyFirestoreError(error, 'visitor records', 'fetchPaginatedUsers');
    logFirestoreError('fetchPaginatedUsers', classified, error);
    throw classified;
  }
}

/**
 * Fetch one page of visit activity records using Firestore cursor pagination (limit + startAfter).
 * Propagates classified FirestoreServiceError instances instead of suppressing failures.
 */
export async function fetchPaginatedVisits(options = {}) {
  const targetDb = resolveFirestoreDb(options.db);
  const pageSize = normalizePageSize(options.pageSize, DEFAULT_VISITS_PAGE_SIZE);
  const cursor = options.cursor || null;
  const includeTotal = Boolean(options.includeTotal);

  const visitsCol = collection(targetDb, 'visits');
  const queryConstraints = [orderBy('startedAt', 'desc')];
  if (cursor) {
    queryConstraints.push(startAfter(cursor));
  }
  queryConstraints.push(limit(pageSize + 1));

  const visitsQuery = query(visitsCol, ...queryConstraints);

  try {
    const [snap, totalCount] = await Promise.all([
      getDocs(visitsQuery),
      includeTotal ? getOptionalCount(visitsCol) : Promise.resolve(null)
    ]);

    return buildPaginatedResult(snap, pageSize, totalCount);
  } catch (error) {
    const classified = classifyFirestoreError(error, 'visit records', 'fetchPaginatedVisits');
    logFirestoreError('fetchPaginatedVisits', classified, error);
    throw classified;
  }
}

/**
 * Fetch initial dashboard stats and first pages of visitors and visits for the Admin Dashboard.
 * Visit-query failures are isolated so the users table and dashboard remain operational.
 */
export async function getAdminVisitorData(options = {}) {
  const targetDb = resolveFirestoreDb(options.db);
  const hasProviderFilter = Boolean(options.provider && options.provider !== 'all');
  const fetchStats = options.fetchStatsFn || getAdminDashboardStats;
  const fetchUsers = options.fetchUsersFn || fetchPaginatedUsers;
  const fetchVisits = options.fetchVisitsFn || fetchPaginatedVisits;

  const [statsOutcome, usersOutcome, visitsOutcome] = await Promise.allSettled([
    fetchStats({ db: targetDb }),
    fetchUsers({
      db: targetDb,
      pageSize: options.usersPageSize,
      provider: options.provider,
      sortBy: options.sortBy,
      includeTotal: hasProviderFilter
    }),
    fetchVisits({
      db: targetDb,
      pageSize: options.visitsPageSize,
      includeTotal: false
    })
  ]);

  if (statsOutcome.status === 'rejected') {
    throw statsOutcome.reason;
  }
  if (usersOutcome.status === 'rejected') {
    throw usersOutcome.reason;
  }

  const stats = statsOutcome.value;
  const usersPage = usersOutcome.value;
  const visitsPage = visitsOutcome.status === 'fulfilled' ? visitsOutcome.value : null;
  const visitsError = visitsOutcome.status === 'rejected'
    ? classifyFirestoreError(visitsOutcome.reason, 'visit records', 'getAdminVisitorData')
    : null;

  return {
    visitors: usersPage.items,
    visits: visitsPage ? visitsPage.items : null,
    usersPage: {
      ...usersPage,
      totalCount: hasProviderFilter ? usersPage.totalCount : stats.totalVisitors
    },
    visitsPage: visitsPage
      ? {
          ...visitsPage,
          totalCount: stats.totalVisits
        }
      : null,
    visitsError,
    stats
  };
}
