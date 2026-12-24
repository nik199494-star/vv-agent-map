import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {createCandidateSearch, metroStations} from '../nearby.js';
import {attachLocations} from '../locations.js';
import {demandPackageFixture} from '../scripts/demand-package-fixture.mjs';
import {buildDemandPackage} from '../scripts/demand-package.mjs';
import {project,sha256} from '../scripts/projection.mjs';
import {assemble} from '../scripts/release.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const cities = () => ['Москва','Казань','Санкт-Петербург','Екатеринбург','Нижний Новгород','Самара','Новосибирск'];
const response = properties => Response.json({features: [{properties: {country_code:'ru',...properties},
  geometry: {coordinates: [39.9217,44.2713]}}]});
test('metro lookup covers seven cities, explicit city wins and different lines remain selectable', async () => {
  const search = createCandidateSearch('', {cities, stations:metroStations});
  for (const q of ['Москва Нижегородская','метро Нижегородская','Нижегородская','Арбатская','Коммунарка',
    'СПб Адмиралтейская','Казань Кремлёвская','Екатеринбург Площадь 1905 года','Нижний Новгород Горьковская',
    'Самара Алабинская','Новосибирск Площадь Ленина']) {
    assert.equal((await search(q))[0]?.kind,'Метро',q);
  }
  assert.equal(new Set((await search('Арбатская')).map(s=>s.area)).size,2);
  assert.ok((await search('метро Академическая Санкт-Петербург')).every(s=>s.area.startsWith('Санкт-Петербург')));
  await assert.rejects(search('Казань Арбатская'));
  await assert.rejects(search('Нижегородская улица'));
  await assert.rejects(search('Москва, Киевская, 27'));
});

test('moving the map re-ranks homonyms without leaking exact map coordinates or reusing the wrong cache', async () => {
  const calls = [];
  let center = [55.73192,37.72998];
  const search = createCandidateSearch('test', {cities, stations:metroStations, context:()=>center,
    fetcher: async url => {
      calls.push(new URL(url).searchParams.get('bias'));
      return response({result_type:'city',name:'Нижегородская',category:'populated_place',state:'Краснодарский край'});
    }});
  assert.equal((await search('Нижегородская'))[0].kind,'Метро');
  center = [44.2713,39.9217];
  assert.match((await search('Нижегородская'))[0].kind,/Населённый пункт/);
  assert.match((await search('Нижегородская'))[0].area,/Краснодарский край/);
  assert.deepEqual(calls,['proximity:37.7,55.7','proximity:39.9,44.3']);
  assert.ok((await search('Москва Нижегородская')).every(s=>s.area.includes('Москва')));
});

test('district without a city field uses federal city and an exact house never falls back to metro', async () => {
  const search = createCandidateSearch('test', {cities, stations:metroStations,
    fetcher:async()=>response({name:'Приморский район',result_type:'county',state:'Санкт-Петербург'})});
  assert.match((await search('Санкт-Петербург Приморский район'))[0].kind,/Район/);
  assert.deepEqual(await search('Москва Приморский район'),[]);
  assert.deepEqual(await search('Москва, Киевская, 27'),[]);
});

const script = {};
for (const name of ['Projection','UnifiedDemand']) {
  runInNewContext(await readFile(new URL('../automation/'+name+'.gs',import.meta.url),'utf8'),script);
}
test('dictionary uses matching HRM city and complete building, preserves manual rows, fails closed on ambiguity', async () => {
  const titles = ['9927ДС_Лыткарино_6-й мкр. д. 6','6419М_Михайлова30','6597М_Викторенко3',
    '1234М_Бал_Реутовская15','1235ДС_Москва_ул. Примерная д. 6','1236М_Улица5','1236М_Улица6',
    '1237М_Москва_ул. Садовая д. 8','1238М_Москва_ул. Садовая','1239М_Центральная2'];
  const towns = ['Лыткарино','Москва','Москва','Не определёно','Тула','Москва','Москва','Москва','Москва','Москва'];
  const rows = script.VV_TT_DIRECTORY(titles.map(t=>[t]),towns.map(t=>[t]),[[1239]]);
  const addresses = Object.fromEntries(rows.map(r=>[r[0],r[3]]));
  assert.deepEqual(addresses,{'9927':'Лыткарино 6-й мкр. д. 6','6419':'Москва, Михайлова 30','6597':'Москва, Викторенко 3',
    '1234':'','1235':'','1236':'','1237':'Москва ул. Садовая д. 8','1238':''});
  assert.ok(rows.every(r=>r.length===16));
  const checked = {id:'9927',city:'Лыткарино',address:addresses['9927'].replace(' д.', ', д.')};
  const manual = {id:'4787',city:'Балашиха',address:'Балашиха, ул. Реутовская, д. 15'};
  const [ok,changed,shop,other] = attachLocations([checked,{...checked,address:checked.address+'А'},manual,
    {...manual,address:manual.address+'А'}], JSON.parse(await readFile(new URL('../automation/reviewed-locations.json',import.meta.url))));
  assert.deepEqual(shop.location.xy,[55.784147,37.846921]);
  assert.equal(other.location.xy,null);
  assert.deepEqual(ok.location.xy,[55.596462,37.886052]);
  assert.equal(changed.location.xy,null);
  const active = [[],[],[],['ID ТТ','Адрес','Недобор'],['1234',addresses['1234'],2]];
  assert.equal(script.vvUpdateLocationWarning_(script.vvUpdateMissingAddresses_(active)), 'Без адреса: №1234');
});

test('a broken array, erased formula or duplicate must stop the update before any dispatch', ()=>{
  const book = (rows,formula='=VV_TT_DIRECTORY(...)')=>({getSheetByName:()=>({
    getRange:()=>({getDisplayValues:()=>rows,getFormula:()=>formula}),
  })});
  assert.throws(()=>script.vvCheckDirectory_(book([['#REF!']])),/строка 2/);
  assert.throws(()=>script.vvCheckDirectory_(book([],'')),/A804/);
  assert.throws(()=>script.vvCheckDirectory_(book([['1001'],['1001']])),/повтор ID/);
  assert.doesNotThrow(()=>script.vvCheckDirectory_(book([['1001'],[],['1002']])));
});

test('a fresh package attaches only the reviewed building and cannot override a changed or unverified point', async t=>{
  const f = await demandPackageFixture();
  // Model the moment before the two real buildings were mapped. Daily releases
  // already contain these IDs, so do not import their live coordinates here.
  const fetchBaseline = f.fetcher;
  const locations = '{}\n';
  f.fetcher = async url => {
    const name = new URL(url).pathname.split('/').pop();
    if (name === 'coordinates.json') return new Response(locations);
    const response = await fetchBaseline(url);
    if (name !== 'publication.json') return response;
    return Response.json({...await response.json(), locations: sha256(locations)});
  };
  const {points,cities,passportGrid} = f.input;
  for (const row of points.slice(4)) {
    const checked = row[3] === '999001';
    row[2] = checked ? 'Лыткарино' : 'Балашиха';
    row[3] = checked ? '9927' : '4787';
    row[4] = checked ? 'Лыткарино 6-й мкр., д. 6' : 'Тестовая улица, д. 1';
  }
  cities.splice(4,1,['Лыткарино',5],['Балашиха',5]);
  const signed = {...f.passport,geo:[],digest:sha256(project(points,'agent').signature)};
  passportGrid[1][1] = JSON.stringify(signed);
  const dir = await mkdtemp(join(tmpdir(),'vv-reviewed-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const report = await buildDemandPackage({...f,input:()=>f.input,mode:'fixture',folder:join(dir,'bundle')});
  assert.equal(report.totals.mapped,1);
  assert.equal(report.totals.withoutMarker,1);
  const records = JSON.parse(await readFile(join(dir,'bundle','release','coordinates.json')));
  const known = records['9927'];
  assert.deepEqual(known.xy,[55.596462,37.886052]);
  assert.equal(records['4787'],undefined);
  const reviewed = JSON.parse(await readFile(new URL('../automation/reviewed-locations.json', import.meta.url)));
  assert.throws(() => assemble(signed,points,cities,reviewed,{sourceDate:'18.11.2026'},null,f.now,reviewed),
    /Геоконфликт ТТ 4787/);
  const check = (prev,record) => assemble(signed,points,cities,prev,{sourceDate:'18.11.2026'},null,f.now,{'9927':record});
  assert.equal(check({'9927':{reason:'changed'}},known).totals.mapped,0);
  assert.equal(check({'9927':{reason:'pending'}},known).totals.mapped,1);
  assert.equal(check({'9927':known},{...known,xy:[55,37]}).coordinates['9927'],known);
  assert.equal(check({},{...known,address:'Другой дом'}).totals.mapped,0);
  assert.throws(()=>check({},{...known,sources:[]}),/геопроверки/);
});
