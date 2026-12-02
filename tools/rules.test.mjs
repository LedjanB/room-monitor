// Database rules test. Needs the Firebase emulator:
//   cd tools && npm i firebase-tools@13 @firebase/rules-unit-testing@3 firebase@10
//   copy ../database.rules.json here, then:
//   npx firebase emulators:exec --only database --project demo-rm "node rules.test.mjs"
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { ref, get, set, update, remove } from 'firebase/database';
import { readFileSync } from 'node:fs';

const env = await initializeTestEnvironment({
  projectId: 'demo-rm',
  database: { host: '127.0.0.1', port: 9000, rules: readFileSync('database.rules.json', 'utf8') },
});
const D = '2026-12-02';
const item = (uid, id, extra = {}) => ({ id, user_id: uid, user_name: uid, team_name: 'AI', work_item_name: 'Bug 1',
  microservices: { ms1: true }, environment: null, can_temp_branch: true, can_temp_with_qa: false, priority: 2,
  comments: null, assigned_environment: null, date: D, created_at: 'x', created_ms: 1, ...extra });

async function seed() {
  await env.clearDatabase();
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.database();
    await set(ref(db), {
      meta: { initialized: true },
      users: {
        admin1: { id: 'admin1', username: 'admin1', role: 'admin', team: 'AI' },
        user1: { id: 'user1', username: 'user1', role: 'user', team: 'AI' },
        user2: { id: 'user2', username: 'user2', role: 'user', team: 'RPM' },
      },
      state: { floors: { 0: { id: 'f1' } } },
      testing: {
        microservices: { ms1: { id: 'ms1', name: 'Front', order: 1 } },
        environments: { e1: { id: 'e1', name: 'QA', is_second: false, order: 1 } },
        teamConfigs: { t1: { id: 't1', team_name: 'AI', allowed_users: ['user1'] } },
        assignments: { [D]: { list: [{ user_id: 'user1', assigned_environment: 'QA' }] } },
        workItems: { [D]: {
          user1: { w1: item('user1', 'w1') },
          user2: { w2: item('user2', 'w2', { team_name: 'RPM' }) },
        } },
      },
    });
  });
}

const results = [];
async function t(name, fn) {
  await seed();
  try { await fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name + ' :: ' + (e.message || e).slice(0, 160)]); }
}
const as = uid => (uid ? env.authenticatedContext(uid) : env.unauthenticatedContext()).database();

await t('signed-out person reads nothing', async () => {
  const db = as(null);
  await assertFails(get(ref(db, 'testing/microservices')));
  await assertFails(get(ref(db, `testing/workItems/${D}/user1`)));
});
await t('signed-in but not added by an admin reads nothing', async () => {
  const db = as('stranger');
  await assertFails(get(ref(db, 'testing/microservices')));
  await assertFails(get(ref(db, `testing/workItems/${D}/stranger`)));
});
await t('user reads microservices and environments', async () => {
  const db = as('user1');
  await assertSucceeds(get(ref(db, 'testing/microservices')));
  await assertSucceeds(get(ref(db, 'testing/environments')));
});
await t('user cannot change microservices, environments, teams, assignments', async () => {
  const db = as('user1');
  await assertFails(set(ref(db, 'testing/microservices/ms2'), { id: 'ms2', name: 'X' }));
  await assertFails(set(ref(db, 'testing/environments/e2'), { id: 'e2', name: 'X' }));
  await assertFails(set(ref(db, 'testing/teamConfigs/t2'), { id: 't2' }));
  await assertFails(set(ref(db, `testing/assignments/${D}`), { list: [] }));
});
await t('user cannot read teams, assignments or everyone\'s work items', async () => {
  const db = as('user1');
  await assertFails(get(ref(db, 'testing/teamConfigs')));
  await assertFails(get(ref(db, `testing/assignments/${D}`)));
  await assertFails(get(ref(db, `testing/workItems/${D}`)));
  await assertFails(get(ref(db, `testing/workItems/${D}/user2`)));
});
await t('user reads own work items', async () => {
  await assertSucceeds(get(ref(as('user1'), `testing/workItems/${D}/user1`)));
});
await t('user adds own work item', async () => {
  await assertSucceeds(set(ref(as('user1'), `testing/workItems/${D}/user1/w9`), item('user1', 'w9')));
});
await t('user cannot add a work item for someone else', async () => {
  const db = as('user1');
  await assertFails(set(ref(db, `testing/workItems/${D}/user2/w9`), item('user2', 'w9')));
  await assertFails(set(ref(db, `testing/workItems/${D}/user1/w9`), item('user2', 'w9')));
});
await t('user cannot pick their own assigned environment', async () => {
  const db = as('user1');
  await assertFails(set(ref(db, `testing/workItems/${D}/user1/w9`), item('user1', 'w9', { assigned_environment: 'QA' })));
  await assertFails(update(ref(db, `testing/workItems/${D}/user1/w1`), { assigned_environment: 'QA' }));
});
await t('user edits own work item (keeps assigned env)', async () => {
  const db = as('user1');
  await assertSucceeds(update(ref(db, `testing/workItems/${D}/user1/w1`), { work_item_name: 'Bug 2', priority: 1, comments: 'hi' }));
});
await t('user cannot edit someone else\'s work item', async () => {
  await assertFails(update(ref(as('user1'), `testing/workItems/${D}/user2/w2`), { work_item_name: 'hacked' }));
});
await t('user deletes own work item, not others', async () => {
  const db = as('user1');
  await assertSucceeds(remove(ref(db, `testing/workItems/${D}/user1/w1`)));
  await assertFails(remove(ref(db, `testing/workItems/${D}/user2/w2`)));
});
await t('bad work item data is rejected', async () => {
  const db = as('user1');
  await assertFails(set(ref(db, `testing/workItems/${D}/user1/w9`), item('user1', 'w9', { priority: 5 })));
  await assertFails(set(ref(db, `testing/workItems/${D}/user1/w9`), item('user1', 'w9', { work_item_name: '' })));
  await assertFails(set(ref(db, `testing/workItems/${D}/user1/w9`), item('user1', 'w9', { date: '2026-12-03' })));
  await assertFails(set(ref(db, `testing/workItems/${D}/user1/w9`), item('user1', 'wX')));
});
await t('admin reads everything in testing', async () => {
  const db = as('admin1');
  await assertSucceeds(get(ref(db, `testing/workItems/${D}`)));
  await assertSucceeds(get(ref(db, 'testing/teamConfigs')));
  await assertSucceeds(get(ref(db, `testing/assignments/${D}`)));
});
await t('admin adds a work item for another user', async () => {
  await assertSucceeds(set(ref(as('admin1'), `testing/workItems/${D}/user2/w9`), item('user2', 'w9')));
});
await t('admin Generate: one update writes the list + everyone\'s assigned env', async () => {
  await assertSucceeds(update(ref(as('admin1'), 'testing'), {
    [`assignments/${D}`]: { list: [{ user_id: 'user1', assigned_environment: 'QA' }], generated_at: 1 },
    [`workItems/${D}/user1/w1/assigned_environment`]: 'QA',
    [`workItems/${D}/user2/w2/assigned_environment`]: 'WAITING - In Queue',
  }));
});
await t('admin Delete Assignments clears env on items', async () => {
  await assertSucceeds(update(ref(as('admin1'), 'testing'), {
    [`assignments/${D}`]: null,
    [`workItems/${D}/user1/w1/assigned_environment`]: null,
  }));
});
await t('admin manages microservices, environments, teams', async () => {
  const db = as('admin1');
  await assertSucceeds(update(ref(db, 'testing'), { 'microservices/ms2': { id: 'ms2', name: 'X', order: 2 }, 'environments/e2': { id: 'e2', name: 'QA-second', is_second: true, order: 2 } }));
  await assertSucceeds(set(ref(db, 'testing/teamConfigs/t2'), { id: 't2', team_name: 'RPM', allowed_users: ['user2'] }));
  await assertSucceeds(remove(ref(db, 'testing/microservices/ms1')));
});
await t('admin sets a user\'s team and display name; user cannot', async () => {
  await assertSucceeds(update(ref(as('admin1'), 'users/user2'), { team: 'MDM', displayName: 'User Two' }));
  await assertFails(update(ref(as('user1'), 'users/user1'), { team: 'RPM' }));
  await assertFails(update(ref(as('admin1'), 'users/user2'), { team: 'x'.repeat(61) }));
});
await t('settings (team-based, Teams webhook): admin only', async () => {
  await assertSucceeds(update(ref(as('admin1'), 'testing/settings'), { teamBased: true, teamsWebhook: 'https://example.invalid/hook' }));
  await assertFails(get(ref(as('user1'), 'testing/settings')));
  await assertFails(update(ref(as('user1'), 'testing/settings'), { teamBased: true }));
  await assertFails(update(ref(as('admin1'), 'testing/settings'), { teamBased: 'yes' }));
  await assertFails(update(ref(as('admin1'), 'testing/settings'), { teamsWebhook: 'http://plain' }));
  await assertFails(update(ref(as('admin1'), 'testing/settings'), { other: 1 }));
});
await t('Teams mention link on a user: admin sets a valid one only', async () => {
  const id = '8:orgid:00000000-0000-4000-8000-000000000001';
  await assertSucceeds(update(ref(as('admin1'), 'users/user2'), { teamsId: id, teamsName: 'User Two' }));
  await assertFails(update(ref(as('admin1'), 'users/user2'), { teamsId: 'someone@example.com' }));
  await assertFails(update(ref(as('admin1'), 'users/user2'), { teamsName: 'x'.repeat(81) }));
  await assertFails(update(ref(as('user1'), 'users/user1'), { teamsId: id }));
});
await t('admin moves a work item to another user', async () => {
  await assertSucceeds(update(ref(as('admin1'), 'testing'), {
    [`workItems/${D}/user1/w1`]: null,
    [`workItems/${D}/user2/w1`]: item('user2', 'w1', { team_name: 'RPM' }),
  }));
});
await t('Room Monitor still works for a normal user', async () => {
  const db = as('user1');
  await assertSucceeds(get(ref(db, 'state')));
  await assertSucceeds(update(ref(db, 'state'), { uidCounter: 5 }));
});

for (const [s, n] of results) console.log(s, n);
console.log(`${results.filter(r => r[0] === 'PASS').length}/${results.length} passed`);
await env.cleanup();
process.exit(results.every(r => r[0] === 'PASS') ? 0 : 1);
