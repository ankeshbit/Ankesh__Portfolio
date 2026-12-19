import {
  getAdminVisitorData,
  getAdminVisitsStats,
  fetchPaginatedUsers,
  fetchPaginatedVisits,
  computeSessionTiming,
  formatDurationMs,
  DEFAULT_USERS_PAGE_SIZE,
  DEFAULT_VISITS_PAGE_SIZE
} from '../firebase/firestore.js';
import { logoutUser } from '../firebase/auth.js';

let navigateFn = null;
let statsData = { totalVisitors: 0, newVisitors: 0, visitsToday: 0, returningVisitors: 0 };
let currentFilter = 'all';
let currentSort = 'lastVisitDesc';
let searchQuery = '';

function createPaginationState(pageSize) {
  return {
    items: [],
    page: 1,
    pageSize,
    pageCursors: [null],
    lastVisible: null,
    hasNext: false,
    totalCount: null,
    hasLoadedOnce: false,
    isLoading: false,
    error: null,
    failedRequest: null,
    requestToken: 0
  };
}

let usersState = createPaginationState(DEFAULT_USERS_PAGE_SIZE);
let visitsState = createPaginationState(DEFAULT_VISITS_PAGE_SIZE);
let dashboardLoadToken = 0;

export function clearAdminUI(container) {
  dashboardLoadToken++;
  usersState = createPaginationState(DEFAULT_USERS_PAGE_SIZE);
  visitsState = createPaginationState(DEFAULT_VISITS_PAGE_SIZE);
  statsData = { totalVisitors: 0, newVisitors: 0, visitsToday: 0, returningVisitors: 0 };
  if (container) {
    container.innerHTML = '';
  }
}

export function initAdminUI(containerEl, onNavigate) {
  navigateFn = onNavigate;
}

export async function loadAndRenderAdmin(container) {
  if (!container) return;

  const loadToken = ++dashboardLoadToken;
  usersState = createPaginationState(DEFAULT_USERS_PAGE_SIZE);
  visitsState = createPaginationState(DEFAULT_VISITS_PAGE_SIZE);

  // Render initial loading state
  container.innerHTML = `
    <div class="admin-header">
      <div class="admin-title-area">
        <h1>Visitor Analytics</h1>
        <p>Real-time authenticated visitor tracking &amp; engagement</p>
      </div>
      <div class="admin-actions">
        <button class="btn btn-outline btn-sm" id="admin-to-portfolio-btn">
          Back to Portfolio
        </button>
        <button class="btn btn-primary btn-sm" id="admin-logout-btn">
          Sign Out
        </button>
      </div>
    </div>

    <div class="admin-stats-grid">
      <div class="admin-stat-card">
        <div class="admin-stat-label">Total Visitors</div>
        <div class="admin-stat-val">—</div>
      </div>
      <div class="admin-stat-card">
        <div class="admin-stat-label">New Visitors (7d)</div>
        <div class="admin-stat-val">—</div>
      </div>
      <div class="admin-stat-card">
        <div class="admin-stat-label">Visits Today</div>
        <div class="admin-stat-val">—</div>
      </div>
      <div class="admin-stat-card">
        <div class="admin-stat-label">Returning Visitors</div>
        <div class="admin-stat-val">—</div>
      </div>
    </div>

    <div class="admin-table-container">
      <div class="table-state-box">
        <div class="spinner spinner-light" style="margin: 0 auto 12px; width: 28px; height: 28px; border-width: 3px;"></div>
        <p>Loading visitor records from Firestore...</p>
      </div>
    </div>
  `;

  bindHeaderButtons(container);

  try {
    const data = await getAdminVisitorData({
      provider: currentFilter,
      sortBy: currentSort,
      usersPageSize: usersState.pageSize,
      visitsPageSize: visitsState.pageSize
    });

    if (loadToken !== dashboardLoadToken) return;

    statsData = data.stats;

    usersState.items = data.usersPage.items;
    usersState.hasLoadedOnce = true;
    usersState.lastVisible = data.usersPage.lastVisible;
    usersState.hasNext = data.usersPage.hasNext;
    usersState.totalCount = data.usersPage.totalCount;

    if (data.visitsError || !data.visitsPage) {
      visitsState.items = [];
      visitsState.hasLoadedOnce = false;
      visitsState.lastVisible = null;
      visitsState.hasNext = false;
      visitsState.totalCount = data.stats?.totalVisits ?? null;
      visitsState.error = data.visitsError || { kind: 'unexpected-error', message: 'Unable to load visit records.' };
      visitsState.failedRequest = { targetPage: 1, cursor: null };
    } else {
      visitsState.items = data.visitsPage.items;
      visitsState.hasLoadedOnce = true;
      visitsState.lastVisible = data.visitsPage.lastVisible;
      visitsState.hasNext = data.visitsPage.hasNext;
      visitsState.totalCount = data.visitsPage.totalCount;
      visitsState.error = null;
      visitsState.failedRequest = null;
    }

    renderFullDashboard(container);
  } catch (error) {
    if (loadToken !== dashboardLoadToken) return;
    console.error('Error loading admin visitor data:', error);
    renderErrorState(container, error?.message || 'Unable to load visitor analytics.');
  }
}

function renderFullDashboard(container) {
  container.innerHTML = `
    <div class="admin-header">
      <div class="admin-title-area">
        <h1>Visitor Analytics</h1>
        <p>Real-time authenticated visitor tracking &amp; engagement</p>
      </div>
      <div class="admin-actions">
        <button class="btn btn-outline btn-sm" id="admin-to-portfolio-btn">
          &larr; Back to Portfolio
        </button>
        <button class="btn btn-primary btn-sm" id="admin-logout-btn">
          Sign Out
        </button>
      </div>
    </div>

    <!-- Stats Overview Cards -->
    <div class="admin-stats-grid">
      <div class="admin-stat-card">
        <div class="admin-stat-label">Total Visitors</div>
        <div class="admin-stat-val">${statsData.totalVisitors}</div>
      </div>
      <div class="admin-stat-card">
        <div class="admin-stat-label">New Visitors (7d)</div>
        <div class="admin-stat-val">${statsData.newVisitors}</div>
      </div>
      <div class="admin-stat-card">
        <div class="admin-stat-label">Visits Today</div>
        <div class="admin-stat-val" id="admin-visits-today-val">${statsData.visitsToday ?? '—'}</div>
      </div>
      <div class="admin-stat-card">
        <div class="admin-stat-label">Returning Visitors</div>
        <div class="admin-stat-val">${statsData.returningVisitors}</div>
      </div>
    </div>

    <!-- Controls Bar -->
    <div class="admin-controls-card">
      <div class="admin-search-box">
        <svg class="admin-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="11" cy="11" r="8"></circle>
          <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
        </svg>
        <input 
          type="text" 
          id="admin-search-input" 
          placeholder="Search current page by visitor name or email..." 
          value="${escapeHtml(searchQuery)}"
        />
      </div>

      <div class="admin-filters">
        <select id="admin-provider-filter" class="admin-select" aria-label="Filter by provider">
          <option value="all" ${currentFilter === 'all' ? 'selected' : ''}>All Providers</option>
          <option value="google" ${currentFilter === 'google' ? 'selected' : ''}>Google</option>
          <option value="github" ${currentFilter === 'github' ? 'selected' : ''}>GitHub</option>
          <option value="email" ${currentFilter === 'email' ? 'selected' : ''}>Email</option>
        </select>

        <select id="admin-sort-select" class="admin-select" aria-label="Sort visitors">
          <option value="lastVisitDesc" ${currentSort === 'lastVisitDesc' ? 'selected' : ''}>Last Visit (Newest)</option>
          <option value="lastVisitAsc" ${currentSort === 'lastVisitAsc' ? 'selected' : ''}>Last Visit (Oldest)</option>
          <option value="loginCountDesc" ${currentSort === 'loginCountDesc' ? 'selected' : ''}>Most Active (Login Count)</option>
          <option value="nameAsc" ${currentSort === 'nameAsc' ? 'selected' : ''}>Name (A–Z)</option>
        </select>
      </div>
    </div>

    <!-- Visitors Table -->
    <div class="admin-table-container" id="admin-users-section">
      <div class="admin-table-header">
        <span>Registered Visitors</span>
        <span class="admin-table-meta" id="admin-users-meta"></span>
      </div>
      <div class="admin-table-responsive" id="admin-users-table-wrap"></div>
      <div id="admin-users-pagination"></div>
    </div>

    <!-- Recent Visits Table -->
    <div class="admin-table-container" id="admin-visits-section" style="margin-top: 24px;">
      <div class="admin-table-header">
        <span>Recent Visits &amp; Activity</span>
        <span class="admin-table-meta" id="admin-visits-meta"></span>
      </div>
      <div class="admin-table-responsive" id="admin-visits-table-wrap"></div>
      <div id="admin-visits-pagination"></div>
    </div>
  `;

  renderUsersSection(container);
  renderVisitsSection(container);
  bindHeaderButtons(container);
  bindControlEvents(container);
}

/**
 * Format pagination status summary, including total count when available.
 */
export function formatPaginationInfo({
  page,
  pageSize,
  itemCount,
  totalCount,
  isLoading = false,
  hasError = false,
  filteredCount = null
}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = Math.max(1, Number(pageSize) || 25);
  const safeItems = Math.max(0, Number(itemCount) || 0);
  const hasTotal = typeof totalCount === 'number' && Number.isFinite(totalCount) && totalCount >= 0;

  let summary;
  if (hasError && safeItems === 0) {
    summary = `Page ${safePage} · Unavailable due to error`;
  } else if (hasTotal) {
    const totalPages = Math.max(1, Math.ceil(totalCount / safeSize));
    if (totalCount === 0) {
      summary = 'Page 1 of 1 · 0 total records';
    } else if (safeItems > 0) {
      const start = (safePage - 1) * safeSize + 1;
      const end = start + safeItems - 1;
      summary = `Page ${safePage} of ${totalPages} · Showing ${start}–${end} of ${totalCount} total`;
    } else {
      summary = `Page ${safePage} of ${totalPages} · ${totalCount} total`;
    }
  } else if (safeItems > 0) {
    summary = `Page ${safePage} · Showing ${safeItems} records`;
  } else {
    summary = `Page ${safePage} · 0 records`;
  }

  if (filteredCount !== null && filteredCount !== undefined) {
    summary += ` (${filteredCount} match filter on page)`;
  }

  if (isLoading) {
    summary += ' · Loading...';
  }

  return summary;
}

/**
 * Render Next / Previous pagination footer for a table section.
 */
export function renderPaginationControls({
  prefix,
  label,
  page,
  pageSize,
  itemCount,
  totalCount,
  hasNext,
  isLoading = false,
  hasError = false,
  filteredCount = null
}) {
  const safePage = Math.max(1, Number(page) || 1);
  const prevDisabled = safePage <= 1 || isLoading ? 'disabled' : '';
  const nextDisabled = !hasNext || isLoading ? 'disabled' : '';
  const infoText = formatPaginationInfo({
    page: safePage,
    pageSize,
    itemCount,
    totalCount,
    isLoading,
    hasError,
    filteredCount
  });

  return `
    <div class="admin-pagination-bar" data-pagination-prefix="${escapeHtml(prefix)}">
      <div class="admin-pagination-info">${escapeHtml(infoText)}</div>
      <div class="admin-pagination-controls">
        <button
          type="button"
          class="admin-page-btn"
          id="admin-${escapeHtml(prefix)}-prev-btn"
          data-page-action="prev"
          aria-label="Previous ${escapeHtml(label)} page"
          ${prevDisabled}
        >
          &larr; Previous
        </button>
        <button
          type="button"
          class="admin-page-btn"
          id="admin-${escapeHtml(prefix)}-next-btn"
          data-page-action="next"
          aria-label="Next ${escapeHtml(label)} page"
          ${nextDisabled}
        >
          Next &rarr;
        </button>
      </div>
    </div>
  `;
}

function renderSectionLoadingBox(message) {
  return `
    <div class="table-state-box">
      <div class="spinner spinner-light" style="margin: 0 auto 12px; width: 24px; height: 24px; border-width: 3px;"></div>
      <p>${escapeHtml(message)}</p>
    </div>
  `;
}

function getErrorCategoryMeta(error) {
  const kind = typeof error === 'object' && error !== null ? error.kind : null;
  const message = typeof error === 'string'
    ? error
    : (error?.userMessage || error?.message || 'Unable to load records from Firestore.');

  switch (kind) {
    case 'permission-denied':
      return { label: 'Permission Denied', message };
    case 'network-error':
      return { label: 'Network Error', message };
    case 'missing-index':
      return { label: 'Index Required', message };
    default:
      return { label: 'Query Error', message };
  }
}

function renderSectionErrorBanner(prefix, error) {
  const { label, message } = getErrorCategoryMeta(error);
  return `
    <div class="admin-table-error-banner" role="alert">
      <div class="admin-error-content">
        <span class="admin-error-badge">${escapeHtml(label)}</span>
        <span>${escapeHtml(message)}</span>
      </div>
      <button type="button" class="admin-page-btn" id="admin-${escapeHtml(prefix)}-retry-btn" data-page-action="retry">
        Retry
      </button>
    </div>
  `;
}

function renderSectionErrorState(prefix, error) {
  const { label, message } = getErrorCategoryMeta(error);
  return `
    <div class="table-state-box admin-table-error-state" role="alert">
      <svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1.8" style="margin: 0 auto 10px; color: #f87171;">
        <circle cx="12" cy="12" r="10"></circle>
        <line x1="12" y1="8" x2="12" y2="12"></line>
        <line x1="12" y1="16" x2="12.01" y2="16"></line>
      </svg>
      <div style="margin-bottom: 8px;"><span class="admin-error-badge">${escapeHtml(label)}</span></div>
      <p style="color: #fca5a5; margin-bottom: 16px;">${escapeHtml(message)}</p>
      <button type="button" class="admin-page-btn" id="admin-${escapeHtml(prefix)}-retry-btn" data-page-action="retry">
        Retry
      </button>
    </div>
  `;
}

export function renderVisitsSectionBody({ items = [], isLoading = false, error = null, hasLoadedOnce = false } = {}) {
  if (isLoading) {
    return renderSectionLoadingBox('Loading visit activity...');
  }
  if (error) {
    if (hasLoadedOnce && Array.isArray(items) && items.length > 0) {
      return `${renderSectionErrorBanner('visits', error)}${renderRecentVisitsTableContent(items)}`;
    }
    return renderSectionErrorState('visits', error);
  }
  return renderRecentVisitsTableContent(items);
}

function renderUsersSection(container) {
  const tableWrap = container.querySelector('#admin-users-table-wrap');
  const paginationWrap = container.querySelector('#admin-users-pagination');
  const metaEl = container.querySelector('#admin-users-meta');
  if (!tableWrap || !paginationWrap) return;

  const hasSearch = Boolean(searchQuery.trim());
  const displayedVisitors = filterVisitorsBySearch(usersState.items, searchQuery);

  if (metaEl) {
    metaEl.textContent = currentFilter === 'all'
      ? `${usersState.pageSize} per page`
      : `Filter: ${currentFilter} · ${usersState.pageSize} per page`;
  }

  if (usersState.isLoading) {
    tableWrap.innerHTML = renderSectionLoadingBox('Loading registered visitors...');
  } else if (usersState.error) {
    if (usersState.hasLoadedOnce && usersState.items.length > 0) {
      tableWrap.innerHTML = `${renderSectionErrorBanner('users', usersState.error)}${renderVisitorTableContent(displayedVisitors)}`;
    } else {
      tableWrap.innerHTML = renderSectionErrorState('users', usersState.error);
    }
  } else {
    tableWrap.innerHTML = renderVisitorTableContent(displayedVisitors);
  }

  paginationWrap.innerHTML = renderPaginationControls({
    prefix: 'users',
    label: 'registered visitors',
    page: usersState.page,
    pageSize: usersState.pageSize,
    itemCount: usersState.items.length,
    totalCount: usersState.totalCount,
    hasNext: usersState.hasNext,
    isLoading: usersState.isLoading,
    hasError: Boolean(usersState.error),
    filteredCount: hasSearch && !usersState.isLoading && !usersState.error ? displayedVisitors.length : null
  });
}

function renderVisitsSection(container) {
  const tableWrap = container.querySelector('#admin-visits-table-wrap');
  const paginationWrap = container.querySelector('#admin-visits-pagination');
  const metaEl = container.querySelector('#admin-visits-meta');
  if (!tableWrap || !paginationWrap) return;

  if (metaEl) {
    metaEl.textContent = `${visitsState.pageSize} per page`;
  }

  tableWrap.innerHTML = renderVisitsSectionBody(visitsState);

  paginationWrap.innerHTML = renderPaginationControls({
    prefix: 'visits',
    label: 'recent visits',
    page: visitsState.page,
    pageSize: visitsState.pageSize,
    itemCount: visitsState.items.length,
    totalCount: visitsState.totalCount,
    hasNext: visitsState.hasNext,
    isLoading: visitsState.isLoading,
    hasError: Boolean(visitsState.error)
  });
}

async function loadTablePage({
  container,
  state,
  targetPage,
  cursor,
  fetchPageFn,
  renderSectionFn,
  onSuccess = null
}) {
  const token = ++state.requestToken;
  state.isLoading = true;
  state.error = null;
  state.failedRequest = { targetPage, cursor };
  renderSectionFn(container);

  try {
    const result = await fetchPageFn(cursor);
    if (token !== state.requestToken) return;

    state.items = result.items;
    state.hasLoadedOnce = true;
    state.page = targetPage;
    state.pageCursors[targetPage - 1] = cursor || null;
    state.lastVisible = result.lastVisible;
    state.hasNext = result.hasNext;
    if (result.totalCount !== null && result.totalCount !== undefined) {
      state.totalCount = result.totalCount;
    }
    state.failedRequest = null;
    if (onSuccess) {
      await onSuccess();
    }
  } catch (error) {
    if (token !== state.requestToken) return;
    console.error('Pagination query error:', { kind: error?.kind || 'unexpected-error', code: error?.code || 'unknown' });
    state.error = error;
  } finally {
    if (token === state.requestToken) {
      state.isLoading = false;
      renderSectionFn(container);
    }
  }
}

function loadUsersPage(container, targetPage, cursor, includeTotal = false) {
  return loadTablePage({
    container,
    state: usersState,
    targetPage,
    cursor,
    fetchPageFn: (pageCursor) => fetchPaginatedUsers({
      pageSize: usersState.pageSize,
      cursor: pageCursor,
      provider: currentFilter,
      sortBy: currentSort,
      includeTotal
    }),
    renderSectionFn: renderUsersSection
  });
}

function loadVisitsPage(container, targetPage, cursor, includeTotal = false) {
  return loadTablePage({
    container,
    state: visitsState,
    targetPage,
    cursor,
    fetchPageFn: (pageCursor) => fetchPaginatedVisits({
      pageSize: visitsState.pageSize,
      cursor: pageCursor,
      includeTotal
    }),
    renderSectionFn: renderVisitsSection,
    onSuccess: async () => {
      if (statsData.visitsToday === null || statsData.visitsToday === undefined) {
        const visitsStats = await getAdminVisitsStats();
        if (visitsStats.visitsToday !== null) {
          statsData.visitsToday = visitsStats.visitsToday;
          const visitsTodayEl = container.querySelector('#admin-visits-today-val');
          if (visitsTodayEl) {
            visitsTodayEl.textContent = String(visitsStats.visitsToday);
          }
        }
        if (visitsState.totalCount === null && visitsStats.totalVisits !== null) {
          visitsState.totalCount = visitsStats.totalVisits;
        }
      }
    }
  });
}

function formatEndReasonLabel(reason) {
  switch (reason) {
    case 'pagehide':
    case 'beforeunload':
      return 'Tab closed / exit';
    case 'inactivity-timeout':
      return 'Idle timeout';
    case 'sign-out':
      return 'Signed out';
    case 'navigation':
      return 'Navigated away';
    case 'auth-transition':
      return 'Signed in';
    default:
      return 'Ended';
  }
}

export function renderRecentVisitsTableContent(visits, timingOptions = {}) {
  if (!visits || visits.length === 0) {
    return `
      <div class="table-state-box">
        <p>No recent session activity recorded.</p>
      </div>
    `;
  }

  const rows = visits.map(v => {
    const timing = computeSessionTiming(v, timingOptions);
    const startedDate = formatDateTime(timing.startMs);
    const startedRel = formatRelativeTime(v.sessionStart || v.startedAt);
    const isAnon = Boolean(v.isAnonymous) || !v.uid;
    const visitorLabel = isAnon ? 'Anonymous Visitor' : (v.visitorName || 'Visitor');
    const visitorSubLabel = isAnon ? 'Unauthenticated session' : (v.visitorEmail || 'No email');
    const pagesLabel = Array.isArray(v.pagesVisited) && v.pagesVisited.length > 0
      ? v.pagesVisited.join(', ')
      : (v.page || '/');
    const sections = Array.isArray(v.sectionsViewed) && v.sectionsViewed.length > 0
      ? v.sectionsViewed.map(s => `<span class="badge-count" style="font-size: 0.72rem; padding: 2px 6px;">${escapeHtml(s)}</span>`).join(' ')
      : '—';

    let endCellHtml;
    if (timing.state === 'ended') {
      endCellHtml = `
        <div>${escapeHtml(formatDateTime(timing.endMs))}</div>
        <div style="font-size: 0.76rem; color: var(--text-muted);">${escapeHtml(formatEndReasonLabel(timing.reason))}</div>
      `;
    } else if (timing.state === 'timed_out') {
      endCellHtml = `
        <div>${escapeHtml(formatDateTime(timing.endMs))}</div>
        <div style="font-size: 0.76rem; color: #fbbf24;">Idle timeout</div>
      `;
    } else if (timing.state === 'active') {
      const lastActRel = formatRelativeTime(v.lastActivityAt || v.sessionStart || v.startedAt);
      endCellHtml = `
        <div><span class="session-status-badge active">Active</span></div>
        <div style="font-size: 0.76rem; color: var(--text-muted);">Last seen ${escapeHtml(lastActRel)}</div>
      `;
    } else {
      endCellHtml = `
        <div><span class="session-status-badge unavailable">End unavailable</span></div>
        <div style="font-size: 0.76rem; color: var(--text-muted);">No exit signal</div>
      `;
    }

    const formattedDur = formatDurationMs(timing.durationMs);
    let durationCellHtml;
    if (timing.state === 'ended') {
      durationCellHtml = `<span class="badge-count">${escapeHtml(formattedDur ?? '—')}</span>`;
    } else if (timing.state === 'timed_out') {
      durationCellHtml = `
        <div style="font-weight: 600; color: var(--text-primary);">${escapeHtml(formattedDur ? `~${formattedDur}` : 'Unavailable')}</div>
        <div style="font-size: 0.74rem; color: var(--text-muted);">Active est.</div>
      `;
    } else if (timing.state === 'active') {
      durationCellHtml = `
        <div style="font-weight: 600; color: #4ade80;">${escapeHtml(formattedDur ? `~${formattedDur}` : 'Ongoing')}</div>
        <div style="font-size: 0.74rem; color: var(--text-muted);">Ongoing</div>
      `;
    } else {
      durationCellHtml = `
        <div style="font-weight: 600; color: var(--text-secondary);">${escapeHtml(formattedDur ? `~${formattedDur}` : 'Unavailable')}</div>
        <div style="font-size: 0.74rem; color: var(--text-muted);">${escapeHtml(formattedDur ? 'Est. to last activity' : 'Cannot determine')}</div>
      `;
    }

    return `
      <tr>
        <td>
          <div class="visitor-name">${escapeHtml(visitorLabel)}</div>
          <div style="font-size: 0.78rem; color: var(--text-muted);">${escapeHtml(visitorSubLabel)}</div>
        </td>
        <td>
          <div style="color: var(--gold-400); font-weight: 500;">${escapeHtml(startedDate)}</div>
          <div style="font-size: 0.76rem; color: var(--text-muted);">${escapeHtml(startedRel)}</div>
        </td>
        <td>${endCellHtml}</td>
        <td>${durationCellHtml}</td>
        <td>${escapeHtml(pagesLabel)}</td>
        <td>
          <div style="display: flex; flex-wrap: wrap; gap: 4px;">
            ${sections}
          </div>
        </td>
      </tr>
    `;
  }).join('');

  return `
    <table class="admin-table">
      <thead>
        <tr>
          <th>Visitor</th>
          <th>Session Start</th>
          <th>Session End</th>
          <th>Duration</th>
          <th>Page</th>
          <th>Sections Viewed</th>
        </tr>
      </thead>
      <tbody>
        ${rows}
      </tbody>
    </table>
  `;
}

export function renderVisitorTableContent(visitors) {
  if (!visitors || visitors.length === 0) {
    return `
      <div class="table-state-box">
        <svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1.5" style="margin: 0 auto; color: var(--text-muted);">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="8" y1="12" x2="16" y2="12"></line>
        </svg>
        <p>No matching visitors found.</p>
      </div>
    `;
  }

  const rowsHtml = visitors.map(v => {
    const isHttpsPhoto = typeof v.photoURL === 'string' && v.photoURL.startsWith('https://');
    const avatarContent = isHttpsPhoto
      ? `<img src="${escapeHtml(v.photoURL)}" alt="" class="visitor-avatar" />`
      : `<div class="visitor-avatar">${escapeHtml(getInitials(v.displayName || v.email))}</div>`;

    const rawProvider = String(v.provider || '').toLowerCase();
    const provider = ['google', 'github', 'email'].includes(rawProvider) ? rawProvider : 'email';
    const providerClass = `provider-badge ${provider}`;
    const firstVisit = formatTimestamp(v.createdAt);
    const lastVisit = formatRelativeTime(v.lastLoginAt);
    const parsedLoginCount = Number(v.loginCount);
    const loginCount = Number.isFinite(parsedLoginCount) && parsedLoginCount > 0 ? parsedLoginCount : 1;

    return `
      <tr>
        <td>
          <div class="visitor-cell">
            ${avatarContent}
            <div>
              <div class="visitor-name">${escapeHtml(v.displayName || 'Visitor')}</div>
              <div style="font-size: 0.78rem; color: var(--text-muted);">${escapeHtml(v.email || 'No email')}</div>
            </div>
          </div>
        </td>
        <td>
          <span class="${providerClass}">${escapeHtml(provider)}</span>
        </td>
        <td>${escapeHtml(firstVisit)}</td>
        <td style="color: var(--gold-400); font-weight: 500;">${escapeHtml(lastVisit)}</td>
        <td>
          <span class="badge-count">${loginCount}</span>
        </td>
      </tr>
    `;
  }).join('');

  return `
    <table class="admin-table">
      <thead>
        <tr>
          <th>Visitor</th>
          <th>Provider</th>
          <th>First Visit</th>
          <th>Last Visit</th>
          <th>Login Count</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>
  `;
}

function renderErrorState(container, errorMsg) {
  container.innerHTML = `
    <div class="admin-header">
      <div class="admin-title-area">
        <h1>Visitor Analytics</h1>
        <p>Access restricted or Firestore error</p>
      </div>
      <div class="admin-actions">
        <button class="btn btn-outline btn-sm" id="admin-to-portfolio-btn">Back to Portfolio</button>
      </div>
    </div>
    <div class="admin-table-container">
      <div class="table-state-box" style="color: #fca5a5;">
        <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="2" style="margin: 0 auto 10px;">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="12" y1="8" x2="12" y2="12"></line>
          <line x1="12" y1="16" x2="12.01" y2="16"></line>
        </svg>
        <p style="font-weight: 600; font-size: 1.1rem; color: #f87171;">Unable to load visitor records</p>
        <p style="color: var(--text-secondary); max-width: 500px; margin: 8px auto 20px;">
          ${escapeHtml(errorMsg)}. Make sure your account has admin authorization in Firestore Security Rules.
        </p>
        <button class="btn btn-primary btn-sm" id="admin-retry-btn">Try Again</button>
      </div>
    </div>
  `;

  bindHeaderButtons(container);
  const retryBtn = container.querySelector('#admin-retry-btn');
  if (retryBtn) {
    retryBtn.addEventListener('click', () => loadAndRenderAdmin(container));
  }
}

function bindHeaderButtons(container) {
  const toPortfolioBtn = container.querySelector('#admin-to-portfolio-btn');
  if (toPortfolioBtn) {
    toPortfolioBtn.addEventListener('click', () => {
      if (navigateFn) navigateFn('/');
    });
  }

  const logoutBtn = container.querySelector('#admin-logout-btn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', async () => {
      clearAdminUI(container);
      await logoutUser();
      if (navigateFn) navigateFn('/login');
    });
  }
}

function bindSectionPagination(container, sectionSelector, state, loadPageFn) {
  const sectionEl = container.querySelector(sectionSelector);
  if (!sectionEl) return;

  sectionEl.addEventListener('click', (e) => {
    const actionBtn = e.target.closest('[data-page-action]');
    if (!actionBtn || state.isLoading) return;

    const action = actionBtn.getAttribute('data-page-action');
    if (action === 'next') {
      if (!state.hasNext || !state.lastVisible) return;
      loadPageFn(container, state.page + 1, state.lastVisible, false);
    } else if (action === 'prev') {
      if (state.page <= 1) return;
      const prevCursor = state.pageCursors[state.page - 2] || null;
      loadPageFn(container, state.page - 1, prevCursor, false);
    } else if (action === 'retry') {
      const target = state.failedRequest || {
        targetPage: state.page,
        cursor: state.pageCursors[state.page - 1] || null
      };
      loadPageFn(container, target.targetPage, target.cursor, state.totalCount === null);
    }
  });
}

function bindControlEvents(container) {
  const searchInput = container.querySelector('#admin-search-input');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      searchQuery = e.target.value;
      renderUsersSection(container);
    });
  }

  const providerFilter = container.querySelector('#admin-provider-filter');
  if (providerFilter) {
    providerFilter.addEventListener('change', (e) => {
      currentFilter = e.target.value;
      usersState.page = 1;
      usersState.pageCursors = [null];
      usersState.lastVisible = null;
      usersState.hasNext = false;
      usersState.totalCount = null;
      loadUsersPage(container, 1, null, true);
    });
  }

  const sortSelect = container.querySelector('#admin-sort-select');
  if (sortSelect) {
    sortSelect.addEventListener('change', (e) => {
      currentSort = e.target.value;
      usersState.page = 1;
      usersState.pageCursors = [null];
      usersState.lastVisible = null;
      usersState.hasNext = false;
      loadUsersPage(container, 1, null, false);
    });
  }

  bindSectionPagination(container, '#admin-users-section', usersState, loadUsersPage);
  bindSectionPagination(container, '#admin-visits-section', visitsState, loadVisitsPage);
}

/**
 * Filter current page of visitors by search query (name or email).
 */
export function filterVisitorsBySearch(visitors, queryText) {
  const list = Array.isArray(visitors) ? visitors : [];
  const trimmed = typeof queryText === 'string' ? queryText.toLowerCase().trim() : '';
  if (!trimmed) return list;

  return list.filter(v =>
    (v.displayName && v.displayName.toLowerCase().includes(trimmed)) ||
    (v.email && v.email.toLowerCase().includes(trimmed))
  );
}

function formatRelativeTime(timestamp) {
  if (!timestamp) return 'Never';
  const ms = timestamp.toMillis ? timestamp.toMillis() : (timestamp.seconds ? timestamp.seconds * 1000 : null);
  if (!ms) return 'Recently';

  const diffSeconds = Math.floor((Date.now() - ms) / 1000);
  if (diffSeconds < 60) return 'Just now';
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes} min ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours} hour${diffHours > 1 ? 's' : ''} ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return `${diffDays} days ago`;

  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatDateTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatTimestamp(timestamp) {
  if (!timestamp) return '—';
  const ms = timestamp.toMillis ? timestamp.toMillis() : (timestamp.seconds ? timestamp.seconds * 1000 : null);
  if (!ms) return '—';
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function getInitials(name) {
  if (!name) return 'V';
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0].substring(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/[&<>'"]/g, tag => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;'
  }[tag] || tag));
}
