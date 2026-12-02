// ─────────────────────────────────────────────────────────────────
//  The shared top bar: the old Testing Manager's header (hellocare.ai
//  logo, title, "Welcome, …", theme button, Logout) used by the chooser,
//  Room Monitor and Testing Manager, so all three look like one app.
// ─────────────────────────────────────────────────────────────────
import { esc, state } from './hospital_room_monitor_v9.data.js';

const ICON = d => `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const SHELL_ICONS = {
  sun: ICON('<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>'),
  moon: ICON('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'),
  settings: ICON('<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>'),
  bell: ICON('<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>'),
  search: ICON('<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>'),
  users: ICON('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>'),
  free: ICON('<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>'),
};

/**
 * @param {object} o
 * @param {string} o.title    big title next to the logo ('' for none)
 * @param {string} o.welcome  small line under it ('' for none)
 * @param {string} o.extras   extra buttons, placed before the theme button
 * @param {boolean} o.signedIn show the tool switch, theme and Logout
 */
export function shellHeaderHTML({ title = '', welcome = '', extras = '', signedIn = true } = {}) {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  const tool = (id, label) => `<button type="button" class="tm-tool${state.app === id ? ' active' : ''}" data-action="open-tool" data-tool="${id}" aria-pressed="${state.app === id}">${label}</button>`;
  const showSwitch = signedIn && state.app !== 'home';
  return `
  <header class="tm-hdr">
    <div class="tm-container tm-hdr-in">
      <div class="tm-brand">
        <button type="button" class="tm-logo-btn" data-action="open-tool" data-tool="home" title="Choose a tool" aria-label="Home: choose a tool"><img src="hellocare-logo.png" alt="HelloCare" class="tm-logo" /></button>
        ${title || welcome ? `<div class="tm-brand-text">
          ${title ? `<h1 class="tm-title">${esc(title)}</h1>` : ''}
          ${welcome ? `<p class="tm-welcome">${welcome}</p>` : ''}
        </div>` : ''}
      </div>
      ${signedIn ? `<div class="tm-hdr-right">
        ${showSwitch ? `<div class="tm-tools" role="group" aria-label="Switch tool">${tool('testing', 'Testing Manager')}${tool('rooms', 'Room Monitor')}</div>` : ''}
        ${extras}
        <button type="button" class="tm-btn outline icon" data-action="tm-theme" title="Toggle theme" aria-label="Toggle theme">${dark ? SHELL_ICONS.moon : SHELL_ICONS.sun}</button>
        <button type="button" class="tm-btn outline tm-logout" data-action="do-logout">Logout</button>
      </div>` : ''}
    </div>
  </header>`;
}
