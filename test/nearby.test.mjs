import assert from 'node:assert/strict';
import test from 'node:test';
import {findPoints} from '../model.js';
import {candidateQuery, createCandidateSearch, distanceKm, geoapifyRequest, geoapifySuggestions, nearbyPoints} from '../nearby.js';

const feature = (properties, coordinates = [37.6, 55.8]) => ({
  properties: {country_code: 'ru', city: 'Москва', ...properties}, geometry: {coordinates},
});

test('Geoapify distinguishes houses, streets, approximate city names and metro stops', () => {
  const city = feature({name: 'Москва', result_type: 'city'});
  const house = feature({street: 'улица Коровий Вал', housenumber: '1А с2', result_type: 'building'});
  const wrongHouse = feature({street: 'улица Коровий Вал', housenumber: '1 с2', result_type: 'building'});
  const square = feature({name: 'Красная площадь', result_type: 'street'});
  const bus = feature({name: 'Метро «Щёлковская»', result_type: 'amenity', category: 'public_transport.bus'});
  const entrance = feature({name: 'Щёлковская', result_type: 'amenity', category: 'public_transport.subway.entrance'});
  assert.deepEqual(geoapifySuggestions([wrongHouse, city, house], 'Москва, Коровий Вал, 1А, строение 2'),
    [{label: 'улица Коровий Вал, 1А с2', kind: 'Дом', area: 'Москва', xy: [55.8, 37.6]}]);
  assert.deepEqual(geoapifySuggestions([city, square], 'Москва, Красная площадь').map(item => item.kind), ['Площадь · ориентир']);
  assert.equal(geoapifySuggestions([city], 'Москва')[0].kind, 'Город · приблизительное место');
  assert.deepEqual(geoapifySuggestions([bus, entrance, city], 'Москва, метро Щёлковская').map(item => item.kind),
    ['Вход в метро', 'Остановка у метро · ориентир']);
  assert.deepEqual(geoapifySuggestions([city], 'Москва, неизвестный адрес'), []);
  assert.deepEqual(geoapifySuggestions([feature({name: 'Москва', result_type: 'city'}, [null, 55])], 'Москва'), []);
});

test('Geoapify request compactly formats building parts and strips apartment details', () => {
  assert.deepEqual(geoapifyRequest('Санкт-Петербург, Комендантский проспект, д. 60, корпус 3'),
    {method: 'search', text: 'Санкт-Петербург, Комендантский проспект 60 к3'});
  assert.deepEqual(geoapifyRequest('Москва, Коровий Вал, 1А, стр. 2'),
    {method: 'search', text: 'Москва, Коровий Вал 1А с2'});
  assert.equal(candidateQuery('Астрахань, Кирова, 1, кв. 8'), 'Астрахань, Кирова, 1');
  assert.equal(candidateQuery('Тула, Ленина, 85 подъезд №2'), 'Тула, Ленина, 85');
});

test('Geoapify caches repeated input per tab, expires it and stops traffic on HTTP 429', async () => {
  let time = 100;
  const calls = [];
  const address = 'Астрахань, улица Кирова, 1';
  const result = feature({city: 'Астрахань', street: 'улица Кирова', housenumber: '1', result_type: 'building'});
  const search = createCandidateSearch('browser-key', {now: () => time, fetcher: async (target, options) => {
    const url = new URL(target);
    calls.push(url.searchParams.get('text'));
    assert.equal(url.origin, 'https://api.geoapify.com');
    assert.equal(url.searchParams.get('filter'), 'countrycode:ru');
    assert.equal(url.searchParams.get('lang'), 'ru');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'strict-origin-when-cross-origin');
    if (url.searchParams.get('text') === 'Ступино') return new Response(null, {status: 429, headers:{'Retry-After':'60'}});
    return Response.json({features: url.searchParams.get('text') === address ? [result] : []});
  }});
  assert.deepEqual(await search(address), await search(address + ', квартира 21'));
  assert.deepEqual(await search('Ногинск'), []);
  assert.deepEqual(await search('Ногинск'), []);
  assert.deepEqual(calls, [address, 'Ногинск']);
  await assert.rejects(search('Ступино'));
  await assert.rejects(search('Тула'));
  assert.equal(calls.length, 3);
  assert.equal((await search(address)).length, 1);
  time += 60_001;
  await search('Ногинск');
  assert.equal(calls.length, 4);
  time += 240_001;
  await search(address);
  assert.equal(calls.length, 5);
});

test('Geoapify never caches cancelled work, HTTP errors or malformed data', async () => {
  const responses = [
    Response.json({features: []}), new Response(null,{status:503}), Response.json({error: 'provider message'}),
    Response.json({features: []}),
  ];
  const aborter = new AbortController();
  let call = 0;
  const search = createCandidateSearch('browser-key', {fetcher: async (_, {signal}) => {
    if (call === 0) { assert.equal(signal, aborter.signal); aborter.abort(); }
    return responses[call++];
  }});
  const input = 'Ногинск';
  await assert.rejects(search(input, aborter.signal), {name:'AbortError'});
  await assert.rejects(search(input), /Поиск адресов недоступен/);
  await assert.rejects(search(input), /Поиск адресов недоступен/);
  assert.deepEqual(await search(input), []);
  assert.equal(call, 4);
});

test('Geoapify tries the compact spelling once when autocomplete cannot confirm the specified building', async () => {
  const exact = feature({street:'Комендантский проспект', housenumber:'60 к3', result_type:'building'});
  const calls = [];
  const search = createCandidateSearch('browser-key', {fetcher: async target => {
    const url = new URL(target);
    calls.push([url.pathname.split('/').at(-1), url.searchParams.get('text')]);
    return Response.json({features: calls.length > 1 ? [exact] : []});
  }});
  const address = 'Санкт-Петербург, Комендантский проспект, 60, корпус 3';
  assert.equal((await search(address))[0].label, 'Комендантский проспект, 60 к3');
  await search(address);
  assert.deepEqual(calls, [
    ['autocomplete', address], ['search', 'Санкт-Петербург, Комендантский проспект 60 к3'],
  ]);
});

test('Geoapify rejects matches from another city when the query specifies a city in demand', async () => {
  const search = createCandidateSearch('browser-key', {
    cities: () => ['Ступино'],
    fetcher: async () => Response.json({
      features: [feature({city:'Красноуральск', name:'Дворец культуры Металлург', result_type:'amenity'})],
    }),
  });
  assert.deepEqual(await search('Ступино, дворец культуры Металлург'), []);
  assert.deepEqual(await search('Ногинск, площадь Победы'), []);
});

test('Geoapify checks subway categories for a specified city before falling back to ordinary suggestions', async () => {
  const calls = [];
  const stop = feature({name: 'Щёлковская', result_type: 'amenity', category:'public_transport.bus'});
  const station = feature({name:'Киевская', categories:['public_transport','public_transport.subway']});
  const unrelated = feature({city:'Самара', name:'Киевская', categories:['public_transport.subway']});
  const search = createCandidateSearch('browser-key', {
    cities: () => ['Москва','Казань'],
    cityCenter: () => [55.75,37.62],
    fetcher: async target => {
      const {pathname,searchParams} = new URL(target);
      calls.push([pathname,searchParams.get('name') ?? searchParams.get('text')]);
      if (pathname === '/v2/places') {
        assert.equal(searchParams.get('filter'), 'circle:37.62,55.75,35000');
        return Response.json({features:searchParams.get('name')==='Киевская' ? [unrelated, station] : []});
      }
      return Response.json({features:[{...stop,properties:{...stop.properties,name:'Метро «Щёлковская»'}}]});
    },
  });
  assert.deepEqual((await search('Москва, метро Киевская')).map(item=>[item.label,item.kind]), [['Киевская','Метро']]);
  assert.deepEqual((await search('метро «Киевская» Москва')).map(item=>[item.label,item.kind]), [['Киевская','Метро']]);
  assert.equal((await search('Москва, метро Щёлковская'))[0].kind,'Остановка у метро · ориентир');
  assert.deepEqual(calls, [
    ['/v2/places','Киевская'],['/v2/places','Киевская'],['/v2/places','Щёлковская'],['/v1/geocode/autocomplete','Москва, метро Щёлковская'],
  ]);
});

test('Geoapify recognises a city prefix without a comma and keeps the landmark in that city', async () => {
  const calls = [];
  const search = createCandidateSearch('browser-key', {
    cities: () => ['Москва'],
    fetcher: async target => {
      calls.push(new URL(target).searchParams.get('text'));
      return Response.json({features: [
        feature({city:'Курск',name:'Красная площадь', result_type:'street'}),
        feature({name:'Красная площадь',result_type:'street'}),
      ]});
    },
  });
  assert.deepEqual((await search('москва красная площадь')).map(item=>item.area), ['Москва']);
  assert.deepEqual(calls, ['Москва, красная площадь']);
});

test('Geoapify resolves exact streets and squares with full search after empty suggestions', async () => {
  const calls = [];
  const search = createCandidateSearch('browser-key', {
    cities: () => ['Ступино'],
    fetcher: async target => {
      const {pathname} = new URL(target);
      calls.push(pathname);
      return Response.json({features: pathname.endsWith('/search') ?
        [feature({city:'Ступино', name:'проспект Победы',result_type:'street'})] : []});
    },
  });
  assert.equal((await search('Ступино, проспект Победы'))[0].kind, 'Улица · ориентир');
  assert.deepEqual(await search('Ступино, проспект Победы, 63'), []);
  assert.deepEqual(calls,['/v1/geocode/autocomplete','/v1/geocode/search','/v1/geocode/autocomplete']);
});

test('nearby search uses inclusive distances and preserves the ordinary list when the address is cleared', () => {
  const origin = [55, 37];
  const point = (id, xy) => ({id, location: {xy}});
  const boundary = point('1', [55, 37.03]);
  const unresolved = point('2', null);
  const far = point('3', [55, 37.2]);
  const close = point('4', [55, 37.01]);
  const points = [boundary, unresolved, far, close];
  const radius = distanceKm(origin, boundary.location.xy);

  const limited = nearbyPoints(points, origin, radius);
  assert.deepEqual(limited.map(point => point.id), ['4', '1']);
  assert.ok(limited[0].distance < limited[1].distance);
  assert.deepEqual(nearbyPoints(points, origin, null).map(point => point.id), ['4', '1', '3']);
  assert.deepEqual(nearbyPoints(points, origin, 0), []);
  assert.equal(nearbyPoints(points, null, radius), points);
  assert.ok(points.every(point => !Object.hasOwn(point, 'distance')));
});

test('matching roles determine priority, need and ID order for points without coordinates', () => {
  const role = (transport, schedule, priority, need) => ({transport, schedule, priority, need});
  const match = (priority, need) => role('auto', ['day'], priority, need);
  const point = (id, roles, city = 'Москва') => ({id, city, roles, location: {xy: null}});
  const points = [
    point('6', [match('Высокий', 50)]),
    point('4', [match('Критичный', 4)]),
    point('3', [match('Критичный', 4), role('electric', ['day'], 'Критичный', 50)]),
    point('2', [match('Критичный', 8), match('Критичный', 2)]),
    point('1', [role('auto', ['night'], 'Критичный', 30), role('electric', ['day'], 'Критичный', 20)]),
    point('5', [match('Критичный', 30)], 'Тула'),
  ];
  const matched = findPoints(points, {
    city: 'Москва', transport: ['auto'], schedule: 'day', need: 2,
    shift: null, age: null, incomeFrom: null, incomeTo: null,
  });
  assert.deepEqual(matched.map(({id, need}) => [id, need]), [['2', 10], ['3', 4], ['4', 4], ['6', 50]]);
  assert.equal(matched[1].matched[0].transport, 'auto');
});
