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
import { shellHeaderHTML } from './hospital_room_monitor_v9.shell.js';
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
  settings: { teamBased: false, teamsWebhook: '' },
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
    watch('testing/settings', snap => {
      const v = (snap.exists() && snap.val()) || {};
      tm.settings = { teamBased: v.teamBased === true, teamsWebhook: typeof v.teamsWebhook === 'string' ? v.teamsWebhook : '' };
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
  const header = shellHeaderHTML({
    title: admin ? 'Admin Dashboard' : 'User Dashboard',
    welcome: `Welcome, ${esc(nameOf(s))}${!admin && s?.team ? ` - ${esc(s.team)}` : ''}`,
  });
  if (!admin) {
    const noTeam = !s?.team
      ? `<div class="tm-banner">Your account has no team yet. Ask an admin to set it, because Generate List groups people by team.</div>`
      : '';
    return `<div class="tm-page user">${header}<main class="tm-container tm-main">${noTeam}${cardWorkItems(false)}</main></div>`;
  }
  const tabs = `<nav class="tm-tabs" role="tablist" aria-label="Testing Manager sections">${TABS.map(([id, label]) => `
    <button type="button" role="tab" class="tm-tab${tm.tab === id ? ' active' : ''}" aria-selected="${tm.tab === id}" data-action="tm-tab" data-tab="${id}">${label}</button>`).join('')}
  </nav>`;
  const body = {
    users: cardUsers, microservices: cardMicroservices, environments: cardEnvironments,
    teams: cardTeams, workitems: () => cardWorkItems(true), assignments: cardAssignments,
  }[tm.tab]();
  return `<div class="tm-page admin">${header}<main class="tm-container tm-main">${tabs}${body}</main></div>`;
}

function card({ title, sub = '', actions = '', search = '', list, tone = 'blue' }) {
  return `<section class="tm-card">
    <header class="tm-card-hdr ${tone}">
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
  return `<input class="tm-input tm-search" type="search" data-tm-search="${tab}" placeholder="${placeholder}" value="${esc(tm.search[tab])}" aria-label="${placeholder}" />`;
}

const ICON = (d, size = 16) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const I = {
  plus: ICON('<path d="M5 12h14"/><path d="M12 5v14"/>'),
  up: ICON('<path d="m18 15-6-6-6 6"/>'),
  down: ICON('<path d="m6 9 6 6 6-6"/>'),
  pencil: ICON('<path d="M21.17 6.81a1 1 0 0 0-3.98-3.98L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z"/><path d="m15 5 4 4"/>'),
  trash: ICON('<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>'),
  refresh: ICON('<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>'),
  send: ICON('<path d="M14.54 21.69a.5.5 0 0 0 .93-.03l6.5-19a.5.5 0 0 0-.64-.64l-19 6.5a.5.5 0 0 0-.03.93l7.93 3.18a2 2 0 0 1 1.11 1.11z"/><path d="m21.85 2.15-10.94 10.93"/>'),
  cog: ICON('<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>'),
  share: ICON('<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" x2="15.42" y1="13.51" y2="17.49"/><line x1="15.41" x2="8.59" y1="6.51" y2="10.49"/>'),
  sparkles: ICON('<path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.13-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.13a.5.5 0 0 1 .96 0L14.06 8.5A2 2 0 0 0 15.5 9.94l6.13 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.13a.5.5 0 0 1-.96 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/>'),
  sparklesBig: ICON('<path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.13-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.13a.5.5 0 0 1 .96 0L14.06 8.5A2 2 0 0 0 15.5 9.94l6.13 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.13a.5.5 0 0 1-.96 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/>', 64),
  alert: ICON('<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>'),
  alertBig: ICON('<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>', 20),
  message: ICON('<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>', 12),
  sun: ICON('<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>'),
  moon: ICON('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'),
  x: ICON('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
};

function iconBtns(editAction, deleteAction, id, label) {
  return `<span class="tm-row-btns">
    <button type="button" class="tm-btn ghost sm" data-action="${editAction}" data-id="${esc(id)}" title="Edit ${esc(label)}" aria-label="Edit ${esc(label)}">${I.pencil}</button>
    <button type="button" class="tm-btn ghost sm danger" data-action="${deleteAction}" data-id="${esc(id)}" title="Delete ${esc(label)}" aria-label="Delete ${esc(label)}">${I.trash}</button>
  </span>`;
}

function addBtn(action, label, tone = 'grad-blue') {
  return `<button type="button" class="tm-btn ${tone}" data-action="${action}">${I.plus}${label}</button>`;
}

function pasteField(id, label, placeholder, value) {
  return `<div class="tm-field">
    <label class="tm-label" for="${id}">${label}</label>
    <input class="tm-input" id="${id}" maxlength="80" placeholder="${placeholder}" value="${esc(value)}" />
    <textarea class="tm-input tm-textarea" id="${id}List" rows="6" placeholder="One per line" hidden></textarea>
    <button type="button" class="tm-link" data-action="tm-paste-list" data-for="${id}">Add several at once (paste a list)</button>
  </div>`;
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
    actions: `<button type="button" class="tm-btn outline" data-action="tm-teams-bulk">Link Teams tags</button><button type="button" class="tm-btn outline" data-action="tm-import-old">Import from old Testing Manager</button>${addBtn('tm-add-user', 'Add User')}`,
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
    <thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Team</th><th>Teams tag</th><th class="right">Actions</th></tr></thead>
    <tbody>${rows.map(u => `<tr>
      <td class="nowrap">${esc(nameOf(u))}${me && me.id === u.id ? ' <span class="tm-you">you</span>' : ''}</td>
      <td>${esc(u.username)}</td>
      <td><span class="tm-chip pill ${u.role === 'admin' ? 'purple' : 'blue'}">${u.role === 'admin' ? 'Admin' : 'User'}</span></td>
      <td>${u.team ? esc(u.team) : '<span class="tm-muted-xs">No team</span>'}</td>
      <td>${u.teamsId ? `<span class="tm-chip pill green" title="Tagged as @${esc(u.teamsName)}">Linked</span>` : '<span class="tm-muted-xs">Not linked</span>'}</td>
      <td class="right">${iconBtns('tm-edit-user', 'tm-delete-user', u.id, nameOf(u))}</td>
    </tr>`).join('')}</tbody>
  </table></div>`;
}

function userDialog(userId) {
  const u = userId ? getAuthUsers().find(x => x.id === userId) : null;
  if (userId && !u) { toast('That user no longer exists.', 'error'); return; }
  const me = getAuthSession();
  const self = u && me && me.id === u.id;
  tm.dialog = { type: 'user', id: userId || null, teams: u?.teamsId ? { id: u.teamsId, name: u.teamsName } : null };
  openDialog({
    size: 'md',
    title: u ? 'Update Userin' : 'Add User New',
    body: `
      <div class="tm-field">
        <label class="tm-label" for="tmUserRole">Role</label>
        <select class="tm-input tm-select" id="tmUserRole" ${self ? 'disabled' : ''}>
          <option value="admin" ${u?.role === 'admin' ? 'selected' : ''}>Admin</option>
          <option value="user" ${!u || u.role !== 'admin' ? 'selected' : ''}>User</option>
        </select>
        ${self ? '<p class="tm-help">You can’t change your own role.</p>' : ''}
      </div>
      <div class="tm-field">
        <label class="tm-label" for="tmUserDisplay">Name</label>
        <input class="tm-input" id="tmUserDisplay" maxlength="60" placeholder="e.g. Ledjan Bajrami" value="${esc(u?.displayName || '')}" />
      </div>
      <div class="tm-field">
        <label class="tm-label" for="tmUserName">Username</label>
        ${u
          ? `<input class="tm-input" id="tmUserName" value="${esc(u.username)}" disabled />`
          : `<input class="tm-input" id="tmUserName" maxlength="40" autocomplete="off" placeholder="Used to sign in" />`}
      </div>
      <div class="tm-field">
        <label class="tm-label" for="tmUserPass">Password</label>
        ${u
          ? '<input class="tm-input" id="tmUserPass" type="password" placeholder="Can’t be changed here" disabled />'
          : '<input class="tm-input" id="tmUserPass" type="password" autocomplete="new-password" placeholder="Minimum 6 characters" />'}
      </div>
      <div class="tm-field">
        <span class="tm-label">Teams tag (optional)</span>
        <div id="tmTeamsLink">${teamsLinkHTML()}</div>
        <p class="tm-help">So this person gets tagged when the list is pasted in Teams. In Teams, type @ and pick them in a message box (don’t send), press Ctrl+A then Ctrl+C. Then click the box here and press Ctrl+V.</p>
      </div>
      <div class="tm-field">
        <label class="tm-label" for="tmUserTeam">Team Name</label>
        <input class="tm-input" id="tmUserTeam" maxlength="60" list="tmTeamList" value="${esc(u?.team || '')}" />
        <datalist id="tmTeamList">${teamsList().map(t => `<option value="${esc(t)}"></option>`).join('')}</datalist>
      </div>`,
    submit: u ? 'Update' : 'Add',
  });
  document.getElementById(self ? 'tmUserDisplay' : 'tmUserRole')?.focus();
}

function teamsLinkHTML() {
  const tl = tm.dialog?.teams;
  if (tl) {
    return `<div class="tm-teams-linked"><span class="tm-tp-at">@${esc(tl.name)}</span><span class="tm-muted-xs">linked</span>
      <button type="button" class="tm-btn ghost sm text-red" data-action="tm-teams-unlink">Remove</button></div>`;
  }
  return '<div class="tm-teams-paste" id="tmTeamsPaste" tabindex="0" role="textbox" aria-label="Paste a Teams mention here">Click here, then press Ctrl+V</div>';
}

/** Reads the person out of a mention copied from a Teams message box. */
export function parseTeamsMention(html) {
  const re = /<mention\b[^>]*\bmri="(8:orgid:[0-9a-f-]{36})"[^>]*>([\s\S]*?)<\/mention>/gi;
  const all = [...String(html || '').matchAll(re)].map(m => ({
    id: m[1].toLowerCase(),
    part: m[2].replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\u2060/g, '').trim(),
  }));
  if (!all.length) return null;
  const id = all[0].id;
  const name = all.filter(m => m.id === id).map(m => m.part).filter(Boolean).join(' ');
  return name ? { id, name, others: new Set(all.map(m => m.id)).size - 1 } : null;
}

/** Every person in a pasted Teams message box: [{ id, name }], in order. */
export function parseAllTeamsMentions(html) {
  const re = /<mention\b[^>]*\bmri="(8:orgid:[0-9a-f-]{36})"[^>]*>([\s\S]*?)<\/mention>/gi;
  const byId = new Map();
  for (const m of String(html || '').matchAll(re)) {
    const id = m[1].toLowerCase();
    const part = m[2].replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\u2060/g, '').trim();
    if (!byId.has(id)) byId.set(id, []);
    if (part) byId.get(id).push(part);
  }
  return [...byId].map(([id, parts]) => ({ id, name: parts.join(' ') })).filter(x => x.name);
}

const normName = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Best app user for a Teams name: full name, then first + last name, then the email. */
function matchUser(teamsName, users) {
  const n = normName(teamsName);
  const toks = n.split(' ');
  const firstLast = toks.length > 1 ? `${toks[0]} ${toks[toks.length - 1]}` : n;
  const keyOf = u => normName(nameOf(u));
  const mailOf = u => normName(String(u.username || '').split('@')[0]);
  return users.find(u => keyOf(u) === n)
    || users.find(u => { const k = keyOf(u).split(' '); return k.length > 1 && `${k[0]} ${k[k.length - 1]}` === firstLast; })
    || users.find(u => mailOf(u) === n || mailOf(u) === firstLast)
    || null;
}

function teamsBulkDialog() {
  tm.dialog = { type: 'teamslink', rows: [] };
  openDialog({
    size: 'lg',
    title: 'Link Teams tags',
    body: `
      <p class="tm-help">In Teams, open any message box and type @ and pick people, as many as you like (don’t send). Press Ctrl+A, then Ctrl+C. Click the box below and press Ctrl+V. You can paste more batches; they add up.</p>
      <div class="tm-teams-paste" id="tmTeamsBulk" tabindex="0" role="textbox" aria-label="Paste Teams mentions here">Click here, then press Ctrl+V</div>
      <div id="tmTeamsBulkList"></div>`,
    submit: 'Save',
    footer: true,
    submitDisabled: true,
  });
}

const NEW = '__new__';

/** name.surname@hellocare.ai from a Teams name (accents removed, first + last name). */
function guessEmail(name) {
  const t = normName(name).split(' ').filter(Boolean);
  const local = t.length > 1 ? `${t[0]}.${t[t.length - 1]}` : (t[0] || 'user');
  return `${local}@hellocare.ai`;
}

function teamsBulkListHTML() {
  const rows = tm.dialog?.rows || [];
  if (!rows.length) return '';
  const users = getAuthUsers().slice().sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  const matched = rows.filter(r => r.userId && r.userId !== NEW).length;
  const toCreate = rows.filter(r => r.userId === NEW).length;
  return `<p class="tm-help">${rows.length} found: ${matched} matched${toCreate ? `, ${toCreate} without an account (they get one when you Save; switch to Skip for anyone who shouldn’t)` : ''}. Check the list, then Save.</p>
    <div class="tm-table-wrap"><table class="tm-table">
      <thead><tr><th>Teams name</th><th>User in the app</th></tr></thead>
      <tbody>${rows.map((r, i) => `<tr>
        <td class="nowrap"><span class="tm-tp-at">@${esc(r.name)}</span></td>
        <td><select class="tm-input tm-select" data-tm-bulk="${i}">
          <option value="">Skip</option>
          ${users.some(u => u.teamsId === r.id) ? '' : `<option value="${NEW}" ${r.userId === NEW ? 'selected' : ''}>+ Create account (${esc(guessEmail(r.name))})</option>`}
          ${users.map(u => `<option value="${esc(u.id)}" ${u.id === r.userId ? 'selected' : ''}>${esc(nameOf(u))}${u.teamsId ? (u.teamsId === r.id ? ' (already linked)' : ' (linked to someone else)') : ''}</option>`).join('')}
        </select></td></tr>`).join('')}</tbody>
    </table></div>`;
}

function onTeamsBulkPaste(html) {
  const found = parseAllTeamsMentions(html);
  if (!found.length) {
    dialogError(/data-mention-type="person"/.test(html || '')
      ? 'That was copied from a sent message, which has no tag info. Copy from the message box before sending.'
      : 'No @mentions found. In Teams, type @ and pick people in a message box, then Ctrl+A, Ctrl+C.');
    return;
  }
  const err = document.getElementById('tmDialogError');
  if (err) err.hidden = true;
  const users = getAuthUsers();
  const rows = tm.dialog.rows;
  for (const f of found) {
    if (rows.some(r => r.id === f.id)) continue;
    const linked = users.find(u => u.teamsId === f.id);
    rows.push({ id: f.id, name: f.name, userId: (linked || matchUser(f.name, users))?.id || NEW });
  }
  document.getElementById('tmTeamsBulkList').innerHTML = teamsBulkListHTML();
  const btn = document.getElementById('tmSubmit');
  if (btn) btn.disabled = !rows.some(r => r.userId);
  toast(`${found.length} people pasted`, 'info');
}

async function saveTeamsBulk() {
  const rows = (tm.dialog?.rows || []).filter(r => r.userId && r.userId !== NEW);
  const fresh = (tm.dialog?.rows || []).filter(r => r.userId === NEW);
  const taken = new Set(getAuthUsers().map(u => u.username.toLowerCase()));
  const clash = fresh.find(r => taken.has(guessEmail(r.name)));
  if (clash) { dialogError(`${guessEmail(clash.name)} already has an account. Pick that user for @${clash.name} instead of Create.`); return; }
  const seen = new Map();
  for (const r of rows) {
    if (seen.has(r.userId)) { dialogError(`Two Teams names point to the same user: @${seen.get(r.userId)} and @${r.name}.`); return; }
    seen.set(r.userId, r.name);
  }
  const logins = [];
  const failed = [];
  const res = await busyDialog(async () => {
    let n = 0;
    for (const r of fresh) {
      const email = guessEmail(r.name);
      const password = randomPassword();
      const out = await createUser(email, password, 'user', { displayName: r.name, teamsId: r.id, teamsName: r.name });
      if (out.ok) { logins.push([r.name, email, password, 'user']); n++; }
      else failed.push(`@${r.name}: ${out.error}`);
      await sleep(350);
    }
    for (const r of rows) {
      const u = getAuthUsers().find(x => x.id === r.userId);
      if (!u || (u.teamsId === r.id && u.teamsName === r.name)) continue;
      const out = await updateUserProfile(r.userId, { teamsId: r.id, teamsName: r.name });
      if (!out.ok) return out;
      n++;
    }
    return { ok: true, n };
  });
  if (logins.length) downloadLogins(logins);
  if (!res.ok) { dialogError(res.error); return; }
  if (failed.length) { dialogError('Not created: ' + failed.join(' · ')); return; }
  closeDialog();
  toast(logins.length
    ? `${logins.length} ${logins.length === 1 ? 'account' : 'accounts'} created (logins file downloaded), ${res.n - logins.length} tags linked`
    : (res.n ? `${res.n} Teams ${res.n === 1 ? 'tag' : 'tags'} linked` : 'Nothing changed'));
  deps.refreshUserMgmt();
  changed();
}

function onPaste(event) {
  const bulk = event.target?.closest?.('#tmTeamsBulk');
  if (bulk && tm.dialog?.type === 'teamslink') {
    event.preventDefault();
    onTeamsBulkPaste(event.clipboardData?.getData('text/html'));
    return;
  }
  const box = event.target?.closest?.('#tmTeamsPaste');
  if (!box || tm.dialog?.type !== 'user') return;
  event.preventDefault();
  const found = parseTeamsMention(event.clipboardData?.getData('text/html'));
  if (!found) {
    const sent = /data-mention-type="person"/.test(event.clipboardData?.getData('text/html') || '');
    dialogError(sent
      ? 'That was copied from a sent message, which has no tag info. Copy the @name from the message box before sending.'
      : 'No @mention found. In Teams, type @ and pick the person in the message box, then Ctrl+A, Ctrl+C.');
    return;
  }
  tm.dialog.teams = { id: found.id, name: found.name };
  const err = document.getElementById('tmDialogError');
  if (err) err.hidden = true;
  document.getElementById('tmTeamsLink').innerHTML = teamsLinkHTML();
  if (found.others) toast(`More than one person was copied; linked ${found.name}.`, 'info');
}

// ── One-time import from the old Testing Manager ──────────────────
// Reads the export file made from the old app, then: adds microservices,
// environments, users (random passwords made here, in the browser) and
// team setups. Anything that already exists (same name / username) is
// skipped, so running it twice is safe. Ends by downloading the logins.

function importDialog() {
  tm.dialog = { type: 'import', data: null, done: false };
  openDialog({
    size: 'lg',
    title: 'Import from old Testing Manager',
    body: `
      <p class="tm-help">Pick the <b>tm-export.json</b> file exported from the old Testing Manager. Nothing is changed until you click Import.</p>
      <input class="tm-input" type="file" id="tmImportFile" accept=".json,application/json" />
      <div id="tmImportInfo" class="tm-import-info"></div>`,
    submit: 'Import',
    footer: true,
    submitDisabled: true,
  });
}

function importPlan(d) {
  const users = getAuthUsers();
  const haveUser = new Set(users.map(u => u.username.toLowerCase()));
  const haveMs = new Set(tm.ms.map(m => m.name.toLowerCase()));
  const haveEnv = new Set(tm.envs.map(e => e.name.toLowerCase()));
  const haveTeam = new Set(tm.teamConfigs.map(c => c.team_name.toLowerCase()));
  return {
    ms: (d.microservices || []).filter(n => !haveMs.has(String(n).toLowerCase())),
    envs: (d.environments || []).filter(e => !haveEnv.has(String(e.name).toLowerCase())),
    users: (d.users || []).filter(u => u.email && !haveUser.has(u.email.toLowerCase())),
    skipUsers: (d.users || []).filter(u => u.email && haveUser.has(u.email.toLowerCase())).length,
    teams: (d.teams || []).filter(t => !haveTeam.has(String(t.team_name).toLowerCase())),
  };
}

async function readImportFile(input) {
  const info = document.getElementById('tmImportInfo');
  const btn = document.getElementById('tmSubmit');
  try {
    const d = JSON.parse(await input.files[0].text());
    if (d.source !== 'old-testing-manager') throw new Error('not an export file');
    const p = importPlan(d);
    tm.dialog.data = d;
    info.innerHTML = `<ul class="tm-tp-list">
      <li>${p.ms.length} microservices to add</li>
      <li>${p.envs.length} environments to add (in this order: ${esc(p.envs.map(e => e.name).join(', ') || '-')})</li>
      <li>${p.users.length} users to create${p.skipUsers ? ` (${p.skipUsers} already exist, skipped)` : ''}</li>
      <li>${p.teams.length} team setups to add</li></ul>
      <p class="tm-help">Each new user gets a random password. When it’s done, a file with all logins downloads to this computer. Keep it private.</p>`;
    btn.disabled = !(p.ms.length || p.envs.length || p.users.length || p.teams.length);
  } catch (e) {
    tm.dialog.data = null;
    btn.disabled = true;
    info.innerHTML = '<p class="tm-dlg-error">That file isn’t a Testing Manager export.</p>';
  }
}

/** Downloads a CSV of new logins (made in this browser) for the admin to hand out. */
function downloadLogins(logins) {
  const q = v => `"${String(v).replace(/"/g, '""')}"`;
  const csv = 'Name,Username,Password,Role\r\n' + logins.map(r => r.map(q).join(',')).join('\r\n') + '\r\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  const stamp = new Date(serverNow()).toISOString().slice(0, 16).replace(/[-:T]/g, '');
  a.download = `room-monitor-logins-${stamp}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function randomPassword() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint32Array(12));
  return [...bytes].map(b => abc[b % abc.length]).join('');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function runImport() {
  const d = tm.dialog?.data;
  if (!d) return;
  if (tm.dialog.done) { closeDialog(); return; }
  const p = importPlan(d);
  const btn = document.getElementById('tmSubmit');
  const info = document.getElementById('tmImportInfo');
  const say = t => { info.innerHTML = `<p class="tm-help">${esc(t)}</p>`; };
  btn.disabled = true;
  try {
    // 1. microservices + environments
    const now = new Date(serverNow()).toISOString();
    const updates = {};
    let mo = nextOrder(tm.ms);
    p.ms.forEach(name => { const id = newId('ms'); updates[`microservices/${id}`] = { id, name: clean(name), order: mo++, created_at: now }; });
    let eo = nextOrder(tm.envs);
    p.envs.forEach(e => { const id = newId('env'); updates[`environments/${id}`] = { id, name: clean(e.name), is_second: !!e.is_second, order: eo++, created_at: now }; });
    if (Object.keys(updates).length) { say('Adding microservices and environments...'); await update(ref(db, 'testing'), updates); }

    // 2. users
    const logins = [];
    const failed = [];
    for (let i = 0; i < p.users.length; i++) {
      const u = p.users[i];
      say(`Creating users... ${i + 1} / ${p.users.length}`);
      const password = randomPassword();
      const res = await createUser(u.email.toLowerCase(), password, u.role === 'admin' ? 'admin' : 'user', { displayName: u.displayName, team: u.team });
      if (res.ok) logins.push([u.displayName, u.email.toLowerCase(), password, u.role === 'admin' ? 'admin' : 'user']);
      else failed.push(`${u.email}: ${res.error}`);
      await sleep(350); // stay well under Firebase's sign-up rate limit
    }

    // 3. team setups, linked to the (new) accounts by email
    const byName = new Map(getAuthUsers().map(x => [x.username.toLowerCase(), x.id]));
    const tUpdates = {};
    p.teams.forEach((t, k) => {
      const id = newId('team');
      const allowed = [...new Set((t.emails || []).map(e => byName.get(String(e).toLowerCase())).filter(Boolean))];
      tUpdates[`teamConfigs/${id}`] = { id, team_name: clean(t.team_name), allowed_users: allowed, created_at: new Date(serverNow() + k).toISOString() };
    });
    if (Object.keys(tUpdates).length) { say('Adding team setups...'); await update(ref(db, 'testing'), tUpdates); }

    // 4. the logins file
    if (logins.length) downloadLogins(logins);
    tm.dialog.done = true;
    info.innerHTML = `<ul class="tm-tp-list">
      <li>${p.ms.length} microservices and ${p.envs.length} environments added</li>
      <li>${logins.length} users created${logins.length ? ' (logins file downloaded)' : ''}</li>
      <li>${p.teams.length} team setups added</li></ul>
      ${failed.length ? `<p class="tm-dlg-error">Not created:<br>${failed.map(esc).join('<br>')}</p>` : ''}`;
    btn.textContent = 'Close';
    btn.disabled = false;
    deps.refreshUserMgmt();
    changed();
  } catch (e) {
    console.warn('Import failed', e);
    dialogError('The import stopped (connection?). Running it again continues where it stopped.');
    btn.disabled = false;
  }
}

async function saveUser() {
  const id = tm.dialog?.id;
  const role = document.getElementById('tmUserRole')?.value || 'user';
  const displayName = document.getElementById('tmUserDisplay')?.value || '';
  const team = document.getElementById('tmUserTeam')?.value || '';
  const tl = tm.dialog?.teams || null;
  const teamsId = tl ? tl.id : '';
  const teamsName = tl ? tl.name : '';
  if (!id) {
    const username = document.getElementById('tmUserName')?.value || '';
    const password = document.getElementById('tmUserPass')?.value || '';
    const res = await busyDialog(() => createUser(username, password, role, { displayName, team, teamsId, teamsName }));
    if (!res.ok) { dialogError(res.error); return; }
    closeDialog();
    toast('Useri created successfully!');
  } else {
    const u = getAuthUsers().find(x => x.id === id);
    if (!u) { dialogError('That user no longer exists.'); return; }
    const res = await busyDialog(async () => {
      const r1 = await updateUserProfile(id, { displayName, team, teamsId, teamsName });
      if (!r1.ok) return r1;
      if (u.role !== role) return setUserRole(id, role);
      return { ok: true };
    });
    if (!res.ok) { dialogError(res.error); return; }
    closeDialog();
    toast('Useri updated successfully!');
  }
  deps.refreshUserMgmt();
  changed();
}

function deleteUser(id) {
  const u = getAuthUsers().find(x => x.id === id);
  if (!u) return;
  deps.openConfirm({
    title: 'Delete User',
    message: `Are you sure you want to delete this user?\n\n${nameOf(u)} won't be able to sign in to Room Monitor or Testing Manager anymore.`,
    confirmText: 'Delete',
    danger: true,
    onConfirm: async () => {
      const res = await removeUser(id);
      if (!res.ok) { toast(res.error, 'error'); return; }
      toast('Useri deleted successfully!');
      deps.refreshUserMgmt();
      changed();
    },
  });
}

// ── Microservices ──────────────────────────────────────────────────

function cardMicroservices() {
  return card({
    title: 'Microservice Management',
    actions: addBtn('tm-add-ms', 'Add Microservice'),
    search: searchBox('microservices', 'Search microservices...'),
    list: listMicroservices,
  });
}

function listMicroservices() {
  if (!tm.loaded.ms) return loading();
  if (!tm.ms.length) return '<p class="tm-empty">No microservices yet. Click "Add Microservice". You can paste a whole list at once.</p>';
  const rows = tm.ms.filter(m => matches(tm.search.microservices, m.name));
  if (!rows.length) return '<p class="tm-empty">No microservices found.</p>';
  return `<div class="tm-grid">${rows.map(m => `
    <div class="tm-tile center"><span class="tm-tile-name">${esc(m.name)}</span>${iconBtns('tm-edit-ms', 'tm-delete-ms', m.id, m.name)}</div>`).join('')}</div>`;
}

function emptyState(text) {
  return `<p class="tm-empty">${text}</p>`;
}

function msDialog(id) {
  const m = id ? tm.ms.find(x => x.id === id) : null;
  if (id && !m) { toast('That microservice no longer exists.', 'error'); return; }
  tm.dialog = { type: 'ms', id: id || null };
  openDialog({
    title: m ? 'Update Mikroservisin' : 'Add Microservice New',
    body: m ? `
      <div class="tm-field">
        <label class="tm-label" for="tmMsName">Microservice Name</label>
        <input class="tm-input" id="tmMsName" maxlength="80" placeholder="e.g. Front, Backend, API Gateway" value="${esc(m.name)}" />
      </div>` : pasteField('tmMsName', 'Microservice Name', 'e.g. Front, Backend, API Gateway', ''),
    submit: m ? 'Update' : 'Add',
  });
  document.getElementById('tmMsName')?.focus();
}

async function saveMs() {
  const id = tm.dialog?.id;
  const exists = (name, exceptId) => tm.ms.some(x => x.id !== exceptId && x.name.toLowerCase() === name.toLowerCase());
  if (id) {
    const name = clean(document.getElementById('tmMsName')?.value);
    if (!name) { dialogError('Name is required.'); return; }
    if (exists(name, id)) { dialogError(`"${name}" already exists.`); return; }
    if (!tm.ms.some(x => x.id === id)) { dialogError('That microservice no longer exists.'); return; }
    await write({ [`microservices/${id}/name`]: name }, 'Mikroservisi updated successfully!');
  } else {
    const names = typedNames('tmMsName');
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
    await write(updates, fresh.length === 1 ? 'Mikroservisi created successfully!'
      : `${fresh.length} microservices added.${skipped ? ` ${skipped} already existed.` : ''}`);
  }
}

function deleteMs(id) {
  const m = tm.ms.find(x => x.id === id);
  if (!m) return;
  deps.openConfirm({
    title: 'Delete Microservice',
    message: `Are you sure you want to delete this mikroservis?\n\n${m.name}`,
    confirmText: 'Delete',
    danger: true,
    onConfirm: () => write({ [`microservices/${id}`]: null }, 'Mikroservisi deleted successfully!', false),
  });
}

/** Names typed in a dialog: the single input, or one per line when the
 *  "paste a list" box is open. */
function typedNames(id) {
  const list = document.getElementById(id + 'List');
  const raw = list && !list.hidden ? list.value : (document.getElementById(id)?.value || '');
  return [...new Set(String(raw).split(/\r?\n/).map(clean).filter(Boolean))];
}

function openPasteList(forId) {
  const input = document.getElementById(forId);
  const list = document.getElementById(forId + 'List');
  if (!input || !list) return;
  list.value = input.value;
  input.hidden = true;
  list.hidden = false;
  document.querySelector(`[data-action="tm-paste-list"][data-for="${forId}"]`)?.remove();
  const help = document.getElementById('tmEnvHelp');
  if (help) help.hidden = false;
  list.focus();
}

// ── Environments ───────────────────────────────────────────────────

/** Swap an environment with its neighbour; renumbers the whole list so
 *  the order is always 1..n. */
async function moveEnv(id, dir) {
  const list = [...tm.envs];
  const i = list.findIndex(e => e.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  const updates = {};
  list.forEach((e, k) => { if ((e.order ?? 0) !== k + 1) updates[`environments/${e.id}/order`] = k + 1; });
  await write(updates, null, false);
}

function cardEnvironments() {
  return card({
    title: 'Environment Management',
    actions: addBtn('tm-add-env', 'Add Environment'),
    search: searchBox('environments', 'Search environments...'),
    list: listEnvironments,
  });
}

function listEnvironments() {
  if (!tm.loaded.envs) return loading();
  if (!tm.envs.length) return '<p class="tm-empty">No environments yet. Click "Add Environment". You can paste a whole list at once.</p>';
  const rows = tm.envs.filter(e => matches(tm.search.environments, e.name));
  if (!rows.length) return '<p class="tm-empty">No environments found.</p>';
  const canMove = !tm.search.environments;
  return `<p class="tm-help">The order here is the order of the generated list (each -second env is listed after its main env). Use the arrows to change it.</p>
  <div class="tm-grid">${rows.map(e => {
    const i = tm.envs.indexOf(e);
    const moves = canMove ? `<span class="tm-row-btns">
      <button type="button" class="tm-btn ghost sm" data-action="tm-env-move" data-id="${esc(e.id)}" data-dir="-1" title="Move ${esc(e.name)} up" aria-label="Move ${esc(e.name)} up" ${i === 0 ? 'disabled' : ''}>${I.up}</button>
      <button type="button" class="tm-btn ghost sm" data-action="tm-env-move" data-id="${esc(e.id)}" data-dir="1" title="Move ${esc(e.name)} down" aria-label="Move ${esc(e.name)} down" ${i === tm.envs.length - 1 ? 'disabled' : ''}>${I.down}</button></span>` : '';
    return `
    <div class="tm-tile"><div class="tm-tile-main"><h3 class="tm-tile-name lg">${esc(e.name)}</h3>${e.is_second ? '<span class="tm-chip pill amber">Second Env</span>' : ''}</div><span class="tm-tile-btns">${moves}${iconBtns('tm-edit-env', 'tm-delete-env', e.id, e.name)}</span></div>`;
  }).join('')}</div>`;
}

function envDialog(id) {
  const e = id ? tm.envs.find(x => x.id === id) : null;
  if (id && !e) { toast('That environment no longer exists.', 'error'); return; }
  tm.dialog = { type: 'env', id: id || null };
  openDialog({
    title: e ? 'Update Mjedisin' : 'Add Environment New',
    body: `
      ${e ? `<div class="tm-field">
        <label class="tm-label" for="tmEnvName">Environment Name</label>
        <input class="tm-input" id="tmEnvName" maxlength="80" placeholder="e.g. QA, Nightly, UAT" value="${esc(e.name)}" />
      </div>` : pasteField('tmEnvName', 'Environment Name', 'e.g. QA, Nightly, UAT', '')}
      <label class="tm-switch">
        <input type="checkbox" id="tmEnvSecond" ${e?.is_second ? 'checked' : ''} />
        <span class="tm-switch-ui" aria-hidden="true"></span>
        <span>Second Environment (Front only)</span>
      </label>
      <p class="tm-help" id="tmEnvHelp" hidden>In a pasted list, names ending in -second are marked Second automatically.</p>`,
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
    const old = tm.envs.find(x => x.id === id).name;
    const updates = { [`environments/${id}/name`]: name, [`environments/${id}/is_second`]: second };
    // Keep today's admin picks pointing at the renamed env.
    if (old !== name) tm.items.filter(i => i.environment === old).forEach(i => { updates[`workItems/${tm.date}/${i.user_id}/${i.id}/environment`] = name; });
    await write(updates, 'Mjedisi updated successfully!');
    return;
  }
  const names = typedNames('tmEnvName');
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
  await write(updates, fresh.length === 1 ? 'Mjedisi created successfully!'
    : `${fresh.length} environments added.${skipped ? ` ${skipped} already existed.` : ''}`);
}

function deleteEnv(id) {
  const e = tm.envs.find(x => x.id === id);
  if (!e) return;
  deps.openConfirm({
    title: 'Delete Environment',
    message: `Are you sure you want to delete this mjedis?\n\n${e.name}`,
    confirmText: 'Delete',
    danger: true,
    onConfirm: () => write({ [`environments/${id}`]: null }, 'Mjedisi deleted successfully!', false),
  });
}

// ── Teams (temporary branch configuration) ─────────────────────────

function cardTeams() {
  return card({
    title: 'Team Configuration for Temporary Branches',
    sub: 'Select members of teams who can work together in the same environment',
    actions: addBtn('tm-add-team', 'Add Configuration'),
    search: searchBox('teams', 'Search teams...'),
    list: listTeams,
  });
}

function listTeams() {
  if (!tm.loaded.teams) return loading();
  if (!tm.teamConfigs.length) return '<p class="tm-empty">No team configurations yet.</p>';
  const all = getAuthUsers();
  const rows = tm.teamConfigs.filter(c => matches(tm.search.teams, c.team_name));
  if (!rows.length) return '<p class="tm-empty">No teams found.</p>';
  return `<div class="tm-teams">${rows.map(c => {
    const members = all.filter(u => c.allowed_users.includes(u.id));
    return `<div class="tm-tile team">
      <div class="tm-tile-main">
        <h3 class="tm-team-name">${esc(c.team_name)}</h3>
        <div class="tm-chips gap2">${members.map(u => `<span class="tm-chip pill blue md">${esc(nameOf(u))}</span>`).join('')}</div>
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
    size: 'lg2',
    title: c ? 'Update Configurationn' : 'Add Configuration New',
    body: `
      <div class="tm-field">
        <label class="tm-label" for="tmTeamName">Team Name</label>
        <input class="tm-input" id="tmTeamName" maxlength="60" list="tmTeamList2" placeholder="e.g. Team A, Development Team" value="${esc(c?.team_name || '')}" />
        <datalist id="tmTeamList2">${teamsList().map(t => `<option value="${esc(t)}"></option>`).join('')}</datalist>
      </div>
      <div class="tm-field">
        <div class="tm-label">Select Anëtarët (who can work together)</div>
        <div class="tm-box" id="tmTeamMembers">${teamMembersHTML(c?.team_name || '')}</div>
      </div>`,
    submit: c ? 'Update' : 'Add',
  });
  document.getElementById('tmTeamName')?.focus();
}

// Like the old app: only people whose Team is exactly this team name.
function teamMembersHTML(teamName) {
  const picked = tm.dialog?.picked || new Set();
  const list = users().filter(u => (u.team || '') === teamName);
  if (!teamName || !list.length) return '<p class="tm-muted-sm">No users from this team</p>';
  return list.map(u => `<label class="tm-check">
    <input type="checkbox" data-tm-member="${esc(u.id)}" ${picked.has(u.id) ? 'checked' : ''} />
    <span>${esc(nameOf(u))} (${esc(u.username)})</span>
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
    message: 'Are you sure you want to delete this configuration?',
    confirmText: 'Delete',
    danger: true,
    onConfirm: () => write({ [`teamConfigs/${id}`]: null }, 'Configuration deleted successfully!', false),
  });
}

// ── Work items ─────────────────────────────────────────────────────

function cardWorkItems(admin) {
  return card({
    tone: admin ? 'blue' : 'green',
    title: admin ? 'All Work Items' : 'My Work Items',
    sub: esc(todayLabel()),
    actions: addBtn('tm-add-item', 'Add Work Item', 'grad-indigo'),
    search: searchBox('workitems', 'Search work items...'),
    list: () => listWorkItems(admin),
  });
}

function listWorkItems(admin) {
  if (!tm.loaded.items || !tm.loaded.ms) return loading();
  const rows = tm.items.filter(i => matches(tm.search.workitems, i.work_item_name, i.user_name, i.team_name));
  if (!tm.items.length) return '<p class="tm-empty big">No work items for today</p>';
  if (!rows.length) return '<p class="tm-empty">No work items found.</p>';
  const yesNo = (v, cls) => v ? `<span class="tm-chip pill ${cls}">Yes</span>` : '<span class="tm-chip pill gray">No</span>';
  const prioCls = { 1: 'red', 2: 'orange', 3: 'yellow', 4: 'green' };
  return `<div class="tm-table-wrap"><table class="tm-table tm-items">
    <thead><tr>
      ${admin ? '<th>User</th><th>Team</th>' : ''}
      <th>Work Item</th><th>Priority</th><th>Target Env</th><th>Assigned Env</th><th>Microservices</th>
      <th>Team Temp</th><th>Cross-Team</th>${admin ? '<th>Notes</th>' : ''}<th class="right">Actions</th>
    </tr></thead>
    <tbody>${rows.map(i => {
      const target = i.environment && i.environment !== 'none' && i.environment.trim()
        ? `<span class="tm-chip purple strong">${esc(i.environment)}</span>` : '<span class="tm-muted-xs">Auto</span>';
      const split = String(i.assigned_environment || '').match(/^(.+) \(FE\) \+ (.+) \(BE\)$/);
      const assigned = !i.assigned_environment ? '<span class="tm-muted-xs">-</span>'
        : split ? `<div class="tm-chips col"><span class="tm-chip strong green">${esc(split[1])} · FE</span><span class="tm-chip strong green">${esc(split[2])} · BE</span></div>`
        : `<span class="tm-chip strong ${i.assigned_environment === WAITING_ENV ? 'red' : 'green'}">${esc(i.assigned_environment === WAITING_ENV ? 'Waiting' : i.assigned_environment)}</span>`;
      const note = i.comments && String(i.comments).trim()
        ? `<button type="button" class="tm-chip orange tm-note-btn" data-action="tm-view-note" data-id="${esc(i.id)}" title="${esc(i.comments)}">${I.message}Has Note</button>`
        : '<span class="tm-muted-xs">-</span>';
      return `<tr>
        ${admin ? `<td class="nowrap">${esc(i.user_name)}</td><td class="nowrap">${esc(i.team_name || '')}</td>` : ''}
        <td class="tm-wi-name">${esc(i.work_item_name)}</td>
        <td><span class="tm-chip pill strong ${prioCls[i.priority] || 'green'}">${PRIORITY[i.priority] || 'Low'}</span></td>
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
    size: 'xl',
    title: it ? 'Update Work Item' : 'Add Work Item New',
    body: `
      <div class="tm-field">
        <label class="tm-label" for="tmItemName">Work Item Name</label>
        <input class="tm-input" id="tmItemName" maxlength="300" placeholder="e.g. Feature-123, Bug-456" value="${esc(it?.work_item_name || '')}" />
      </div>
      ${admin ? `<div class="tm-field">
        <label class="tm-label" for="tmUserSearch">Assign to User (optional)</label>
        ${userPicker(it ? userChoices(it) : [{ value: 'self', label: 'Admin (Self)', team: '', q: 'admin self', sel: true },
          ...others.slice().sort((a, b) => nameOf(a).localeCompare(nameOf(b)))
            .map(u => ({ value: u.id, label: nameOf(u), team: u.team || '', q: `${nameOf(u)} ${u.team || ''} ${u.username || ''}` }))])}
      </div>` : ''}
      <div class="tm-field">
        <label class="tm-label" for="tmItemPriority">Priority (1=Highest, 4=Lowest) *</label>
        <select class="tm-input tm-select" id="tmItemPriority">
          ${[1, 2, 3, 4].map(p => `<option value="${p}" ${(it?.priority || 2) === p ? 'selected' : ''}>${p} - ${PRIORITY[p]}</option>`).join('')}
        </select>
      </div>
      ${admin ? `<div class="tm-field">
        <label class="tm-label" for="tmItemEnv">Put in environment (optional)</label>
        <select class="tm-input tm-select" id="tmItemEnv">
          <option value="none">Auto (the tool picks)</option>
          ${envListOrder().map(n => `<option value="${esc(n)}" ${env === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}
          ${env !== 'none' && !tm.envs.some(e => e.name === env) ? `<option value="${esc(env)}" selected>${esc(env)} (deleted)</option>` : ''}
        </select>
        ${it ? `<p class="tm-hint">${it.assigned_environment ? `Now in: <b>${esc(it.assigned_environment)}</b>` : 'Not in the list yet'}</p>` : ''}
      </div>` : ''}
      <div class="tm-field">
        <label class="tm-label" for="tmItemComments">Comments (optional)${admin ? '' : ' - Request specific environment here'}</label>
        <textarea class="tm-input tm-textarea" id="tmItemComments" rows="3" maxlength="2000" placeholder="${admin ? 'Add comments or notes...' : 'Add comments or request a specific environment if needed...'}">${esc(it?.comments || '')}</textarea>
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
      <div class="tm-field">
        <div class="tm-ms-head">
          <span class="tm-label">Microservices</span>
          <input class="tm-input tm-ms-filter" id="tmMsFilter" type="search" placeholder="Filter..." data-tm-nosubmit aria-label="Filter microservices" />
        </div>
        <div class="tm-box tm-ms-grid" id="tmMsGrid">${tm.ms.length ? tm.ms.map(m => `
          <label class="tm-switch small" data-ms-name="${esc(m.name.toLowerCase())}">
            <input type="checkbox" data-tm-ms="${esc(m.id)}" ${sel.has(m.id) ? 'checked' : ''} />
            <span class="tm-switch-ui" aria-hidden="true"></span>
            <span>${esc(m.name)}</span>
          </label>`).join('') : '<p class="tm-muted-sm">No microservices yet. An admin adds them in the Microservices tab.</p>'}
        </div>
        <p class="tm-ms-count" id="tmMsCount">${sel.size} selected</p>
      </div>`,
    submit: it ? 'Update' : 'Add',
    submitClass: 'solid-blue',
  });
  document.getElementById('tmItemName')?.focus();
}

/** Users for the edit dialog; the person who added the item is selected. */
function userChoices(it) {
  const list = getAuthUsers().slice().sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  const known = list.some(u => u.id === it.user_id);
  return (known ? [] : [{ value: it.user_id, label: it.user_name, team: it.team_name || '', q: `${it.user_name} ${it.team_name || ''}`, sel: true }])
    .concat(list.map(u => ({ value: u.id, label: nameOf(u), team: u.team || '', q: `${nameOf(u)} ${u.team || ''} ${u.username || ''}`, sel: u.id === it.user_id })));
}

/** Type-to-search user picker. The chosen id lives in #tmItemUser. */
function userPicker(choices) {
  const cur = choices.find(c => c.sel) || choices[0];
  const show = c => c ? `${c.label}${c.team ? ` (${c.team})` : ''}` : '';
  return `<div class="tm-combo" id="tmUserCombo">
          <input type="hidden" id="tmItemUser" value="${esc(cur?.value || '')}" />
          <input class="tm-input tm-select" id="tmUserSearch" type="text" autocomplete="off" spellcheck="false" data-tm-nosubmit
            placeholder="Type a name to search..." value="${esc(show(cur))}" data-label="${esc(show(cur))}"
            role="combobox" aria-expanded="false" aria-controls="tmUserList" />
          <div class="tm-combo-list" id="tmUserList" role="listbox" hidden>${choices.map(c => `
            <button type="button" class="tm-combo-opt${c === cur ? ' sel' : ''}" role="option" data-tm-user="${esc(c.value)}"
              data-label="${esc(show(c))}" data-q="${esc(c.q.toLowerCase())}">${esc(c.label)}${c.team ? ` <span>${esc(c.team)}</span>` : ''}</button>`).join('')}
            <p class="tm-combo-empty" hidden>No user found</p>
          </div>
        </div>`;
}

function comboOpen(open) {
  const list = document.getElementById('tmUserList');
  const input = document.getElementById('tmUserSearch');
  if (!list || !input) return;
  list.hidden = !open;
  input.setAttribute('aria-expanded', String(open));
  if (!open) input.value = input.dataset.label || '';
}

function comboFilter(q) {
  const list = document.getElementById('tmUserList');
  if (!list) return;
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let first = null;
  list.querySelectorAll('[data-tm-user]').forEach(b => {
    const hit = words.every(w => b.dataset.q.includes(w));
    b.hidden = !hit;
    b.classList.remove('active');
    if (hit && !first) first = b;
  });
  if (first) first.classList.add('active');
  list.querySelector('.tm-combo-empty').hidden = !!first;
  comboOpen(true);
}

function comboPick(btn) {
  const input = document.getElementById('tmUserSearch');
  const hidden = document.getElementById('tmItemUser');
  if (!btn || !input || !hidden) return;
  hidden.value = btn.dataset.tmUser;
  input.dataset.label = btn.dataset.label;
  document.querySelectorAll('#tmUserList .tm-combo-opt').forEach(b => b.classList.toggle('sel', b === btn));
  comboOpen(false);
}

function comboKey(event) {
  const list = document.getElementById('tmUserList');
  const vis = [...list.querySelectorAll('[data-tm-user]')].filter(b => !b.hidden);
  const i = vis.findIndex(b => b.classList.contains('active'));
  const go = n => {
    if (list.hidden) { comboFilter(''); return; }
    vis.forEach(b => b.classList.remove('active'));
    const b = vis[Math.max(0, Math.min(vis.length - 1, n))];
    if (b) { b.classList.add('active'); b.scrollIntoView({ block: 'nearest' }); }
  };
  if (event.key === 'ArrowDown') { event.preventDefault(); go(i + 1); return true; }
  if (event.key === 'ArrowUp') { event.preventDefault(); go(i - 1); return true; }
  if (event.key === 'Enter') { event.preventDefault(); if (!list.hidden) comboPick(vis[i] || vis[0]); return true; }
  if (event.key === 'Escape' && !list.hidden) { event.preventDefault(); comboOpen(false); return true; }
  if (event.key === 'Tab') comboOpen(false);
  return false;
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
    const pick = admin ? document.getElementById('tmItemUser')?.value : null;
    if (pick && pick !== it.user_id) {
      // Moved to another person: the item lives under their id now.
      const u = getAuthUsers().find(x => x.id === pick);
      if (!u) { dialogError('Assigned user not found'); return; }
      const moved = { ...it, work_item_name, microservices, can_temp_branch, can_temp_with_qa, priority, comments,
        environment, user_id: u.id, user_name: nameOf(u), team_name: u.team || '', date: tm.date };
      if (await write({ [base]: null, [`workItems/${tm.date}/${u.id}/${id}`]: moved }, 'Work item updated successfully!')) autoRegen();
      return;
    }
    if (await write(patch, 'Work item updated successfully!')) autoRegen();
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
    body: `<p class="tm-muted-sm">${esc(it.user_name)} · ${esc(it.work_item_name)}</p><p class="tm-note-text">${esc(it.comments || '')}</p>`,
    submit: null,
  });
}

// ── Assignments ────────────────────────────────────────────────────

function cardAssignments() {
  const has = tm.assignments.length > 0;
  return card({
    tone: 'purple',
    title: 'Testing Session Assignments',
    sub: esc(todayLabel()),
    actions: `
      <button type="button" class="tm-btn outline icon" data-action="tm-teams-settings" title="Settings" aria-label="Settings">${I.cog}</button>
      <button type="button" class="tm-btn outline" data-action="tm-refresh" ${tm.busy ? 'disabled' : ''}>${I.refresh}Refresh &amp; Auto-Update</button>
      ${has ? `<button type="button" class="tm-btn outline text-blue" data-action="tm-share">${I.share}Copy &amp; Share</button>
      <button type="button" class="tm-btn outline text-blue" data-action="tm-post-teams">${I.send}Post to Teams</button>
      <button type="button" class="tm-btn outline text-red" data-action="tm-delete-assignments" ${tm.busy ? 'disabled' : ''}>${I.trash}Delete Assignments</button>` : ''}
      <button type="button" class="tm-btn grad-purple" data-action="tm-generate" ${tm.busy ? 'disabled' : ''}>${I.sparkles}${tm.busy ? 'Generating...' : 'Generate List'}</button>`,
    list: listAssignments,
  });
}

/** Environment names in list order: each regular env (in the order set on
 *  the Environments tab) followed by its -second env, then any -second env
 *  without a parent. */
function envListOrder() {
  const regular = tm.envs.filter(e => !e.is_second);
  const second = tm.envs.filter(e => e.is_second);
  const baseOf = n => n.replace(/[-\s]second$/i, '').toLowerCase();
  const out = [];
  const used = new Set();
  for (const r of regular) {
    out.push(r.name);
    for (const sec of second) {
      if (!used.has(sec.id) && baseOf(sec.name) === r.name.toLowerCase()) { out.push(sec.name); used.add(sec.id); }
    }
  }
  second.filter(sec => !used.has(sec.id)).forEach(sec => out.push(sec.name));
  return out;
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
  // Same order as the Environments tab; Waiting last; unknown names before it.
  const order = envListOrder();
  const rank = env => (env === WAITING_ENV ? 1e6 : order.includes(env) ? order.indexOf(env) : 1e5);
  return groups.map((g, i) => [g, i]).sort((x, y) => rank(x[0][0]) - rank(y[0][0]) || x[1] - y[1]).map(x => x[0]);
}

function listAssignments() {
  if (!tm.loaded.assignments) return loading();
  if (!tm.assignments.length) {
    return `<div class="tm-empty-big">${I.sparklesBig}<p class="tm-empty-title">No assignments yet</p><p class="tm-empty-sub">Click "Generate List" to create today's assignments</p></div>`;
  }
  const admin = isAdminSession();
  return `<div class="${admin ? 'tm-envs tm-envs-admin' : 'tm-envs'}">${grouped().map(([env, rows]) => {
    const waiting = env === WAITING_ENV;
    return `<section class="tm-env${waiting ? ' waiting' : ''}">
      <header class="tm-env-hdr"><h3>${esc(env)}</h3><p>${rows.length} person(s)</p></header>
      <div class="tm-table-wrap"><table class="tm-table tm-env-table">
        <colgroup><col class="c-user"><col class="c-team"><col class="c-item"><col class="c-ms"><col class="c-status">${admin ? '<col class="c-edit">' : ''}</colgroup>
        <thead><tr><th>User</th><th>Team</th><th>Work Item</th><th>Microservices</th><th>${waiting ? 'Force Assign' : 'Status'}</th>${admin ? '<th class="right">Edit</th>' : ''}</tr></thead>
        <tbody>${rows.map(a => {
          const idx = tm.assignments.indexOf(a);
          const status = waiting
            ? `<button type="button" class="tm-btn outline sm orange" data-action="tm-force" data-index="${idx}">${I.alert}Force Assign</button>`
            : statusCell(a);
          return `<tr>
            <td>${esc(a.user_name)}</td>
            <td><span class="tm-chip blue">${esc(a.team_name || '')}</span></td>
            <td class="strong">${esc(a.work_item_name)}</td>
            <td><div class="tm-chips">${a.microservices.map(m => `<span class="tm-chip purple">${esc(m)}</span>`).join('')}</div></td>
            <td><div class="tm-status">${status}</div></td>
            ${admin ? `<td class="right">${editFromAssignment(a)}</td>` : ''}
          </tr>`;
        }).join('')}</tbody>
      </table></div>
    </section>`;
  }).join('')}</div>`;
}

/** Status cell: admin picks as a blue chip, real clashes in red. */
function statusCell(a) {
  const notes = a.conflicts.filter(c => ADMIN_NOTES.has(c));
  const real = a.conflicts.filter(c => !ADMIN_NOTES.has(c));
  return `${notes.map(n => `<span class="tm-chip pill blue">${n === 'Force assigned by Admin' ? 'Force assigned' : 'Set by admin'}</span>`).join('')}`
    + `${a.is_temp_branch ? '<span class="tm-chip pill amber">Temp Branch</span>' : ''}`
    + `${real.length ? `<div class="tm-conflicts">Conflicts: ${esc(real.join(', '))}</div>` : ''}`;
}

/** Pencil for an assignment row: opens the work item it came from.
 *  Split rows ("X (FE)" / "X (BE)") point to the same work item. */
function editFromAssignment(a) {
  const base = String(a.work_item_name || '').replace(/ \((FE|BE)\)$/, '');
  const it = tm.items.find(i => i.user_id === a.user_id && i.work_item_name === base);
  if (!it) return '';
  return `<button type="button" class="tm-btn ghost sm" data-action="tm-edit-item" data-id="${esc(it.id)}" title="Edit ${esc(base)}" aria-label="Edit ${esc(base)}">${I.pencil}</button>`;
}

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

/** A random number source that always starts the same for a given day. */
function dayRng(date) {
  let h = 2166136261;
  for (const c of String(date)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  let t = h >>> 0;
  return () => {
    t = (t + 0x6D2B79F5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

async function generate({ quiet = false, silent = false } = {}) {
  if (tm.busy) return;
  if (!tm.loaded.items || !tm.loaded.envs || !tm.loaded.ms) { toast('Still loading, try again in a second.', 'info'); return; }
  tm.busy = true;
  changed();
  try {
    const { items, envs, ms } = algorithmInput();
    // Random mode uses a shuffle fixed for the day: the same work items always
    // give the same list, so Refresh only changes it when the items changed.
    const result = generateAssignments(items, envs, ms, { random: !tm.settings.teamBased, rng: dayRng(tm.date) });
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
    if (silent) toast('List updated');
    else if (!quiet || result.length) toast(`Assignments generated successfully! ${result.length} assignment(s)`);
  } catch (e) {
    fail(e, 'Error generating assignments — check your connection and try again.');
  } finally {
    tm.busy = false;
    changed();
  }
}

/** After an admin edit: if today's list exists, rebuild it so the change
 *  shows right away. Everyone else keeps their env (sticky). */
function autoRegen() {
  if (!isAdminSession() || !tm.assignments.length) return;
  // Wait a moment so the saved work item arrives before rebuilding.
  setTimeout(() => generate({ quiet: true, silent: true }), 400);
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

function shareDateLabel() {
  // e.g. "Dec. 2", like the list posted on Teams.
  const d = new Date(serverNow());
  const mon = d.toLocaleDateString('en-US', { timeZone: TZ, month: 'short' });
  const day = d.toLocaleDateString('en-US', { timeZone: TZ, day: 'numeric' });
  return `${mon}${mon.length <= 3 && mon !== 'May' ? '.' : ''} ${day}`;
}

/** One line per person: "Name ms, ms". -second envs are Front only, so just the name. */
function shareGroups() {
  const second = new Set(tm.envs.filter(e => e.is_second).map(e => e.name));
  const byId = new Map(getAuthUsers().map(u => [u.id, u]));
  return grouped().map(([env, rows]) => ({
    env: env === WAITING_ENV ? 'Waiting' : env,
    lines: rows.map(a => {
      const ms = second.has(env) ? [] : a.microservices;
      const u = byId.get(a.user_id);
      return { name: a.user_name, tag: u?.teamsId ? { id: u.teamsId, name: u.teamsName } : null, rest: ms.length ? ' ' + ms.join(', ') : '' };
    }),
  }));
}

/** A tag in the same shape Teams puts on the clipboard from its message box,
 *  so pasting it in Teams makes a real @mention. */
function teamsMentionHTML(tag) {
  const inner = tag.name.split(' ').filter(Boolean)
    .map(part => `<mention mri="${esc(tag.id)}" type="person" aria-label="${esc(part)}">${esc(part)}</mention>`).join('&nbsp;');
  return `<span data-teams="true">\u2060<readonly class="skipProofing" itemtype="http://schema.skype.com/Mention" spellcheck="false">${inner}</readonly></span>`;
}

function shareText() {
  let text = `${shareDateLabel()}\n\n`;
  for (const g of shareGroups()) {
    text += `${g.env}\n`;
    g.lines.forEach(l => { text += `• ${l.name}${l.rest}\n`; });
    text += '\n';
  }
  return text.trimEnd() + '\n';
}

function shareHTML() {
  let html = `<p><b>${esc(shareDateLabel())}</b></p>`;
  for (const g of shareGroups()) {
    html += `<p>${esc(g.env)}</p><ul>${g.lines.map(l => `<li>${l.tag ? teamsMentionHTML(l.tag) : esc(l.name)}${esc(l.rest)}</li>`).join('')}</ul>`;
  }
  return html;
}

// ── Post to Teams (Workflows webhook, with @mentions) ─────────────

function teamsSettingsDialog() {
  tm.dialog = { type: 'teams' };
  openDialog({
    size: 'md',
    title: 'Settings',
    body: `
      <label class="tm-switch">
        <input type="checkbox" id="tmTeamBased" ${tm.settings.teamBased ? 'checked' : ''} />
        <span class="tm-switch-ui" aria-hidden="true"></span>
        <span>Assign environments by team</span>
      </label>
      <p class="tm-help">Either way, people share an env whenever none of their microservices clash: each person goes into a random env that already has people and no clash, and only takes a random empty env when every used env clashes. Any env can get used. Off (default): people are placed in a random order and teams don’t matter. On: people of the same team are put together first, like the old app. No one shares a microservice without a temp branch.</p>
      <hr class="tm-hr" />
      <div class="tm-field">
        <label class="tm-label" for="tmTeamsHook">Workflow webhook URL</label>
        <input class="tm-input" id="tmTeamsHook" type="url" autocomplete="off" placeholder="https://..." value="${esc(tm.settings.teamsWebhook)}" />
      </div>
      <p class="tm-help">In Teams, open the channel → ⋯ → Workflows → “Post to a channel when a webhook request is received”, finish it, then paste the URL it gives you here. Only admins can see it.</p>
      <p class="tm-help">People are tagged when their Teams tag is linked on the Users tab.</p>`,
    submit: 'Save',
  });
  document.getElementById('tmTeamsHook')?.focus();
}

async function saveTeamsSettings() {
  const v = String(document.getElementById('tmTeamsHook')?.value || '').trim();
  if (v && !/^https:\/\/\S+$/.test(v)) { dialogError('The URL must start with https://'); return; }
  const teamBased = !!document.getElementById('tmTeamBased')?.checked;
  await write({ 'settings/teamsWebhook': v || null, 'settings/teamBased': teamBased }, 'Settings saved');
}

/** The list as Teams lines, with who to mention. */
function teamsMessage() {
  const byId = new Map(getAuthUsers().map(u => [u.id, u]));
  const second = new Set(tm.envs.filter(e => e.is_second).map(e => e.name));
  const mentions = new Map(); // email -> name
  const blocks = [{ type: 'TextBlock', text: shareDateLabel(), weight: 'Bolder', size: 'Medium', wrap: true }];
  for (const [env, rows] of grouped()) {
    blocks.push({ type: 'TextBlock', text: env === WAITING_ENV ? 'Waiting' : env, weight: 'Bolder', wrap: true, spacing: 'Medium' });
    const lines = rows.map(a => {
      const u = byId.get(a.user_id);
      const name = a.user_name;
      const ms = second.has(env) ? '' : (a.microservices.length ? ' ' + a.microservices.join(', ') : '');
      if (u?.teamsId) { mentions.set(u.teamsId.replace(/^8:orgid:/, ''), u.teamsName); return `- <at>${u.teamsName}</at>${ms}`; }
      return `- ${name}${ms}`;
    });
    blocks.push({ type: 'TextBlock', text: lines.join('\n'), wrap: true, spacing: 'Small' });
  }
  return { blocks, mentions };
}

function teamsPayload() {
  const { blocks, mentions } = teamsMessage();
  return {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      contentUrl: null,
      content: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
        type: 'AdaptiveCard',
        version: '1.4',
        body: blocks,
        msteams: {
          width: 'Full',
          entities: [...mentions].map(([email, name]) => ({ type: 'mention', text: `<at>${name}</at>`, mentioned: { id: email, name } })),
        },
      },
    }],
  };
}

function postTeamsDialog() {
  if (!tm.settings.teamsWebhook) { teamsSettingsDialog(); toast('Add the Teams webhook first.', 'info'); return; }
  const { blocks, mentions } = teamsMessage();
  const html = blocks.map(b => b.weight === 'Bolder'
    ? `<p class="tm-tp-h">${esc(b.text)}</p>`
    : `<ul class="tm-tp-list">${b.text.split('\n').map(l => `<li>${esc(l.replace(/^- /, '')).replace(/&lt;at&gt;(.*?)&lt;\/at&gt;/g, '<span class="tm-tp-at">@$1</span>')}</li>`).join('')}</ul>`).join('');
  const missing = [...new Set(tm.assignments.map(a => a.user_id))]
    .filter(id => !getAuthUsers().find(u => u.id === id)?.teamsId)
    .map(id => tm.assignments.find(a => a.user_id === id).user_name);
  tm.dialog = { type: 'post-teams' };
  openDialog({
    size: 'lg',
    title: 'Post to Teams',
    body: `<div class="tm-teams-preview">${html}</div>
      <p class="tm-help">${mentions.size} ${mentions.size === 1 ? 'person' : 'people'} will be @mentioned.${missing.length ? ` Not linked to Teams (not tagged): ${esc(missing.join(', '))}.` : ''}</p>`,
    submit: 'Post',
    footer: true,
    submitClass: 'grad-blue',
  });
}

async function postToTeams() {
  const url = tm.settings.teamsWebhook;
  const body = JSON.stringify(teamsPayload());
  const btn = document.getElementById('tmSubmit');
  if (btn) { btn.disabled = true; btn.textContent = 'Posting...'; }
  let ok = false;
  let unsure = false;
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    ok = r.ok;
    if (!ok) dialogError(`Teams answered ${r.status}. Check the webhook URL in Teams settings.`);
  } catch (e) {
    // The browser may block reading the answer (CORS). Send it anyway;
    // the workflow still gets it, we just can't confirm.
    try {
      await fetch(url, { method: 'POST', mode: 'no-cors', body });
      ok = true; unsure = true;
    } catch (e2) {
      dialogError('Could not reach Teams. Check your connection and the webhook URL.');
    }
  }
  if (btn) { btn.disabled = false; btn.textContent = 'Post'; }
  if (!ok) return;
  closeDialog();
  toast(unsure ? 'Sent to Teams. Check the channel.' : 'Posted to Teams!');
}

async function share() {
  const text = shareText();
  try {
    if (window.ClipboardItem && navigator.clipboard?.write) {
      // Rich copy, so Teams keeps the bold date and the bullet lists.
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([shareHTML()], { type: 'text/html' }),
        'text/plain': new Blob([text], { type: 'text/plain' }),
      })]);
    } else {
      await navigator.clipboard.writeText(text);
    }
    const tagged = new Set(shareGroups().flatMap(g => g.lines.filter(l => l.tag).map(l => l.tag.id))).size;
    toast(tagged ? `Copied! Paste it in Teams; ${tagged} ${tagged === 1 ? 'person' : 'people'} will be tagged.` : 'Assignments copied to clipboard!');
  } catch (e) {
    // Fallback for browsers that block the clipboard API. The copy event
    // also puts the rich version (tags, bullets) on the clipboard; if the
    // browser ignores that, the plain text from the textarea is copied.
    let html = '';
    try { html = shareHTML(); } catch (err) { html = ''; }
    let rich = false;
    const onCopy = ev => {
      if (!html || !ev.clipboardData) return;
      try {
        ev.clipboardData.setData('text/html', html);
        ev.clipboardData.setData('text/plain', text);
        ev.preventDefault();
        rich = true;
      } catch (err) { rich = false; }
    };
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    document.addEventListener('copy', onCopy, true);
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    document.removeEventListener('copy', onCopy, true);
    ta.remove();
    const tagged = rich ? new Set(shareGroups().flatMap(g => g.lines.filter(l => l.tag).map(l => l.tag.id))).size : 0;
    toast(!ok ? 'Failed to copy to clipboard'
      : tagged ? `Copied! Paste it in Teams; ${tagged} ${tagged === 1 ? 'person' : 'people'} will be tagged.`
      : 'Assignments copied to clipboard!', ok ? 'success' : 'error');
  }
}

function forceDialog(index) {
  const a = tm.assignments[index];
  if (!a || a.assigned_environment !== WAITING_ENV) { toast('That row is no longer waiting.', 'error'); return; }
  tm.dialog = { type: 'force', user_id: a.user_id, work_item_name: a.work_item_name };
  openDialog({
    titleHTML: `<span class="tm-force-title">${I.alertBig}Force Assign to Environment</span>`,
    title: 'Force Assign to Environment',
    body: `
      <div class="tm-force-who">
        <p class="tm-force-name">${esc(a.user_name)}</p>
        <p class="tm-force-item">${esc(a.work_item_name)}</p>
        <div class="tm-chips">${a.microservices.map(m => `<span class="tm-chip purple">${esc(m)}</span>`).join('')}</div>
      </div>
      <div class="tm-field">
        <label class="tm-label" for="tmForceEnv">Select Environment:</label>
        <select class="tm-input tm-select" id="tmForceEnv">
          <option value="">Choose an environment...</option>
          ${tm.envs.map(e => `<option value="${esc(e.name)}">${esc(e.name)}${e.is_second ? ' (FE only)' : ''}</option>`).join('')}
        </select>
      </div>
      <div class="tm-warn"><b>Warning:</b> Force assigning may cause conflicts with other users in the same environment. Are you sure you want to proceed?</div>`,
    submit: 'Yes, Force Assign',
    submitClass: 'orange-solid',
    footer: true,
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
    root.setAttribute('data-tm', '');
    // First in <body>: Escape / Back close the first open .modal-bg, and
    // this one sits on top of Room Monitor's own dialogs.
    document.body.insertBefore(root, document.body.firstChild);
  }
  return root;
}

function openDialog({ title, titleHTML = '', body, submit, size = 'lg', submitClass = 'primary', footer = false, submitDisabled = false }) {
  const root = dialogRoot();
  const actions = !submit
    ? '<div class="tm-dlg-footer"><button class="tm-btn outline" type="button" data-action="tm-close">Close</button></div>'
    : footer
      ? `<div class="tm-dlg-footer"><button class="tm-btn outline" type="button" data-action="tm-close">Cancel</button>
         <button class="tm-btn ${submitClass}" type="button" data-action="tm-submit" id="tmSubmit" ${submitDisabled ? 'disabled' : ''}>${esc(submit)}</button></div>`
      : `<button class="tm-btn ${submitClass} block" type="button" data-action="tm-submit" id="tmSubmit" ${submitDisabled ? 'disabled' : ''}>${esc(submit)}</button>`;
  root.innerHTML = `<div class="tm-dlg ${size}" role="dialog" aria-modal="true" aria-labelledby="tmModalTitle">
    <button class="tm-dlg-x" type="button" data-action="tm-close" aria-label="Close">${I.x}</button>
    <h2 class="tm-dlg-title" id="tmModalTitle">${titleHTML || esc(title)}</h2>
    <div class="tm-dlg-body">${body}<div class="tm-dlg-error" id="tmDialogError" hidden></div></div>
    ${actions}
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
  if (t === 'teams') return saveTeamsSettings();
  if (t === 'import') return runImport();
  if (t === 'teamslink') return saveTeamsBulk();
  if (t === 'post-teams') return postToTeams();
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
  const opt = event.target?.closest?.('#tmUserList [data-tm-user]');
  if (opt) { comboPick(opt); return; }
  if (event.target?.id === 'tmUserSearch') {
    if (document.getElementById('tmUserList')?.hidden) { event.target.select(); comboFilter(''); }
  } else if (!event.target?.closest?.('#tmUserCombo') && document.getElementById('tmUserList')?.hidden === false) {
    comboOpen(false);
  }
  const el = event.target?.closest?.('[data-action^="tm-"]');
  if (!el || el.disabled) return;
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) return;
  const a = el.dataset.action;
  const id = el.dataset.id;
  const admin = isAdminSession();
  switch (a) {
    case 'tm-tab': setTab(el.dataset.tab); break;
    case 'tm-theme': deps.toggleTheme(); break;
    case 'tm-paste-list': openPasteList(el.dataset.for); break;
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
        case 'tm-env-move': moveEnv(id, Number(el.dataset.dir)); break;
        case 'tm-add-team': teamDialog(null); break;
        case 'tm-edit-team': teamDialog(id); break;
        case 'tm-delete-team': deleteTeam(id); break;
        case 'tm-generate': generate(); break;
        case 'tm-refresh': refreshAssignments(); break;
        case 'tm-share': share(); break;
        case 'tm-post-teams': postTeamsDialog(); break;
        case 'tm-teams-settings': teamsSettingsDialog(); break;
        case 'tm-import-old': importDialog(); break;
        case 'tm-teams-bulk': teamsBulkDialog(); break;
        case 'tm-teams-unlink':
          if (tm.dialog?.type === 'user') { tm.dialog.teams = null; document.getElementById('tmTeamsLink').innerHTML = teamsLinkHTML(); }
          break;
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
  if (t.id === 'tmUserSearch') { comboFilter(t.value); return; }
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
  if (t.dataset?.tmBulk !== undefined && tm.dialog?.type === 'teamslink') {
    const r = tm.dialog.rows[Number(t.dataset.tmBulk)];
    if (r) r.userId = t.value;
    const btn = document.getElementById('tmSubmit');
    if (btn) btn.disabled = !tm.dialog.rows.some(x => x.userId);
    return;
  }
  if (t.id === 'tmImportFile' && tm.dialog?.type === 'import') { if (t.files?.length) readImportFile(t); return; }
  if (t.id === 'tmForceEnv') {
    const btn = document.getElementById('tmSubmit');
    if (btn) btn.disabled = !t.value;
  }
}

function onKeydown(event) {
  const t = event.target;
  if (t?.id === 'tmUserSearch' && comboKey(event)) { event.stopImmediatePropagation(); return; }
  if (event.key !== 'Enter' || !t?.closest?.('#tmModal')) return;
  // Enter in the microservice filter must not submit the work item.
  if (t.hasAttribute('data-tm-nosubmit')) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  // Enter in a field submits the dialog, like the old app's forms.
  if (t.tagName === 'INPUT' && t.type !== 'checkbox') {
    event.preventDefault();
    event.stopImmediatePropagation();
    const btn = document.getElementById('tmSubmit');
    if (btn && !btn.disabled) btn.click();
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
  document.addEventListener('paste', onPaste);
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
