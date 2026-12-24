import assert from 'node:assert/strict';
import {readFile, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {generateKeyPairSync} from 'node:crypto';
import test from 'node:test';
import {assets} from '../build.mjs';
import {buildDemandPackage} from '../scripts/demand-package.mjs';
import {demandPackageFixture} from '../scripts/demand-package-fixture.mjs';
import {assertFocusCompatibility, productionRequest, productionPassport, pendingAddressChanges, productionRanges, readProductionInput} from '../scripts/production-input.mjs';
import {publishDaily, waitForPublication, assertDailyFiles, updateDemand} from '../scripts/update-demand.mjs';
import {project, sha256} from '../scripts/projection.mjs';
import {sourceLabel, validateSnapshot} from '../source.js';
import {assemble} from '../scripts/release.mjs';
import {candidateCopy, focusDay, withActiveFocus} from '../model.js';
import {attachLocations} from '../locations.js';

async function productionFixture() {
  const f = await demandPackageFixture();
  const passport = {...f.passport, kind: 'production', sourceDateKind: 'accepted', sourceSnapshotId: f.passport.id,
    rawDigest: 'f'.repeat(64), geo: []};
  const input = {...f.input, passportGrid: [['Маркер', 'Паспорт'], [f.request.request_id, JSON.stringify(passport)]]};
  return {...f, passport, input};
}

test('only a UUID from main can request production; stale or trial passports fail', async () => {
  const f = await productionFixture();
  const env = {GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main'};
  const event = {ref: 'main', inputs: {request_id: f.request.request_id}};
  assert.equal(productionRequest(event, env), f.request.request_id);
  for (const bad of [{...event, inputs: {...event.inputs, book: 'private'}}, {...event, ref: 'feature'},
    {...event, inputs: {request_id: 'x'}}]) assert.throws(() => productionRequest(bad, env));
  assert.throws(() => productionRequest(event, {...env, GITHUB_EVENT_NAME: 'pull_request'}));
  assert.equal(productionPassport(f.input.passportGrid, f.request.request_id, f.now).kind, 'production');
  for (const changed of [{kind: 'preview'}, {sourceDateKind: 'hrm'}, {rawDigest: 'x'}, {sourceSnapshotId: 'x'},
    {geo: f.passport.geo.concat({})}, {acceptedAt: '2026-11-20T09:00:00Z'}]) {
    assert.throws(() => productionPassport([f.input.passportGrid[0], [f.request.request_id,
      JSON.stringify({...f.passport, ...changed})]], f.request.request_id, f.now));
  }
  assert.throws(() => productionPassport(f.input.passportGrid, f.request.request_id, new Date('2026-11-21T01:00:00Z')));
});

test('superfocus rollout supports client-first staging and rejects both incompatible releases', () => {
  const client = {'index.html': Buffer.from('<meta name="vv-focus-protocol" content="1">')};
  const legacy = {'index.html': Buffer.from('<html lang="ru">')};
  assert.doesNotThrow(() => assertFocusCompatibility(client, {}, {}));
  assert.doesNotThrow(() => assertFocusCompatibility(client, {focusProtocol: 1}, {focusPeriods: []}));
  assert.throws(() => assertFocusCompatibility(legacy, {}, {focusPeriods: []}), /Карта ещё не поддерживает/);
  assert.throws(() => assertFocusCompatibility(client, {focusProtocol: 1}, {}), /Рабочий скрипт не передал даты/);
});

test('production builds a complete protected release, and changed addresses lose old coordinates', async t => {
  const f = await productionFixture();
  // The live baseline now uses dated focus flags. Sign the actual empty period list too.
  const signature = project(f.input.points, 'agent').signature;
  f.input.passportGrid[1][1] = JSON.stringify({...f.passport, focusPeriods: [], digest: sha256(signature+'\n[]')});
  const parent = await mkdtemp(join(tmpdir(), 'vv-oneclick-'));
  t.after(() => rm(parent, {recursive: true, force: true}));
  const coordinates = {'999001': {city: 'Москва', address: 'Старый адрес', xy: [55.75, 37.62]},
    '999002': {city: 'Москва', address: 'Москва, Тестовая улица 2', xy: [55.8, 37.6]}};
  assert.deepEqual(pendingAddressChanges(f.input.points, coordinates),
    [{id: '999001', city: 'Москва', address: 'Москва, Тестовая улица 1', status: 'pending'}]);
  const report = await buildDemandPackage({...f, input: () => f.input, mode: 'production', folder: join(parent, 'release')});
  assert.equal(report.status, 'READY_FOR_REVIEW');
  assertDailyFiles(report.previousFiles, report.files);
  const snapshot = JSON.parse(await readFile(join(parent, 'release/release/demand.json')));
  assert.equal(snapshot.sourceDateKind, 'accepted');
  assert.equal(snapshot.focusProtocol, 1);
  assert.equal(snapshot.acceptedAt, f.passport.acceptedAt);
  assert.equal(validateSnapshot(snapshot), snapshot);
  assert.match(sourceLabel(snapshot).value, /20\.11\.2026 11:00 МСК/);
  assert.equal(sourceLabel(snapshot).label, 'Обновлено');
  assert.match(sourceLabel(snapshot).title, /Дата формирования/);
  assert.equal(sourceLabel({sourceDate: '20.11.2026'}).label, 'Потребность на');
  assert.throws(() => validateSnapshot({...snapshot, acceptedAt: '2026-11-21T00:00:00Z'}));
  const wrong = {...report.files, 'app.js': '0'.repeat(64)};
  assert.throws(() => assertDailyFiles(report.previousFiles, wrong), /интерфейс/);
});

function mockGithub({committed = false, moved = false} = {}) {
  const previous = Object.fromEntries(assets.map(name => [name, sha256(Buffer.from('old:' + name))]));
  const files = Object.fromEntries(assets.map(name => [name, Buffer.from(['demand.json', 'publication.json'].includes(name) ? 'new:' + name : 'old:' + name)]));
  const release = Object.fromEntries(assets.map(name => [name, sha256(files[name])]));
  const calls = [];
  const api = async (path, body, method) => {
    calls.push({path, body, method});
    if (path === 'git/ref/heads/main') return {object: {sha: moved ? 'other' : 'head'}};
    if (path === 'git/commits/head') return {tree: {sha: 'tree'}};
    if (path.startsWith('git/trees/tree')) return {tree: assets.map(path => ({path, sha: path, mode: '100644', type: 'blob'}))};
    if (path.startsWith('git/blobs/')) {
      const name = path.slice('git/blobs/'.length);
      return {encoding: 'base64', content: (committed ? files[name] : Buffer.from('old:' + name)).toString('base64')};
    }
    if (path === 'git/blobs') return {sha: 'blob'};
    if (path === 'git/trees') return {sha: 'new-tree'};
    if (path === 'git/commits') return {sha: 'new-head'};
    if (path === 'git/refs/heads/main') { assert.equal(body.force, false); return {}; }
    if (path === 'pages/builds') return {status: 'queued'};
    throw Error('Unexpected API path: ' + path);
  };
  return {previous, release, files, api, calls, expectedHead: 'head', requestId: 'request'};
}

test('publication uses only data blobs and explicitly builds Pages; retry resumes the same commit', async () => {
  const f = mockGithub();
  assert.equal((await publishDaily(f)).commit, 'new-head');
  assert.deepEqual(f.calls.find(c => c.path === 'git/trees').body.tree.map(x => x.path), ['demand.json', 'publication.json']);
  assert.equal(f.calls.at(-1).path, 'pages/builds');
  const resumed = mockGithub({committed: true});
  assert.equal((await publishDaily(resumed)).resumed, true);
  assert.equal(resumed.calls.some(c => c.body && c.path.startsWith('git/')), false);
  assert.equal(resumed.calls.at(-1).path, 'pages/builds');
  const moved = mockGithub({moved: true});
  await assert.rejects(publishDaily(moved), /main изменился/);
  assert.equal(moved.calls.length, 1);
});

test('public verification never returns success for an incomplete or changing publication', async () => {
  const f = await demandPackageFixture();
  const manifest = {};
  for (const name of assets) manifest[name] = sha256(Buffer.from(await (await f.fetcher(new URL(name, 'https://example.org/vv-agent-map/'))).arrayBuffer()));
  await waitForPublication(manifest, f.fetcher, async () => {}, 1);
  await assert.rejects(waitForPublication(manifest, url => new URL(url).pathname.endsWith('demand.json') ?
    new Response('{}') : f.fetcher(url), async () => {}, 2), /Публикация не подтверждена/);
});

async function appsScript() {
  const projection = await readFile(new URL('../automation/Projection.gs', import.meta.url), 'utf8');
  const addon = await readFile(new URL('../automation/UnifiedDemand.gs', import.meta.url), 'utf8');
  const ctx = {};
  runInNewContext(projection + '\n' + addon, ctx);
  return ctx;
}

test('superfocus reads rows beyond 500, validates numeric rates and preserves a preceding positive wave', async () => {
  const c = await appsScript();
  c.Date = Date;
  c.Utilities = {formatDate: value => focusDay(value)};
  const day = Date.now(), shifted = days => new Date(day + days * 86400000);
  const grid = [['ID ТТ', 'Точка', 'Регион', 'ЦД-1', 'Бонус 100зз', 'Итого агенту', 'Период с', 'Период по', 'Волна'],
    ...Array.from({length:500},() => []),
    ...[[123,12345,-2,2],[123,0,-1,3],[123,54321,1,4],[321,67890,-4,-1]].map(([id, rate, from, to]) =>
      [id, 'ТТ', 'Москва', 15000, rate, 15000 + rate, shifted(from), shifted(to), ''])];
  const book = {getSheetByName(name) {
    assert.equal(name, 'Периоды 100зз');
    return {getLastRow: () => grid.length + 2, getRange(...range) {
      assert.deepEqual(range,[3,1,grid.length,9]); return {getValues: () => grid};
    }};
  }};
  const sourceDate = focusDay(new Date(day)).split('-').reverse().join('.');
  assert.deepEqual(JSON.parse(JSON.stringify(c.vvUpdateFocusPeriods_(c.vvUpdateFocusMatrix_(book),sourceDate))), [
    ['123', focusDay(shifted(-2)), focusDay(shifted(2))],
    ['123', focusDay(shifted(1)), focusDay(shifted(4))],
  ]);
  grid.at(-1)[4] = '10 000 ₽';
  assert.throws(() => c.vvUpdateFocusMatrix_(book),/ставки.*строке 507/);
});

test('signed superfocus dates apply only to eligible roles and expire at Moscow midnight', async () => {
  const f = await productionFixture();
  const points = f.input.points;
  points[4][1] = 'Да';
  points[4][10] = '7500';
  points[4][15] = 'Медкнижка обязательна · Вознаграждение КА: 12345 ₽';
  const focusPeriods = [['999001','2026-11-18','2026-11-20'],['999001','2026-11-20','2026-11-21']];
  const signature = project(points, 'agent').signature;
  const passport = {...f.passport, focusPeriods, digest: sha256(signature+'\n'+JSON.stringify(focusPeriods))};
  const build = value => assemble(value, points, f.input.cities, {}, {sourceDate:'18.11.2026'}, null, f.now).snapshot;
  const snapshot = build(passport);
  const point = snapshot.points[0];
  assert.deepEqual(point.roles[0].focusPeriods, focusPeriods.map(row=>row.slice(1)));
  assert.equal(point.roles[1].focusPeriods, undefined);
  assert.deepEqual(point.roles[0].income, {min:7500,max:7500});
  assert.equal(point.roles[0].conditions,'Медкнижка обязательна');
  assert.doesNotMatch(JSON.stringify(snapshot), /12345|Вознаграждение КА/u);
  assert.doesNotMatch(candidateCopy(point,{...point.roles[0],conditions:points[4][15]}), /12345|Вознаграждение КА/u);
  const active = time => withActiveFocus(snapshot.points, focusDay(new Date(time)), snapshot.sourceDate)[0].roles.map(role=>role.superFocus);
  assert.deepEqual(active('2026-11-21T20:59:59Z'),[true,false]);
  assert.deepEqual(active('2026-11-21T21:00:00Z'),[false,false]);
  assert.throws(()=>build({...passport,focusPeriods:[...focusPeriods,['999002','2026-11-20','2026-11-30']]}),/Витрины не совпали/);
});

test('menu consent is required before locking or modifying any shared update state', async () => {
  for (const command of ['vvUpdateDemand', 'vvCheckDemandUpdate']) {
    const c = await appsScript();
    c.ScriptApp = {AuthMode: {FULL: 'full'}, requireScopes(mode, scopes) {
      assert.equal(mode, 'full');
      assert.equal(scopes.length, 1);
      assert.equal(scopes[0], 'https://www.googleapis.com/auth/spreadsheets');
      throw Error('Google consent prompt');
    }};
    c.vvUpdateLocked_ = () => assert.fail('Consent must precede shared state access');
    assert.throws(() => c[command](), /Google consent prompt/);
  }
});

async function workerFixture() {
  const c = await appsScript(), props = new Map([[c.VV_UPDATE.worker, 'owner-trigger'],
    [c.VV_UPDATE.heartbeat, String(Date.now())]]);
  c.PropertiesService = {getScriptProperties: () => ({
    getProperty: key => props.get(key) || null,
    setProperty(key, value) { props.set(key, value); }, deleteProperty(key) { props.delete(key); }
  })};
  c.ScriptApp = {AuthMode: {FULL: 'full'}, requireScopes() {}};
  c.LockService = {getScriptLock: () => ({tryLock: () => true, releaseLock() {}})};
  c.vvUpdateBook_ = () => ({}); c.vvUpdateFull_ = () => 'raw-digest';
  c.vvUpdateStatus_ = (_, state) => state;
  c.vvUpdateBookId_ = () => 'copy'; c.vvUpdateFocusMatrix_ = () => [];
  c.vvUpdatePayout_ = () => {}; c.vvUpdateProjectionDigest_ = () => 'view-digest';
  let uuid = 0;
  c.Utilities = {getUuid: () => 'uuid-' + (++uuid), formatDate: () => '06.12.2026'};
  return {c, props};
}

test('operator menu queues once without accessing external books, network or triggers', async () => {
  const {c, props} = await workerFixture();
  c.SpreadsheetApp = {openById() { assert.fail('Operator cannot edit external books'); }};
  c.UrlFetchApp = {fetch() { assert.fail('Operator cannot call GitHub'); }};
  c.ScriptApp.newTrigger = () => assert.fail('Operator must not install a trigger');
  c.vvUpdateLocked_ = () => assert.fail('Operator must not run the publisher');
  const first = c.vvUpdateDemand(), queue = props.get(c.VV_UPDATE.queue);
  assert.equal(first.stage, 'В очереди'); assert.ok(!first.announcement);
  assert.equal(c.vvUpdateDemand().marker, first.marker);
  assert.equal(c.vvCheckDemandUpdate().marker, first.marker);
  assert.equal(props.get(c.VV_UPDATE.queue), queue);
});

test('only the registered owner trigger processes requests; idle ticks and old triggers do nothing', async () => {
  const {c, props} = await workerFixture();
  let calls = 0;
  c.vvUpdateLocked_ = (start, queue) => { calls++; assert.equal(start, true); assert.equal(queue.rawDigest, 'raw-digest'); };
  c.vvUpdateDemand();
  c.vvContinueDemandUpdate(); c.vvContinueDemandUpdate({triggerUid: 'old-operator-trigger'});
  assert.equal(calls, 0);
  c.vvContinueDemandUpdate({triggerUid: 'owner-trigger'}); assert.equal(calls, 1);
  props.delete(c.VV_UPDATE.queue);
  props.set(c.VV_UPDATE.state, JSON.stringify({done: true, runId: 123, success: false}));
  c.vvContinueDemandUpdate({triggerUid: 'owner-trigger'}); assert.equal(calls, 1);
});

test('worker claims a queue under lock once and refuses HRM changed after the click', async () => {
  const {c, props} = await workerFixture();
  c.vvUpdateDemand(); const request = JSON.parse(props.get(c.VV_UPDATE.queue));
  let preflights = 0;
  c.vvUpdateApi_ = () => { preflights++; return {}; };
  c.vvUpdateFull_ = () => 'changed-input';
  c.refreshDemand = () => assert.fail('Changed HRM must be rejected before acceptance');
  const result = c.vvUpdateLocked_(true, request);
  assert.equal(result.done, true); assert.match(result.message, /HRM FULL изменился после/);
  assert.equal(props.has(c.VV_UPDATE.queue), false);
  c.vvUpdateLocked_(true, request); assert.equal(preflights, 0);
});

test('lock contention leaves the owner request queued for the next tick', async () => {
  const {c, props} = await workerFixture();
  c.vvUpdateDemand(); const queue = props.get(c.VV_UPDATE.queue);
  c.LockService = {getScriptLock: () => ({tryLock: () => false})};
  c.vvContinueDemandUpdate({triggerUid: 'owner-trigger'});
  assert.equal(props.get(c.VV_UPDATE.queue), queue);
});

test('operator check never resumes publication under the operator identity', async () => {
  const {c, props} = await workerFixture();
  props.set(c.VV_UPDATE.state, JSON.stringify({marker: 'pending', done: false, stage: 'Сверка витрин'}));
  c.vvUpdateAdvance_ = () => assert.fail('Only owner may advance');
  assert.equal(c.vvCheckDemandUpdate().marker, 'pending');
  assert.equal(c.vvUpdateDemand().marker, 'pending');
  assert.equal(props.has(c.VV_UPDATE.queue), false);
});

test('operator-to-owner handoff runs the real preparation and dispatches once', async () => {
  const {c, props} = await workerFixture();
  let actor = 'operator', posts = 0;
  const ownerOnly = () => assert.equal(actor, 'owner');
  c.vvUpdateApi_ = (path, body) => { ownerOnly(); if (body) posts++; return {}; };
  const book = {getSheetByName: () => ({getLastRow: () => 1, getRange: () => ({getValue: () => 'source', setValue: ownerOnly})})};
  c.vvUpdateBook_ = () => book;
  c.SpreadsheetApp = {setActiveSpreadsheet: ownerOnly, flush: ownerOnly, openById: ownerOnly};
  c.refreshDemand = ownerOnly; c.vvUpdateControl_ = ownerOnly;
  c.vvUpdateViews_ = () => { ownerOnly(); return {}; };
  c.vvUpdateFreeze_ = ownerOnly; c.vvUpdateFindRun_ = () => { ownerOnly(); return null; };
  c.vvUpdateDemand(); assert.equal(posts, 0);
  actor = 'owner'; c.vvContinueDemandUpdate({triggerUid: 'owner-trigger'});
  assert.equal(posts, 1); assert.equal(props.has(c.VV_UPDATE.queue), false);
  c.vvContinueDemandUpdate({triggerUid: 'owner-trigger'}); assert.equal(posts, 1);
  actor = 'operator'; c.vvCheckDemandUpdate(); assert.equal(posts, 1);
});

test('failed cloud reconciliation is queued and executed by owner without a new dispatch', async () => {
  const {c, props} = await workerFixture();
  props.set(c.VV_UPDATE.state, JSON.stringify({marker: 'existing', done: true, runId: 123, dispatchAttempted: true, success: false}));
  let advanced = 0;
  c.vvUpdateAdvance_ = (_, state) => { advanced++; assert.equal(state.runId, 123); return state; };
  c.vvUpdateApi_ = () => assert.fail('No new preflight or dispatch');
  c.vvCheckDemandUpdate(); assert.equal(advanced, 0);
  assert.equal(JSON.parse(props.get(c.VV_UPDATE.queue)).kind, 'check');
  c.vvContinueDemandUpdate({triggerUid: 'owner-trigger'});
  assert.equal(advanced, 1); assert.equal(props.has(c.VV_UPDATE.queue), false);
});

test('stale worker and invalid HRM do not report a successful update', async () => {
  const {c, props} = await workerFixture();
  props.set(c.VV_UPDATE.heartbeat, String(Date.now() - 11 * 60000));
  assert.equal(c.vvUpdateDemand().stage, 'Ожидание обработчика');
  props.delete(c.VV_UPDATE.queue);
  c.vvUpdateFull_ = () => { throw Error('HRM FULL пуст'); };
  const state = c.vvUpdateDemand();
  assert.equal(state.stage, 'Ошибка'); assert.equal(state.done, true);
  assert.equal(state.message, 'HRM FULL пуст'); assert.ok(!state.announcement);
  assert.equal(props.has(c.VV_UPDATE.queue), false);
});

test('owner installation registers one canonical worker and replaces only its own old trigger', async () => {
  const {c, props} = await workerFixture(); let deleted = [], preflight = 0;
  c.vvUpdateBookId_ = () => 'configured'; c.vvUpdateApi_ = () => { preflight++; };
  const trigger = id => ({getUniqueId: () => id, getHandlerFunction: () => 'vvContinueDemandUpdate'});
  const created = trigger('new-owner');
  const builder = {timeBased() { return this; }, everyMinutes(n) { assert.equal(n, 1); return this; }, create: () => created};
  c.ScriptApp.newTrigger = name => { assert.equal(name, 'vvContinueDemandUpdate'); return builder; };
  c.ScriptApp.getProjectTriggers = () => [created, trigger('old-owner')];
  c.ScriptApp.deleteTrigger = t => deleted.push(t.getUniqueId());
  c.vvInstallDemandWorker(); assert.equal(preflight, 1);
  assert.equal(props.get(c.VV_UPDATE.worker), 'new-owner'); assert.deepEqual(deleted, ['old-owner']);
  assert.equal(props.has(c.VV_UPDATE.queue), false);
});

test('permission errors use fixed actionable text without leaking original exceptions', async () => {
  const c = await appsScript();
  const message = c.vvUpdateErrorMessage_(Error('Permission denied: private-book-id secret-token'));
  assert.match(message, /Нет прав на изменение служебной витрины/);
  assert.doesNotMatch(message, /private-book|secret-token/);
});

test('invalid new data never inherits a completed request or corrupts its success', async () => {
  for (const success of [true, false]) {
    const c = await appsScript();
    const previous = {marker: 'old-request', id: 'old-snapshot', runId: 123, done: true,
      dispatchAttempted: true, success, announcement: 'Previous release', phase: 'Отправка запроса'};
    const before = JSON.stringify(previous);
    let stored = previous, refreshes = 0, calls = 0;
    c.LockService = {getScriptLock: () => ({tryLock: () => true, releaseLock() {}})};
    c.vvUpdateBook_ = () => ({}); c.vvUpdateReadState_ = () => stored;
    c.vvUpdateSave_ = value => { stored = value; };
    c.vvUpdateStatus_ = (_, value) => value;
    c.vvUpdateFreshness_ = () => {};
    c.vvUpdateStopSchedule_ = () => {};
    c.refreshDemand = () => { refreshes++; };
    c.vvUpdateApi_ = () => assert.fail('Invalid input must never reach GitHub');
    c.vvUpdateFull_ = () => { calls++; throw Error('HRM FULL пуст'); };
    for (let n = 0; n < 2; n++) {
      const failed = c.vvUpdateLocked_(true);
      assert.equal(failed.done, true); assert.equal(failed.stage, 'Ошибка');
      assert.equal(failed.marker, undefined); assert.equal(failed.runId, undefined);
      assert.equal(failed.success, undefined); assert.equal(failed.dispatchAttempted, undefined);
      assert.match(failed.message, /HRM FULL пуст/);
    }
    assert.equal(JSON.stringify(previous), before);
    assert.equal(refreshes, 0); assert.equal(calls, 2);
  }
});

test('a later successful preflight accepts fresh HRM and creates a new UUID', async () => {
  const c = await appsScript();
  let stored = {done: true, stage: 'Не запущено'}, refreshed = 0;
  c.LockService = {getScriptLock: () => ({tryLock: () => true, releaseLock() {}})};
  const book = {getSheetByName: name => {
    assert.equal(name, 'Снимки'); return {getLastRow: () => 10, getRange: () => ({getValue: () => 'fresh-source'})};
  }};
  c.vvUpdateBook_ = () => book; c.vvUpdateReadState_ = () => stored;
  c.vvUpdateSave_ = value => { stored = value; };
  c.vvUpdateApi_ = () => ({}); c.vvUpdateFull_ = () => 'fresh-digest';
  c.SpreadsheetApp = {setActiveSpreadsheet() {}, flush() {}, openById() {}};
  c.vvUpdateBookId_ = () => 'copy'; c.vvUpdateFocusMatrix_ = () => []; c.vvUpdatePayout_ = () => {};
  c.refreshDemand = () => { refreshed++; }; c.vvUpdateControl_ = () => {};
  const uuids = ['new-request', 'new-snapshot'];
  c.Utilities = {formatDate: () => '05.12.2026', getUuid: () => uuids.shift()};
  c.vvUpdateStatus_ = (_, value) => value; c.vvUpdateSchedule_ = () => {};
  c.vvUpdateAdvance_ = (_, value) => value;
  const result = c.vvUpdateLocked_(true);
  assert.equal(refreshed, 1); assert.equal(result.marker, 'new-request');
  assert.equal(result.sourceSnapshotId, 'fresh-source'); assert.equal(result.rawDigest, 'fresh-digest');
  assert.equal(result.done, false); assert.equal(result.dispatchAttempted, undefined);
});

test('network diagnostics classify permission and quota failures without exposing exception content', async () => {
  const c = await appsScript();
  for (const [cause, code] of [
    ['You do not have permission to call UrlFetchApp.fetch', 'OAUTH'],
    ['URL not allowed by your admin', 'POLICY'],
    ['Service invoked too many times: urlfetch', 'QUOTA'],
    ['Invalid argument: header', 'ARGUMENT'],
    ['Socket timeout', 'NETWORK']
  ]) {
    const error = c.vvUpdateFetchError_(Error(cause + ' Bearer private-token https://private.invalid'), false);
    assert.equal(error.fetchCode, code);
    assert.ok(!error.message.includes('private-token')); assert.ok(!error.message.includes('private.invalid'));
    assert.match(error.message, /не отправлялся/);
  }
  assert.match(c.vvUpdateFetchError_(Error('timeout'), true).message, /UUID.*повторная отправка не выполняется/);
});

test('a missing directory entry is advisory, while invalid data still blocks acceptance', async () => {
  const c = await appsScript();
  const control = Array.from({length: 18}, () => ['', '0']);
  control[1][1] = 'Снимок принят; есть замечания к справочнику';
  control[12] = ['ТТ без справочника', '2'];
  const book = {getSheetByName: () => ({getRange: () => ({getDisplayValues: () => control})})};
  assert.doesNotThrow(() => c.vvUpdateControl_(book));
  control[11] = ['Строк без города', '1'];
  assert.throws(() => c.vvUpdateControl_(book), /Строк без города/);
});

test('a missing address is listed once despite multiple roles, and old coordinates are kept but never used', async () => {
  const c = await appsScript(), f = await productionFixture();
  const points = f.input.points;
  const original = points[4].slice();
  points[4][4] = 'Адрес уточняется';
  points[5][4] = '—';
  points.push(points[6].map((value, i) => ({4: '', 5: 'Авто-курьер', 7: '0'})[i] ?? value));
  assert.equal(c.vvUpdateLocationWarning_(c.vvUpdateMissingAddresses_(points)), 'Без адреса: №999001');
  const coordinates = {'999001': {city: 'Москва', address: original[4], xy: [55.75, 37.62]}};
  assert.deepEqual(pendingAddressChanges(points, coordinates), []);
  const build = rows => assemble({...f.passport, digest: sha256(project(rows, 'agent').signature)},
    rows, f.input.cities, coordinates, {sourceDate: f.passport.sourceDate}, null, f.now);
  const release = build(points);
  assert.equal(release.snapshot.points[0].address, '');
  assert.equal(release.coordinates['999001'], coordinates['999001']);
  assert.equal(attachLocations(release.snapshot.points, coordinates)[0].location.xy, null);
  assert.deepEqual(release.snapshot.locationIssues, [['999001', 'missing'], ['999002', 'unverified']]);
  assert.deepEqual(release.totals, {points: 2, roles: 3, deficit: 10, mapped: 0});
  points[4] = original;
  assert.equal(c.vvUpdateLocationWarning_(c.vvUpdateMissingAddresses_(points)), '');
  assert.equal(build(points).totals.mapped, 1);
});

test('the sheet checks changed role conditions, not just totals; a dash focus is normalized', async () => {
  const c = await appsScript(), f = await productionFixture();
  const points = f.input.points.map(r => r.slice());
  points[4][1] = '—';
  const work = [...points.slice(0, 3), [], ...points.slice(3)];
  const views = c.vvUpdateCompare_(work, points, f.input.cities, points, f.input.cities, f.passport.sourceDate);
  assert.equal(views.points[4][1], '');
  assert.equal(project(views.points, 'agent').deficit, 10);
  const changed = points.map(r => r.slice()); changed[4][13] = '18';
  assert.throws(() => c.vvUpdateCompare_(work, changed, f.input.cities, points, f.input.cities, f.passport.sourceDate), /условия ролей/);
  const changedNeed = points.map(r => r.slice()); changedNeed[4][7] = 4;
  assert.throws(() => c.vvUpdateCompare_(work, changedNeed, f.input.cities, points, f.input.cities, f.passport.sourceDate), /пересчёт/);
});

test('an uncertain dispatch is persisted before POST and is never blindly repeated', async () => {
  const c = await appsScript();
  const state = {marker: 'request', requestedAt: new Date().toISOString(), rawDigest: 'full', tablesReady:true, digest:'view'};
  let posts = 0, savedBeforePost = false;
  c.vvUpdateFull_ = () => 'full'; c.vvUpdateViews_ = () => ({}); c.vvUpdateFreeze_ = () => {};
  c.vvUpdatePayout_ = () => {}; c.vvUpdateProjectionDigest_ = () => 'view';
  c.vvUpdateFindRun_ = () => null; c.vvUpdateStatus_ = (_, s) => s;
  c.vvUpdateSave_ = s => { savedBeforePost = Boolean(s.dispatchAttempted); return s; };
  c.vvUpdateApi_ = () => { posts++; assert.ok(savedBeforePost); throw Error('Uncertain transport'); };
  assert.throws(() => c.vvUpdateAdvance_({}, state), /Uncertain/);
  assert.equal(state.dispatchAttempted, true);
  c.vvUpdateAdvance_({}, state);
  assert.equal(posts, 1);
  assert.equal(state.runId, null);
});

test('401 and a temporary GitHub outage leave tables and Telegram ready, with a map-only retry', async () => {
  for (const httpStatus of [401,503]) {
    const {c, props} = await workerFixture();
    const source = 'accepted-hrm';
    let updateCount = 0, telegram = '', posts = 0, apiHealthy = false;
    const book = {getSheetByName: name => ({getLastRow: () => 10, getRange: () => ({
      getValue: () => source, setValue(value) { assert.equal(name,'Telegram'); telegram = value; }
    })})};
    c.vvUpdateBook_ = () => book;
    c.SpreadsheetApp = {openById() {}, setActiveSpreadsheet() {}, flush() {}};
    c.refreshDemand = () => { updateCount++; }; c.vvUpdateControl_ = () => {};
    c.vvUpdateViews_ = () => ({waveMessage:'Волна проверена', matrix:[], missingAddresses:[['999001','missing']]});
    c.vvUpdateFreeze_ = () => {};
    function failure() { return Object.assign(Error('GitHub вернул HTTP ' + httpStatus), {httpStatus}); }
    c.vvUpdateFindRun_ = () => { if (!apiHealthy && httpStatus === 503) throw failure(); };
    c.vvUpdateApi_ = (path, body) => {
      assert.equal(path, c.VV_UPDATE.workflow + '/dispatches');
      assert.ok(body.inputs.request_id);
      posts++;
      if (!apiHealthy) throw failure();
      return {};
    };
    const tick = () => c.vvContinueDemandUpdate({triggerUid:'owner-trigger'});
    const read = () => JSON.parse(props.get(c.VV_UPDATE.state));
    c.vvUpdateDemand(); tick(); tick(); tick();
    const before = read();
    assert.equal(before.stage, 'Частично готово');
    assert.equal(before.tablesReady, true);
    assert.equal(before.done, true);
    assert.equal(before.sourceSnapshotId, source);
    assert.equal(telegram, 'Волна проверена');
    assert.equal(before.locationWarning, 'Без адреса: №999001');
    assert.match(before.announcement, /docs\.google\.com.*copy\/edit/);
    assert.match(before.announcement, /Обновление карты пока недоступно/);
    assert.equal(updateCount, 1);
    apiHealthy = true;
    c.vvRetryDemandMap(); tick();
    const latest = read();
    assert.equal(latest.id, before.id);
    assert.equal(latest.acceptedAt, before.acceptedAt);
    assert.equal(latest.sourceSnapshotId, source);
    assert.notEqual(latest.marker, before.marker);
    assert.equal(latest.dispatchAttempted, true);
    assert.equal(updateCount, 1);
    assert.equal(posts, httpStatus === 401 ? 2 : 1);
  }
});

test('table verification rejects wrong focus flags and rates despite matching HRM totals', async () => {
  const c = await appsScript();
  const rates = new Map([['5818',{rate:10000}]]);
  function grid(header, value) { return [[],[],[],['ID ТТ',header],['5818',value],['9928','—']]; }
  c.vvUpdateCheckFocus_(grid('Бонус 100зз','+ 10 000 ₽'), grid('Супер фокус','Да'), rates);
  assert.throws(() => c.vvUpdateCheckFocus_(grid('Бонус 100зз','+ 5 000 ₽'), grid('Супер фокус','Да'), rates),/база знаний.*5818/);
  assert.throws(() => c.vvUpdateCheckFocus_(grid('Бонус 100зз','+ 10 000 ₽'), grid('Супер фокус','—'), rates),/агентская таблица.*5818/);
});

test('frozen snapshots discard retained currency formats and verify display values before committing a passport', async () => {
  for (const corrupt of [false, true]) {
    const c = await appsScript(), f = await productionFixture();
    const sheets = new Map(), writes = [];
    const makeSheet = name => {
      let format = 'currency', values;
      const range = {
        setNumberFormat(value) { format = value; return this; },
        setValues(value) { assert.equal(format, '@'); values = value; writes.push(name); return this; },
        getDisplayValues() {
          const result = values.map(row => row.map(value => value.startsWith("'") ? value.slice(1) : value));
          if (corrupt && name === 'Публикация точки') result[4][10] += 'руб.';
          return result;
        }
      };
      const sheet = {getMaxRows: () => 1000, getMaxColumns: () => 26, clearContents() {},
        getRange: () => range, hideSheet() {}};
      sheets.set(name, sheet); return sheet;
    };
    c.SpreadsheetApp = {openById: () => ({getSheetByName: name => sheets.get(name), insertSheet: makeSheet}), flush() {}};
    c.vvUpdateBookId_ = () => 'fixture'; c.vvUpdateHash_ = sha256;
    const state = {...f.passport, marker: f.request.request_id};
    const views = {...f.input, projection: project(f.input.points, 'agent')};
    if (corrupt) {
      assert.throws(() => c.vvUpdateFreeze_(state, views), /до записи паспорта/);
      assert.equal(writes.includes('Паспорт публикации'), false);
    } else {
      c.vvUpdateFreeze_(state, views);
      assert.deepEqual(writes, ['Публикация точки', 'Публикация города', 'Паспорт публикации']);
      assert.equal(state.digest, sha256(views.projection.signature));
    }
  }
});

test('manual status check reconciles a retried failed run without creating a new request', async () => {
  const c = await appsScript();
  const state = {marker: 'same-request', runId: 123, dispatchAttempted: true, done: true};
  let schedules = 0, advances = 0;
  c.LockService = {getScriptLock: () => ({tryLock: () => true, releaseLock() {}})};
  c.vvUpdateBook_ = () => ({}); c.vvUpdateReadState_ = () => state;
  c.vvUpdateSave_ = () => {}; c.vvUpdateSchedule_ = () => { schedules++; };
  c.vvUpdateAdvance_ = (_, current) => {
    assert.equal(current.marker, 'same-request'); assert.equal(current.runId, 123);
    assert.equal(current.done, false); advances++; return current;
  };
  assert.equal(c.vvUpdateLocked_(false), state);
  assert.equal(schedules, 1); assert.equal(advances, 1);
});

test('refresh chained imports once, in source order, preserving formulas and unrelated cells', async () => {
  const c = await appsScript(), f = await productionFixture(), writes = [], reads = [];
  c.vvUpdateFocusMatrix_ = () => []; c.vvUpdateCheckFocus_ = () => {};
  const work = [...f.input.points.slice(0, 3), [], ...f.input.points.slice(3)];
  let knowledgeReady = false;
  const books = Object.fromEntries(['knowledge', 'agent'].map(id => [id, {
    id, getSheetByName(name) {
      assert.ok(['Потребность точки', 'Потребность города'].includes(name));
      return {getRange(address) {
        assert.ok(['A3', 'A5'].includes(address));
        const formula = '=LET(x;IMPORTRANGE("source";"data");x)';
        return {getFormula: () => formula, setFormula(value) {
          assert.equal(value, formula); writes.push([id, name, address]);
        }};
      }};
    }
  }]));
  c.SpreadsheetApp = {openById: id => books[id], flush() {}};
  c.vvUpdateBookId_ = name => name === 'VV_AGENT_BOOK_ID' ? 'agent' : 'knowledge';
  c.vvUpdateSave_ = () => {};
  c.vvUpdateGrid_ = (book, name) => {
    reads.push(book.id);
    if (book.id === 'work') return work;
    const rows = (name === 'Потребность точки' ? f.input.points : f.input.cities).map(row => row.slice());
    if (book.id === 'knowledge' && !knowledgeReady) rows[2] = ['Данные на 19.11.2026'];
    return rows;
  };
  const state = {refreshImports: true, sourceDate: f.passport.sourceDate};
  assert.throws(() => c.vvUpdateViews_({id: 'work'}, state), /база знаний.*дата/);
  assert.equal(state.knowledgeImportsRefreshed, true);
  assert.equal(state.agentImportsRefreshed, undefined);
  assert.equal(writes.length, 4);
  assert.ok(writes.every(([id]) => id === 'knowledge'));
  assert.ok(!reads.includes('agent'));
  knowledgeReady = true;
  const views = c.vvUpdateViews_({id: 'work'}, state);
  assert.equal(views.projection.deficit, 10);
  assert.equal(state.agentImportsRefreshed, true);
  assert.equal(writes.length, 8);
  assert.ok(writes.slice(4).every(([id]) => id === 'agent'));
  c.vvUpdateViews_({id: 'work'}, state);
  assert.equal(writes.length, 8); // Timer/status reads never keep resetting imports.
});

test('refresh skips static cells and unrelated formulas instead of replacing their content', async () => {
  const c = await appsScript();
  let writes = 0;
  c.SpreadsheetApp = {flush() {}};
  const book = {getSheetByName: () => ({getRange: address => ({
    getFormula: () => address === 'A3' ? '=TODAY()' : '',
    setFormula() { writes++; }
  })})};
  c.vvUpdateRefreshImports_(book);
  assert.equal(writes, 0);
});

test('a stale view stops before dispatch after 15 minutes and retains its exact last reason', async () => {
  const c = await appsScript();
  const state = {requestedAt: new Date(Date.now() - 16 * 60000).toISOString(),
    lastError: 'Витрины ещё не совпали: база знаний; дата не обновилась.'};
  let stopped = 0, posts = 0;
  c.vvUpdateStopSchedule_ = () => { stopped++; };
  c.vvUpdateSave_ = () => {};
  c.vvUpdateStatus_ = (_, current) => current;
  c.vvUpdateApi_ = () => { posts++; };
  c.vvUpdateAdvance_({}, state);
  assert.equal(state.done, true);
  assert.match(state.message, /15 минут.*база знаний; дата не обновилась/);
  assert.equal(stopped, 1);
  assert.equal(posts, 0);
});

test('preparation failures stop after three attempts; ambiguous dispatched requests remain pending', async () => {
  for (const dispatched of [false, true]) {
    const c = await appsScript();
    const state = {done: false, dispatchAttempted: dispatched, marker: 'request', phase: 'Сохранение пакета'};
    let stopped = 0;
    c.LockService = {getScriptLock: () => ({tryLock: () => true, releaseLock() {}})};
    c.vvUpdateBook_ = () => ({});
    c.vvUpdateReadState_ = () => state;
    c.vvUpdateAdvance_ = () => { throw Error('Связь с GitHub прервалась.'); };
    c.vvUpdateSave_ = () => {};
    c.vvUpdateStatus_ = (_, current) => current;
    c.vvUpdateStopSchedule_ = () => { stopped++; };
    for (let n = 0; n < 3; n++) c.vvUpdateLocked_(false);
    assert.equal(state.prepareErrors, 3);
    assert.equal(state.lastError, 'Связь с GitHub прервалась.');
    assert.equal(state.done, !dispatched);
    assert.equal(stopped, dispatched ? 0 : 1);
  }
});

test('an import loading error identifies the delayed book and remains a view wait', async () => {
  const c = await appsScript(), f = await productionFixture();
  const work = [...f.input.points.slice(0, 3), [], ...f.input.points.slice(3)];
  const loading = f.input.points.map(row => row.slice()); loading[2] = ['#N/A'];
  assert.throws(() => c.vvUpdateCompare_(work, f.input.points, f.input.cities,
    loading, f.input.cities, f.passport.sourceDate), /^Error: Витрины ещё не совпали: база знаний;/);
});

test('a complete cloud update verifies the new public bytes, while a repeated run makes no second commit', async t => {
  const f = await productionFixture();
  const {c, props} = await workerFixture();
  const RealDate = Date;
  c.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [f.now])); }
    static now() { return f.now.getTime(); }
  };
  props.set(c.VV_UPDATE.heartbeat, String(f.now.getTime()));
  const formatMoscow = (date, _, pattern) => {
    const isoDay = new RealDate(+date + 3 * 3600000).toISOString().slice(0, 10);
    return pattern === 'yyyy-MM-dd' ? isoDay : isoDay.split('-').reverse().join('.');
  };
  const ids = ['queue', f.request.request_id, f.passport.id, 'queue-again'];
  c.Utilities = {getUuid: () => ids.shift(), formatDate: formatMoscow};
  c.vvUpdateHash_ = sha256;
  c.vvUpdateFull_ = () => f.passport.rawDigest;
  const workBook = {getSheetByName: () => ({getLastRow: () => 1,
    getRange: () => ({getValue: () => f.passport.sourceSnapshotId, setValue() {}})})};
  c.vvUpdateBook_ = () => workBook;
  const frozen = new Map(), writes = [];
  const agent = {
    getSheetByName: () => null,
    insertSheet: name => ({getMaxRows: () => 100, getMaxColumns: () => 20, clearContents() {}, hideSheet() {},
      getRange: () => ({
        setNumberFormat() {},
        setValues(rows) { writes.push(name); frozen.set(name, rows); },
        getDisplayValues: () => frozen.get(name).map(row => row.map(value => value.replace(/^'(?=[=+\-@])/u, '')))
      })
    })
  };
  c.SpreadsheetApp = {openById: () => agent, setActiveSpreadsheet: book => assert.equal(book, workBook), flush() {}};
  c.vvUpdateBookId_ = () => 'agent-copy';
  c.vvUpdateControl_ = () => {};
  let accepted = 0, dispatches = 0, publicSnapshot;
  c.refreshDemand = () => { accepted++; };
  f.input.points[4][1] = 'Да';
  f.input.points[4][4] = '';
  f.input.points[5][4] = '—';
  f.input.points[4][10] = '7300';
  f.input.points[4][15] = 'Нужна медкнижка · Вознаграждение КА: 12345 ₽';
  const workRows = [...f.input.points.slice(0, 3), [], ...f.input.points.slice(3)];
  const matrix = [
    {id: '999001', rate: 12345, from: '2026-11-18', to: '2026-11-20'},
    {id: '999001', rate: 12346, from: '2026-11-20', to: '2026-11-21'},
  ];
  c.vvUpdateFocusMatrix_ = () => matrix;
  c.vvUpdateProjectionDigest_ = views => sha256(views.projection.signature + '\n' + JSON.stringify(views.focusPeriods));
  c.vvUpdateViews_ = (_, state) => ({
    ...c.vvUpdateCompare_(workRows, f.input.points, f.input.cities, f.input.points, f.input.cities, state.sourceDate),
    missingAddresses: c.vvUpdateMissingAddresses_(f.input.points),
    focusPeriods: c.vvUpdateFocusPeriods_(matrix, state.sourceDate), matrix, waveMessage:'Тест периода'
  });
  c.vvUpdateApi_ = (path, body) => {
    if (path === c.VV_UPDATE.workflow) return {};
    if (path === c.VV_UPDATE.workflow + '/dispatches') {
      assert.equal(body.ref, 'main');
      assert.equal(body.inputs.request_id, f.request.request_id);
      dispatches++;
      return {};
    }
    const run = {id: 42, event: 'workflow_dispatch', head_branch: 'main', path: '.github/workflows/update-demand.yml',
      display_title: 'VV update ' + f.request.request_id, status: 'completed', conclusion: 'success'};
    if (path.startsWith(c.VV_UPDATE.workflow + '/runs?')) {
      const runs = publicSnapshot ? [run] : [];
      return {total_count: runs.length, workflow_runs: runs};
    }
    if (path === 'actions/runs/42') return run;
    if (path === 'actions/runs/42/jobs?per_page=100') return {total_count: 1,
      jobs: [{name: 'publish', steps: [{name: 'Опубликовать и сверить 24 файла', conclusion: 'success'}]}]};
    assert.fail('Unexpected Apps Script call: ' + path);
  };
  c.UrlFetchApp = {fetch: url => {
    assert.ok(url.endsWith('/demand.json?request=' + f.request.request_id));
    return {getResponseCode: () => 200, getContentText: () => JSON.stringify(publicSnapshot)};
  }};
  assert.equal(c.vvUpdateDemand().stage, 'В очереди');
  c.vvContinueDemandUpdate({triggerUid: 'owner-trigger'});
  assert.equal(accepted, 1);
  assert.equal(dispatches, 1);
  assert.deepEqual(writes, ['Публикация точки', 'Публикация города', 'Паспорт публикации']);
  const parent = await mkdtemp(join(tmpdir(), 'vv-cloud-update-'));
  t.after(() => rm(parent, {recursive: true, force: true}));
  const folder = join(parent, 'package');
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
  const env = {GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'head',
    VV_PRODUCTION_AGENT_ID: 'production_fixture_workbook_identifier',
    VV_SHEETS_READER: JSON.stringify({client_email: 'test@example.invalid', private_key: privateKey.export({type: 'pkcs8', format: 'pem'})})};
  const publicFiles = new Map();
  for (const name of assets) publicFiles.set(name, Buffer.from(await (await f.fetcher(new URL(name, 'https://example.org/vv-agent-map/'))).arrayBuffer()));
  const previousFiles = new Map(publicFiles);
  let commits = 0, builds = 0;
  const fetcher = async (url, options) => {
    const target = new URL(url);
    if (target.hostname === 'oauth2.googleapis.com') {
      const claim = JSON.parse(Buffer.from(options.body.get('assertion').split('.')[1], 'base64url'));
      assert.equal(claim.scope, 'https://www.googleapis.com/auth/spreadsheets.readonly');
      return Response.json({access_token: 'fixture-token'});
    }
    if (target.hostname === 'sheets.googleapis.com') {
      assert.ok(target.pathname.includes(env.VV_PRODUCTION_AGENT_ID));
      assert.deepEqual(target.searchParams.getAll('ranges'), productionRanges);
      return Response.json({valueRanges: ['Публикация точки', 'Публикация города', 'Паспорт публикации']
        .map(name => ({values: frozen.get(name)}))});
    }
    const name = target.pathname.replace(/^\/vv-agent-map\//u, '') || 'index.html';
    return new Response(publicFiles.get(name), {status: publicFiles.has(name) ? 200 : 404});
  };
  const api = async (path, body) => {
    if (path === 'git/ref/heads/main') return {object: {sha: 'head'}};
    if (path === 'git/commits/head') return {tree: {sha: 'tree'}};
    if (path.startsWith('git/trees/tree')) return {tree: assets.map(path => ({path, sha: path, type: 'blob', mode: '100644'}))};
    if (path.startsWith('git/blobs/')) return {encoding: 'base64', content: previousFiles.get(path.slice(10)).toString('base64')};
    if (path === 'git/blobs') return {sha: 'new-blob'};
    if (path === 'git/trees') { assert.ok(body.tree.every(x => ['demand.json', 'coordinates.json', 'publication.json'].includes(x.path))); return {sha: 'new-tree'}; }
    if (path === 'git/commits') { commits++; return {sha: 'new-head'}; }
    if (path === 'git/refs/heads/main') { assert.equal(body.force, false); return {}; }
    if (path === 'pages/builds') {
      builds++;
      for (const name of assets) publicFiles.set(name, await readFile(join(folder, 'release', name)));
      return {status: 'queued'};
    }
    throw Error('Unexpected GitHub call: ' + path);
  };
  const event = {ref: 'main', inputs: {request_id: f.request.request_id}};
  const result = await updateDemand({event, env, folder, fetcher, now: f.now, wait: async () => {}, api});
  assert.equal(result.status, 'PUBLISHED');
  assert.equal(result.snapshotId, f.passport.id);
  assert.equal(commits, 1); assert.equal(builds, 1);
  publicSnapshot = JSON.parse(publicFiles.get('demand.json'));
  assert.equal(publicSnapshot.focusProtocol, 1);
  assert.equal(publicSnapshot.sourceDate, f.passport.sourceDate);
  assert.deepEqual(publicSnapshot.locationIssues, [['999001', 'missing'], ['999002', 'unverified']]);
  assert.deepEqual(publicSnapshot.points[0].roles[0].focusPeriods, [['2026-11-18', '2026-11-20'], ['2026-11-20', '2026-11-21']]);
  assert.equal(publicSnapshot.points[0].roles[1].focusPeriods, undefined);
  assert.deepEqual(publicSnapshot.points[0].roles[0].income, {min: 7300, max: 7300});
  for (const [name, buffer] of publicFiles) assert.doesNotMatch(buffer.toString(), /Вознаграждение КА|12345 ₽|12346 ₽/u, name);
  const confirmed = c.vvContinueDemandUpdate({triggerUid: 'owner-trigger'});
  assert.equal(confirmed.stage, 'Готово');
  assert.equal(confirmed.locationWarning, 'Без адреса: №999001\nКоординаты требуют проверки: №999002');
  assert.equal(c.vvUpdateDemand().stage, 'В очереди');
  assert.equal(c.vvContinueDemandUpdate({triggerUid: 'owner-trigger'}).stage, 'Готово');
  assert.equal(dispatches, 1);
  const repeated = await updateDemand({event, env, folder: join(parent, 'repeated'), fetcher, now: f.now, wait: async () => {}, api});
  assert.equal(repeated.repeated, true);
  assert.equal(commits, 1); assert.equal(builds, 1);
  await assert.rejects(readProductionInput({}, fetcher), /закрытых настройках/);
});
