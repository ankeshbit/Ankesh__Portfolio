/**
 * Race-condition-safe coordinator for Firebase Authentication state changes
 * and asynchronous admin custom-claim verification.
 */
export function createAuthSessionController({
  checkIsAdminFn,
  onClearAdminUI = () => {},
  onStateChange = () => {},
  onRouteNeeded = () => {},
  onSyncProfile = () => {},
  onInitialAuthResolved = () => {}
} = {}) {
  if (typeof checkIsAdminFn !== 'function') {
    throw new Error('checkIsAdminFn is required.');
  }

  let authRequestSeq = 0;
  let currentUser = null;
  let verifiedUserUid = null;
  let isUserAdmin = false;
  let isCheckingAdmin = false;
  let isInitialAuthResolved = false;

  function getState() {
    const isVerifiedAdmin = Boolean(
      currentUser &&
      currentUser.uid &&
      !isCheckingAdmin &&
      isUserAdmin === true &&
      verifiedUserUid === currentUser.uid
    );
    return {
      currentUser,
      verifiedUserUid,
      isUserAdmin: isVerifiedAdmin,
      isCheckingAdmin,
      isInitialAuthResolved,
      requestSeq: authRequestSeq
    };
  }

  function resolveInitialAuthIfNeeded() {
    if (!isInitialAuthResolved) {
      isInitialAuthResolved = true;
      onInitialAuthResolved(getState());
    }
  }

  async function handleAuthStateChange(user, options = {}) {
    const requestId = ++authRequestSeq;
    const nextUser = user || null;

    // Immediately revoke/clear admin access & UI before any async work begins
    currentUser = nextUser;
    isUserAdmin = false;
    verifiedUserUid = null;
    onClearAdminUI();

    if (!nextUser) {
      isCheckingAdmin = false;
      resolveInitialAuthIfNeeded();
      onStateChange(getState());
      onRouteNeeded(getState());
      return getState();
    }

    isCheckingAdmin = true;
    onStateChange(getState());
    // If initial auth already resolved earlier (e.g. account switch), update route immediately
    // so admin view hides and shows verification loading state while claims are checked.
    if (isInitialAuthResolved) {
      onRouteNeeded(getState());
    }

    if (!options.skipProfileSync) {
      try {
        Promise.resolve(onSyncProfile(nextUser)).catch(() => {});
      } catch (_) {
        // Ignore profile sync notice
      }
    }

    let adminVerified = false;
    try {
      adminVerified = Boolean(await checkIsAdminFn(nextUser));
    } catch (err) {
      console.warn('Error verifying admin claims:', err?.code || 'unknown');
      adminVerified = false;
    }

    // Discard outdated async responses if a newer auth change occurred in the meantime
    if (requestId !== authRequestSeq) {
      return null;
    }

    // Extra identity check: confirm currentUser still matches the checked user UID
    const matchesLatestUser = Boolean(currentUser && currentUser.uid && currentUser.uid === nextUser.uid);
    isUserAdmin = matchesLatestUser && adminVerified === true;
    verifiedUserUid = matchesLatestUser ? nextUser.uid : null;
    isCheckingAdmin = false;

    resolveInitialAuthIfNeeded();
    onStateChange(getState());
    onRouteNeeded(getState());
    return getState();
  }

  function invalidateForSignOut() {
    authRequestSeq++;
    currentUser = null;
    isUserAdmin = false;
    verifiedUserUid = null;
    isCheckingAdmin = false;
    onClearAdminUI();
    onStateChange(getState());
  }

  function updateCurrentUserProfile(updatedUser) {
    if (!updatedUser || !currentUser || updatedUser.uid !== currentUser.uid) return;
    currentUser = updatedUser;
    onStateChange(getState());
  }

  return {
    handleAuthStateChange,
    invalidateForSignOut,
    updateCurrentUserProfile,
    getState
  };
}
