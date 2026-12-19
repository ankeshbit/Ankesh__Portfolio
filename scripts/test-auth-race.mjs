import assert from 'node:assert/strict';
import { createAuthSessionController } from '../src/auth/auth-session.js';
import { checkIsAdmin } from '../src/firebase/auth.js';
import { clearAdminUI } from '../src/admin/admin-ui.js';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

async function run() {
  console.log('--- Running Auth State & Admin Claim Verification Race Tests ---');

  await test('checkIsAdmin forces token refresh and enforces claims.admin === true safely', async () => {
    assert.equal(await checkIsAdmin(null), false);

    let forceArg = null;
    const isAdmin = await checkIsAdmin({
      getIdTokenResult: async (force) => {
        forceArg = force;
        return { claims: { admin: true } };
      }
    });
    assert.equal(forceArg, true);
    assert.equal(isAdmin, true);

    const nonAdmin = await checkIsAdmin({
      getIdTokenResult: async () => ({ claims: { admin: false, role: 'admin' } })
    });
    assert.equal(nonAdmin, false);

    const errored = await checkIsAdmin({
      getIdTokenResult: async () => { throw new Error('Token fetch failed'); }
    });
    assert.equal(errored, false);
  });

  await test('Normal user login resolves with isUserAdmin=false and clears admin UI', async () => {
    let clears = 0;
    const states = [];
    const controller = createAuthSessionController({
      checkIsAdminFn: async () => false,
      onClearAdminUI: () => { clears++; },
      onStateChange: (s) => states.push(s)
    });

    const finalState = await controller.handleAuthStateChange({ uid: 'user-normal' });
    assert.equal(finalState.currentUser.uid, 'user-normal');
    assert.equal(finalState.verifiedUserUid, 'user-normal');
    assert.equal(finalState.isUserAdmin, false);
    assert.equal(finalState.isCheckingAdmin, false);
    assert.equal(finalState.isInitialAuthResolved, true);
    assert.ok(clears >= 1);
    assert.ok(states.every(s => s.isUserAdmin === false));
  });

  await test('Admin login keeps dashboard hidden/pending until claims verify, then grants admin', async () => {
    const adminDeferred = createDeferred();
    let clears = 0;
    const controller = createAuthSessionController({
      checkIsAdminFn: () => adminDeferred.promise,
      onClearAdminUI: () => { clears++; }
    });

    const pendingPromise = controller.handleAuthStateChange({ uid: 'admin-1' });
    const midState = controller.getState();
    assert.equal(midState.isCheckingAdmin, true);
    assert.equal(midState.isUserAdmin, false);
    assert.equal(midState.verifiedUserUid, null);
    assert.equal(clears, 1);

    adminDeferred.resolve(true);
    const resolvedState = await pendingPromise;
    assert.equal(resolvedState.isCheckingAdmin, false);
    assert.equal(resolvedState.isUserAdmin, true);
    assert.equal(resolvedState.verifiedUserUid, 'admin-1');
  });

  await test('Logout while admin verification is pending discards delayed admin resolution', async () => {
    const delayedAdmin = createDeferred();
    const stateHistory = [];
    let routeCalls = 0;

    const controller = createAuthSessionController({
      checkIsAdminFn: () => delayedAdmin.promise,
      onStateChange: (s) => stateHistory.push({ ...s }),
      onRouteNeeded: () => { routeCalls++; }
    });

    const pendingAdminPromise = controller.handleAuthStateChange({ uid: 'admin-slow' });
    assert.equal(controller.getState().isCheckingAdmin, true);

    // User logs out before claim verification completes
    await controller.handleAuthStateChange(null);
    const afterLogout = controller.getState();
    assert.equal(afterLogout.currentUser, null);
    assert.equal(afterLogout.isUserAdmin, false);
    assert.equal(afterLogout.isCheckingAdmin, false);
    const routesAtLogout = routeCalls;

    // Now the stale delayed check resolves true — MUST be ignored
    delayedAdmin.resolve(true);
    const staleResult = await pendingAdminPromise;
    assert.equal(staleResult, null);

    const finalState = controller.getState();
    assert.equal(finalState.currentUser, null);
    assert.equal(finalState.isUserAdmin, false);
    assert.equal(finalState.verifiedUserUid, null);
    assert.equal(routeCalls, routesAtLogout);
    assert.ok(stateHistory.every(s => s.isUserAdmin === false));
  });

  await test('Switching directly from admin to non-admin immediately hides admin UI and ignores slow admin response', async () => {
    const slowAdmin = createDeferred();
    const fastNonAdmin = createDeferred();
    const checks = new Map([
      ['admin-1', () => slowAdmin.promise],
      ['user-2', () => fastNonAdmin.promise]
    ]);
    let clearCount = 0;
    const controller = createAuthSessionController({
      checkIsAdminFn: (user) => checks.get(user.uid)(),
      onClearAdminUI: () => { clearCount++; }
    });

    // Establish initial verified admin session cleanly
    const initialAdminP = controller.handleAuthStateChange({ uid: 'admin-1' });
    slowAdmin.resolve(true);
    await initialAdminP;
    assert.equal(controller.getState().isUserAdmin, true);

    // Now simulate rapid re-auth of admin-1 (slow) immediately followed by switch to user-2 (fast)
    const slowAdmin2 = createDeferred();
    checks.set('admin-1', () => slowAdmin2.promise);

    const p1 = controller.handleAuthStateChange({ uid: 'admin-1' });
    // Admin UI must be cleared immediately while pending
    assert.equal(controller.getState().isUserAdmin, false);
    assert.ok(clearCount >= 2);

    const p2 = controller.handleAuthStateChange({ uid: 'user-2' });
    assert.equal(controller.getState().isUserAdmin, false);
    assert.equal(controller.getState().isCheckingAdmin, true);

    // Newer non-admin finishes first
    fastNonAdmin.resolve(false);
    await p2;
    assert.equal(controller.getState().currentUser.uid, 'user-2');
    assert.equal(controller.getState().isUserAdmin, false);

    // Stale slow admin resolves true AFTER non-admin -> MUST NOT corrupt user-2 into admin!
    slowAdmin2.resolve(true);
    await p1;
    assert.equal(controller.getState().currentUser.uid, 'user-2');
    assert.equal(controller.getState().verifiedUserUid, 'user-2');
    assert.equal(controller.getState().isUserAdmin, false);
    assert.equal(controller.getState().isCheckingAdmin, false);
  });

  await test('Switching from slow non-admin to fast admin preserves latest verified admin status', async () => {
    const slowNonAdmin = createDeferred();
    const fastAdmin = createDeferred();
    const checks = {
      'user-slow': () => slowNonAdmin.promise,
      'admin-fast': () => fastAdmin.promise
    };

    const controller = createAuthSessionController({
      checkIsAdminFn: (u) => checks[u.uid]()
    });

    const p1 = controller.handleAuthStateChange({ uid: 'user-slow' });
    const p2 = controller.handleAuthStateChange({ uid: 'admin-fast' });

    fastAdmin.resolve(true);
    await p2;
    assert.equal(controller.getState().isUserAdmin, true);
    assert.equal(controller.getState().verifiedUserUid, 'admin-fast');

    // Outdated non-admin check resolves false later -> must NOT overwrite admin-fast
    slowNonAdmin.resolve(false);
    await p1;
    assert.equal(controller.getState().currentUser.uid, 'admin-fast');
    assert.equal(controller.getState().verifiedUserUid, 'admin-fast');
    assert.equal(controller.getState().isUserAdmin, true);
  });

  await test('Error during admin verification treats user safely as non-admin', async () => {
    const controller = createAuthSessionController({
      checkIsAdminFn: async () => { throw new Error('Network failure during claim check'); }
    });

    const state = await controller.handleAuthStateChange({ uid: 'user-err' });
    assert.equal(state.currentUser.uid, 'user-err');
    assert.equal(state.isUserAdmin, false);
    assert.equal(state.isCheckingAdmin, false);
    assert.equal(state.verifiedUserUid, 'user-err');
  });

  await test('clearAdminUI wipes container contents cleanly on account switch or logout', () => {
    const fakeContainer = { innerHTML: '<div>Sensitive Admin Table</div>' };
    clearAdminUI(fakeContainer);
    assert.equal(fakeContainer.innerHTML, '');
  });

  console.log(`\n========================================`);
  console.log(`Auth Race Test Results: ${passed}/${total} passed`);
  console.log(`========================================\n`);

  if (passed !== total) {
    process.exit(1);
  }
}

run().catch(err => {
  console.error('Unhandled auth race test failure:', err);
  process.exit(1);
});
