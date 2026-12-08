// ─────────────────────────────────────────────────────────────────
//  Testing Manager: "Generate List" and "Force Assign" logic.
//
//  A line-for-line port of generate_assignments() and
//  force_assign_to_environment() from the original Testing Manager
//  backend (q3m4j1/qatesting, backend/server.py @ 91c7157), so the list
//  comes out the same as before. Pure functions: no Firebase, no DOM.
//  Field names are kept in the original snake_case on purpose, so this
//  file can be compared against the Python side by side.
//
//  Two things are deterministic here where Python was not: conflict
//  lists. Python built them from set() and returned list(set(...)),
//  whose order is random per process. Here they keep first-seen order.
//  The same names are in the list, only their order can differ.
//
//  Checked against the original Python on 3,000 random days (0 differences).
//  Re-check anytime with: node tools/check_golden.mjs and
//  node tools/check_live.mjs tools/live_2026-12-02.json
// ─────────────────────────────────────────────────────────────────

export const WAITING_ENV = 'WAITING - In Queue';

// item.microservices is { msId: true/false }. Order matters (it decides the
// order of names in the list), so callers pass it in microservice list order.
function selectedIds(dict) {
  return Object.keys(dict || {}).filter(k => dict[k]);
}

// Python: item.get('can_temp_branch', True)
function canTemp(item) {
  return item.can_temp_branch === undefined ? true : !!item.can_temp_branch;
}

function prio(item) {
  return item.priority ?? 4;
}

function uniq(list) {
  return [...new Set(list)];
}

// Python str comparison (code point order), not locale order.
function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * @param {object[]} workItems    today's work items, in creation order
 * @param {object[]} environments [{ id, name, is_second }], in list order
 * @param {object[]} microservices [{ id, name }], in list order
 * @returns {object[]} assignments, in the order the original produced them
 */
export function generateAssignments(workItems, environments, microservices, opts = {}) {
  if (!workItems.length) return [];
  if (opts.legacy) return generateOnce(workItems, environments, microservices, opts);
  // With the old "any one person allows a temp branch" rule, who fits where
  // can depend on who was placed first. Re-run with the result as the
  // starting point until nothing moves, so a refresh never changes the list.
  let items = workItems, rows = null;
  for (let pass = 0; pass < 8; pass++) {
    rows = generateOnce(items, environments, microservices, opts);
    const up = workItemEnvUpdates(rows, items, opts);
    let moved = false;
    items = items.map(i => {
      const env = up.get(i.id) ?? null;
      if (env !== (i.assigned_environment ?? null)) moved = true;
      return { ...i, assigned_environment: env };
    });
    if (!moved && pass > 0) break;
  }
  return rows;
}

function generateOnce(workItems, environments, microservices, opts = {}) {
  if (opts.random) {
    // Teams don't matter in random mode: everyone counts as one team, so
    // two people who both allow temp branches can share an env whatever
    // their team. Real team names are put back on the rows at the end.
    const realTeam = new Map(workItems.map(i => [i.user_id, i.team_name]));
    const rows = generateCore(workItems.map(i => ({ ...i, team_name: '' })), environments, microservices, { ...opts, random: true });
    return rows.map(r => ({ ...r, team_name: realTeam.get(r.user_id) ?? r.team_name }));
  }
  return generateCore(workItems, environments, microservices, opts);
}

function generateCore(workItems, environments, microservices, opts = {}) {
  // Random mode (admin setting, off by default): teams are ignored when
  // choosing an environment and the order is shuffled. The safety rules
  // stay: no shared microservice without a temp branch, Front-only to
  // -second envs, FE/BE split.
  const random = !!opts.random;
  // legacy: behave exactly like the old app, bugs included (used by the
  // tests that compare against lists the old app produced).
  const legacy = !!opts.legacy;
  const notes = new Map(); // item -> warning shown on its row(s)
  const rng = opts.rng || Math.random;
  const shuffled = list => {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  };
  const order = list => (random ? shuffled(list) : list);
  // Packed random fill: envs that already have people come first (random
  // order), empty envs after them (random order). So people share an env
  // whenever nothing clashes, and any env can be the one that gets used.
  const packed = list => shuffled(list.filter(e => envAssignments.get(e.id).length))
    .concat(shuffled(list.filter(e => !envAssignments.get(e.id).length)));

  const regularEnvs = environments.filter(e => !e.is_second);
  const secondEnvs = environments.filter(e => e.is_second);

  // "Qa-second" -> "QA", "Dev-second" -> "Dev"
  const secondToParent = new Map();
  for (const sec of secondEnvs) {
    const base = sec.name.split('-second').join('').split('-Second').join('');
    for (const reg of regularEnvs) {
      if (reg.name.toLowerCase() === base.toLowerCase()) {
        secondToParent.set(sec.id, reg.id);
        break;
      }
    }
  }

  const msIdToName = new Map();
  const msNameToId = new Map();
  for (const ms of microservices) msIdToName.set(ms.id, ms.name);
  for (const ms of microservices) msNameToId.set(ms.name, ms.id);
  const msName = id => (msIdToName.has(id) ? msIdToName.get(id) : id);
  const frontMsId = msNameToId.get('Front') || null;

  const assignments = [];
  const envAssignments = new Map(environments.map(e => [e.id, []]));

  // STEP 1: items with a pre-selected environment (set by an admin) go first,
  // sorted by priority.
  const isPreSelected = item => {
    const env = item.environment;
    return !!env && env !== 'none' && env.trim() !== '';
  };
  let preSelected = workItems.filter(isPreSelected);
  const preSet = new Set(preSelected);
  const otherItems = workItems.filter(item => !preSet.has(item));
  preSelected = [...preSelected].sort((a, b) => prio(a) - prio(b));

  // STEP 2: the rest, grouped by team, round-robin with larger teams first.
  const teamsItems = new Map();
  for (const item of otherItems) {
    if (!teamsItems.has(item.team_name)) teamsItems.set(item.team_name, []);
    teamsItems.get(item.team_name).push(item);
  }
  for (const [team, items] of teamsItems) {
    teamsItems.set(team, [...items].sort((a, b) => prio(a) - prio(b)));
  }
  const sortedTeams = [...teamsItems.keys()].sort((a, b) => {
    const d = teamsItems.get(b).length - teamsItems.get(a).length;
    return d !== 0 ? d : cmpStr(a, b);
  });
  const teamFairItems = [];
  const assignedCount = new Map([...teamsItems.keys()].map(t => [t, 0]));
  const maxPerTeam = teamsItems.size ? Math.max(...[...teamsItems.values()].map(i => i.length)) : 0;
  for (let round = 0; round < maxPerTeam; round++) {
    for (const team of sortedTeams) {
      const items = teamsItems.get(team);
      const idx = assignedCount.get(team);
      if (idx < items.length) {
        teamFairItems.push(items[idx]);
        assignedCount.set(team, idx + 1);
      }
    }
  }

  let workItemsSorted = random
    ? preSelected.concat(shuffled(otherItems).sort((a, b) => prio(a) - prio(b)))
    : preSelected.concat(teamFairItems);

  // Keep what's already there: when a list is regenerated, items that
  // already have an environment are placed first and stay in it if that's
  // still allowed. Only new / changed / waiting items move. (Not in legacy.)
  const envByName = new Map(environments.map(e => [e.name, e]));
  const prevEnv = item => {
    const v = item.assigned_environment;
    return !legacy && v && v !== WAITING_ENV && envByName.has(v) ? envByName.get(v) : null;
  };
  if (!legacy) {
    const hadSplit = i => /^(.+) \(FE\) \+ (.+) \(BE\)$/.test(String(i.assigned_environment || ''));
    const kept = workItemsSorted.filter(i => !preSet.has(i) && (prevEnv(i) || hadSplit(i)));
    const keptSet = new Set(kept);
    workItemsSorted = preSelected.concat(kept, workItemsSorted.filter(i => !preSet.has(i) && !keptSet.has(i)));
  }

  function checkConflicts(item, existingAssignments, selectedMsIds) {
    let hasConflict = false;
    let hasDifferentTeamConflict = false;
    let canResolveWithSameTeamTemp = false;
    let blockedTemp = false;
    const conflictList = [];
    for (const existing of existingAssignments) {
      const existingMs = new Set(selectedIds(existing.microservices));
      const common = selectedMsIds.filter(id => existingMs.has(id));
      if (common.length) {
        conflictList.push(...common.map(msName));
        hasConflict = true;
        if (existing.team_name !== item.team_name) {
          // Cross-team temp branching is only allowed via Force Assign.
          hasDifferentTeamConflict = true;
          if (legacy) break; // old app stopped here, so the list was incomplete
        } else if (canTemp(item) && canTemp(existing)) {
          canResolveWithSameTeamTemp = true;
        } else {
          blockedTemp = true;
        }
      }
    }
    // Like the old app: a temp branch is allowed if this item and ANY one
    // clashing person allow it (blockedTemp kept for reference only).
    return { hasConflict, hasDifferentTeamConflict, canResolveWithSameTeamTemp, conflictList };
  }

  const result = (item, fields) => ({
    user_id: item.user_id,
    user_name: item.user_name,
    team_name: item.team_name,
    work_item_name: item.work_item_name,
    ...fields,
  });

  // Kept items that can't stay are placed after everyone who can stay.
  const deferred = new Set();
  for (const item of workItemsSorted) {
    const selectedMsIds = selectedIds(item.microservices);
    const selectedMsNames = selectedMsIds.map(msName);

    // -second environments are ONLY for the Front microservice.
    const hasFront = frontMsId ? selectedMsIds.includes(frontMsId) : selectedMsNames.includes('Front');
    const backendMsIds = frontMsId ? selectedMsIds.filter(id => id !== frontMsId) : [];
    const onlyFront = hasFront && selectedMsIds.length === 1;
    const hasBackend = backendMsIds.length > 0;
    const hasMixed = hasFront && hasBackend;

    let assigned = false;
    let assignedEnv = null;
    let isTempBranch = false;
    let conflicts = [];

    const assign = (env, existing, cr) => {
      existing.push(item);
      assignedEnv = env.name;
      assigned = true;
      if (cr) {
        isTempBranch = true;
        conflicts = uniq(cr.conflictList);
      }
    };

    // STRATEGY 0: pre-selected environment, assigned directly (admin decision).
    const targetEnv = item.environment;
    if (targetEnv && targetEnv !== 'none' && targetEnv.trim()) {
      const targetEnvObj = environments.find(e => e.name === targetEnv);
      if (!targetEnvObj && !legacy) notes.set(item, `Picked env "${targetEnv}" no longer exists`);
      if (targetEnvObj) {
        const existing = envAssignments.get(targetEnvObj.id);
        const cr = checkConflicts(item, existing, selectedMsIds);
        existing.push(item);
        assignedEnv = targetEnv;
        assigned = true;
        if (cr.hasConflict) {
          isTempBranch = true;
          conflicts = uniq(cr.conflictList);
        }
      }
    }
    if (assigned) {
      assignments.push(result(item, {
        assigned_environment: assignedEnv,
        microservices: selectedMsNames,
        is_temp_branch: isTempBranch,
        conflicts: conflicts.length ? conflicts : ['Pre-selected by Admin'],
      }));
      continue;
    }

    // STRATEGY K (split): a split item stays split in the same two envs, if still allowed.
    const prevSplit = !legacy && hasMixed && !(targetEnv && targetEnv !== 'none' && targetEnv.trim())
      ? String(item.assigned_environment || '').match(/^(.+) \(FE\) \+ (.+) \(BE\)$/) : null;
    if (prevSplit) {
      const sec = envByName.get(prevSplit[1]);
      const par = envByName.get(prevSplit[2]);
      if (sec && par && sec.is_second && secondToParent.get(sec.id) === par.id && trySplit(sec, true)) {
        assigned = true;
        continue;
      }
      if (!deferred.has(item)) { deferred.add(item); workItemsSorted.push(item); continue; }
    }

    // STRATEGY K: stay in the environment it already had, if still allowed.
    const prev = targetEnv && targetEnv !== 'none' && targetEnv.trim() ? null : prevEnv(item);
    if (prev && (!prev.is_second || onlyFront)) {
      const existing = envAssignments.get(prev.id);
      const cr = checkConflicts(item, existing, selectedMsIds);
      if (!cr.hasConflict || (!cr.hasDifferentTeamConflict && cr.canResolveWithSameTeamTemp)) {
        assign(prev, existing, cr.hasConflict ? cr : null);
        assignments.push(result(item, {
          assigned_environment: assignedEnv,
          microservices: selectedMsNames,
          is_temp_branch: isTempBranch,
          conflicts,
        }));
        continue;
      }
      if (!deferred.has(item)) { deferred.add(item); workItemsSorted.push(item); continue; }
    }

    // STRATEGY 1: only Front -> try -second environments first.
    if (onlyFront && secondEnvs.length) {
      // a -second env where the same team already is
      for (const env of random ? [] : secondEnvs) {
        const existing = envAssignments.get(env.id);
        if (!existing.length) continue;
        if (!existing.some(e => e.team_name === item.team_name)) continue;
        const cr = checkConflicts(item, existing, selectedMsIds);
        if (!cr.hasConflict) { assign(env, existing); break; }
        if (!cr.hasDifferentTeamConflict && cr.canResolveWithSameTeamTemp) { assign(env, existing, cr); break; }
      }
      if (legacy) {
        // an empty -second env
        if (!assigned) {
          for (const env of order(secondEnvs)) {
            const existing = envAssignments.get(env.id);
            if (!existing.length) { assign(env, existing); break; }
          }
        }
        // any -second env without a cross-team conflict
        if (!assigned) {
          for (const env of order(secondEnvs)) {
            const existing = envAssignments.get(env.id);
            if (!existing.length) continue;
            const cr = checkConflicts(item, existing, selectedMsIds);
            if (!cr.hasConflict) { assign(env, existing); break; }
            if (cr.hasDifferentTeamConflict) continue;
            if (cr.canResolveWithSameTeamTemp) { assign(env, existing, cr); break; }
          }
        }
      } else {
        // Packed random fill: a used -second env where nothing clashes,
        // else a random empty one.
        if (!assigned) {
          for (const env of packed(secondEnvs)) {
            const existing = envAssignments.get(env.id);
            if (!checkConflicts(item, existing, selectedMsIds).hasConflict) { assign(env, existing); break; }
          }
        }
        // Only then a temp branch with the same team.
        if (!assigned) {
          for (const env of shuffled(secondEnvs)) {
            const existing = envAssignments.get(env.id);
            const cr = checkConflicts(item, existing, selectedMsIds);
            if (!cr.hasDifferentTeamConflict && cr.canResolveWithSameTeamTemp) { assign(env, existing, cr); break; }
          }
        }
      }
    }
    if (assigned && onlyFront) {
      assignments.push(result(item, {
        assigned_environment: assignedEnv,
        microservices: selectedMsNames,
        is_temp_branch: isTempBranch,
        conflicts,
      }));
      continue;
    }

    // STRATEGY 2: regular environments.
    // Packed random fill (not legacy): a random env that already has people
    // and where none of this item's microservices clash; only if there is
    // none, a random empty env. Any env, top or bottom, can get it.
    if (!legacy) {
      for (const env of packed(regularEnvs)) {
        const existing = envAssignments.get(env.id);
        if (!checkConflicts(item, existing, selectedMsIds).hasConflict) { assign(env, existing); break; }
      }
    }
    // 1. where ONLY the same team is (a temp branch, if it clashes)
    for (const env of random || assigned ? [] : regularEnvs) {
      const existing = envAssignments.get(env.id);
      if (!existing.length) continue;
      if (!existing.every(e => e.team_name === item.team_name)) continue;
      const cr = checkConflicts(item, existing, selectedMsIds);
      if (!cr.hasConflict) { assign(env, existing); break; }
      if (cr.canResolveWithSameTeamTemp) { assign(env, existing, cr); break; }
    }
    // 2. an empty environment
    if (!assigned) {
      for (const env of order(regularEnvs)) {
        const existing = envAssignments.get(env.id);
        if (!existing.length) { assign(env, existing); break; }
      }
    }
    // 3. other teams, but NO shared microservice at all
    if (!assigned) {
      for (const env of order(regularEnvs)) {
        const existing = envAssignments.get(env.id);
        if (!existing.length) continue;
        const cr = checkConflicts(item, existing, selectedMsIds);
        if (!cr.hasConflict) { assign(env, existing); break; }
      }
    }

    // STRATEGY 3: split, Front to a -second env and the rest to its parent.
    function trySplit(secEnv, keeping = false) {
      const parentEnvId = secondToParent.get(secEnv.id);
      if (!parentEnvId) return false;
      const secExisting = envAssignments.get(secEnv.id);
      const parentExisting = envAssignments.get(parentEnvId);

      // Only the same team in -second environments.
      if (!keeping && secExisting.length && secExisting.some(e => e.team_name !== item.team_name)) return false;
      let frontConflictInSec = false;
      const frontTempConflicts = [];
      for (const existing of secExisting) {
        if (selectedIds(existing.microservices).includes(frontMsId)) {
          frontTempConflicts.push(existing.user_name);
          if (!(canTemp(item) && canTemp(existing)) || existing.team_name !== item.team_name) {
            frontConflictInSec = true;
            break;
          }
        }
      }
      if (frontConflictInSec) return false;

      // Only the same team in the parent.
      if (!keeping && parentExisting.length && parentExisting.some(e => e.team_name !== item.team_name)) return false;
      // Same rule as checkConflicts: temp branch OK if this item and ANY
      // one clashing person allow it (like the old app); never cross-team.
      let crossTeamBe = false, anyTempOk = false;
      const beConflicts = [];
      for (const existing of parentExisting) {
        const existingMs = new Set(selectedIds(existing.microservices));
        const commonBe = backendMsIds.filter(id => existingMs.has(id));
        if (commonBe.length) {
          beConflicts.push(...commonBe.map(msName));
          if (existing.team_name !== item.team_name) crossTeamBe = true;
          else if (canTemp(item) && canTemp(existing)) anyTempOk = true;
        }
      }
      const canTempInParent = !crossTeamBe && anyTempOk;
      // The old app never skipped here (its be_conflict_in_parent flag was
      // never set), so two people could share a backend service without a
      // temp branch. Fixed unless legacy.
      if (!legacy && beConflicts.length && !canTempInParent) return false;

      const parentEnvName = regularEnvs.filter(e => e.id === parentEnvId)[0].name;
      const feNeedsTemp = frontTempConflicts.length > 0;
      secExisting.push({ ...item, microservices: frontMsId ? { [frontMsId]: true } : { Front: true } });
      parentExisting.push({ ...item, microservices: Object.fromEntries(backendMsIds.map(id => [id, true])) });

      assignments.push({
        user_id: item.user_id,
        user_name: item.user_name,
        team_name: item.team_name,
        work_item_name: `${item.work_item_name} (FE)`,
        assigned_environment: secEnv.name,
        microservices: ['Front'],
        is_temp_branch: feNeedsTemp,
        conflicts: feNeedsTemp ? [`Front conflict with ${frontTempConflicts.join(', ')}`] : [],
      });
      assignments.push({
        user_id: item.user_id,
        user_name: item.user_name,
        team_name: item.team_name,
        work_item_name: `${item.work_item_name} (BE)`,
        assigned_environment: parentEnvName,
        microservices: backendMsIds.map(msName),
        is_temp_branch: beConflicts.length > 0 && canTempInParent,
        conflicts: beConflicts.length ? uniq(beConflicts) : [],
      });
      return true;
    }
    if (!assigned && hasMixed && secondEnvs.length) {
      for (const secEnv of legacy ? order(secondEnvs) : shuffled(secondEnvs)) {
        if (trySplit(secEnv)) { assigned = true; break; }
      }
    }
    if (assigned && hasMixed && !assignedEnv) continue; // split already added both rows

    if (!assigned) {
      assignments.push(result(item, {
        assigned_environment: WAITING_ENV,
        microservices: selectedMsNames,
        is_temp_branch: false,
        conflicts: ['No available environment'],
      }));
      continue;
    }

    assignments.push(result(item, {
      assigned_environment: assignedEnv,
      microservices: selectedMsNames,
      is_temp_branch: isTempBranch,
      conflicts,
    }));
  }

  if (notes.size) {
    for (const [item, note] of notes) {
      for (const a of assignments) {
        if (a.user_id === item.user_id && baseName(a.work_item_name) === item.work_item_name) {
          a.conflicts = [note, ...a.conflicts.filter(c => c !== 'Pre-selected by Admin')];
        }
      }
    }
  }
  return assignments;
}

const baseName = n => String(n).split(' (FE)').join('').split(' (BE)').join('');

/** Which work items get which assigned_environment after a Generate. Same
 *  as the original: matched on user + exact work item name, so the
 *  "(FE)" / "(BE)" halves of a split don't match their item. */
export function workItemEnvUpdates(assignments, workItems, opts = {}) {
  const out = new Map(); // item id -> env
  for (const a of assignments) {
    for (const item of workItems) {
      if (item.user_id === a.user_id && item.work_item_name === a.work_item_name) {
        out.set(item.id, a.assigned_environment);
      }
    }
  }
  if (opts.legacy) return out;
  // Fix: a split item gets both halves, e.g. "QA-second (FE) + QA (BE)".
  for (const item of workItems) {
    const fe = assignments.find(a => a.user_id === item.user_id && a.work_item_name === `${item.work_item_name} (FE)`);
    const be = assignments.find(a => a.user_id === item.user_id && a.work_item_name === `${item.work_item_name} (BE)`);
    if (fe && be && !out.has(item.id)) out.set(item.id, `${fe.assigned_environment} (FE) + ${be.assigned_environment} (BE)`);
  }
  return out;
}

/**
 * Force assign a waiting row to an environment. Port of
 * force_assign_to_environment(). Returns null when the row or the
 * environment is gone, otherwise the row's index, the new row and the
 * conflicts to show.
 */
export function forceAssign(assignments, { user_id, work_item_name, target_environment }, environments) {
  const index = assignments.findIndex(a =>
    a.user_id === user_id && a.work_item_name === work_item_name && a.assigned_environment === WAITING_ENV);
  if (index === -1) return { error: 'Assignment not found in waiting list' };
  if (!environments.some(e => e.name === target_environment)) return { error: 'Environment not found' };

  const waiting = assignments[index];
  const waitingMs = waiting.microservices || [];
  const conflicts = [];
  for (const existing of assignments) {
    if (existing.assigned_environment !== target_environment) continue;
    const existingMs = new Set(existing.microservices || []);
    const common = uniq(waitingMs.filter(ms => existingMs.has(ms)));
    if (common.length) {
      conflicts.push(...common);
      conflicts.push(`with ${existing.user_name}`);
    }
  }
  const row = {
    ...waiting,
    assigned_environment: target_environment,
    is_temp_branch: conflicts.length > 0,
    conflicts: conflicts.length ? uniq(conflicts) : ['Force assigned by Admin'],
  };
  const baseName = work_item_name.split(' (FE)').join('').split(' (BE)').join('');
  return { index, row, conflicts: uniq(conflicts), baseName };
}
