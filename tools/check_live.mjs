// node tools/check_live.mjs tools/live_2026-12-02.json
// Feeds a real day from the old Testing Manager through the port and checks
// the grouped list matches what the old app generated.
import { readFileSync } from 'node:fs';
import { generateAssignments } from '../hospital_room_monitor_v9.assign.js';

const d = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const ms = d.microservices.map((name, i) => ({ id: 'ms' + i, name }));
const id = Object.fromEntries(ms.map(m => [m.name, m.id]));
const envs = d.environments.map(([name, is_second], i) => ({ id: 'env' + i, name, is_second }));
const items = d.workItems.map(([user, team, name, priority, env, picked], i) => ({
  id: 'wi' + i, user_id: user, user_name: user, team_name: team, work_item_name: name, priority,
  environment: env, can_temp_branch: true, can_temp_with_qa: false,
  microservices: Object.fromEntries(ms.map(m => [m.id, picked.includes(m.name)])),
}));
for (const [, , , , , picked] of d.workItems) for (const p of picked) if (!(p in id)) throw new Error('unknown ms ' + p);

const out = generateAssignments(items, envs, ms, { legacy: true });
const groups = [];
for (const a of out) {
  let g = groups.find(x => x[0] === a.assigned_environment);
  if (!g) groups.push(g = [a.assigned_environment, []]);
  g[1].push([a.user_name, a.is_temp_branch, a.conflicts]);
}
const key = gs => JSON.stringify(gs.map(([e, rows]) => [e, rows.map(([u, t, c]) => [u, t, [...c].sort()])]));
const ok = key(groups) === key(d.expected);
for (const [env, rows] of groups) {
  console.log(env.padEnd(10), rows.map(([u, t, c]) => u + (t ? ' [temp: ' + c.join(', ') + ']' : '')).join(' | '));
}
console.log(ok ? 'MATCHES the live list' : 'DIFFERENT from the live list');
process.exit(ok ? 0 : 1);
