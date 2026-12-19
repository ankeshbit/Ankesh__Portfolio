import {
  createVisitRecord as defaultCreateVisitRecord,
  updateVisitActivity as defaultUpdateVisitActivity,
  updateLastSeen as defaultUpdateLastSeen,
  generateAnonymousSessionId,
  ANON_SESSION_ID_PATTERN
} from '../firebase/firestore.js';

const MIN_WRITE_INTERVAL_MS = 20000; // at most 1 batched activity write every 20 seconds
const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes for authenticated lastSeenAt

const ANON_SESSION_ID_KEY = 'portfolio_anon_session_id';
const ANON_SESSION_CREATED_KEY = 'portfolio_anon_session_created';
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

export function createVisitorTracker(deps = {}) {
  const createVisitRecordFn = deps.createVisitRecord || defaultCreateVisitRecord;
  const updateVisitActivityFn = deps.updateVisitActivity || defaultUpdateVisitActivity;
  const updateLastSeenFn = deps.updateLastSeen || defaultUpdateLastSeen;
  const genSessionIdFn = deps.generateAnonymousSessionId || generateAnonymousSessionId;
  const getStorageFn = deps.getStorage || getDefaultStorage;

  let activeIdentityKey = null;
  let activeVisitId = null;
  let currentUid = null;
  let isAnonymousSession = false;
  let viewedSections = new Set(['landing']);
  let visitedPages = new Set();
  let pendingSections = new Set();
  let pendingPages = new Set();
  let observer = null;
  let updateTimeout = null;
  let heartbeatIntervalId = null;
  let lastWriteTime = 0;
  let sessionGeneration = 0;
  let inFlightStart = null;
  let listenersAttached = false;
  let memoryAnonSessionId = null;
  let memoryAnonCreatedId = null;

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
    safeRemoveItem(ANON_SECTIONS_KEY);
    safeRemoveItem(ANON_PAGES_KEY);
    memoryAnonSessionId = null;
    memoryAnonCreatedId = null;
  }

  function getOrCreateAnonymousSessionId() {
    const stored = safeGetItem(ANON_SESSION_ID_KEY);
    if (stored && ANON_SESSION_ID_PATTERN.test(stored)) {
      memoryAnonSessionId = stored;
      return stored;
    }
    if (memoryAnonSessionId && ANON_SESSION_ID_PATTERN.test(memoryAnonSessionId)) {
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

  function flushPendingActivity() {
    if (updateTimeout) {
      clearTimeout(updateTimeout);
      updateTimeout = null;
    }

    if (!activeVisitId || (pendingSections.size === 0 && pendingPages.size === 0)) {
      return Promise.resolve({ ok: true, skipped: true });
    }

    const visitIdForFlush = activeVisitId;
    const sectionsToSend = Array.from(pendingSections);
    const pagesToSend = Array.from(pendingPages);
    pendingSections.clear();
    pendingPages.clear();
    lastWriteTime = Date.now();

    return Promise.resolve(
      updateVisitActivityFn(visitIdForFlush, {
        sections: sectionsToSend,
        pages: pagesToSend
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

  function handleVisibilityChange() {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      flushPendingActivity();
    }
  }

  function handlePageHide() {
    flushPendingActivity();
  }

  function ensureLifecycleListeners() {
    if (listenersAttached) return;
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', handlePageHide);
    }
    listenersAttached = true;
  }

  function scheduleActivityFlush(immediate = false) {
    if (!activeVisitId) return;
    if (pendingSections.size === 0 && pendingPages.size === 0) return;

    if (immediate) {
      flushPendingActivity();
      return;
    }

    if (!updateTimeout) {
      const now = Date.now();
      const timeSinceLastWrite = now - lastWriteTime;
      const delay = Math.max(0, MIN_WRITE_INTERVAL_MS - timeSinceLastWrite);

      updateTimeout = setTimeout(() => {
        flushPendingActivity();
      }, delay);
    }
  }

  function queueActivityUpdate({ sectionId = null, page = null } = {}) {
    if (sectionId) {
      pendingSections.add(sectionId);
    }
    if (page) {
      pendingPages.add(page);
    }
    scheduleActivityFlush(false);
  }

  function recordPageVisit(pagePath) {
    const page = normalizePagePath(pagePath);
    if (!page || visitedPages.has(page) || visitedPages.size >= 20) return;
    visitedPages.add(page);
    persistAnonState();
    queueActivityUpdate({ page });
  }

  function attachSectionObserver() {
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
      const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
      if (currentUid === uid && isVisible) {
        updateLastSeenFn(uid);
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  function stopVisitorTracking({ clearAnonStorage: shouldClearAnon = false } = {}) {
    sessionGeneration++;
    flushPendingActivity();

    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (updateTimeout) {
      clearTimeout(updateTimeout);
      updateTimeout = null;
    }
    if (heartbeatIntervalId) {
      clearInterval(heartbeatIntervalId);
      heartbeatIntervalId = null;
    }

    pendingSections.clear();
    pendingPages.clear();
    activeIdentityKey = null;
    activeVisitId = null;
    currentUid = null;
    isAnonymousSession = false;
    inFlightStart = null;

    if (shouldClearAnon) {
      clearAnonStorage();
    }
  }

  async function startVisitorTracking(user = null, pagePath = null) {
    ensureLifecycleListeners();
    const page = normalizePagePath(pagePath);

    // Authenticated tracking branch
    if (user && user.uid) {
      const targetIdentity = `auth:${user.uid}`;

      if (activeIdentityKey === targetIdentity && (activeVisitId || inFlightStart)) {
        recordPageVisit(page);
        attachSectionObserver();
        return inFlightStart || activeVisitId;
      }

      if (activeIdentityKey !== null) {
        stopVisitorTracking({ clearAnonStorage: isAnonymousSession });
      } else {
        clearAnonStorage();
      }

      const gen = ++sessionGeneration;
      activeIdentityKey = targetIdentity;
      currentUid = user.uid;
      isAnonymousSession = false;
      viewedSections = new Set(['landing']);
      visitedPages = new Set([page]);
      pendingSections.clear();
      pendingPages.clear();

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
    const anonSessionId = getOrCreateAnonymousSessionId();
    const targetIdentity = `anon:${anonSessionId}`;

    if (activeIdentityKey === targetIdentity && (activeVisitId || inFlightStart)) {
      recordPageVisit(page);
      attachSectionObserver();
      return inFlightStart || activeVisitId;
    }

    if (activeIdentityKey !== null) {
      stopVisitorTracking({ clearAnonStorage: false });
    }

    const gen = ++sessionGeneration;
    activeIdentityKey = targetIdentity;
    currentUid = null;
    isAnonymousSession = true;
    pendingSections.clear();
    pendingPages.clear();

    const alreadyCreated =
      safeGetItem(ANON_SESSION_CREATED_KEY) === anonSessionId ||
      memoryAnonCreatedId === anonSessionId;

    if (alreadyCreated) {
      viewedSections = loadAnonSet(ANON_SECTIONS_KEY, ['landing']);
      visitedPages = loadAnonSet(ANON_PAGES_KEY, []);
      const isNewPage = Boolean(page && !visitedPages.has(page) && visitedPages.size < 20);
      if (isNewPage) {
        visitedPages.add(page);
        persistAnonState();
      }

      activeVisitId = anonSessionId;
      if (isNewPage) {
        pendingPages.add(page);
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
      listenersAttached
    };
  }

  return {
    startVisitorTracking,
    stopVisitorTracking,
    flushPendingSections: flushPendingActivity,
    getActiveTrackingSession
  };
}

const defaultTracker = createVisitorTracker();

export const startVisitorTracking = defaultTracker.startVisitorTracking;
export const stopVisitorTracking = defaultTracker.stopVisitorTracking;
export const flushPendingSections = defaultTracker.flushPendingSections;
export const getActiveTrackingSession = defaultTracker.getActiveTrackingSession;
