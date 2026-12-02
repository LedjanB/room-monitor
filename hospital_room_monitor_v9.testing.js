// ─────────────────────────────────────────────────────────────────
//  Testing Manager — the old standalone Testing Manager app, rebuilt
//  inside Room Monitor so both tools share one login.
//
//  Same screens and same behaviour as the old app:
//    admins: Users, Microservices, Environments, Teams, Work Items,
//            Assignments (Generate List, Force Assign, Copy & Share, Delete)
//    users:  My Work Items
//  The "Generate List" / "Force Assign" rules live in assign.js (a checked
//  port of the old Python backend). Accounts are Room Monitor's accounts;
//  a user's Team and Display name come from their Room Monitor profile.
//
//  Data lives under /testing in the same Realtime Database, apart from
//  Room Monitor's own /state. Field names in work items and assignments
//  keep the old app's snake_case so the two can be compared directly.
//    testing/microservices/{id}          { id, name, order, created_at }
//    testing/environments/{id}           { id, name, is_second, order, created_at }
//    testing/teamConfigs/{id}            { id, team_name, allowed_users[], created_at }
//    testing/workItems/{date}/{uid}/{id} { id, user_id, user_name, team_name, work_item_name,
//                                          microservices{msId:bool}, environment, can_temp_branch,
//                                          can_temp_with_qa, priority, comments,
//                                          assigned_environment, date, created_at, created_ms }
//    testing/assignments/{date}          { list[], generated_at, generated_by }
//  {date} is today in Kosovo time (YYYY-MM-DD). Like the old app, every
//  screen shows today only.
// ─────────────────────────────────────────────────────────────────
import { db, ref, onValue, update } from './hospital_room_monitor_v9.firebase.js';
import { esc, serverNow, state } from './hospital_room_monitor_v9.data.js';
import {
  getAuthSession, isAdminSession, getAuthUsers, nameOf, subscribeUsersList,
  createUser, removeUser, setUserRole, updateUserProfile,
} from './hospital_room_monitor_v9.auth.js';
import { generateAssignments, workItemEnvUpdates, forceAssign, WAITING_ENV } from './hospital_room_monitor_v9.assign.js';

const TZ = 'Europe/Belgrade';
const TAB_KEY = 'hrm-tm-tab';
const TABS = [
  ['users', 'Users'],
  ['microservices', 'Microservices'],
  ['environments', 'Environments'],
  ['teams', 'Teams'],
  ['workitems', 'Work Items'],
  ['assignments', 'Assignments'],
];
const PRIORITY = { 1: 'Critical', 2: 'High', 3: 'Medium', 4: 'Low' };
const ADMIN_NOTES = new Set(['Pre-selected by Admin', 'Force assigned by Admin']);

let deps = { render() {}, showToast() {}, openConfirm() {}, refreshUserMgmt() {} };

const tm = {
  tab: loadTab(),
  search: { users: '', microservices: '', environments: '', teams: '', workitems: '' },
  date: null,
  ms: [],
  envs: [],
  teamConfigs: [],
  items: [],
  assignments: [],
  loaded: { ms: false, envs: false, items: false, assignments: false, teams: false },
  busy: false, // a Generate / Delete / Force Assign is running
  dialog: null, // what the open dialog is editing
};

// ── small helpers ──────────────────────────────────────────────────

function loadTab() {
  try {
    const t = localStorage.getItem(TAB_KEY);
    return TABS.some(([id]) => id === t) ? t : 'users';
  } catch (e) { return 'users'; }
}

function todayKey() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(serverNow()));
}

function todayLabel() {
  return new Date(serverNow()).toLocaleDateString('en-US', {
    timeZone: TZ, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  });
}

function newId(prefix) {
  return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function clean(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim();
}

function vals(snap) {
  return snap.exists() ? Object.values(snap.val() || {}) : [];
}

function byOrder(a, b) {
  return (a.order ?? 0) - (b.order ?? 0) || String(a.created_at || '').localeCompare(String(b.created_at || '')) || String(a.id).localeCompare(String(b.id));
}

function byCreated(a, b) {
  return (a.created_ms ?? 0) - (b.created_ms ?? 0) || String(a.id).localeCompare(String(b.id));
}

function nextOrder(list) {
  return list.reduce((m, x) => Math.max(m, x.order ?? 0), 0) + 1;
}

function msName(id) {
  const ms = tm.ms.find(m => m.id === id);
  return ms ? ms.name : id;
}

/** Selected microservice ids of an item, in microservice list order (the
 *  order the old app's form produced), then any deleted ones. */
function selectedMs(item) {
  const dict = item.microservices || {};
  const known = tm.ms.filter(m => dict[m.id]).map(m => m.id);
  const extra = Object.keys(dict).filter(k => dict[k] && !tm.ms.some(m => m.id === k));
  return known.concat(extra);
}

function toast(msg, type = 'success') { deps.showToast(msg, type); }

function fail(e, msg = 'Could not save — check your connection and try again.') {
  console.warn(msg, e);
  toast(msg, 'error');
}

function users() {
  return getAuthUsers().slice().sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
}

function teamsList() {
  return [...new Set(getAuthUsers().map(u => u.team).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

// ── live data ──────────────────────────────────────────────────────

let subs = [];
let subscribedAs = null;

function stopSync() {
  subs.forEach(u => { try { u(); } catch (e) { /* ignore */ } });
  subs = [];
  subscribedAs = null;
  tm.loaded = { ms: false, envs: false, items: false, assignments: false, teams: false };
}

function watch(path, onData) {
  subs.push(onValue(ref(db, path), onData, e => {
    console.warn('Testing Manager: could not load ' + path, e);
  }));
}

/** Starts (or restarts) listening to the data this person may see, for
 *  today. Cheap to call: does nothing if already listening as them. */
function ensureSync() {
  const s = getAuthSession();
  if (!s) { stopSync(); return; }
  const admin = isAdminSession();
  const date = todayKey();
  const key = `${s.id}|${admin}|${date}`;
  if (key === subscribedAs) return;
  stopSync();
  subscribedAs = key;
  tm.date = date;
  tm.items = [];
  tm.assignments = [];
  tm.teamConfigs = [];

  watch('testing/microservices', snap => {
    tm.ms = vals(snap).sort(byOrder);
    tm.loaded.ms = true;
    changed();
  });
  watch('testing/environments', snap => {
    tm.envs = vals(snap).map(e => ({ ...e, is_second: !!e.is_second })).sort(byOrder);
    tm.loaded.envs = true;
    changed();
  });
  if (admin) {
    watch(`testing/workItems/${date}`, snap => {
      const out = [];
      if (snap.exists()) Object.values(snap.val() || {}).forEach(perUser => out.push(...Object.values(perUser || {})));
      tm.items = out.map(normalizeItem).sort(byCreated);
      tm.loaded.items = true;
      changed();
    });
    watch(`testing/assignments/${date}`, snap => {
      const v = snap.exists() ? snap.val() : null;
      const list = v && v.list ? (Array.isArray(v.list) ? v.list : Object.values(v.list)) : [];
      tm.assignments = list.filter(Boolean).map(a => ({
        ...a, microservices: a.microservices || [], conflicts: a.conflicts || [], is_temp_branch: !!a.is_temp_branch,
      }));
      tm.loaded.assignments = true;
      changed();
    });
    watch('testing/teamConfigs', snap => {
      tm.teamConfigs = vals(snap).map(c => ({ ...c, allowed_users: c.allowed_users ? Object.values(c.allowed_users) : [] }))
        .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
      tm.loaded.teams = true;
      changed();
    });
  } else {
    watch(`testing/workItems/${date}/${s.id}`, snap => {
      tm.items = vals(snap).map(normalizeItem).sort(byCreated);
      tm.loaded.items = true;
      changed();
    });
    tm.loaded.assignments = true;
    tm.loaded.teams = true;
  }
}

function normalizeItem(it) {
  return {
    ...it,
    microservices: it.microservices || {},
    can_temp_branch: it.can_temp_branch === undefined ? true : !!it.can_temp_branch,
    can_temp_with_qa: !!it.can_temp_with_qa,
    priority: Number(it.priority) || 2,
    environment: it.environment ?? null,
    comments: it.comments ?? null,
    assigned_environment: it.assigned_environment ?? null,
  };
}

// Re-render when data changes, but never under someone's typing.
let renderPending = false;
function changed() {
  if (state.app !== 'testing') return;
  const active = document.activeElement;
  const typing = active && document.getElementById('app')?.contains(active)
    && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
  if (typing) {
    if (!renderPending) {
      renderPending = true;
      active.addEventListener('blur', () => { renderPending = false; changed(); }, { once: true });
    }
    return;
  }
  deps.render();
}

// ── page ───────────────────────────────────────────────────────────

export function renderTestingView() {
  ensureSync();
  const s = getAuthSession();
  const admin = isAdminSession();
  const head = `
    <div class="tm-top">
      <div>
        <h1 class="tm-title">${admin ? 'Admin Dashboard' : 'User Dashboard'}</h1>
        <p class="tm-sub">Welcome, ${esc(nameOf(s))}${!admin && s?.team ? ` - ${esc(s.team)}` : ''}</p>
      </div>
    </div>`;
  if (!admin) {
    const noTeam = !s?.team
      ? `<div class="tm-banner">Your account has no team yet. Ask an admin to set it, because Generate List groups people by team.</div>`
      : '';
    return `<main class="tm-wrap">${head}${noTeam}${cardWorkItems(false)}</main>`;
  }
  const tabs = `<nav class="tm-tabs" role="tablist" aria-label="Testing Manager sections">${TABS.map(([id, label]) => `
    <button type="button" role="tab" class="tm-tab${tm.tab === id ? ' active' : ''}" aria-selected="${tm.tab === id}" data-action="tm-tab" data-tab="${id}">${label}</button>`).join('')}
  </nav>`;
  const body = {
    users: cardUsers, microservices: cardMicroservices, environments: cardEnvironments,
    teams: cardTeams, workitems: () => cardWorkItems(true), assignments: cardAssignments,
  }[tm.tab]();
  return `<main class="tm-wrap">${head}${tabs}${body}</main>`;
}

function card({ title, sub = '', actions = '', search = '', list }) {
  return `<section class="tm-card">
    <header class="tm-card-hdr">
      <div class="tm-card-head">
        <h2 class="tm-card-title">${title}</h2>
        ${sub ? `<p class="tm-card-sub">${sub}</p>` : ''}
      </div>
      <div class="tm-card-actions">${actions}</div>
    </header>
    <div class="tm-card-body">
      ${search}
      <div id="tmList">${list()}</div>
    </div>
  </section>`;
}

function searchBox(tab, placeholder) {
  return `<input class="field-input tm-search" type="search" data-tm-search="${tab}" placeholder="${placeholder}" value="${esc(tm.search[tab])}" aria-label="${placeholder}" />`;
}

const PLUS = '<svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M7 2v10M2 7h10" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
const PENCIL = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M11 2.5l2.5 2.5L5.5 13H3v-2.5L11 2.5z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
const TRASH = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function iconBtns(editAction, deleteAction, id, label) {
  return `<span class="tm-row-btns">
    <button type="button" class="tm-icon-btn" data-action="${editAction}" data-id="${esc(id)}" title="Edit ${esc(label)}" aria-label="Edit ${esc(label)}">${PENCIL}</button>
    <button type="button" class="tm-icon-btn danger" data-action="${deleteAction}" data-id="${esc(id)}" title="Delete ${esc(label)}" aria-label="Delete ${esc(label)}">${TRASH}</button>
  </span>`;
}

function loading() {
  return '<p class="tm-empty">Loading…</p>';
}

function matches(q, ...fields) {
  const s = q.trim().toLowerCase();
  return !s || fields.some(f => String(f ?? '').toLowerCase().includes(s));
}

// ── Users ──────────────────────────────────────────────────────────

function cardUsers() {
  return card({
    title: 'User Management',
    sub: 'Same accounts as Room Monitor. Team decides who shares a test environment.',
    actions: `<button type="button" class="btn-primary tm-add" data-action="tm-add-user">${PLUS}Add User</button>`,
    search: searchBox('users', 'Search users...'),
    list: listUsers,
  });
}

function listUsers() {
  const me = getAuthSession();
  const rows = users().filter(u => matches(tm.search.users, nameOf(u), u.username, u.team));
  if (!getAuthUsers().length) return loading();
  if (!rows.length) return '<p class="tm-empty">No users found.</p>';
  return `<div class="tm-table-wrap"><table class="tm-table">
    <thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Team</th><th class="right">Actions</th></tr></thead>
    <tbody>${rows.map(u => `<tr>
      <td class="strong">${esc(nameOf(u))}${me && me.id === u.id ? ' <span class="umgmt-you">you</span>' : ''}</td>
      <td class="muted">${esc(u.username)}</td>
      <td><span class="tm-chip ${u.role === 'admin' ? 'purple' : 'blue'}">${u.role === 'admin' ? 'Admin' : 'User'}</span></td>
      <td>${u.team ? esc(u.team) : '<span class="tm-none">No team</span>'}</td>
      <td class="right">${iconBtns('tm-edit-user', 'tm-delete-user', u.id, nameOf(u))}</td>
    </tr>`).join('')}</tbody>
  </table></div>`;
}

function userDialog(userId) {
  const u = userId ? getAuthUsers().find(x => x.id === userId) : null;
  if (userId && !u) { toast('That user no longer exists.', 'error'); return; }
  const me = getAuthSession();
  const self = u && me && me.id === u.id;
  tm.dialog = { type: 'user', id: userId || null };
  openDialog({
    title: u ? `Edit ${nameOf(u)}` : 'Add User',
    body: `
      <div class="field-group">
        <label class="field-label" for="tmUserRole">Role</label>
        <select class="field-select" id="tmUserRole" ${self ? 'disabled' : ''}>
          <option value="admin" ${u?.role === 'admin' ? 'selected' : ''}>Admin</option>
          <option value="user" ${!u || u.role !== 'admin' ? 'selected' : ''}>User</option>
        </select>
        ${self ? '<p class="tm-help">You can’t change your own role.</p>' : '<p class="tm-help">Admins have full access in both Room Monitor and Testing Manager.</p>'}
      </div>
      <div class="field-group">
        <label class="field-label" for="tmUserDisplay">Display name <span class="field-opt">shown in lists</span></label>
        <input class="field-input" id="tmUserDisplay" maxlength="60" placeholder="e.g. Ledjan Bajrami" value="${esc(u?.displayName || '')}" />
      </div>
      <div class="field-group">
        <label class="field-label" for="tmUserName">Username <span class="field-opt">used to sign in</span></label>
        ${u
          ? `<input class="field-input" id="tmUserName" value="${esc(u.username)}" disabled />`
          : `<input class="field-input" id="tmUserName" maxlength="40" autocomplete="off" placeholder="e.g. ledjanbajrami" />`}
      </div>
      ${u ? '<p class="tm-help">Usernames and passwords can’t be changed here. To reset a password, delete the user and add them again.</p>' : `
      <div class="field-group">
        <label class="field-label" for="tmUserPass">Password</label>
        <div class="pw-wrap">
          <input class="field-input" id="tmUserPass" type="password" autocomplete="new-password" placeholder="Minimum 6 characters" />
          <button class="pw-toggle" type="button" tabindex="-1" data-action="toggle-password" data-target="tmUserPass">Show</button>
        </div>
      </div>`}
      <div class="field-group">
        <label class="field-label" for="tmUserTeam">Team Name</label>
        <input class="field-input" id="tmUserTeam" maxlength="60" list="tmTeamList" placeholder="e.g. AI" value="${esc(u?.team || '')}" />
        <datalist id="tmTeamList">${teamsList().map(t => `<option value="${esc(t)}"></option>`).join('')}</datalist>
      </div>`,
    submit: u ? 'Update' : 'Add',
  });
  document.getElementById('tmUserDisplay')?.focus();
}

async function saveUser() {
  const id = tm.dialog?.id;
  const role = document.getElementById('tmUserRole')?.value || 'user';
  const displayName = document.getElementById('tmUserDisplay')?.value || '';
  const team = document.getElementById('tmUserTeam')?.value || '';
  if (!id) {
    const username = document.getElementById('tmUserName')?.value || '';
    const password = document.getElementById('tmUserPass')?.value || '';
    const res = await busyDialog(() => createUser(username, password, role, { displayName, team }));
    if (!res.ok) { dialogError(res.error); return; }
    closeDialog();
    toast(`User "${res.user.username}" added.`);
  } else {
    const u = getAuthUsers().find(x => x.id === id);
    if (!u) { dialogError('That user no longer exists.'); return; }
    const res = await busyDialog(async () => {
      const r1 = await updateUserProfile(id, { displayName, team });
      if (!r1.ok) return r1;
      if (u.role !== role) return setUserRole(id, role);
      return { ok: true };
    });
    if (!res.ok) { dialogError(res.error); return; }
    closeDialog();
    toast('User updated successfully!');
  }
  deps.refreshUserMgmt();
  changed();
}

function deleteUser(id) {
  const u = getAuthUsers().find(x => x.id === id);
  if (!u) return;
  deps.openConfirm({
    title: 'Delete User',
    message: `Delete "${nameOf(u)}"? They won't be able to sign in to Room Monitor or Testing Manager anymore.`,
    confirmText: 'Delete User',
    danger: true,
    onConfirm: async () => {
      const res = await removeUser(id);
      if (!res.ok) { toast(res.error, 'error'); return; }
      toast('User deleted successfully!');
      deps.refreshUserMgmt();
      changed();
    },
  });
}

// ── Microservices ──────────────────────────────────────────────────

function cardMicroservices() {
  return card({
    title: 'Microservice Management',
    actions: `<button type="button" class="btn-primary tm-add" data-action="tm-add-ms">${PLUS}Add Microservice</button>`,
    search: searchBox('microservices', 'Search microservices...'),
    list: listMicroservices,
  });
}

function listMicroservices() {
  if (!tm.loaded.ms) return loading();
  if (!tm.ms.length) return emptyState('No microservices yet.', 'tm-add-ms', 'Add microservices', 'Tip: you can paste a whole list at once, one per line.');
  const rows = tm.ms.filter(m => matches(tm.search.microservices, m.name));
  if (!rows.length) return '<p class="tm-empty">No microservices found.</p>';
  return `<p class="tm-count">${tm.ms.length} microservices</p><div class="tm-grid">${rows.map(m => `
    <div class="tm-tile"><span class="tm-tile-name">${esc(m.name)}</span>${iconBtns('tm-edit-ms', 'tm-delete-ms', m.id, m.name)}</div>`).join('')}</div>`;
}

function emptyState(text, action, label, tip = '') {
  return `<div class="tm-empty-box"><p>${text}</p>${tip ? `<p class="tm-help">${tip}</p>` : ''}
    <button type="button" class="btn-sm ghost" data-action="${action}">${label}</button></div>`;
}

function msDialog(id) {
  const m = id ? tm.ms.find(x => x.id === id) : null;
  if (id && !m) { toast('That microservice no longer exists.', 'error'); return; }
  tm.dialog = { type: 'ms', id: id || null };
  openDialog({
    title: m ? 'Update Microservice' : 'Add Microservice',
    body: m ? `
      <div class="field-group">
        <label class="field-label" for="tmMsName">Microservice Name</label>
        <input class="field-input" id="tmMsName" maxlength="80" value="${esc(m.name)}" />
      </div>` : `
      <div class="field-group">
        <label class="field-label" for="tmMsNames">Microservice Name</label>
        <textarea class="field-input tm-textarea" id="tmMsNames" rows="4" placeholder="e.g. Front, Backend, API Gateway&#10;One per line to add several at once"></textarea>
        <p class="tm-help">One name per line adds several at once. Names that already exist are skipped.</p>
      </div>`,
    submit: m ? 'Update' : 'Add',
  });
  document.getElementById(m ? 'tmMsName' : 'tmMsNames')?.focus();
}

async function saveMs() {
  const id = tm.dialog?.id;
  const exists = (name, exceptId) => tm.ms.some(x => x.id !== exceptId && x.name.toLowerCase() === name.toLowerCase());
  if (id) {
    const name = clean(document.getElementById('tmMsName')?.value);
    if (!name) { dialogError('Name is required.'); return; }
    if (exists(name, id)) { dialogError(`"${name}" already exists.`); return; }
    if (!tm.ms.some(x => x.id === id)) { dialogError('That microservice no longer exists.'); return; }
    await write({ [`microservices/${id}/name`]: name }, 'Microservice updated successfully!');
  } else {
    const names = [...new Set(String(document.getElementById('tmMsNames')?.value || '').split(/\r?\n/).map(clean).filter(Boolean))];
    if (!names.length) { dialogError('Name is required.'); return; }
    const fresh = names.filter(n => !exists(n));
    if (!fresh.length) { dialogError(names.length === 1 ? `"${names[0]}" already exists.` : 'All of these already exist.'); return; }
    const updates = {};
    let order = nextOrder(tm.ms);
    const now = new Date(serverNow()).toISOString();
    for (const name of fresh) {
      const mid = newId('ms');
      updates[`microservices/${mid}`] = { id: mid, name, order: order++, created_at: now };
    }
    const skipped = names.length - fresh.length;
    await write(updates, fresh.length === 1 ? 'Microservice created successfully!'
      : `${fresh.length} microservices added.${skipped ? ` ${skipped} already existed.` : ''}`);
  }
}

function deleteMs(id) {
  const m = tm.ms.find(x => x.id === id);
  if (!m) return;
  deps.openConfirm({
    title: 'Delete Microservice',
    message: `Delete "${m.name}"?`,
    confirmText: 'Delete',
    danger: true,
    onConfirm: () => write({ [`microservices/${id}`]: null }, 'Microservice deleted successfully!', false),
  });
}

// ── Environments ───────────────────────────────────────────────────

function cardEnvironments() {
  return card({
    title: 'Environment Management',
    actions: `<button type="button" class="btn-primary tm-add" data-action="tm-add-env">${PLUS}Add Environment</button>`,
    search: searchBox('environments', 'Search environments...'),
    list: listEnvironments,
  });
}

function listEnvironments() {
  if (!tm.loaded.envs) return loading();
  if (!tm.envs.length) return emptyState('No environments yet.', 'tm-add-env', 'Add environments', 'Tip: you can paste a whole list at once, one per line. Names ending in -second become Second environments.');
  const rows = tm.envs.filter(e => matches(tm.search.environments, e.name));
  if (!rows.length) return '<p class="tm-empty">No environments found.</p>';
  return `<p class="tm-count">${tm.envs.length} environments, in the order Generate List fills them</p><div class="tm-grid">${rows.map(e => `
    <div class="tm-tile"><span class="tm-tile-name">${esc(e.name)}${e.is_second ? ' <span class="tm-chip purple">Second Env</span>' : ''}</span>${iconBtns('tm-edit-env', 'tm-delete-env', e.id, e.name)}</div>`).join('')}</div>`;
}

function envDialog(id) {
  const e = id ? tm.envs.find(x => x.id === id) : null;
  if (id && !e) { toast('That environment no longer exists.', 'error'); return; }
  tm.dialog = { type: 'env', id: id || null };
  openDialog({
    title: e ? 'Update Environment' : 'Add Environment',
    body: `
      <div class="field-group">
        <label class="field-label" for="tmEnvName">Environment Name</label>
        ${e
          ? `<input class="field-input" id="tmEnvName" maxlength="80" value="${esc(e.name)}" />`
          : `<textarea class="field-input tm-textarea" id="tmEnvName" rows="3" placeholder="e.g. QA, Nightly, UAT&#10;One per line to add several at once"></textarea>`}
      </div>
      <label class="tm-switch">
        <input type="checkbox" id="tmEnvSecond" ${e?.is_second ? 'checked' : ''} />
        <span class="tm-switch-ui" aria-hidden="true"></span>
        <span>Second Environment (Front only)</span>
      </label>
      <p class="tm-help">A Second environment is only for Front. Name it after its main one, like <b>QA-second</b> for QA, so Generate List can split Front and backend between them.${e ? '' : ' When adding several, names ending in -second are marked Second automatically.'}</p>`,
    submit: e ? 'Update' : 'Add',
  });
  document.getElementById('tmEnvName')?.focus();
}

async function saveEnv() {
  const id = tm.dialog?.id;
  const second = !!document.getElementById('tmEnvSecond')?.checked;
  const exists = (name, exceptId) => tm.envs.some(x => x.id !== exceptId && x.name.toLowerCase() === name.toLowerCase());
  if (id) {
    const name = clean(document.getElementById('tmEnvName')?.value);
    if (!name) { dialogError('Name is required.'); return; }
    if (exists(name, id)) { dialogError(`"${name}" already exists.`); return; }
    if (!tm.envs.some(x => x.id === id)) { dialogError('That environment no longer exists.'); return; }
    await write({ [`environments/${id}/name`]: name, [`environments/${id}/is_second`]: second }, 'Environment updated successfully!');
    return;
  }
  const names = [...new Set(String(document.getElementById('tmEnvName')?.value || '').split(/\r?\n/).map(clean).filter(Boolean))];
  if (!names.length) { dialogError('Name is required.'); return; }
  const fresh = names.filter(n => !exists(n));
  if (!fresh.length) { dialogError(names.length === 1 ? `"${names[0]}" already exists.` : 'All of these already exist.'); return; }
  const updates = {};
  let order = nextOrder(tm.envs);
  const now = new Date(serverNow()).toISOString();
  for (const name of fresh) {
    const eid = newId('env');
    const isSecond = fresh.length === 1 ? second : (second || /-second$/i.test(name));
    updates[`environments/${eid}`] = { id: eid, name, is_second: isSecond, order: order++, created_at: now };
  }
  const skipped = names.length - fresh.length;
  await write(updates, fresh.length === 1 ? 'Environment created successfully!'
    : `${fresh.length} environments added.${skipped ? ` ${skipped} already existed.` : ''}`);
}

function deleteEnv(id) {
  const e = tm.envs.find(x => x.id === id);
  if (!e) return;
  deps.openConfirm({
    title: 'Delete Environment',
    message: `Delete "${e.name}"?`,
    confirmText: 'Delete',
    danger: true,
    onConfirm: () => write({ [`environments/${id}`]: null }, 'Environment deleted successfully!', false),
  });
}

// ── Teams (temporary branch configuration) ─────────────────────────

function cardTeams() {
  return card({
    title: 'Team Configuration for Temporary Branches',
    sub: 'Select members of teams who can work together in the same environment',
    actions: `<button type="button" class="btn-primary tm-add" data-action="tm-add-team">${PLUS}Add Configuration</button>`,
    search: searchBox('teams', 'Search teams...'),
    list: listTeams,
  });
}

function listTeams() {
  if (!tm.loaded.teams) return loading();
  if (!tm.teamConfigs.length) return emptyState('No team configurations yet.', 'tm-add-team', 'Add Configuration');
  const all = getAuthUsers();
  const rows = tm.teamConfigs.filter(c => matches(tm.search.teams, c.team_name));
  if (!rows.length) return '<p class="tm-empty">No teams found.</p>';
  return `<div class="tm-teams">${rows.map(c => {
    const members = all.filter(u => c.allowed_users.includes(u.id));
    return `<div class="tm-team">
      <div class="tm-team-main">
        <h3 class="tm-team-name">${esc(c.team_name)}</h3>
        <div class="tm-chips">${members.length ? members.map(u => `<span class="tm-chip blue">${esc(nameOf(u))}</span>`).join('') : '<span class="tm-none">No members</span>'}</div>
      </div>
      ${iconBtns('tm-edit-team', 'tm-delete-team', c.id, c.team_name)}
    </div>`;
  }).join('')}</div>`;
}

function teamDialog(id) {
  const c = id ? tm.teamConfigs.find(x => x.id === id) : null;
  if (id && !c) { toast('That configuration no longer exists.', 'error'); return; }
  tm.dialog = { type: 'team', id: id || null, picked: new Set(c ? c.allowed_users : []) };
  openDialog({
    title: c ? 'Update Configuration' : 'Add Configuration',
    body: `
      <div class="field-group">
        <label class="field-label" for="tmTeamName">Team Name</label>
        <input class="field-input" id="tmTeamName" maxlength="60" list="tmTeamList2" placeholder="e.g. Team A, Development Team" value="${esc(c?.team_name || '')}" />
        <datalist id="tmTeamList2">${teamsList().map(t => `<option value="${esc(t)}"></option>`).join('')}</datalist>
      </div>
      <div class="field-group">
        <div class="field-label">Select members (who can work together)</div>
        <div class="tm-members" id="tmTeamMembers">${teamMembersHTML(c?.team_name || '')}</div>
      </div>`,
    submit: c ? 'Update' : 'Add',
  });
  document.getElementById('tmTeamName')?.focus();
}

// Like the old app: only people whose Team is exactly this team name.
function teamMembersHTML(teamName) {
  const picked = tm.dialog?.picked || new Set();
  const list = users().filter(u => (u.team || '') === teamName);
  if (!teamName || !list.length) return '<p class="tm-empty small">No users from this team</p>';
  return list.map(u => `<label class="tm-check">
    <input type="checkbox" data-tm-member="${esc(u.id)}" ${picked.has(u.id) ? 'checked' : ''} />
    <span>${esc(nameOf(u))} <span class="muted">(${esc(u.username)})</span></span>
  </label>`).join('');
}

async function saveTeam() {
  const id = tm.dialog?.id;
  const team_name = clean(document.getElementById('tmTeamName')?.value);
  if (!team_name) { dialogError('Team name is required.'); return; }
  // Only people still shown for this team name (the old app's behaviour).
  const shown = new Set(users().filter(u => (u.team || '') === team_name).map(u => u.id));
  const allowed_users = [...(tm.dialog.picked || [])].filter(uid => shown.has(uid));
  if (id) {
    if (!tm.teamConfigs.some(x => x.id === id)) { dialogError('That configuration no longer exists.'); return; }
    await write({ [`teamConfigs/${id}/team_name`]: team_name, [`teamConfigs/${id}/allowed_users`]: allowed_users.length ? allowed_users : null },
      'Configuration updated successfully!');
  } else {
    const cid = newId('team');
    await write({ [`teamConfigs/${cid}`]: { id: cid, team_name, allowed_users, created_at: new Date(serverNow()).toISOString() } },
      'Configuration created successfully!');
  }
}

function deleteTeam(id) {
  const c = tm.teamConfigs.find(x => x.id === id);
  if (!c) return;
  deps.openConfirm({
    title: 'Delete Configuration',
    message: `Delete the configuration for "${c.team_name}"?`,
    confirmText: 'Delete',
    danger: true,
    onConfirm: () => write({ [`teamConfigs/${id}`]: null }, 'Configuration deleted successfully!', false),
  });
}

// ── Work items ─────────────────────────────────────────────────────

function cardWorkItems(admin) {
  return card({
    title: admin ? 'All Work Items' : 'My Work Items',
    sub: esc(todayLabel()),
    actions: `<button type="button" class="btn-primary tm-add" data-action="tm-add-item">${PLUS}Add Work Item</button>`,
    search: searchBox('workitems', 'Search work items...'),
    list: () => listWorkItems(admin),
  });
}

function listWorkItems(admin) {
  if (!tm.loaded.items || !tm.loaded.ms) return loading();
  const rows = tm.items.filter(i => matches(tm.search.workitems, i.work_item_name, i.user_name, i.team_name));
  if (!tm.items.length) return '<p class="tm-empty">No work items for today</p>';
  if (!rows.length) return '<p class="tm-empty">No work items found.</p>';
  const yesNo = (v, cls) => v ? `<span class="tm-chip ${cls}">Yes</span>` : '<span class="tm-chip gray">No</span>';
  return `<div class="tm-table-wrap"><table class="tm-table tm-items">
    <thead><tr>
      ${admin ? '<th>User</th><th>Team</th>' : ''}
      <th>Work Item</th><th>Priority</th><th>Target Env</th><th>Assigned Env</th><th>Microservices</th>
      <th>Team Temp</th><th>Cross-Team</th>${admin ? '<th>Notes</th>' : ''}<th class="right">Actions</th>
    </tr></thead>
    <tbody>${rows.map(i => {
      const target = i.environment && i.environment !== 'none' && i.environment.trim()
        ? `<span class="tm-chip purple">${esc(i.environment)}</span>` : '<span class="tm-none">Auto</span>';
      const assigned = i.assigned_environment
        ? `<span class="tm-chip ${i.assigned_environment === WAITING_ENV ? 'red' : 'green'}">${esc(i.assigned_environment)}</span>`
        : '<span class="tm-none">-</span>';
      const note = i.comments && String(i.comments).trim()
        ? `<button type="button" class="tm-chip orange tm-note-btn" data-action="tm-view-note" data-id="${esc(i.id)}" title="${esc(i.comments)}">Has Note</button>`
        : '<span class="tm-none">-</span>';
      return `<tr>
        ${admin ? `<td class="nowrap">${esc(i.user_name)}</td><td class="nowrap">${esc(i.team_name || '')}</td>` : ''}
        <td class="strong tm-wi-name">${esc(i.work_item_name)}</td>
        <td><span class="tm-chip prio-${i.priority}">${PRIORITY[i.priority] || 'Low'}</span></td>
        <td>${target}</td>
        <td>${assigned}</td>
        <td class="tm-ms-cell"><div class="tm-chips">${selectedMs(i).map(id => `<span class="tm-chip blue">${esc(msName(id))}</span>`).join('')}</div></td>
        <td>${yesNo(i.can_temp_branch, 'green')}</td>
        <td>${yesNo(i.can_temp_with_qa, 'amber')}</td>
        ${admin ? `<td>${note}</td>` : ''}
        <td class="right">${iconBtns('tm-edit-item', 'tm-delete-item', i.id, i.work_item_name)}</td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>`;
}

function itemDialog(id) {
  const admin = isAdminSession();
  const it = id ? tm.items.find(x => x.id === id) : null;
  if (id && !it) { toast('That work item no longer exists.', 'error'); return; }
  if (!tm.loaded.ms) { toast('Still loading, try again in a second.', 'info'); return; }
  const me = getAuthSession();
  tm.dialog = { type: 'item', id: id || null, userId: it ? it.user_id : me.id };
  const sel = it ? new Set(selectedMs(it)) : new Set();
  const others = users().filter(u => u.role !== 'admin');
  const env = it?.environment && it.environment !== 'none' ? it.environment : 'none';
  openDialog({
    wide: true,
    title: it ? 'Update Work Item' : 'Add Work Item',
    body: `
      <div class="field-group">
        <label class="field-label" for="tmItemName">Work Item Name</label>
        <input class="field-input" id="tmItemName" maxlength="300" placeholder="e.g. Feature-123, Bug-456" value="${esc(it?.work_item_name || '')}" />
      </div>
      ${admin ? `<div class="field-group">
        <label class="field-label" for="tmItemUser">Assign to User (optional)</label>
        <select class="field-select" id="tmItemUser" ${it ? 'disabled' : ''}>
          ${it ? `<option>${esc(it.user_name)}${it.team_name ? ` (${esc(it.team_name)})` : ''}</option>` : `
          <option value="self">Admin (Self)</option>
          ${others.map(u => `<option value="${esc(u.id)}">${esc(nameOf(u))}${u.team ? ` (${esc(u.team)})` : ''}</option>`).join('')}`}
        </select>
      </div>` : ''}
      <div class="tm-two">
        <div class="field-group">
          <label class="field-label" for="tmItemPriority">Priority (1=Highest, 4=Lowest) *</label>
          <select class="field-select" id="tmItemPriority">
            ${[1, 2, 3, 4].map(p => `<option value="${p}" ${(it?.priority || 2) === p ? 'selected' : ''}>${p} - ${PRIORITY[p]}</option>`).join('')}
          </select>
        </div>
        ${admin ? `<div class="field-group">
          <label class="field-label" for="tmItemEnv">Environment (optional)</label>
          <select class="field-select" id="tmItemEnv">
            <option value="none">None</option>
            ${tm.envs.map(e => `<option value="${esc(e.name)}" ${env === e.name ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}
            ${env !== 'none' && !tm.envs.some(e => e.name === env) ? `<option value="${esc(env)}" selected>${esc(env)} (deleted)</option>` : ''}
          </select>
        </div>` : ''}
      </div>
      <div class="field-group">
        <label class="field-label" for="tmItemComments">Comments (optional)${admin ? '' : ' - Request specific environment here'}</label>
        <textarea class="field-input tm-textarea" id="tmItemComments" rows="3" maxlength="2000" placeholder="${admin ? 'Add comments or notes...' : 'Add comments or request a specific environment if needed...'}">${esc(it?.comments || '')}</textarea>
      </div>
      <label class="tm-switch">
        <input type="checkbox" id="tmItemTemp" ${!it || it.can_temp_branch ? 'checked' : ''} />
        <span class="tm-switch-ui" aria-hidden="true"></span>
        <span>Can create temp branches with team members?</span>
      </label>
      <label class="tm-switch">
        <input type="checkbox" id="tmItemCross" ${it?.can_temp_with_qa ? 'checked' : ''} />
        <span class="tm-switch-ui" aria-hidden="true"></span>
        <span>Can temp branch with other QA members (cross-team)</span>
      </label>
      <div class="field-group tm-ms-group">
        <div class="tm-ms-head">
          <span class="field-label">Microservices</span>
          <span class="tm-ms-count" id="tmMsCount">${sel.size} selected</span>
        </div>
        <input class="field-input tm-ms-filter" id="tmMsFilter" type="search" placeholder="Filter microservices..." data-tm-nosubmit aria-label="Filter microservices" />
        <div class="tm-ms-grid" id="tmMsGrid">${tm.ms.length ? tm.ms.map(m => `
          <label class="tm-switch small" data-ms-name="${esc(m.name.toLowerCase())}">
            <input type="checkbox" data-tm-ms="${esc(m.id)}" ${sel.has(m.id) ? 'checked' : ''} />
            <span class="tm-switch-ui" aria-hidden="true"></span>
            <span>${esc(m.name)}</span>
          </label>`).join('') : '<p class="tm-empty small">No microservices yet. An admin adds them in the Microservices tab.</p>'}
        </div>
      </div>`,
    submit: it ? 'Update' : 'Add',
  });
  document.getElementById('tmItemName')?.focus();
}

async function saveItem() {
  const admin = isAdminSession();
  const me = getAuthSession();
  const id = tm.dialog?.id;
  const work_item_name = clean(document.getElementById('tmItemName')?.value);
  if (!work_item_name) { dialogError('Work item name is required.'); document.getElementById('tmItemName')?.focus(); return; }
  const priority = Number(document.getElementById('tmItemPriority')?.value) || 2;
  const comments = String(document.getElementById('tmItemComments')?.value || '').trim() || null;
  const can_temp_branch = !!document.getElementById('tmItemTemp')?.checked;
  const can_temp_with_qa = !!document.getElementById('tmItemCross')?.checked;
  // Every microservice in list order, true/false — the same shape the old form sent.
  const picked = new Set([...document.querySelectorAll('[data-tm-ms]')].filter(c => c.checked).map(c => c.dataset.tmMs));
  const microservices = {};
  tm.ms.forEach(m => { microservices[m.id] = picked.has(m.id); });
  const environment = admin ? (document.getElementById('tmItemEnv')?.value || 'none') : null;

  if (id) {
    const it = tm.items.find(x => x.id === id);
    if (!it) { dialogError('That work item no longer exists.'); return; }
    // Keep ticks on microservices that were deleted since.
    Object.keys(it.microservices || {}).forEach(k => { if (!(k in microservices) && it.microservices[k]) microservices[k] = true; });
    const base = `workItems/${tm.date}/${it.user_id}/${id}`;
    const patch = {
      [`${base}/work_item_name`]: work_item_name,
      [`${base}/microservices`]: microservices,
      [`${base}/can_temp_branch`]: can_temp_branch,
      [`${base}/can_temp_with_qa`]: can_temp_with_qa,
      [`${base}/priority`]: priority,
      [`${base}/comments`]: comments,
    };
    if (admin) patch[`${base}/environment`] = environment;
    await write(patch, 'Work item updated successfully!');
    return;
  }

  let owner = { id: me.id, name: nameOf(me), team: me.team || '' };
  if (admin) {
    const pick = document.getElementById('tmItemUser')?.value || 'self';
    if (pick !== 'self') {
      const u = getAuthUsers().find(x => x.id === pick);
      if (!u) { dialogError('Assigned user not found'); return; }
      owner = { id: u.id, name: nameOf(u), team: u.team || '' };
    }
  }
  const iid = newId('wi');
  const now = serverNow();
  const item = {
    id: iid,
    user_id: owner.id,
    user_name: owner.name,
    team_name: owner.team,
    work_item_name,
    microservices,
    environment,
    can_temp_branch,
    can_temp_with_qa,
    priority,
    comments,
    assigned_environment: null,
    date: tm.date,
    created_at: new Date(now).toISOString(),
    created_ms: now,
  };
  await write({ [`workItems/${tm.date}/${owner.id}/${iid}`]: item }, 'Work item created successfully!');
}

function deleteItem(id) {
  const it = tm.items.find(x => x.id === id);
  if (!it) return;
  deps.openConfirm({
    title: 'Delete Work Item',
    message: 'Are you sure you want to delete this work item?',
    confirmText: 'Delete',
    danger: true,
    onConfirm: () => write({ [`workItems/${tm.date}/${it.user_id}/${id}`]: null }, 'Work item deleted successfully!', false),
  });
}

function viewNote(id) {
  const it = tm.items.find(x => x.id === id);
  if (!it) return;
  tm.dialog = { type: 'note' };
  openDialog({
    title: 'Note',
    body: `<p class="tm-note-for">${esc(it.user_name)} · ${esc(it.work_item_name)}</p><p class="tm-note-text">${esc(it.comments || '')}</p>`,
    submit: null,
  });
}

// ── Assignments ────────────────────────────────────────────────────

function cardAssignments() {
  const has = tm.assignments.length > 0;
  return card({
    title: 'Testing Session Assignments',
    sub: esc(todayLabel()),
    actions: `
      <button type="button" class="btn-sm ghost" data-action="tm-refresh" ${tm.busy ? 'disabled' : ''}>Refresh &amp; Auto-Update</button>
      ${has ? `<button type="button" class="btn-sm ghost" data-action="tm-share">Copy &amp; Share</button>
      <button type="button" class="btn-sm ghost" data-action="tm-delete-assignments" ${tm.busy ? 'disabled' : ''}>Delete Assignments</button>` : ''}
      <button type="button" class="btn-primary" data-action="tm-generate" ${tm.busy ? 'disabled' : ''}>${tm.busy ? 'Generating...' : 'Generate List'}</button>`,
    list: listAssignments,
  });
}

function grouped() {
  const groups = [];
  const at = new Map();
  for (const a of tm.assignments) {
    if (!at.has(a.assigned_environment)) {
      at.set(a.assigned_environment, groups.length);
      groups.push([a.assigned_environment, []]);
    }
    groups[at.get(a.assigned_environment)][1].push(a);
  }
  return groups;
}

function listAssignments() {
  if (!tm.loaded.assignments) return loading();
  if (!tm.assignments.length) {
    return `<div class="tm-empty-box big"><p class="tm-empty-title">No assignments yet</p><p class="tm-help">Click "Generate List" to create today's assignments</p></div>`;
  }
  return `<div class="tm-envs">${grouped().map(([env, rows]) => {
    const waiting = env === WAITING_ENV;
    return `<section class="tm-env${waiting ? ' waiting' : ''}">
      <header class="tm-env-hdr"><h3>${esc(env)}</h3><span>${rows.length} person(s)</span></header>
      <div class="tm-table-wrap"><table class="tm-table">
        <colgroup><col class="c-user"><col class="c-team"><col class="c-item"><col class="c-ms"><col class="c-status"></colgroup>
        <thead><tr><th>User</th><th>Team</th><th>Work Item</th><th>Microservices</th><th>${waiting ? 'Force Assign' : 'Status'}</th></tr></thead>
        <tbody>${rows.map(a => {
          const idx = tm.assignments.indexOf(a);
          // "Pre-selected by Admin" / "Force assigned by Admin" sit in the
          // old app's conflicts list but aren't conflicts: shown as a note.
          const notes = a.conflicts.filter(c => ADMIN_NOTES.has(c));
          const real = a.conflicts.filter(c => !ADMIN_NOTES.has(c));
          const status = waiting
            ? `<button type="button" class="btn-mini" data-action="tm-force" data-index="${idx}">Force Assign</button>`
            : `${a.is_temp_branch ? '<span class="tm-chip amber">Temp Branch</span>' : ''}${real.length ? `<div class="tm-conflicts">Conflicts: ${esc(real.join(', '))}</div>` : ''}${notes.length ? `<div class="tm-status-note">${esc(notes.join(', '))}</div>` : ''}`;
          return `<tr>
            <td class="nowrap">${esc(a.user_name)}</td>
            <td><span class="tm-chip blue">${esc(a.team_name || '')}</span></td>
            <td class="strong tm-wi-name">${esc(a.work_item_name)}</td>
            <td><div class="tm-chips">${a.microservices.map(m => `<span class="tm-chip purple">${esc(m)}</span>`).join('')}</div></td>
            <td>${status}</td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>
    </section>`;
  }).join('')}</div>`;
}

/** Today's items in the shape assign.js (and the old backend) expects. */
function algorithmInput() {
  const items = tm.items.map(i => {
    const dict = {};
    tm.ms.forEach(m => { if (m.id in i.microservices) dict[m.id] = !!i.microservices[m.id]; });
    Object.keys(i.microservices).forEach(k => { if (!(k in dict)) dict[k] = !!i.microservices[k]; });
    return { ...i, microservices: dict };
  });
  const envs = tm.envs.map(e => ({ id: e.id, name: e.name, is_second: !!e.is_second }));
  const ms = tm.ms.map(m => ({ id: m.id, name: m.name }));
  return { items, envs, ms };
}

async function generate({ quiet = false } = {}) {
  if (tm.busy) return;
  if (!tm.loaded.items || !tm.loaded.envs || !tm.loaded.ms) { toast('Still loading, try again in a second.', 'info'); return; }
  tm.busy = true;
  changed();
  try {
    const { items, envs, ms } = algorithmInput();
    const result = generateAssignments(items, envs, ms);
    if (result.length) {
      const date = tm.date;
      const me = getAuthSession();
      const updates = { [`assignments/${date}`]: { list: result, generated_at: serverNow(), generated_by: me?.id || null } };
      for (const [id, env] of workItemEnvUpdates(result, items)) {
        const it = items.find(x => x.id === id);
        updates[`workItems/${date}/${it.user_id}/${id}/assigned_environment`] = env;
      }
      await update(ref(db, 'testing'), updates);
    }
    if (!quiet || result.length) toast(`Assignments generated successfully! ${result.length} assignment(s)`);
  } catch (e) {
    fail(e, 'Error generating assignments — check your connection and try again.');
  } finally {
    tm.busy = false;
    changed();
  }
}

function refreshAssignments() {
  // Data is live already. Like the old app: if a list exists, rebuild it
  // from the current work items.
  if (tm.assignments.length) {
    toast('Regenerating assignments with updated work items...', 'info');
    generate();
  } else {
    toast('Everything is up to date.', 'info');
  }
}

function deleteAssignments() {
  deps.openConfirm({
    title: 'Delete Assignments',
    message: 'Are you sure you want to delete today\'s assignments?',
    confirmText: 'Delete Assignments',
    danger: true,
    onConfirm: async () => {
      const updates = { [`assignments/${tm.date}`]: null };
      tm.items.forEach(i => {
        if (i.assigned_environment != null) updates[`workItems/${tm.date}/${i.user_id}/${i.id}/assigned_environment`] = null;
      });
      try {
        await update(ref(db, 'testing'), updates);
        toast('Assignments deleted successfully!');
      } catch (e) {
        fail(e, 'Error deleting assignments');
      }
    },
  });
}

function shareText() {
  let text = `Testing Environment Assignments - ${todayLabel()}\n\n`;
  for (const [env, rows] of grouped()) {
    text += `${env} (${rows.length})\n`;
    for (const a of rows) {
      text += `- ${a.user_name} | ${a.work_item_name} | ${a.microservices.join(', ')}`;
      if (a.is_temp_branch) text += ' [Temp Branch]';
      text += '\n';
    }
    text += '\n';
  }
  return text;
}

async function share() {
  const text = shareText();
  try {
    await navigator.clipboard.writeText(text);
    toast('Assignments copied to clipboard!');
  } catch (e) {
    // Fallback for browsers that block the clipboard API.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    ta.remove();
    toast(ok ? 'Assignments copied to clipboard!' : 'Failed to copy to clipboard', ok ? 'success' : 'error');
  }
}

function forceDialog(index) {
  const a = tm.assignments[index];
  if (!a || a.assigned_environment !== WAITING_ENV) { toast('That row is no longer waiting.', 'error'); return; }
  tm.dialog = { type: 'force', user_id: a.user_id, work_item_name: a.work_item_name };
  openDialog({
    title: 'Force Assign to Environment',
    body: `
      <div class="tm-force-who">
        <p class="strong">${esc(a.user_name)}</p>
        <p class="muted">${esc(a.work_item_name)}</p>
        <div class="tm-chips">${a.microservices.map(m => `<span class="tm-chip purple">${esc(m)}</span>`).join('')}</div>
      </div>
      <div class="field-group">
        <label class="field-label" for="tmForceEnv">Select Environment</label>
        <select class="field-select" id="tmForceEnv">
          <option value="">Choose an environment...</option>
          ${tm.envs.map(e => `<option value="${esc(e.name)}">${esc(e.name)}${e.is_second ? ' (FE only)' : ''}</option>`).join('')}
        </select>
      </div>
      <div class="tm-warn"><b>Warning:</b> Force assigning may cause conflicts with other users in the same environment. Are you sure you want to proceed?</div>`,
    submit: 'Yes, Force Assign',
    submitDisabled: true,
  });
}

async function saveForce() {
  const d = tm.dialog;
  const target = document.getElementById('tmForceEnv')?.value || '';
  if (!target) return;
  const res = forceAssign(tm.assignments, { user_id: d.user_id, work_item_name: d.work_item_name, target_environment: target }, tm.envs);
  if (res.error) { dialogError(res.error); return; }
  const updates = { [`assignments/${tm.date}/list/${res.index}`]: res.row };
  tm.items.forEach(i => {
    if (i.user_id === d.user_id && (i.work_item_name === res.baseName || i.work_item_name === d.work_item_name)) {
      updates[`workItems/${tm.date}/${i.user_id}/${i.id}/assigned_environment`] = target;
    }
  });
  try {
    await busyDialog(() => update(ref(db, 'testing'), updates));
  } catch (e) {
    dialogError('Error force assigning — check your connection and try again.');
    return;
  }
  closeDialog();
  toast(`${res.row.user_name} assigned to ${target}!`);
  if (res.conflicts.length) toast(`Conflicts detected: ${res.conflicts.join(', ')}`, 'warning');
}

// ── writes ─────────────────────────────────────────────────────────

/** Multi-path update under /testing. Closes the dialog on success. */
async function write(updates, okMessage, fromDialog = true) {
  try {
    if (fromDialog) await busyDialog(() => update(ref(db, 'testing'), updates));
    else await update(ref(db, 'testing'), updates);
  } catch (e) {
    if (fromDialog) dialogError('Could not save — check your connection and try again.');
    else fail(e);
    return false;
  }
  if (fromDialog) closeDialog();
  if (okMessage) toast(okMessage);
  return true;
}

// ── dialog ─────────────────────────────────────────────────────────

function dialogRoot() {
  let root = document.getElementById('tmModal');
  if (!root) {
    root = document.createElement('div');
    root.id = 'tmModal';
    root.className = 'modal-bg tm-modal-bg';
    // First in <body>: Escape / Back close the first open .modal-bg, and
    // this one sits on top of Room Monitor's own dialogs.
    document.body.insertBefore(root, document.body.firstChild);
  }
  return root;
}

function openDialog({ title, body, submit, wide = false, submitDisabled = false }) {
  const root = dialogRoot();
  root.innerHTML = `<div class="modal tm-modal${wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="tmModalTitle">
    <div class="modal-hdr">
      <span class="modal-title" id="tmModalTitle">${esc(title)}</span>
      <button class="panel-x" type="button" data-action="tm-close" aria-label="Close">×</button>
    </div>
    <div class="modal-body tm-modal-body">${body}<div class="auth-error-banner tm-dialog-error" id="tmDialogError" hidden></div></div>
    <div class="modal-footer">
      ${submit ? `<button class="btn-cancel" type="button" data-action="tm-close">Cancel</button>
      <button class="btn-primary" type="button" data-action="tm-submit" id="tmSubmit" ${submitDisabled ? 'disabled' : ''}>${esc(submit)}</button>`
        : '<button class="btn-primary" type="button" data-action="tm-close">Close</button>'}
    </div>
  </div>`;
  root.classList.add('open');
}

function closeDialog() {
  const root = document.getElementById('tmModal');
  if (root) root.classList.remove('open');
  tm.dialog = null;
}

function dialogError(message) {
  const el = document.getElementById('tmDialogError');
  if (el) { el.textContent = message; el.hidden = false; }
  else toast(message, 'error');
}

async function busyDialog(fn) {
  const btn = document.getElementById('tmSubmit');
  const label = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
  try {
    return await fn();
  } finally {
    if (btn && document.body.contains(btn)) { btn.disabled = false; btn.textContent = label; }
  }
}

function submitDialog() {
  const t = tm.dialog?.type;
  if (t === 'user') return saveUser();
  if (t === 'ms') return saveMs();
  if (t === 'env') return saveEnv();
  if (t === 'team') return saveTeam();
  if (t === 'item') return saveItem();
  if (t === 'force') return saveForce();
  closeDialog();
}

// ── events ─────────────────────────────────────────────────────────

/** Opens the shared Add/Edit user dialog (also used by Room Monitor's Users screen). */
export function openUserDialog(userId) {
  if (!isAdminSession()) return;
  userDialog(userId || null);
}

function setTab(tab) {
  if (!TABS.some(([id]) => id === tab) || tab === tm.tab) return;
  tm.tab = tab;
  try { localStorage.setItem(TAB_KEY, tab); } catch (e) { /* ignore */ }
  deps.render();
}

function onClick(event) {
  const el = event.target?.closest?.('[data-action^="tm-"]');
  if (!el || el.disabled) return;
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) return;
  const a = el.dataset.action;
  const id = el.dataset.id;
  const admin = isAdminSession();
  switch (a) {
    case 'tm-tab': setTab(el.dataset.tab); break;
    case 'tm-close': closeDialog(); break;
    case 'tm-submit': submitDialog(); break;
    case 'tm-add-item': itemDialog(null); break;
    case 'tm-edit-item': itemDialog(id); break;
    case 'tm-delete-item': deleteItem(id); break;
    case 'tm-view-note': viewNote(id); break;
    default:
      if (!admin) return;
      switch (a) {
        case 'tm-add-user': userDialog(null); break;
        case 'tm-edit-user': userDialog(el.dataset.userId || id); break;
        case 'tm-delete-user': deleteUser(id); break;
        case 'tm-add-ms': msDialog(null); break;
        case 'tm-edit-ms': msDialog(id); break;
        case 'tm-delete-ms': deleteMs(id); break;
        case 'tm-add-env': envDialog(null); break;
        case 'tm-edit-env': envDialog(id); break;
        case 'tm-delete-env': deleteEnv(id); break;
        case 'tm-add-team': teamDialog(null); break;
        case 'tm-edit-team': teamDialog(id); break;
        case 'tm-delete-team': deleteTeam(id); break;
        case 'tm-generate': generate(); break;
        case 'tm-refresh': refreshAssignments(); break;
        case 'tm-share': share(); break;
        case 'tm-delete-assignments': deleteAssignments(); break;
        case 'tm-force': forceDialog(Number(el.dataset.index)); break;
        default: break;
      }
  }
}

function onInput(event) {
  const t = event.target;
  if (!t) return;
  const tab = t.dataset?.tmSearch;
  if (tab) {
    tm.search[tab] = t.value;
    const list = document.getElementById('tmList');
    if (list) {
      list.innerHTML = {
        users: listUsers, microservices: listMicroservices, environments: listEnvironments,
        teams: listTeams, workitems: () => listWorkItems(isAdminSession()),
      }[tab]();
    }
    return;
  }
  if (t.id === 'tmTeamName' && tm.dialog?.type === 'team') {
    const box = document.getElementById('tmTeamMembers');
    if (box) box.innerHTML = teamMembersHTML(clean(t.value));
    return;
  }
  if (t.id === 'tmMsFilter') {
    const q = t.value.trim().toLowerCase();
    document.querySelectorAll('#tmMsGrid [data-ms-name]').forEach(l => {
      l.hidden = !!q && !l.dataset.msName.includes(q);
    });
  }
}

function onChange(event) {
  const t = event.target;
  if (!t) return;
  if (t.dataset?.tmMember !== undefined && tm.dialog?.type === 'team') {
    if (t.checked) tm.dialog.picked.add(t.dataset.tmMember);
    else tm.dialog.picked.delete(t.dataset.tmMember);
    return;
  }
  if (t.dataset?.tmMs !== undefined) {
    const n = document.querySelectorAll('[data-tm-ms]:checked').length;
    const c = document.getElementById('tmMsCount');
    if (c) c.textContent = `${n} selected`;
    return;
  }
  if (t.id === 'tmForceEnv') {
    const btn = document.getElementById('tmSubmit');
    if (btn) btn.disabled = !t.value;
  }
}

function onKeydown(event) {
  // Enter in the microservice filter must not submit the work item.
  if (event.key === 'Enter' && event.target?.hasAttribute?.('data-tm-nosubmit')) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}

let initialized = false;
export function initTesting(injected) {
  deps = { ...deps, ...injected };
  if (initialized) return;
  initialized = true;
  document.addEventListener('click', onClick);
  document.addEventListener('input', onInput);
  document.addEventListener('change', onChange);
  document.addEventListener('keydown', onKeydown, true);
  subscribeUsersList(() => changed());
  // Past midnight, move to the new day's list.
  setInterval(() => {
    if (state.app === 'testing' && subscribedAs && tm.date !== todayKey()) deps.render();
  }, 60 * 1000);
}

/** Called on sign out. */
export function stopTesting() {
  stopSync();
  closeDialog();
  tm.items = [];
  tm.assignments = [];
  tm.teamConfigs = [];
  tm.ms = [];
  tm.envs = [];
}
