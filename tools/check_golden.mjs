// node tools/check_golden.mjs
// Re-checks hospital_room_monitor_v9.assign.js against answers recorded from
// the ORIGINAL Testing Manager backend (Python) on random days: generate,
// which work item gets which env, and force assign. Conflict lists are
// compared as sets (the original's order was random, see assign.js).
import { readFileSync } from 'node:fs';
import { generateAssignments, workItemEnvUpdates, forceAssign } from '../hospital_room_monitor_v9.assign.js';

const gold = JSON.parse(readFileSync(new URL('./assign_golden.json', import.meta.url), 'utf8'));
const row = r => JSON.stringify([r.user_id, r.user_name, r.team_name, r.work_item_name, r.assigned_environment,
  r.microservices, r.is_temp_branch, [...new Set(r.conflicts)].sort()]);
const set = a => JSON.stringify([...new Set(a)].sort());
let bad = 0;
gold.forEach(({ case: c, expected: p }, n) => {
  const items = JSON.parse(JSON.stringify(c.items));
  const res = generateAssignments(items, c.envs, c.ms, { legacy: true });
  const wi = Object.fromEntries(items.map(i => [i.id, i.assigned_environment ?? null]));
  if (res.length) for (const [id, env] of workItemEnvUpdates(res, items, { legacy: true })) wi[id] = env;
  let ok = JSON.stringify(res.map(row)) === JSON.stringify(p.result.map(row)) && JSON.stringify(wi) === JSON.stringify(p.wi);
  if (p.forced) {
    const [user_id, work_item_name, target_environment] = p.forced.req;
    const fa = forceAssign(res, { user_id, work_item_name, target_environment }, c.envs);
    if (p.forced.error) ok = ok && fa.error === p.forced.error;
    else {
      const after = res.map((r, i) => (i === fa.index ? fa.row : r));
      const wi2 = { ...wi };
      for (const it of items) if (it.user_id === user_id && (it.work_item_name === fa.baseName || it.work_item_name === work_item_name)) wi2[it.id] = target_environment;
      const want = p.result.map(r => r);
      for (const [i, r] of p.forced.changed) want[i] = r;
      ok = ok && set(fa.conflicts) === set(p.forced.conflicts) && JSON.stringify(after.map(row)) === JSON.stringify(want.map(row))
        && JSON.stringify(wi2) === JSON.stringify(p.forced.wi);
    }
  }
  if (!ok) { bad++; if (bad < 4) console.log('mismatch in case', n); }
});
console.log(`${gold.length} recorded days, ${bad} mismatches`);
process.exit(bad ? 1 : 0);
