// node tools/compare_fixed.mjs tools/live_2026-12-02.json
// Shows what changes on a real day between the old app's behaviour
// (legacy) and the fixed one.
import { readFileSync } from 'node:fs';
import { generateAssignments, workItemEnvUpdates } from '../hospital_room_monitor_v9.assign.js';
const d = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const ms = d.microservices.map((name, i) => ({ id: 'ms' + i, name }));
const id = Object.fromEntries(ms.map(m => [m.name, m.id]));
const envs = d.environments.map(([name, is_second], i) => ({ id: 'env' + i, name, is_second }));
const mk = () => d.workItems.map(([user, team, name, priority, env, picked], i) => ({
  id: 'wi' + i, user_id: user, user_name: user, team_name: team, work_item_name: name, priority,
  environment: env, can_temp_branch: true, can_temp_with_qa: false,
  microservices: Object.fromEntries(ms.map(m => [m.id, picked.includes(m.name)])),
}));
const show = (label, opts) => {
  const items = mk();
  const res = generateAssignments(items, envs, ms, opts);
  console.log(`\n== ${label}`);
  res.forEach(r => console.log(`${r.assigned_environment.padEnd(16)} ${r.user_name.padEnd(10)} ${r.work_item_name.padEnd(18)} ${r.microservices.join(', ')}${r.is_temp_branch ? ' [temp]' : ''}${r.conflicts.length ? '  ! ' + r.conflicts.join(', ') : ''}`));
  const wi = workItemEnvUpdates(res, items, opts);
  console.log('work items with an env:', wi.size, '/', items.length);
};
show('old app', { legacy: true });
show('fixed', {});
