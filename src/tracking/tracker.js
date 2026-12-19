import {
  createVisitRecord as defaultCreateVisitRecord,
  updateVisitActivity as defaultUpdateVisitActivity,
  endVisitRecord as defaultEndVisitRecord,
  updateLastSeen as defaultUpdateLastSeen,
  generateAnonymousSessionId,
  ANON_SESSION_ID_PATTERN,
  DEFAULT_INACTIVITY_TIMEOUT_MS
} from '../firebase/firestore.js';

const MIN_WRITE_INTERVAL_MS = 20000; // at most 1 batched activity write every 20 seconds
const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes for authenticated lastSeenAt
const INTERACTION_THROTTLE_MS = 5000; // throttle local interaction resets

const ANON_SESSION_ID_KEY = 'portfolio_anon_session_id';
const ANON_SESSION_CREATED_KEY = 'portfolio_anon_session_created';
const ANON_SESSION_ENDED_KEY = 'portfolio_anon_session_ended';
const ANON_SESSION_LAST_ACTIVITY_KEY = 'portfolio_anon_last_activity';
const ANON_SECTIONS_KEY = 'portfolio_anon_sections';
const ANON_PAGES_KEY = 'portfolio_anon_pages';

function getDefaultStorage() {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch (_) {
    // sessionStorage disabled or inaccessible
  }
  return null;
}

function normalizePagePath(pagePath) {
  const raw = typeof pagePath === 'string' && pagePath.trim()
    ? pagePath.trim()
    : (typeof window !== 'undefined' && window.location?.pathname ? window.location.pathname : '/');
  return raw.substring(0, 256);
}

function normalizeTimeoutMs(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function createVisitorTracker(deps = {}) {
  const createVisitRecordFn = deps.createVisitRecord || defaultCreateVisitRecord;
  const updateVisitActivityFn = deps.updateVisitActivity || defaultUpdateVisitActivity;
  const endVisitRecordFn = deps.endVisitRecord || defaultEndVisitRecord;
  const updateLastSeenFn = deps.updateLastSeen || defaultUpdateLastSeen;
  const genSessionIdFn = deps.generateAnonymousSessionId || generateAnonymousSessionId;
  const getStorageFn = deps.getStorage || getDefaultStorage;
  const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const inactivityTimeoutMs = normalizeTimeoutMs(deps.inactivityTimeoutMs, DEFAULT_INACTIVITY_TIMEOUT_MS);
  const activityWriteIntervalMs = normalizeTimeoutMs(deps.activityWriteIntervalMs, MIN_WRITE_INTERVAL_MS);

  let activeIdentityKey = null;
  let activeVisitId = null;
  let currentUid = null;
  let cachedAuthToken = null;
  let isAnonymousSession = false;
  let viewedSections = new Set(['landing']);
  let visitedPages = new Set();
  let pendingSections = new Set();
  let pendingPages = new Set();
  let pendingTouch = false;
  let observer = null;
  let updateTimeout = null;
  let heartbeatIntervalId = null;
  let inactivityTimerId = null;
  let lastWriteTime = 0;
  let lastActivityAtLocal = 0;
  let lastInteractionCheck = 0;
  let sessionGeneration = 0;
  let inFlightStart = null;
  let sessionEnded = false;
  let endingPromise = null;
  let listenersAttached = false;
  let memoryAnonSessionId = null;
  let memoryAnonCreatedId = null;
  let memoryAnonEndedId = null;
  const boundInteractionElements = new WeakSet();

  function safeGetItem(key) {
    try {
      const storage = getStorageFn();
      return storage ? storage.getItem(key) : null;
    } catch (_) {
      return null;
    }
  }

  function safeSetItem(key, value) {
    try {
      const storage = getStorageFn();
      if (storage) storage.setItem(key, value);
    } catch (_) {
      // Ignore storage quota/privacy errors
    }
  }

  function safeRemoveItem(key) {
    try {
      const storage = getStorageFn();
      if (storage) storage.removeItem(key);
    } catch (_) {
      // Ignore
    }
  }

  function clearAnonStorage() {
    safeRemoveItem(ANON_SESSION_ID_KEY);
    safeRemoveItem(ANON_SESSION_CREATED_KEY);
    safeRemoveItem(ANON_SESSION_ENDED_KEY);
    safeRemoveItem(ANON_SESSION_LAST_ACTIVITY_KEY);
    safeRemoveItem(ANON_SECTIONS_KEY);
    safeRemoveItem(ANON_PAGES_KEY);
    memoryAnonSessionId = null;
    memoryAnonCreatedId = null;
    memoryAnonEndedId = null;
  }

  function getOrCreateAnonymousSessionId() {
    const stored = safeGetItem(ANON_SESSION_ID_KEY);
    const endedId = safeGetItem(ANON_SESSION_ENDED_KEY) || memoryAnonEndedId;
    if (stored && ANON_SESSION_ID_PATTERN.test(stored)) {
      if (endedId === stored) {
        clearAnonStorage();
      } else {
        memoryAnonSessionId = stored;
        return stored;
      }
    }
    if (memoryAnonSessionId && ANON_SESSION_ID_PATTERN.test(memoryAnonSessionId) && memoryAnonSessionId !== endedId) {
      safeSetItem(ANON_SESSION_ID_KEY, memoryAnonSessionId);
      return memoryAnonSessionId;
    }
    const freshId = genSessionIdFn();
    memoryAnonSessionId = freshId;
    safeSetItem(ANON_SESSION_ID_KEY, freshId);
    return freshId;
  }

  function loadAnonSet(key, fallback) {
    const raw = safeGetItem(key);
    if (!raw) return new Set(fallback);
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter(x => typeof x === 'string' && x.trim()).slice(0, 20));
      }
    } catch (_) {
      // Ignore malformed storage
    }
    return new Set(fallback);
  }

  function persistAnonState() {
    if (!isAnonymousSession) return;
    safeSetItem(ANON_SECTIONS_KEY, JSON.stringify(Array.from(viewedSections).slice(0, 20)));
    safeSetItem(ANON_PAGES_KEY, JSON.stringify(Array.from(visitedPages).slice(0, 20)));
  }

  function clearTimers() {
    if (updateTimeout) {
      clearTimeout(updateTimeout);
      updateTimeout = null;
    }
    if (heartbeatIntervalId) {
      clearInterval(heartbeatIntervalId);
      heartbeatIntervalId = null;
    }
    if (inactivityTimerId) {
      clearTimeout(inactivityTimerId);
      inactivityTimerId = null;
    }
  }

  function scheduleInactivityTimer(delayMs = inactivityTimeoutMs) {
    if (inactivityTimerId) {
      clearTimeout(inactivityTimerId);
      inactivityTimerId = null;
    }
    if (!activeVisitId || sessionEnded) return;

    const safeDelay = Math.max(0, delayMs);
    inactivityTimerId = setTimeout(() => {
      inactivityTimerId = null;
      handleInactivityTimeout();
    }, safeDelay);
  }

  function resetInactivityTimer() {
    if (!activeVisitId || sessionEnded) return;
    lastActivityAtLocal = nowFn();
    if (isAnonymousSession) {
      safeSetItem(ANON_SESSION_LAST_ACTIVITY_KEY, String(lastActivityAtLocal));
    }
    scheduleInactivityTimer(inactivityTimeoutMs);
  }

  function handleInactivityTimeout() {
    if (!activeVisitId || sessionEnded) return;
    const elapsed = nowFn() - lastActivityAtLocal;
    if (elapsed < inactivityTimeoutMs) {
      scheduleInactivityTimer(inactivityTimeoutMs - elapsed);
      return;
    }
    endActiveSession({ reason: 'inactivity-timeout', keepalive: false });
  }

  function flushPendingActivity(options = {}) {
    if (updateTimeout) {
      clearTimeout(updateTimeout);
      updateTimeout = null;
    }

    if (sessionEnded && !options.allowDuringEnd) {
      return Promise.resolve({ ok: true, skipped: true });
    }

    const touchOnly = Boolean(options.touchIfEmpty && pendingTouch);
    if (!activeVisitId || (pendingSections.size === 0 && pendingPages.size === 0 && !touchOnly)) {
      return Promise.resolve({ ok: true, skipped: true });
    }

    const visitIdForFlush = activeVisitId;
    const sectionsToSend = Array.from(pendingSections);
    const pagesToSend = Array.from(pendingPages);
    pendingSections.clear();
    pendingPages.clear();
    pendingTouch = false;
    lastWriteTime = nowFn();

    return Promise.resolve(
      updateVisitActivityFn(visitIdForFlush, {
        sections: sectionsToSend,
        pages: pagesToSend,
        touch: touchOnly
      })
    )
      .then((res) => {
        if (res && res.code === 'not-found' && isAnonymousSession && activeVisitId === visitIdForFlush) {
          safeRemoveItem(ANON_SESSION_CREATED_KEY);
          memoryAnonCreatedId = null;
          activeVisitId = null;
        }
        return res;
      })
      .catch(() => ({ ok: false }));
  }

  function endActiveSession({ reason = 'session-end', keepalive = false, clearAnon = false } = {}) {
    if (endingPromise) {
      return endingPromise;
    }
    if (sessionEnded) {
      return Promise.resolve({ ok: true, alreadyEnded: true });
    }

    const visitIdToEnd = activeVisitId;
    const wasAnon = isAnonymousSession;
    const tokenSnapshot = cachedAuthToken;
    const hasPendingToFlush = !keepalive && (pendingSections.size > 0 || pendingPages.size > 0);

    // Synchronous lock prevents duplicate session-ending writes across rapid lifecycle events
    sessionEnded = true;
    pendingTouch = false;
    clearTimers();
    if (observer) {
      observer.disconnect();
      observer = null;
    }

    if (!visitIdToEnd) {
      pendingSections.clear();
      pendingPages.clear();
      if (clearAnon) {
        clearAnonStorage();
      }
      return Promise.resolve({ ok: true, skipped: true });
    }

    if (wasAnon) {
      memoryAnonEndedId = visitIdToEnd;
      safeSetItem(ANON_SESSION_ENDED_KEY, visitIdToEnd);
    }

    endingPromise = (async () => {
      try {
        if (hasPendingToFlush) {
          await flushPendingActivity({ allowDuringEnd: true });
        } else {
          pendingSections.clear();
          pendingPages.clear();
        }
        return await Promise.resolve(
          endVisitRecordFn(visitIdToEnd, {
            reason,
            keepalive,
            authToken: tokenSnapshot
          })
        );
      } catch (_) {
        return { ok: false };
      } finally {
        if (clearAnon) {
          clearAnonStorage();
        }
        endingPromise = null;
      }
    })();

    return endingPromise;
  }

  function scheduleActivityFlush(immediate = false) {
    if (!activeVisitId || sessionEnded) return;
    if (pendingSections.size === 0 && pendingPages.size === 0 && !pendingTouch) return;

    if (immediate) {
      flushPendingActivity({ touchIfEmpty: pendingTouch });
      return;
    }

    if (!updateTimeout) {
      const now = nowFn();
      const timeSinceLastWrite = now - lastWriteTime;
      const delay = Math.max(0, activityWriteIntervalMs - timeSinceLastWrite);

      updateTimeout = setTimeout(() => {
        flushPendingActivity({ touchIfEmpty: pendingTouch });
      }, delay);
    }
  }

  function queueActivityUpdate({ sectionId = null, page = null, touch = true } = {}) {
    if (sessionEnded) return;
    if (sectionId) {
      pendingSections.add(sectionId);
    }
    if (page) {
      pendingPages.add(page);
    }
    if (touch) {
      pendingTouch = true;
      resetInactivityTimer();
    }
    scheduleActivityFlush(false);
  }

  function recordUserInteraction() {
    if (!activeVisitId || sessionEnded) return;

    const currentMs = nowFn();
    if (currentMs - lastActivityAtLocal >= inactivityTimeoutMs) {
      endActiveSession({ reason: 'inactivity-timeout', keepalive: false });
      return;
    }

    if (currentMs - lastInteractionCheck < INTERACTION_THROTTLE_MS && pendingTouch) {
      return;
    }
    lastInteractionCheck = currentMs;
    pendingTouch = true;
    resetInactivityTimer();
    scheduleActivityFlush(false);
  }

  function handleVisibilityChange() {
    if (typeof document === 'undefined' || !activeVisitId || sessionEnded) return;

    if (document.visibilityState === 'hidden') {
      const elapsed = nowFn() - lastActivityAtLocal;
      if (elapsed >= inactivityTimeoutMs) {
        endActiveSession({ reason: 'inactivity-timeout', keepalive: false });
        return;
      }
      if (
        pendingSections.size > 0 ||
        pendingPages.size > 0 ||
        (pendingTouch && nowFn() - lastWriteTime >= activityWriteIntervalMs)
      ) {
        flushPendingActivity({ touchIfEmpty: pendingTouch });
      }
      return;
    }

    if (document.visibilityState === 'visible') {
      const elapsed = nowFn() - lastActivityAtLocal;
      if (elapsed >= inactivityTimeoutMs) {
        // Session expired while hidden; finalize once without overwriting or falsely resuming
        endActiveSession({ reason: 'inactivity-timeout', keepalive: false });
        return;
      }
      pendingTouch = true;
      resetInactivityTimer();
      scheduleActivityFlush(false);
    }
  }

  function handlePageHide(event) {
    if (!activeVisitId || sessionEnded) return;

    if (event && event.persisted === true) {
      flushPendingActivity({ touchIfEmpty: pendingTouch });
      return;
    }

    endActiveSession({ reason: 'pagehide', keepalive: true });
  }

  function ensureLifecycleListeners() {
    if (!listenersAttached) {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', handleVisibilityChange);
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('pagehide', handlePageHide);
      }
      listenersAttached = true;
    }

    if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
      const portfolioMain = document.getElementById('portfolio-main');
      if (
        portfolioMain &&
        typeof portfolioMain.addEventListener === 'function' &&
        !boundInteractionElements.has(portfolioMain)
      ) {
        portfolioMain.addEventListener('pointerdown', recordUserInteraction, { passive: true });
        portfolioMain.addEventListener('keydown', recordUserInteraction, { passive: true });
        portfolioMain.addEventListener('scroll', recordUserInteraction, { passive: true });
        boundInteractionElements.add(portfolioMain);
      }
    }
  }

  function recordPageVisit(pagePath) {
    if (sessionEnded) return;
    const page = normalizePagePath(pagePath);
    if (!page) return;
    resetInactivityTimer();
    if (visitedPages.has(page) || visitedPages.size >= 20) {
      pendingTouch = true;
      scheduleActivityFlush(false);
      return;
    }
    visitedPages.add(page);
    persistAnonState();
    queueActivityUpdate({ page });
  }

  function attachSectionObserver() {
    if (sessionEnded) return;
    if (typeof document === 'undefined' || typeof IntersectionObserver === 'undefined') {
      return;
    }

    if (observer) {
      observer.disconnect();
      observer = null;
    }

    const portfolioMain = document.getElementById('portfolio-main');
    if (portfolioMain && portfolioMain.style.display === 'none') {
      return;
    }

    const sections = document.querySelectorAll('section[id], footer[id]');
    if (!sections.length) return;

    observer = new IntersectionObserver((entries) => {
      if (sessionEnded) return;
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          const sectionId = entry.target.id;
          if (sectionId && !viewedSections.has(sectionId) && viewedSections.size < 20) {
            viewedSections.add(sectionId);
            persistAnonState();
            queueActivityUpdate({ sectionId });
          }
        }
      });
    }, {
      threshold: 0,
      rootMargin: '0px 0px -15% 0px'
    });

    sections.forEach(sec => observer.observe(sec));
  }

  function setupHeartbeat(uid) {
    if (heartbeatIntervalId) {
      clearInterval(heartbeatIntervalId);
      heartbeatIntervalId = null;
    }

    heartbeatIntervalId = setInterval(() => {
      if (sessionEnded) return;
      const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
      if (currentUid === uid && isVisible) {
        updateLastSeenFn(uid);
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  async function stopVisitorTracking({
    clearAnonStorage: shouldClearAnon = false,
    endSession = false,
    reason = 'navigation'
  } = {}) {
    sessionGeneration++;

    if (endSession && activeVisitId && !sessionEnded) {
      await endActiveSession({ reason, keepalive: false, clearAnon: shouldClearAnon });
    } else {
      flushPendingActivity({ touchIfEmpty: false });
      clearTimers();
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (shouldClearAnon) {
        clearAnonStorage();
      }
    }

    pendingSections.clear();
    pendingPages.clear();
    pendingTouch = false;
    activeIdentityKey = null;
    activeVisitId = null;
    currentUid = null;
    cachedAuthToken = null;
    isAnonymousSession = false;
    inFlightStart = null;
    sessionEnded = false;
    endingPromise = null;
  }

  async function startVisitorTracking(user = null, pagePath = null) {
    ensureLifecycleListeners();
    const page = normalizePagePath(pagePath);

    // Authenticated tracking branch
    if (user && user.uid) {
      if (typeof user.accessToken === 'string' && user.accessToken) {
        cachedAuthToken = user.accessToken;
      } else if (typeof user.getIdToken === 'function') {
        Promise.resolve(user.getIdToken()).then((token) => {
          if (currentUid === user.uid && typeof token === 'string') {
            cachedAuthToken = token;
          }
        }).catch(() => {});
      }

      const targetIdentity = `auth:${user.uid}`;

      if (activeIdentityKey === targetIdentity && !sessionEnded && (activeVisitId || inFlightStart)) {
        recordPageVisit(page);
        attachSectionObserver();
        return inFlightStart || activeVisitId;
      }

      if (activeIdentityKey !== null) {
        await stopVisitorTracking({ clearAnonStorage: isAnonymousSession, endSession: false });
      } else {
        clearAnonStorage();
      }

      const gen = ++sessionGeneration;
      activeIdentityKey = targetIdentity;
      currentUid = user.uid;
      isAnonymousSession = false;
      sessionEnded = false;
      endingPromise = null;
      viewedSections = new Set(['landing']);
      visitedPages = new Set([page]);
      pendingSections.clear();
      pendingPages.clear();
      pendingTouch = false;
      lastWriteTime = nowFn();

      inFlightStart = (async () => {
        try {
          const visitId = await createVisitRecordFn(user, {
            page,
            sections: Array.from(viewedSections),
            pages: Array.from(visitedPages)
          });
          if (sessionGeneration !== gen) return null;
          if (visitId) {
            activeVisitId = visitId;
            resetInactivityTimer();
            attachSectionObserver();
            setupHeartbeat(user.uid);
            scheduleActivityFlush(false);
          }
          return visitId;
        } catch (err) {
          console.warn('Visitor tracking initialization notice:', err);
          return null;
        } finally {
          if (sessionGeneration === gen) {
            inFlightStart = null;
          }
        }
      })();

      return inFlightStart;
    }

    // Anonymous tracking branch (no Firebase Authentication required)
    let anonSessionId = getOrCreateAnonymousSessionId();
    let targetIdentity = `anon:${anonSessionId}`;

    if (activeIdentityKey === targetIdentity && !sessionEnded && (activeVisitId || inFlightStart)) {
      recordPageVisit(page);
      attachSectionObserver();
      return inFlightStart || activeVisitId;
    }

    if (activeIdentityKey !== null) {
      await stopVisitorTracking({ clearAnonStorage: false, endSession: false });
      anonSessionId = getOrCreateAnonymousSessionId();
      targetIdentity = `anon:${anonSessionId}`;
    }

    const lastSavedActivityMs = Number(safeGetItem(ANON_SESSION_LAST_ACTIVITY_KEY));
    const alreadyCreated =
      safeGetItem(ANON_SESSION_CREATED_KEY) === anonSessionId ||
      memoryAnonCreatedId === anonSessionId;

    if (
      alreadyCreated &&
      Number.isFinite(lastSavedActivityMs) &&
      lastSavedActivityMs > 0 &&
      nowFn() - lastSavedActivityMs >= inactivityTimeoutMs
    ) {
      // Previous session went idle past inactivity timeout; close it once without blocking a fresh session
      memoryAnonEndedId = anonSessionId;
      safeSetItem(ANON_SESSION_ENDED_KEY, anonSessionId);
      endVisitRecordFn(anonSessionId, { reason: 'inactivity-timeout', keepalive: false }).catch(() => {});
      clearAnonStorage();
      anonSessionId = getOrCreateAnonymousSessionId();
      targetIdentity = `anon:${anonSessionId}`;
    }

    const gen = ++sessionGeneration;
    activeIdentityKey = targetIdentity;
    currentUid = null;
    cachedAuthToken = null;
    isAnonymousSession = true;
    sessionEnded = false;
    endingPromise = null;
    pendingSections.clear();
    pendingPages.clear();
    pendingTouch = false;

    const resumeExisting =
      safeGetItem(ANON_SESSION_CREATED_KEY) === anonSessionId ||
      memoryAnonCreatedId === anonSessionId;

    if (resumeExisting) {
      viewedSections = loadAnonSet(ANON_SECTIONS_KEY, ['landing']);
      visitedPages = loadAnonSet(ANON_PAGES_KEY, []);
      const isNewPage = Boolean(page && !visitedPages.has(page) && visitedPages.size < 20);
      if (isNewPage) {
        visitedPages.add(page);
        persistAnonState();
      }

      activeVisitId = anonSessionId;
      lastWriteTime = nowFn();
      resetInactivityTimer();
      if (isNewPage) {
        pendingPages.add(page);
        pendingTouch = true;
      }
      attachSectionObserver();
      if (pendingSections.size > 0 || pendingPages.size > 0) {
        scheduleActivityFlush(false);
      }
      return anonSessionId;
    }

    viewedSections = new Set(['landing']);
    visitedPages = new Set([page]);
    persistAnonState();
    lastWriteTime = nowFn();

    inFlightStart = (async () => {
      try {
        const visitId = await createVisitRecordFn(null, {
          sessionId: anonSessionId,
          page,
          sections: Array.from(viewedSections),
          pages: Array.from(visitedPages)
        });
        if (sessionGeneration !== gen) return null;

        if (visitId) {
          activeVisitId = visitId;
          memoryAnonCreatedId = visitId;
          safeSetItem(ANON_SESSION_CREATED_KEY, visitId);
          persistAnonState();
          resetInactivityTimer();
          attachSectionObserver();
          scheduleActivityFlush(false);
        } else {
          // Allow UI and section observer to stay non-blocking even offline
          attachSectionObserver();
        }
        return visitId;
      } catch (err) {
        console.warn('Anonymous visitor tracking notice:', err);
        return null;
      } finally {
        if (sessionGeneration === gen) {
          inFlightStart = null;
        }
      }
    })();

    return inFlightStart;
  }

  function getActiveTrackingSession() {
    return {
      identityKey: activeIdentityKey,
      visitId: activeVisitId,
      uid: currentUid,
      isAnonymous: isAnonymousSession,
      viewedSections: Array.from(viewedSections),
      visitedPages: Array.from(visitedPages),
      listenersAttached,
      sessionEnded,
      lastActivityAtLocal,
      inactivityTimeoutMs
    };
  }

  return {
    startVisitorTracking,
    stopVisitorTracking,
    endSession: (opts) => endActiveSession(opts),
    recordInteraction: recordUserInteraction,
    flushPendingSections: flushPendingActivity,
    getActiveTrackingSession
  };
}

const defaultTracker = createVisitorTracker();

export const startVisitorTracking = defaultTracker.startVisitorTracking;
export const stopVisitorTracking = defaultTracker.stopVisitorTracking;
export const endVisitorSession = defaultTracker.endSession;
export const flushPendingSections = defaultTracker.flushPendingSections;
export const getActiveTrackingSession = defaultTracker.getActiveTrackingSession;
