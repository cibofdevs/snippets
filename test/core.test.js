import test from "node:test";
import assert from "node:assert/strict";
import * as C from "../src/lib/core.js";
import { sample } from "./fixtures.js";

test('sample data normalizes cleanly and has no secrets', () => {
  const s = C.normalize(sample());
  assert.equal(s.groups.length, 5);
  assert.ok(s.snippets.length > 10);
  for (const sn of s.snippets) assert.equal(C.looksSecret(sn.command), null, sn.name);
});

test('parseVars finds unique vars with defaults', () => {
  assert.deepEqual(C.parseVars('ssh {{user:ec2-user}}@{{host}} -p {{port: 22 }} {{host}}'), [
    { name: 'user', def: 'ec2-user' },
    { name: 'host', def: null },
    { name: 'port', def: '22' }
  ]);
  assert.deepEqual(C.parseVars('no vars here'), []);
});

test('fill uses values, then defaults', () => {
  const cmd = 'redis-cli -h {{host}} -p {{port:6379}}';
  assert.equal(C.fill(cmd, { host: 'r1' }), 'redis-cli -h r1 -p 6379');
  assert.equal(C.fill(cmd, { host: 'r1', port: '7000' }), 'redis-cli -h r1 -p 7000');
  assert.deepEqual(C.missingVars(cmd, {}), ['host']);
  assert.deepEqual(C.missingVars(cmd, { host: 'x' }), []);
});

test('initialValues prefers last used values', () => {
  const sn = { command: 'a {{x:1}} {{y}}', lastVars: { y: 'prev' } };
  assert.deepEqual(C.initialValues(sn), { x: '1', y: 'prev' });
});

test('multi-line shaping', () => {
  const cmd = 'cd /data/logs\n\n  tail -f app.log  \n';
  assert.deepEqual(C.splitLines(cmd), ['cd /data/logs', '  tail -f app.log']);
  assert.equal(C.toInsertText(cmd), 'cd /data/logs &&   tail -f app.log');
});

test('looksSecret flags common secrets but not variables', () => {
  assert.ok(C.looksSecret('mysql -h db -u root -pS3cret!'));
  assert.ok(C.looksSecret('curl -H "Authorization: Bearer abcdefghijkl123"'));
  assert.ok(C.looksSecret('git clone https://user:hunter2@github.com/x/y'));
  assert.ok(C.looksSecret('export API_KEY=abcd1234efgh'));
  assert.equal(C.looksSecret('mysql -h db -u root -p'), null);
  assert.equal(C.looksSecret('mysql -h db -u root -p{{password}}'), null);
  assert.equal(C.looksSecret('redis-cli -h r -p 6379'), null);
  assert.equal(C.looksSecret('export TOKEN={{token}}'), null);
});

test('isSensitiveVar matches secret-like names', () => {
  for (const n of ['password', 'db_pass', 'PWD', 'api_key', 'token', 'client_secret']) assert.ok(C.isSensitiveVar(n), n);
  for (const n of ['host', 'port', 'namespace', 'user']) assert.ok(!C.isSensitiveVar(n), n);
});

test('recordUse never remembers sensitive variable values', () => {
  const s = C.normalize({ groups: [], snippets: [{ id: 's1', command: 'x {{host}} {{db_password}}' }] });
  const next = C.recordUse(s, 's1', { host: 'h1', db_password: 'nope' });
  assert.deepEqual(next.snippets[0].lastVars, { host: 'h1' });
  assert.ok(next.snippets[0].updatedAt > 0);
});

test('search ranks name matches first and filters groups', () => {
  const s = C.normalize(sample());
  const ranked = C.rank(s, 'pod');
  assert.ok(ranked.length >= 1);
  assert.equal(ranked[0].snippet.name, 'Pods in namespace');
  assert.equal(ranked[0].group.name, 'Kubernetes');
  const secs = C.sections(s, '', 'g_db');
  assert.equal(secs.length, 1);
  assert.equal(secs[0].group.id, 'g_db');
  assert.equal(C.sections(s, 'definitely-not-there', 'all').length, 0);
});

test('normalize drops junk and fixes references', () => {
  const s = C.normalize({
    groups: [{ id: 'a', name: 'A' }, { id: 'a', name: 'dup id' }, { name: '' }, null],
    snippets: [{ command: '' }, { id: 'x', command: 'ls', groupId: 'missing', action: 'weird' }, 'junk']
  });
  assert.equal(s.groups.length, 2);
  assert.notEqual(s.groups[0].id, s.groups[1].id);
  assert.equal(s.snippets.length, 1);
  assert.equal(s.snippets[0].groupId, null);
  assert.equal(s.snippets[0].action, 'run');
  assert.equal(s.snippets[0].name, 'ls');
});

test('upsert, duplicate, delete', () => {
  let s = C.emptyState();
  const r = C.upsertSnippet(s, { id: undefined, name: 'one', command: 'echo 1' });
  assert.ok(r.snippet && r.snippet.id, 'new snippet gets an id even when id: undefined is passed');
  s = r.state;
  assert.equal(s.snippets.length, 1);
  s = C.upsertSnippet(s, { id: r.snippet.id, command: 'echo 2' }).state;
  assert.equal(s.snippets[0].command, 'echo 2');
  assert.equal(s.snippets[0].name, 'one');
  const d = C.duplicateSnippet(s, r.snippet.id);
  assert.equal(d.state.snippets.length, 2);
  assert.equal(d.snippet.name, 'one copy');
  assert.equal(C.deleteSnippet(d.state, r.snippet.id).snippets.length, 1);
});

test('groups: add, rename, move, delete moves snippets to ungrouped', () => {
  let s = C.emptyState();
  const a = C.addGroup(s, 'A'); s = a.state;
  const b = C.addGroup(s, 'B'); s = b.state;
  s = C.upsertSnippet(s, { command: 'ls', groupId: a.group.id }).state;
  s = C.updateGroup(s, a.group.id, { name: 'Alpha' });
  assert.equal(s.groups[0].name, 'Alpha');
  s = C.moveGroup(s, b.group.id, -1);
  assert.equal(s.groups[0].id, b.group.id);
  s = C.deleteGroup(s, a.group.id, null);
  assert.equal(s.groups.length, 1);
  assert.equal(s.snippets[0].groupId, null);
  assert.equal(C.counts(s)[C.UNGROUPED], 1);
});

test('export → import merge round-trips and matches groups by name', () => {
  const s = C.normalize(sample());
  const json = C.exportJSON(s);
  const parsed = JSON.parse(json);
  assert.equal(parsed.app, 'snippets');
  assert.ok(!('lastVars' in parsed.snippets[0]));

  const merged = C.importJSON(json, s, 'merge');
  assert.equal(merged.added, 0);
  assert.equal(merged.updated, s.snippets.length);
  assert.equal(merged.groupsAdded, 0);

  const other = C.normalize({ groups: [{ id: 'zz', name: 'databases' }, { id: 'nn', name: 'New One' }], snippets: [
    { id: 'n1', command: 'psql', groupId: 'zz' }, { id: 'n2', command: 'htop', groupId: 'nn' }] });
  const m2 = C.importJSON(JSON.stringify(other), s, 'merge');
  assert.equal(m2.added, 2);
  assert.equal(m2.groupsAdded, 1);
  assert.equal(m2.state.snippets.find((x) => x.id === 'n1').groupId, 'g_db');

  const rep = C.importJSON(JSON.stringify(other), s, 'replace');
  assert.equal(rep.state.snippets.length, 2);
  assert.throws(() => C.importJSON('{"nope":1}', s, 'merge'), /snippets/);
  assert.throws(() => C.importJSON('not json', s, 'merge'));
});

test('drop-down lists: parse entries, bind variables, apply picks', () => {
  const ssh = C.parseEntries('prod | host=10.0.0.5; port=22; user=ubuntu; key=~/.ssh/prod.pem\ndev | host=dev.local; port=2222; user=me; key=~/.ssh/dev');
  const os = C.parseEntries('ubuntu:24.04\nDebian | debian:12');
  assert.deepEqual(os[1], { label: 'Debian', values: { value: 'debian:12' } });
  assert.equal(C.entriesToText(os), 'ubuntu:24.04\nDebian | debian:12');
  const state = C.normalize({ lists: [{ name: 'ssh', entries: ssh }, { name: 'images', entries: os }], groups: [], snippets: [
    { id: 's1', command: 'ssh -i {{key@ssh}} -p {{port@ssh}} {{user@ssh}}@{{host@ssh}}', lastPicks: { ssh: 'dev' } },
    { id: 's2', command: 'docker run -it {{os@images}} {{shell:bash}}' },
  ] });
  const [s1, s2] = state.snippets;
  assert.deepEqual(C.parseVars(s1.command).map((v) => v.list), ['ssh', 'ssh', 'ssh', 'ssh']);
  assert.equal(C.bindings(s1.command, state.lists).length, 1);
  const picks = C.initialPicks(s1, state.lists);
  assert.equal(picks.ssh, 'dev');
  assert.equal(C.fill(s1.command, C.applyPicks(s1, state.lists, picks, {})), 'ssh -i ~/.ssh/dev -p 2222 me@dev.local');
  assert.equal(C.fill(s1.command, C.applyPicks(s1, state.lists, { ssh: 'prod' }, {})), 'ssh -i ~/.ssh/prod.pem -p 22 ubuntu@10.0.0.5');
  assert.equal(C.fill(s2.command, C.applyPicks(s2, state.lists, C.initialPicks(s2, state.lists), {})), 'docker run -it ubuntu:24.04 bash');
  // missing list -> plain text field
  assert.equal(C.bindings('x {{a@nope}}', state.lists).length, 0);
});

test('lists survive snippet edits, export/import and are managed by name', () => {
  let st = C.addList(C.emptyState(), 'images').state;
  st = C.updateList(st, 'images', { entries: C.parseEntries('alpine:3.20') });
  assert.equal(C.addList(st, 'images').list, null);
  st = C.upsertSnippet(st, { name: 'run', command: 'docker run {{os@images}}' }).state;
  assert.equal(st.lists.length, 1);
  const back = C.importJSON(C.exportJSON(st), C.emptyState(), 'merge').state;
  assert.equal(back.lists[0].entries[0].label, 'alpine:3.20');
  st = C.updateList(st, 'images', { name: 'bad name' });
  assert.equal(st.lists[0].name, 'images');
  assert.equal(C.deleteList(st, 'images').lists.length, 0);
});

test('the entry label can be used as a variable named label', () => {
  const state = C.normalize({ lists: [{ name: 'images', entries: C.parseEntries('Rocky 9 | rockylinux:9') }], groups: [], snippets: [
    { id: 's1', command: 'docker run --name {{label@images}} {{image@images}}' },
  ] });
  const [s1] = state.snippets;
  assert.equal(C.fill(s1.command, C.applyPicks(s1, state.lists, C.initialPicks(s1, state.lists), {})), 'docker run --name Rocky 9 rockylinux:9');
});

test('{{name:@list.field}} defaults a text variable from the picked entry and stops following once edited', () => {
  const state = C.normalize({ lists: [{ name: 'images', entries: C.parseEntries('rocky9 | rockylinux:9\nubuntu | ubuntu:24.04') }], groups: [], snippets: [
    { id: 's1', command: 'docker run --name {{name:@images.label}} {{image@images}}' },
  ] });
  const [s1] = state.snippets;
  assert.deepEqual(C.parseVars(s1.command).map((v) => [v.name, v.def, v.from && v.from.field]), [['name', null, 'label'], ['image', null, undefined]]);
  assert.equal(C.bindings(s1.command, state.lists)[0].vars.join(), 'image');
  assert.equal(C.initialValues(s1).name, '');
  const v0 = C.applyPicks(s1, state.lists, { images: 'rocky9' }, C.initialValues(s1));
  assert.equal(C.fill(s1.command, v0), 'docker run --name rocky9 rockylinux:9');
  const v1 = C.applyPicks(s1, state.lists, { images: 'ubuntu' }, v0);
  assert.equal(C.fill(s1.command, v1), 'docker run --name ubuntu ubuntu:24.04');
  const v2 = C.applyPicks(s1, state.lists, { images: 'rocky9' }, Object.assign({}, v1, { name: 'postgres' }), new Set(['name']));
  assert.equal(C.fill(s1.command, v2), 'docker run --name postgres rockylinux:9');
});
