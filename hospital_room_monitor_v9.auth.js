// ─────────────────────────────────────────────────────────────────
//  Auth — real Firebase Authentication, gated by an admin-provisioned
//  profile in the Realtime Database (so only accounts an admin created
//  via "Add User" can actually access app data — see database.rules.json).
//  Usernames are mapped to throwaway @hrm.local emails since Firebase
//  Auth's email/password sign-in needs an email shape.
// ─────────────────────────────────────────────────────────────────
import {
  db, ref, get, set, update, remove, onValue, auth,
  signInWithEmailAndPassword, signOut, onAuthStateChanged, createManagedUser,
} from './hospital_room_monitor_v9.firebase.js';

const usersRef    = ref(db, 'users');
const initFlagRef = ref(db, 'meta/initialized');
const EMAIL_DOMAIN = 'hrm.local';

let _data     = { users: [] }; // populated for admins only (see attachUsersListener)
let _session  = null;          // { id, username, role, displayName, team }
let _firstRun = true;
let _usersUnsub = null;
let _ownProfileUnsub = null;
const _usersListeners = new Set();

// Optional profile fields used by the Testing Manager. displayName is the
// name shown in lists ("Ledjan Bajrami"); team decides who shares a test
// environment. Both can be empty.
const PROFILE_MAX = 60;
function cleanProfileText(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim();
}

function sessionFrom(id, profile) {
  return {
    id,
    username: profile.username,
    role: profile.role,
    displayName: profile.displayName || '',
    team: profile.team || '',
  };
}

/** Name to show for a user: their display name, or the username. */
export function nameOf(user) {
  return (user && (user.displayName || user.username)) || '';
}

/** Called whenever the users list changes (admins only get the list). */
export function subscribeUsersList(fn) {
  _usersListeners.add(fn);
  return () => _usersListeners.delete(fn);
}
function notifyUsersList() {
  _usersListeners.forEach(fn => { try { fn(); } catch (e) { console.warn(e); } });
}

function usernameToEmail(username) {
  // A username that is already an email (name.surname@company) is used as is.
  const raw = (username || '').trim().toLowerCase();
  if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(raw)) return raw;
  const local = (username || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'user';
  return `${local}@${EMAIL_DOMAIN}`;
}

function friendlyAuthError(e) {
  const code = e?.code || '';
  if (code.includes('email-already-in-use')) return 'That username is already taken.';
  if (code.includes('weak-password'))         return 'Password must be at least 6 characters.';
  if (code.includes('invalid-email'))         return 'That username has characters Firebase can’t use — try letters, numbers, dots, dashes or underscores.';
  return 'Could not create the account. Please try again.';
}

function attachUsersListener() {
  if (_usersUnsub || _session?.role !== 'admin') return;
  _usersUnsub = onValue(usersRef, snap => {
    _data = { users: snap.exists() ? Object.values(snap.val()) : [] };
    notifyUsersList();
  }, e => {
    // Rules deny this once we're no longer admin — reset the guard so a
    // later re-promotion (same browser session) can re-attach instead of
    // being permanently blocked by a stale non-null _usersUnsub.
    console.warn('Failed to sync users list', e);
    _usersUnsub = null;
    _data = { users: [] };
  });
}

function detachUsersListener() {
  if (_usersUnsub) { _usersUnsub(); _usersUnsub = null; }
  _data = { users: [] };
}

/** Keeps _session.role live: without this, a promotion/demotion made by
 *  another admin only takes effect for the affected browser after a
 *  logout/login, even though the database rules enforce the new role
 *  immediately — the UI would just look stale in the meantime. Display
 *  name and team are kept live the same way. */
export function subscribeOwnProfile(onRoleChange) {
  if (_ownProfileUnsub || !_session) return () => {};
  const myId = _session.id;
  const myRef = ref(db, `users/${myId}`);
  _ownProfileUnsub = onValue(myRef, snap => {
    if (!snap.exists() || !_session || _session.id !== myId) return;
    const profile = snap.val();
    const next = sessionFrom(myId, profile);
    const roleChanged = next.role !== _session.role;
    const otherChanged = next.displayName !== _session.displayName || next.team !== _session.team
      || next.username !== _session.username;
    if (!roleChanged && !otherChanged) return;
    Object.assign(_session, next);
    if (roleChanged) {
      if (profile.role === 'admin') attachUsersListener();
      else detachUsersListener();
    }
    onRoleChange();
  }, e => console.warn('Failed to sync own profile', e));
  return () => {
    if (_ownProfileUnsub) { _ownProfileUnsub(); _ownProfileUnsub = null; }
  };
}

// ── persistence ───────────────────────────────────────────────────

/** Resolves once we know: has the team been set up yet, and is this
 *  browser already signed in (Firebase persists sign-in across reloads)? */
export async function loadAuth() {
  try {
    const snap = await get(initFlagRef);
    _firstRun = !(snap.exists() && snap.val() === true);
  } catch (e) {
    console.warn('Failed to check setup status', e);
  }

  await new Promise(resolve => {
    const unsub = onAuthStateChanged(auth, async fbUser => {
      unsub();
      if (!fbUser) { _session = null; resolve(); return; }
      try {
        const snap = await get(ref(db, `users/${fbUser.uid}`));
        if (snap.exists()) {
          const profile = snap.val();
          _session = sessionFrom(fbUser.uid, profile);
          attachUsersListener();
        } else {
          // Firebase account exists but was never provisioned (or an
          // admin removed it) — no app access.
          await signOut(auth);
          _session = null;
        }
      } catch (e) {
        console.warn('Failed to restore session', e);
        _session = null;
      }
      resolve();
    });
  });
}

// ── queries ───────────────────────────────────────────────────────

export function isFirstRun()     { return _firstRun; }
export function isLoggedIn()     { return !!_session; }
export function getAuthSession() { return _session; }
export function isAdminSession() { return _session?.role === 'admin'; }

export function getAuthUsers() {
  return _data.users.map(u => ({
    id: u.id, username: u.username, role: u.role, createdAt: u.createdAt,
    displayName: u.displayName || '', team: u.team || '', teamsId: u.teamsId || '', teamsName: u.teamsName || '',
  }));
}

// ── login / logout ────────────────────────────────────────────────

export async function login(username, password) {
  let cred;
  try {
    cred = await signInWithEmailAndPassword(auth, usernameToEmail(username), password);
  } catch (e) {
    // Don't blame the user's credentials for a network problem.
    const code = e?.code || '';
    if (code.includes('network-request-failed'))
      return { ok: false, error: 'Network error — check your connection and try again.' };
    if (code.includes('too-many-requests'))
      return { ok: false, error: 'Too many attempts — please wait a moment and try again.' };
    return { ok: false, error: 'Invalid username or password.' };
  }

  let profile = null;
  try {
    const snap = await get(ref(db, `users/${cred.user.uid}`));
    if (snap.exists()) profile = snap.val();
  } catch (e) { /* falls through to the not-provisioned error below */ }

  if (!profile) {
    await signOut(auth);
    _session = null;
    return { ok: false, error: 'This account is not set up. Ask an admin to add you.' };
  }

  _session = sessionFrom(cred.user.uid, profile);
  attachUsersListener();
  return { ok: true };
}

export function logout() {
  _session = null;
  detachUsersListener();
  if (_ownProfileUnsub) { _ownProfileUnsub(); _ownProfileUnsub = null; }
  signOut(auth).catch(e => console.warn('Sign out failed', e));
}

// ── user management (admin-only operations) ───────────────────────

export async function createUser(username, password, role, extra = {}) {
  const name = (username || '').trim();
  const displayName = cleanProfileText(extra.displayName);
  const team = cleanProfileText(extra.team);
  if (displayName.length > PROFILE_MAX) return { ok: false, error: `Display name must be ${PROFILE_MAX} characters or less.` };
  if (team.length > PROFILE_MAX) return { ok: false, error: `Team must be ${PROFILE_MAX} characters or less.` };
  if (extra.teamsId && !cleanTeams(extra.teamsId, extra.teamsName)) return { ok: false, error: 'That Teams mention could not be read. Paste it again.' };
  if (!name)            return { ok: false, error: 'Username is required.' };
  if (name.length < 2)  return { ok: false, error: 'Username must be at least 2 characters.' };
  if (name.length > 60) return { ok: false, error: 'Username must be 60 characters or less.' };
  if (!password || password.length < 6)
    return { ok: false, error: 'Password must be at least 6 characters.' };
  if (!['admin', 'user'].includes(role))
    return { ok: false, error: 'Role must be admin or user.' };
  if (_data.users.some(u => u.username.toLowerCase() === name.toLowerCase()))
    return { ok: false, error: 'That username is already taken.' };

  const email = usernameToEmail(name);
  let uid;
  try {
    uid = await createManagedUser(email, password);
  } catch (e) {
    return { ok: false, error: friendlyAuthError(e) };
  }

  const user = { id: uid, username: name, role, createdAt: new Date().toISOString() };
  if (displayName) user.displayName = displayName;
  if (team) user.team = team;
  const tl = extra.teamsId ? cleanTeams(extra.teamsId, extra.teamsName) : null;
  if (tl) { user.teamsId = tl.id; user.teamsName = tl.name; }

  if (_firstRun) {
    // Bootstrap: sign the new admin in on this browser, then let them
    // write their own profile (database.rules.json allows that one
    // self-write before a profile exists).
    try {
      await signInWithEmailAndPassword(auth, email, password);
      await set(ref(db, `users/${uid}`), user);
      await set(initFlagRef, true);
      _firstRun = false;
      _session = sessionFrom(uid, user);
      attachUsersListener();
    } catch (e) {
      return { ok: false, error: 'Account created but setup failed — please try logging in.' };
    }
  } else {
    // Await the profile write — without it the new person has a Firebase
    // Auth account but no profile, and login refuses them, while the admin
    // was told everything worked.
    try {
      await set(ref(db, `users/${uid}`), user);
    } catch (e) {
      console.warn('Failed to save user profile', e);
      return { ok: false, error: 'The account was created but saving its profile failed — check your connection and try again.' };
    }
    // The live listener may already have added them (it fires before set()
    // resolves); pushing again showed the new user twice until the next sync.
    if (!_data.users.some(u => u.id === uid)) _data.users.push(user);
    notifyUsersList();
  }

  return { ok: true, user };
}

export async function removeUser(userId) {
  const user = _data.users.find(u => u.id === userId);
  if (!user) return { ok: false, error: 'User not found.' };
  if (_session && _session.id === userId)
    return { ok: false, error: 'You cannot delete your own account.' };
  if (user.role === 'admin') {
    const adminCount = _data.users.filter(u => u.role === 'admin').length;
    if (adminCount <= 1)
      return { ok: false, error: 'Cannot delete the last admin account.' };
  }
  // Removes their app access (the profile a login depends on). Their
  // underlying Firebase Auth sign-in still technically exists — the
  // client SDK can't delete other accounts without a backend — but
  // without a profile they can never get past login again.
  // Awaited so a failed delete isn't reported as success.
  try {
    await remove(ref(db, `users/${userId}`));
  } catch (e) {
    console.warn('Failed to remove user', e);
    return { ok: false, error: 'Could not delete the user — check your connection and try again.' };
  }
  _data.users = _data.users.filter(u => u.id !== userId);
  notifyUsersList();
  return { ok: true };
}

export async function setUserRole(userId, newRole) {
  if (!['admin', 'user'].includes(newRole))
    return { ok: false, error: 'Invalid role.' };
  const user = _data.users.find(u => u.id === userId);
  if (!user) return { ok: false, error: 'User not found.' };
  if (user.role === 'admin' && newRole !== 'admin') {
    const adminCount = _data.users.filter(u => u.role === 'admin').length;
    if (adminCount <= 1)
      return { ok: false, error: 'Cannot demote the only admin.' };
  }
  try {
    await update(ref(db, `users/${userId}`), { role: newRole });
  } catch (e) {
    console.warn('Failed to update role', e);
    return { ok: false, error: 'Could not update the role — check your connection and try again.' };
  }
  user.role = newRole;
  if (_session && _session.id === userId) _session.role = newRole;
  notifyUsersList();
  return { ok: true };
}

/** Sets a user's display name and team (admin only). Empty clears it. */
/** A Teams mention link: { id: '8:orgid:<guid>', name } or null when invalid. */
function cleanTeams(id, name) {
  const i = String(id ?? '').trim();
  const n = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!/^8:orgid:[0-9a-f-]{36}$/i.test(i) || !n || n.length > 80) return null;
  return { id: i.toLowerCase(), name: n };
}

export async function updateUserProfile(userId, { displayName, team, teamsId, teamsName }) {
  const user = _data.users.find(u => u.id === userId);
  if (!user) return { ok: false, error: 'User not found.' };
  const patch = {};
  if (displayName !== undefined) {
    const v = cleanProfileText(displayName);
    if (v.length > PROFILE_MAX) return { ok: false, error: `Display name must be ${PROFILE_MAX} characters or less.` };
    patch.displayName = v || null;
  }
  if (team !== undefined) {
    const v = cleanProfileText(team);
    if (v.length > PROFILE_MAX) return { ok: false, error: `Team must be ${PROFILE_MAX} characters or less.` };
    patch.team = v || null;
  }
  if (teamsId !== undefined) {
    if (!teamsId) { patch.teamsId = null; patch.teamsName = null; }
    else {
      const tl = cleanTeams(teamsId, teamsName);
      if (!tl) return { ok: false, error: 'That Teams mention could not be read. Paste it again.' };
      patch.teamsId = tl.id; patch.teamsName = tl.name;
    }
  }
  if (!Object.keys(patch).length) return { ok: true };
  try {
    await update(ref(db, `users/${userId}`), patch);
  } catch (e) {
    console.warn('Failed to update user', e);
    return { ok: false, error: 'Could not save the user — check your connection and try again.' };
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete user[k]; else user[k] = v;
  }
  if (_session && _session.id === userId) {
    if ('displayName' in patch) _session.displayName = patch.displayName || '';
    if ('team' in patch) _session.team = patch.team || '';
  }
  notifyUsersList();
  return { ok: true };
}
