import {normalize} from './model.js';

export function distanceKm([latA, lonA], [latB, lonB]) {
  const radians = Math.PI / 180;
  const sinLat = Math.sin((latB - latA) * radians / 2);
  const sinLon = Math.sin((lonB - lonA) * radians / 2);
  const a = sinLat * sinLat + Math.cos(latA * radians) * Math.cos(latB * radians) * sinLon * sinLon;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function nearbyPoints(points, origin, radius) {
  if (!origin) return points;
  return points.filter(point => point.location?.xy).map(point => ({...point, distance: distanceKm(origin, point.location.xy)}))
    .filter(point => radius === null || point.distance <= radius)
    .sort((left, right) => left.distance - right.distance);
}

export function candidateQuery(value) {
  return String(value).split(/(?:^|[\s,])(?:кв(?:артира)?\.?|подъезд|этаж|домофон|офис|комната)(?=\s|\d|№)/iu, 1)[0]
    .replace(/[\s,]+$/u, '').trimStart().slice(0, 150);
}

const metroWord = /(?:^| )метро(?: |$)/u;
const numberAtEnd = /(?<![\p{L}\d])\d+[а-яa-z]?(?:\/\d+[а-яa-z]?)?(?:[\s,]*(?:к(?:орп(?:ус)?)?|с(?:тр(?:оение)?)?)\.?\s*\d+[а-яa-z]?)?$/iu;
const compoundHouse = /[\s,]*(к(?:орп(?:ус)?)?|с(?:тр(?:оение)?)?)\.?\s*(?=\d)/iu;
const areaTypes = new Map([
  ['city', 'Город · приблизительное место'], ['district', 'Район · приблизительное место'],
  ['suburb', 'Район · приблизительное место'],
]);
const localityName = value => normalize(value).replace(/^(?:г|город|городской округ|г о) /u, '');
const streetOrPlace = /^(?:ул|улица|проспект|шоссе|переулок|пер|площадь|метро|парк|дворец)(?: |$)/u;

function requestedLocality(query, cities) {
  const parts = query.split(',').map(localityName);
  if (parts.length < 2) return '';
  const explicit = parts.find(part => cities.some(city => localityName(city) === part));
  if (explicit) return explicit;
  return /^\p{L}[\p{L} ]*$/u.test(parts[0]) && !streetOrPlace.test(parts[0]) && streetOrPlace.test(parts[1]) ? parts[0] : '';
}

function houseIdentity(value) {
  return String(value ?? '').toLocaleLowerCase('ru').replace(/^(?:д\.?|дом)\s*/u, '')
    .replace(/корп(?:ус)?/g, 'к').replace(/стр(?:оение)?/g, 'с').replace(/[\s.,]/g, '');
}

export function geoapifyRequest(query) {
  const house = query.match(numberAtEnd)?.[0];
  if (!house || !compoundHouse.test(house)) return {method: 'autocomplete', text: query};
  const street = query.slice(0, -house.length).replace(/(?:[,\s]+д(?:ом|\.)?)?[,\s]*$/iu, '');
  const text = house.replace(compoundHouse, (_, prefix) => ' ' + prefix[0].toLocaleLowerCase('ru'));
  return {method: 'search', text: `${street} ${text}`.trim()};
}

function metroKind(properties, query) {
  const categories = String(properties.category ?? '').split(';');
  if (categories.includes('public_transport.subway.entrance')) return 'Вход в метро';
  if (categories.some(category => category === 'public_transport.subway' || category.startsWith('public_transport.subway.'))) return 'Метро';
  const name = normalize(properties.name);
  const station = name.replace(/^(?:станция )?метро /u, '');
  if (name !== station && station && ` ${query} `.includes(` ${station} `)) {
    // The provider can return nearby stops named after the metro, even for an exact station query.
    return categories.includes('public_transport.bus') ? 'Остановка у метро · ориентир' : 'Место у метро · ориентир';
  }
  return null;
}

export function geoapifySuggestions(features, query, locality = '') {
  const terms = normalize(query);
  const metro = metroWord.test(terms);
  const house = !metro && query.match(numberAtEnd)?.[0];
  const suggestions = [];
  const seen = new Set();
  for (const feature of features) {
    const p = feature?.properties;
    const [lon, lat] = feature?.geometry?.coordinates ?? [];
    if (p?.country_code !== 'ru' || !Number.isFinite(lon) || Math.abs(lon) > 180 || !Number.isFinite(lat) || Math.abs(lat) > 90) continue;
    const town = p.city || p.town || p.village || p.locality;
    const name = p.name || p.street || p.address_line1;
    if (locality && localityName(town || name) !== locality) continue;
    let label = name;
    let kind;
    if (metro) {
      kind = metroKind(p, terms);
    } else if (house) {
      if (!['building', 'amenity'].includes(p.result_type) || !p.street || houseIdentity(house) !== houseIdentity(p.housenumber)) continue;
      label = `${p.street}, ${p.housenumber}`;
      kind = p.result_type === 'building' ? 'Дом' : 'Место по этому адресу · ориентир';
    } else if (areaTypes.has(p.result_type)) {
      const local = normalize(name || town);
      if (!local || !local.startsWith(terms.replace(/^г(?:ород)? /u, ''))) continue;
      kind = areaTypes.get(p.result_type);
      label ||= town;
    } else if (p.result_type === 'street') {
      kind = /(?:^| )площадь(?: |$)/u.test(normalize(name)) ? 'Площадь · ориентир' : 'Улица · ориентир';
    } else if (p.result_type === 'amenity' || p.result_type === 'building') {
      kind = metroKind(p, terms) ?? 'Место · ориентир';
    }
    if (!kind || !label) continue;
    const area = [p.suburb, p.district, town, p.county, p.state].filter(Boolean)
      .filter((item, index, list) => normalize(item) !== normalize(label) &&
        list.findIndex(other => normalize(other) === normalize(item)) === index).join(', ');
    const key = normalize(`${label} ${area} ${metro ? kind : ''}`);
    if (seen.has(key)) continue;
    seen.add(key);
    suggestions.push({label, area, kind, xy: [lat, lon]});
  }
  if (metro) {
    const confirmed = item => Number(item.kind === 'Метро' || item.kind === 'Вход в метро');
    suggestions.sort((left, right) => confirmed(right) - confirmed(left));
  }
  return suggestions.slice(0, 7);
}

const provider = 'https://api.geoapify.com/v1/geocode/';
const cacheEntries = 32;
const reuseFor = 5 * 60_000;

export function createCandidateSearch(apiKey, {fetcher = fetch, now = Date.now, cities = () => []} = {}) {
  const cache = new Map();
  let blockedUntil = 0;
  return async (value, signal) => {
    const query = candidateQuery(value);
    if (query.length < 3) return [];
    signal?.throwIfAborted();
    const locality = requestedLocality(query, cities());
    const key = `${locality}:${query.toLocaleLowerCase('ru').replace(/\s+/gu, ' ')}`;
    const saved = cache.get(key);
    if (saved && now() < saved.until) {
      cache.delete(key);
      cache.set(key, saved);
      return saved.results;
    }
    if (!apiKey || now() < blockedUntil) throw Error('Поиск адресов недоступен.');
    async function request(method, text) {
      signal?.throwIfAborted();
      const params = new URLSearchParams({text, lang: 'ru', filter: 'countrycode:ru', limit: '12', apiKey});
      const response = await fetcher(`${provider}${method}?${params}`, {
        signal, credentials: 'omit', referrerPolicy: 'strict-origin-when-cross-origin', cache: 'no-store',
      });
      if (response.status === 429) {
        const header = response.headers.get('Retry-After');
        const wait = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now();
        blockedUntil = now() + Math.max(30_000, Number.isFinite(wait) ? wait : 0);
      }
      if (!response.ok) throw Error('Поиск адресов недоступен.');
      const {features} = await response.json();
      if (!Array.isArray(features)) throw Error('Поиск адресов недоступен.');
      signal?.throwIfAborted();
      return geoapifySuggestions(features, query, locality);
    }

    let results = await request('autocomplete', query);
    if (!results.length) {
      const fallback = geoapifyRequest(query);
      if (fallback.method === 'search') results = await request(fallback.method, fallback.text);
    }
    if (!cache.has(key) && cache.size >= cacheEntries) cache.delete(cache.keys().next().value);
    cache.set(key, {results, until: now() + (results.length ? reuseFor : 60_000)});
    return results;
  };
}
