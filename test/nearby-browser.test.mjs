import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {assets} from '../build.mjs';

// Optional Chromium checks. Set VV_AGENT_PLAYWRIGHT to the absolute path to
// playwright-core/index.mjs and VV_AGENT_CHROME to a Chromium executable.
const playwrightPath = process.env.VV_AGENT_PLAYWRIGHT;
const chromePath = process.env.VV_AGENT_CHROME;
const skip = (!playwrightPath || !chromePath) && 'Requires Playwright Core and a local Chromium';
const origin = 'http://127.0.0.1:38165';
const mimeTypes = {html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml'};
const viewports = [{width: 1440, height: 900}, {width: 1280, height: 800}, {width: 390, height: 844}, {width: 320, height: 700}];
const geocoder = 'https://api.geoapify.com/v1/geocode/**';
const station = {
  properties: {country_code: 'ru', name: 'Станция проверки', city: 'Москва', result_type: 'amenity', category: 'public_transport.subway.entrance'},
  geometry: {coordinates: [37, 55]},
};

function point(id, city, roles, addressConflict = false) {
  return {
    id, city, address: `Тестовая улица, ${id}`, addressConflict, searchText: `${city.toLowerCase()} ${id}`,
    roles: roles.map(([transport, schedule, priority, need, shift = null], index) => ({
      id: `${id}-${index + 1}`, transport, schedule: [schedule].flat(), priority, need,
      title: transport === 'auto' ? 'Авто-курьер' : 'Электровело-курьер',
      coverage: '', perOrder: '', distance: '', ageRaw: '', scheduleRaw: '', conditions: '',
      superFocus: false, nsv: null, inProgress: null, shift, income: null, age: null,
    })),
  };
}

const autoDay = (priority, need) => ['auto', 'day', priority, need];
const points = [
  point('103', 'Москва', [autoDay('Критичный', 20)]),
  {...point('104', 'Москва', [autoDay('Низкий', 30)]), address: ''},
  point('101', 'Москва', [['auto', 'day', 'Высокий', 5, 4]]),
  point('106', 'Москва', [autoDay('Критичный', 7)], true),
  point('102', 'Москва', [autoDay('Высокий', 4)]),
  point('105', 'Москва', [['electric', 'night', 'Критичный', 90], ['auto', ['day', 'part'], 'Критичный', 10, 8]]),
  point('107', 'Москва', [['electric', 'night', 'Высокий', 6]]),
  point('108', 'Тула', [autoDay('Высокий', 8)]),
];
const coordinates = Object.fromEntries(
  Object.entries({'101': [55, 37.01], '102': [55, 37.03], '103': [55, 37.17], '107': [55.015, 37]})
    .map(([id, xy]) => {
      const {city, address} = points.find(item => item.id === id);
      return [id, {city, address, xy}];
    }),
);
coordinates['104'] = {city: 'Москва', address: 'Старый адрес, д. 104', xy: [55, 37.02]};

async function mapTestData(stores, coordinateRows, cityCenters, clock = Date.now()) {
  const data = {
    'coordinates.json': Buffer.from(JSON.stringify(coordinateRows)),
    'ru-city-centers.json': cityCenters ? Buffer.from(JSON.stringify(cityCenters)) : await readFile(new URL('../ru-city-centers.json', import.meta.url)),
    'rollback.json': Buffer.from(JSON.stringify({schema: 1, active: false})),
  };
  const hash = name => createHash('sha256').update(data[name]).digest('hex');
  function publish(stores) {
    data['demand.json'] = Buffer.from(JSON.stringify({schema: 3, sourceDate: '19.11.2026', publishedAt: new Date(clock++).toISOString(), points: stores}));
    data['publication.json'] = Buffer.from(JSON.stringify({
      schema: 1, demand: hash('demand.json'), locations: hash('coordinates.json'), cities: hash('ru-city-centers.json'),
    }));
  }
  publish(stores);
  return {data, publish};
}

async function openMap(page, stores = points, coordinateRows = coordinates, {selectCandidate = true, cityCenters} = {}) {
  const {data, publish} = await mapTestData(stores, coordinateRows, cityCenters, await page.evaluate(() => Date.now()));
  await page.route(geocoder, route => route.fulfill({
    headers: {'access-control-allow-origin': '*'}, json: {features: [station]},
  }));
  await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4//8/AwAI/AL+p5qgoAAAAABJRU5ErkJggg==', 'base64')}));
  await page.route(`${origin}/**`, async route => {
    const asset = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    if (!assets.includes(asset)) return route.fulfill({status: 404});
    if (Object.hasOwn(data, asset)) return route.fulfill({body: data[asset], contentType: 'application/json'});
    const body = await readFile(new URL(`../${asset}`, import.meta.url));
    return route.fulfill({
      body: asset === 'index.html' ? body.toString().replace(/name="vv-geoapify-key" content="[^"]*"/u, 'name="vv-geoapify-key" content="fixture"') : body,
      contentType: mimeTypes[asset.split('.').pop()] || 'application/json',
    });
  });
  await page.goto(origin);
  await page.locator('#refresh:enabled').waitFor();
  assert.equal(await content(page, '#count-label'), 'ТТ с открытой потребностью');
  assert.equal(await page.locator('#start-hint').isVisible(), true);
  if (selectCandidate) {
    await page.locator('#candidate-search').fill('метро Станция проверки');
    await page.getByRole('option', {name: /Станция проверки/}).click();
  }
  return publish;
}

const unknownGroup = '#without-coordinates-results';
const groupIds = (page, selector) => page.locator(`${selector} .point-card`).evaluateAll(cards => cards.map(card => card.dataset.point));
const content = (page, selector) => page.locator(selector).textContent();

async function assertGroups(page, nearest, unresolved, need) {
  const isNearbySearch = await page.locator('#nearby-panel').isVisible();
  assert.deepEqual(await groupIds(page, '#results'), nearest);
  assert.deepEqual(await groupIds(page, unknownGroup), unresolved);
  assert.equal(new Set(await groupIds(page, '#result-body')).size, nearest.length + unresolved.length);
  assert.equal(await content(page, '#count'), String(nearest.length));
  assert.equal(await page.locator('#unknown-distance-metric').isVisible(), isNearbySearch);
  if (isNearbySearch) assert.equal(await content(page, '#unknown-distance-count'), String(unresolved.length));
  assert.equal(await content(page, '#total-label'), isNearbySearch ? 'Недобор по обеим группам' : 'Суммарный недобор');
  assert.equal(await content(page, '#total'), String(need));
  assert.equal(await page.locator(`${unknownGroup} .point-distance`).count(), 0);
}

async function applyFilters(page, update, count) {
  await page.locator('#open-filters').click();
  await update();
  await page.waitForFunction(expected => document.getElementById('apply-filters').textContent === expected, `Показать ТТ · ${count}`);
  await page.locator('#apply-filters').click();
}

test('Chromium: two result groups survive mode, radius and filter changes on desktop and mobile', {skip, timeout: 90_000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath: chromePath});
  t.after(() => browser.close());

  for (const viewport of viewports) {
    await t.test(`${viewport.width} × ${viewport.height}`, {timeout: 25_000}, async t => {
      const mobile = viewport.width <= 759;
      const page = await browser.newPage({viewport, isMobile: mobile, hasTouch: mobile});
      t.after(() => page.close());
      await openMap(page);
      await assertGroups(page, ['101', '107', '102'], ['105', '106', '108', '104'], 160);
      assert.equal(await content(page, '#count-label'), 'В радиусе');
      assert.equal(await content(page, '#map-count'), 'В радиусе по прямой · 3');
      assert.equal(await content(page, '#nearby-missing'), 'Расстояние неизвестно 4');
      assert.equal(await page.locator('#map-frame').isVisible(), true);
      assert.equal(await page.locator('.leaflet-marker-icon[title*="№104"]').count(), 0);
      assert.equal(await page.locator('.leaflet-overlay-pane path[stroke-dasharray="5 4"]').count(), 1);
      assert.equal(await page.locator('#map-preview [data-point="101"]').isVisible(), mobile);
      assert.equal(await page.locator('.result-panel').isVisible(), !mobile);
      if (!mobile) {
        const [map, list] = await Promise.all([page.locator('#map-frame').boundingBox(), page.locator('.result-panel').boundingBox()]);
        assert.equal(map.y, list.y);
        assert.equal(map.height, list.height);
        assert.ok(Math.abs(map.width - 2 * list.width) < 2);
        assert.ok(list.y + list.height < viewport.height);
      }

      await page.locator('#nearby-missing').click();
      assert.equal(await page.locator('#map-frame').isVisible(), !mobile);
      assert.equal(await page.locator('#list-view').getAttribute('aria-pressed'), String(mobile));
      assert.equal(await page.locator('#without-coordinates-title:focus').count(), 1);
      if (!mobile) {
        assert.equal(await page.locator('#result-body').evaluate(node => node.scrollTop > 0), true);
        assert.equal(await page.evaluate(() => window.scrollY), 0);
      }
      assert.equal(await content(page, '#map-count'), 'В радиусе по прямой · 3');
      assert.equal(await content(page, '#nearby-results-title'), 'Ближайшие ТТ · 3');
      assert.equal(await content(page, '#without-coordinates-description'), 'Расстояние до этих ТТ пока неизвестно');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);

      await page.locator(`${unknownGroup} [data-point="104"]`).getByRole('button', {name: /Все роли и условия/}).click();
      assert.match(await content(page, '#detail .detail-address'), /Адрес уточняется/);
      assert.equal(await page.locator('#detail a[href*="rtext="]').count(), 0);
      await page.locator('#close-detail').click();

      await applyFilters(page, async () => {
        await page.locator('[data-transport="auto"]').click();
        await page.locator('#schedule').selectOption('day');
        await page.locator('#city-search').fill('Москва');
        await page.getByRole('option', {name: 'Москва', exact: true}).click();
      }, 5);
      await assertGroups(page, ['101', '102'], ['105', '106', '104'], 56);

      const multiple = page.locator(`${unknownGroup} [data-point="105"]`);
      assert.match(await multiple.textContent(), /Ещё 1 роль/);
      assert.match(await multiple.locator('.point-foot').textContent(), /по ролям в выдаче —\s*10 чел/);
      await multiple.getByRole('button', {name: /Все роли и условия/}).click();
      assert.match(await content(page, '#detail-title'), /№105/);
      assert.equal(await content(page, '#detail .detail-role h3'), 'Авто-курьер');
      assert.equal(await page.locator('#detail .distance-detail').count(), 0);
      const conditions = page.locator('#detail .selected-role');
      assert.match(await conditions.textContent(), /Подработка возможна/);
      assert.match(await conditions.textContent(), /Минимальная смена — 8 ч/);
      assert.match(await conditions.textContent(), /относится к одному выходу/);
      assert.match(await conditions.locator('.role-need').textContent(), /по выбранной роли —\s*10 чел/);
      const outOfScope = page.getByRole('button', {name: /Электровело-курьер.*Вне фильтров/});
      await outOfScope.click();
      assert.equal(await outOfScope.getAttribute('aria-pressed'), 'true');
      assert.match(await conditions.textContent(), /Минимальная смена не подтверждена/);
      assert.match(await conditions.textContent(), /Подработка не подтверждена/);
      assert.equal(await conditions.locator('.period-night').textContent(), 'Ночные');
      assert.match(await conditions.locator('.role-need').textContent(), /по выбранной роли —\s*90 чел/);
      await page.locator('#close-detail').click();

      const located = page.locator('#results [data-point="101"]');
      assert.match(await located.locator('.point-distance').textContent(), /км/);
      await located.getByRole('button', {name: /Все роли и условия/}).click();
      assert.match(await content(page, '#detail-title'), /№101/);
      assert.match(await content(page, '#detail .distance-detail'), /км по прямой от выбранного места/);
      await page.locator('#close-detail').click();

      await page.locator('#open-store-lookup').click();
      await page.locator('#search').fill('105');
      await page.getByRole('option', {name: /ТТ №105/}).click();
      assert.match(await content(page, '#detail-title'), /№105/);
      await page.locator('#close-detail').click();
      await assertGroups(page, ['101', '102'], ['105', '106', '104'], 56);

      await page.locator('#map-view').click();
      await page.locator('#radius').selectOption('1');
      await assertGroups(page, ['101'], ['105', '106', '104'], 52);
      await page.locator('#radius').selectOption('');
      await assertGroups(page, ['101', '102', '103'], ['105', '106', '104'], 76);
      assert.equal(await content(page, '#count-label'), 'С известным расстоянием');
      assert.equal(await content(page, '#map-count'), 'С известным расстоянием · 3');
      await applyFilters(page, () => page.locator('#shift').fill('4'), 1);
      await assertGroups(page, ['101'], [], 5);
      assert.equal(await page.locator('#nearby-missing').isEnabled(), false);
      await applyFilters(page, () => page.locator('#shift').fill(''), 6);
      await page.locator('#clear-candidate').click();
      await assertGroups(page, ['103', '105', '106', '101', '102', '104'], [], 76);
      assert.equal(await content(page, '#count-label'), 'ТТ с открытой потребностью');
      assert.equal(await page.locator('#nearby-missing').isVisible(), false);
      assert.equal(await page.locator('#without-coordinates').isVisible(), false);
      assert.equal(await page.locator('#results .point-distance').count(), 0);
    });
  }
});

test('Chromium: independent pagination, unknown-only and empty results on desktop and mobile', {skip, timeout: 90_000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath: chromePath});
  t.after(() => browser.close());
  const nearby = Array.from({length: 47}, (_, i) => point(String(300 + i), 'Москва', [autoDay('Высокий', 1)]));
  const unresolved = Array.from({length: 47}, (_, i) =>
    point(String(400 + i), 'Москва', [['electric', 'day', 'Высокий', 1]]));
  const coordinateRows = Object.fromEntries(nearby.map(({id, city, address}, i) =>
    [id, {city, address, xy: [55, 37 + (i + 1) / 10000]}]));
  const nearbyIds = nearby.map(store => store.id);
  const unresolvedIds = unresolved.map(store => store.id);

  for (const viewport of viewports) {
    await t.test(`${viewport.width} × ${viewport.height}`, {timeout: 25_000}, async t => {
      const mobile = viewport.width <= 759;
      const page = await browser.newPage({viewport, isMobile: mobile, hasTouch: mobile});
      t.after(() => page.close());
      await openMap(page, [...nearby, ...unresolved], coordinateRows);
      await page.locator('#nearby-missing').click();
      assert.equal(await content(page, '#nearby-results-title'), 'Ближайшие ТТ · 47');
      assert.equal(await content(page, '#without-coordinates-title'), 'ТТ без координат · 47');
      assert.equal(await content(page, '#total'), '94');
      assert.deepEqual(await groupIds(page, '#results'), nearbyIds.slice(0, 45));
      assert.deepEqual(await groupIds(page, unknownGroup), unresolvedIds.slice(0, 45));

      await page.locator('#more-without-coordinates').click();
      assert.deepEqual(await groupIds(page, unknownGroup), unresolvedIds);
      assert.deepEqual(await groupIds(page, '#results'), nearbyIds.slice(0, 45));
      assert.equal(await page.locator('#more-without-coordinates').isVisible(), false);
      assert.equal(await page.locator('#more').isVisible(), true);
      await page.locator('#more').click();
      await assertGroups(page, nearbyIds, unresolvedIds, 94);
      assert.equal(await page.locator('#more').isVisible(), false);

      await page.locator(`${unknownGroup} [data-point="446"] [data-open-point]`).click();
      assert.match(await content(page, '#detail-title'), /№446/);
      assert.equal(await page.locator('#detail .distance-detail').count(), 0);
      await page.locator('#close-detail').click();

      await applyFilters(page, () => page.locator('[data-transport="electric"]').click(), 47);
      assert.equal(await content(page, '#map-count'), 'В радиусе по прямой · 0');
      assert.equal(await content(page, '#count'), '0');
      assert.equal(await content(page, '#unknown-distance-count'), '47');
      assert.equal(await content(page, '#without-coordinates-title'), 'ТТ без координат · 47');
      assert.deepEqual(await groupIds(page, unknownGroup), unresolvedIds.slice(0, 45));
      await applyFilters(page, async () => {
        await page.locator('[data-transport="electric"]').click();
        await page.locator('[data-transport="moto"]').click();
      }, 0);
      await assertGroups(page, [], [], 0);
      assert.equal(await page.locator('#without-coordinates').isVisible(), false);
      assert.match(await content(page, '#results'), /Подходящих ТТ рядом не найдено/);
    });
  }
});

test('Chromium: clicking reset clears the filters and restores nearby results without losing the address or radius', {skip, timeout: 45_000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath: chromePath});
  t.after(() => browser.close());
  for (const viewport of [viewports[0], viewports[2]]) {
    await t.test(`${viewport.width} × ${viewport.height}`, {timeout: 20_000}, async t => {
      const mobile = viewport.width <= 759;
      const page = await browser.newPage({viewport, isMobile: mobile, hasTouch: mobile});
      t.after(() => page.close());
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await openMap(page);
      const address = await page.locator('#candidate-search').inputValue();

      for (const radius of ['5', '3']) {
        await page.locator('#radius').selectOption(radius);
        await page.locator('#open-filters').click();
        await page.getByRole('button', {name: 'Авто', exact: true}).click();
        await page.locator('#shift').fill('4');
        await page.waitForFunction(() => document.getElementById('apply-filters').textContent === 'Показать ТТ · 1');
        assert.equal(await content(page, '#filter-count'), '2');
        await page.getByRole('button', {name: 'Сбросить фильтры', exact: true}).click();
        assert.deepEqual(errors, []);
        assert.equal(await page.locator('#shift').inputValue(), '');
        assert.equal(await page.locator('[data-transport="auto"]').getAttribute('aria-pressed'), 'false');
        assert.equal(await content(page, '#filter-count'), '0');
        assert.equal(await page.locator('#filter-count').isVisible(), false);
        assert.equal(await content(page, '#apply-filters'), 'Показать ТТ · 7');
        await page.locator('#apply-filters').click();
        assert.equal(await page.locator('#candidate-search').inputValue(), address);
        assert.equal(await page.locator('#radius').inputValue(), radius);
        await assertGroups(page, ['101', '107', '102'], ['105', '106', '108', '104'], 160);
      }
    });
  }
});

test('Chromium: all roles at ТТ №4743 are adult-only in the card and clipboard after refresh and cache reload', {skip, timeout: 30_000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath: chromePath});
  t.after(() => browser.close());
  const page = await browser.newPage({permissions: ['clipboard-read', 'clipboard-write']});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const conflictingRole = {age: {min: 16, max: null}, ageRaw: '16', nsv: true,
    conditions: 'Формат: фултайм + подработка\nПрочее: Студенты — да; НСВ — да; Выходные — да',
    scheduleRaw: 'По 8 часов · Несовершеннолетние допускаются · Вечерние часы'};
  const store = point('4743', 'Москва', [autoDay('Критичный', 2), ['electric', ['night', 'part'], 'Критичный', 3, 8]]);
  const other = point('4744', 'Москва', [autoDay('Критичный', 1)]);
  for (const role of [...store.roles, ...other.roles]) Object.assign(role, conflictingRole);
  const publish = await openMap(page, [store, other], {});
  const openPoint = async id => {
    await page.locator('#open-store-lookup').click();
    await page.locator('#search').fill(id);
    await page.getByRole('option', {name: new RegExp(`ТТ №${id}`)}).click();
  };
  const noMinors = /нсв|несовершеннолетн|(?:от|с)\s*16\s*лет/iu;
  const checkRoles = async () => {
    await openPoint('4743');
    const roleButtons = page.locator('#detail [data-role]');
    assert.equal(await roleButtons.count(), store.roles.length);
    for (const button of await roleButtons.all()) {
      const roleId = await button.getAttribute('data-role');
      const role = store.roles.find(role => role.id === roleId);
      await button.click();
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('.hrm-schedule p').textContent(), 'По 8 часов · Вечерние часы');
      await page.getByText('Исходные условия роли в HRM', {exact: true}).click();
      const text = await page.locator('#detail').innerText();
      assert.match(text, /Возраст\s+От 18 лет/);
      assert.doesNotMatch(text, noMinors);
      assert.match(text, /Студенты — да; Выходные — да/);
      assert.match(text, /По 8 часов · Вечерние часы/);
      await page.getByRole('button', {name: 'Скопировать данные ТТ', exact: true}).click();
      await page.getByRole('button', {name: 'Данные скопированы', exact: true}).waitFor();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(copied.split(/\r?\n/u)[2], role.title);
      assert.match(copied, /Возраст: От 18 лет/);
      assert.match(copied, /Студенты — да; Выходные — да/);
      assert.doesNotMatch(copied, noMinors);
    }
    await page.locator('#close-detail').click();
  };
  await checkRoles();
  await openPoint('4744');
  assert.match(await page.locator('#detail').innerText(), /Принимает несовершеннолетних\s+Да/);
  assert.match(await page.locator('#detail').innerText(), /Возраст\s+От 16 лет/);
  await page.getByText('Исходные условия роли в HRM', {exact: true}).click();
  assert.match(await page.locator('#detail').innerText(), /НСВ — да/);
  await page.locator('#close-detail').click();

  const fresh = structuredClone(store);
  for (const role of fresh.roles) role.conditions += '\nВозраст: от 16 лет';
  publish([fresh, other]);
  await page.locator('#refresh').click();
  await page.getByText('Потребность обновлена', {exact: true}).waitFor();
  await checkRoles();
  await page.route(`${origin}/publication.json`, route => route.fulfill({status: 503}));
  await page.reload();
  await page.getByText(/Показана последняя сохранённая потребность/).waitFor();
  await checkRoles();
  await applyFilters(page, async () => {
    await page.locator('#filters summary').click();
    await page.locator('#minor').check();
    await page.locator('#age').fill('17');
  }, 1);
  assert.deepEqual(await groupIds(page, '#results'), ['4744']);
  await applyFilters(page, async () => {
    await page.locator('#minor').uncheck();
    await page.locator('#age').fill('18');
  }, 2);
  assert.deepEqual(await groupIds(page, '#results'), ['4743', '4744']);
  assert.deepEqual(errors, []);
});


test('Chromium: a failed geocoder keeps manual map selection available and Enter retries the same query', {skip, timeout: 90_000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath: chromePath});
  t.after(() => browser.close());
  for (const viewport of [...viewports, {width: 360, height: 800}]) {
    await t.test(`${viewport.width}×${viewport.height}`, async () => {
      const mobile = viewport.width < 760;
      const page = await browser.newPage({viewport, isMobile: mobile, hasTouch: mobile});
      try {
        const errors = []; page.on('pageerror', error => errors.push(error.message));
        await openMap(page, points, coordinates, {selectCandidate: false, cityCenters: {'москва': [55, 37]}});
        const actions = page.locator('.search-actions');
        const buttons = await actions.getByRole('button').evaluateAll(items => items.map(button => ({
          id: button.id, ...button.getBoundingClientRect().toJSON(),
        })));
        assert.deepEqual(buttons.map(button => button.id), ['open-filters', 'open-store-lookup', 'pick-candidate']);
        assert.ok(buttons.every(button => button.height === buttons[0].height && button.height >= 44 && button.right <= viewport.width));
        if (mobile) {
          assert.ok(buttons[2].top >= buttons[1].bottom);
        } else {
          assert.ok(buttons.every(button => button.top === buttons[0].top));
          assert.ok(buttons[2].left > buttons[1].right);
        }
        assert.equal(await page.getByRole('heading', {name: 'Каталог ТТ'}).count(), 0);
        assert.equal(await page.locator('.search-tools').getByRole('link', {name: /Geoapify/}).count(), 0);
        const attribution = page.locator('.service-footer').getByRole('link', {name: 'Geoapify', exact: true});
        assert.equal(await attribution.getAttribute('href'), 'https://www.geoapify.com/');
        assert.doesNotMatch(await attribution.getAttribute('rel') ?? '', /nofollow/);
        await page.unroute(geocoder);
        let attempts = 0;
        await page.route(geocoder, route => { attempts++; return route.abort(); });
        await page.locator('#candidate-search').fill('Москва Тестовая улица');
        await page.getByText('Сервис поиска адресов недоступен.', {exact: false}).waitFor();
        assert.equal(attempts, 1);
        await page.locator('#pick-candidate').click();
        assert.equal(await page.locator('#candidate-picker').isVisible(), true);
        assert.equal(await page.locator('#confirm-candidate').isEnabled(), false);
        await page.locator('#picker-city').selectOption('Москва');
        await page.getByRole('button', {name: 'Приблизить', exact: true}).click();
        await page.locator('#confirm-candidate:enabled').waitFor();
        await page.locator('#confirm-candidate').click();
        assert.equal(await page.locator('#candidate-picker').isVisible(), false);
        assert.match(await content(page, '#candidate-label'), /Место, выбранное на карте.*Указано вручную/);
        assert.equal(await page.locator('#candidate-search').inputValue(), 'Место, выбранное на карте');
        await assertGroups(page, ['101', '107', '102'], ['105', '106', '108', '104'], 160);
        assert.equal(attempts, 1);
        // Cancel preserves the previous selected place, distance groups and list view.
        await page.locator('#list-view').click();
        await page.locator('#pick-candidate').click();
        await page.locator('#cancel-candidate').click();
        assert.equal(await page.locator('#list-view').getAttribute('aria-pressed'), 'true');
        await assertGroups(page, ['101', '107', '102'], ['105', '106', '108', '104'], 160);
        await page.locator('#clear-candidate').click();
        await page.locator('#candidate-search').fill('Москва Тестовая улица');
        await page.getByText('Сервис поиска адресов недоступен.', {exact: false}).waitFor();
        assert.equal(attempts, 2);
        await page.unroute(geocoder);
        await page.route(geocoder, route => { attempts++; return route.fulfill({json: {features: [station]}}); });
        await page.locator('#candidate-search').press('Enter');
        const option = page.getByRole('option', {name: /Станция проверки/});
        await option.waitFor();
        const optionsBox = await page.locator('#candidate-options').boundingBox();
        const actionsBox = await actions.boundingBox();
        assert.ok(mobile ? optionsBox.y + optionsBox.height <= actionsBox.y : optionsBox.x + optionsBox.width <= actionsBox.x);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await option.click();
        assert.equal(attempts, 3);
        await assertGroups(page, ['101', '107', '102'], ['105', '106', '108', '104'], 160);
        assert.deepEqual(errors, []);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      } finally { await page.close(); }
    });
  }
});

test('Chromium IME: first Russian word shows suggestions before commit, without space or blur', {skip, timeout: 40_000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath: chromePath});
  t.after(() => browser.close());
  for (const viewport of [viewports[2], viewports[0]]) {
    await t.test(viewport.width + ' px', async t => {
      const mobile = viewport.width < 760;
      const page = await browser.newPage({viewport, locale: 'ru-RU', isMobile: mobile, hasTouch: mobile});
      t.after(() => page.close());
      await openMap(page, points, coordinates, {selectCandidate: false});
      const calls = [];
      await page.route(geocoder, route => {
        calls.push(new URL(route.request().url()).searchParams.get('text'));
        return route.fulfill({json: {features: []}});
      });
      const input = page.locator('#candidate-search'), first = page.locator('#candidate-options li').first();
      const ime = await page.context().newCDPSession(page);
      const compose = text => ime.send('Input.imeSetComposition', {
        text, selectionStart: text.length, selectionEnd: text.length,
      });
      await input.focus();
      await input.evaluate(el => {
        const trace = window.imeEvents = [];
        for (const type of ['compositionstart','compositionend','blur','input']) {
          el.addEventListener(type, event => trace.push([type,event.isComposing]));
        }
      });
      // Blink itself emits composing input events. No compositionend until commit.
      for (let i = 1; i <= 'Перово'.length; i++) await compose('Перово'.slice(0,i));
      await first.waitFor({timeout: 3500});
      assert.match(await first.textContent(), /^ПеровоМетро.*Москва/);
      const trace = await page.evaluate(() => window.imeEvents);
      assert.equal(trace[0][0], 'compositionstart');
      assert.ok(trace.some(([name, composing]) => name === 'input' && composing));
      assert.ok(!trace.some(([name]) => name === 'compositionend' || name === 'blur'));
      assert.deepEqual(calls, ['Перово']);
      assert.equal(await input.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', isComposing: true, cancelable: true, bubbles: true,
      }))), true, 'IME Enter must not be intercepted by the suggestions');
      await ime.send('Input.insertText', {text: 'Перово '});
      assert.ok(await first.isVisible(), 'commit must not hide an already visible option');
      await input.fill('  Перово  ');
      assert.ok(await first.isVisible());
      assert.equal(await input.inputValue(), '  Перово  ');
      await input.fill('');
      await page.keyboard.insertText(' ');
      await compose('Нижегородская');
      await first.waitFor({timeout: 3500});
      assert.match(await first.textContent(), /^НижегородскаяМетро/);
      await ime.send('Input.insertText', {text: 'Арбатская'});
      await first.filter({hasText: /^АрбатскаяМетро/}).waitFor({timeout: 3500});
      assert.deepEqual(calls, ['Перово','Нижегородская','Арбатская']);
      assert.equal(await page.locator('.candidate-marker-wrap').count(), 0);
      await (mobile ? first.tap() : first.click());
      await page.locator('#nearby-panel').waitFor();
      assert.match(await content(page, '#candidate-label'), /Арбатская/);
      await page.locator('#clear-candidate').click();
      await compose('Перово');
      await first.filter({hasText: /^ПеровоМетро/}).waitFor({timeout: 3500});
      await (mobile ? first.tap() : first.click());
      assert.match(await content(page, '#candidate-label'), /Перово/);
      assert.equal(await first.isVisible(), false);
    });
  }
});

test('Chromium IME: change-only replacement and late responses cannot resurrect stale choices', {skip, timeout: 20_000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath: chromePath});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await openMap(page, points, coordinates, {selectCandidate: false});
  // Deliberately ignore AbortSignal in this provider. The UI must still discard
  // both a late success and a late failure, even for an A -> B -> A edit.
  const result = await page.evaluate(async () => {
    const {setupLookup} = await import('./lookup.js');
    const input = document.createElement('input'), options = document.createElement('ul');
    const status = document.createElement('p');
    document.body.append(input,options,status);
    const requests = [];
    let started;
    setupLookup({input, options, status, debounce: 0, lookup: (value, signal) =>
      new Promise((resolve,reject) => { requests.push({value,signal,resolve,reject}); started(); })});
    input.focus();
    const edit = (value, type) => new Promise(resolve => {
      started = resolve;
      input.value = value;
      input.dispatchEvent(new Event(type));
    });
    await edit('Перово','input');
    await edit('Арбатская','change');
    await edit(' Перово ','input');
    requests[2].resolve([{label:'Перово',kind:'Метро'}]);
    await Promise.resolve();
    requests[0].resolve([{label:'Старый ответ'}]);
    requests[1].reject(new Error('late'));
    await Promise.resolve();
    const visible = [options.textContent,status.textContent];
    input.blur();
    input.dispatchEvent(new CompositionEvent('compositionend'));
    input.dispatchEvent(new Event('change'));
    await new Promise(resolve => setTimeout(resolve, 0));
    return {visible, closed: options.hidden, calls: requests.map(r => [r.value,r.signal.aborted])};
  });
  assert.deepEqual(result, {visible:['ПеровоМетро',''], closed:true,
    calls:[['Перово',true],['Арбатская',true],['Перово',false]]});
});

test('Chromium: candidate search cancels stale work, caches misses, and preserves selection after failures', {skip, timeout: 45_000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath: chromePath});
  t.after(() => browser.close());
  for (const viewport of [viewports[0], viewports[2]]) {
    await t.test(viewport.width + ' px', async t => {
      const mobile = viewport.width < 760;
      const page = await browser.newPage({viewport, isMobile: mobile, hasTouch: mobile});
      t.after(() => page.close());
      await openMap(page);
      const search = page.locator('#candidate-search');
      const selected = await content(page, '#candidate-label');
      await page.unroute(geocoder);
      const requests = [];
      let releaseStalled;
      let markStarted;
      const late = new Promise(resolve => { releaseStalled = resolve; });
      const started = new Promise(resolve => { markStarted = resolve; });
      t.after(releaseStalled);
      await page.route(geocoder, async route => {
        const query = new URL(route.request().url()).searchParams.get('text');
        requests.push(query);
        if (query === 'Ногинск, устаревший запрос' || query === 'Запрос с тайм-аутом') {
          markStarted();
          await late;
          await route.fulfill({json: {features: [station]}}).catch(() => {});
          return;
        }
        if (query === 'Сбой сервиса') return route.fulfill({status: 503});
        return route.fulfill({json: {features: []}});
      });
      await search.fill('Ног');
      await search.fill('Ногинск');
      await search.fill('Ногинск, устаревший запрос');
      await page.getByText('Ищем…', {exact: true}).waitFor();
      await started;
      assert.deepEqual(requests, ['Ногинск, устаревший запрос']);
      const failed = page.waitForEvent('requestfailed', {predicate: request =>
        new URL(request.url()).searchParams.get('text') === 'Ногинск, устаревший запрос'});
      await search.fill('Ногинск, неизвестная улица');
      await failed;
      await search.press('Enter');
      await page.getByText('Адрес не найден.', {exact: false}).waitFor();
      assert.deepEqual(requests, ['Ногинск, устаревший запрос', 'Ногинск, неизвестная улица']);
      await search.press('Enter');
      await page.getByText('Адрес не найден.', {exact: false}).waitFor();
      assert.equal(requests.length, 2);
      assert.equal(await content(page, '#candidate-label'), selected);
      await search.fill('Сбой сервиса');
      await page.getByText('Сервис поиска адресов недоступен.', {exact: false}).waitFor();
      assert.equal(await content(page, '#candidate-label'), selected);
      await search.fill('Запрос с тайм-аутом');
      await page.getByText('Сервис поиска адресов недоступен.', {exact: false}).waitFor();
      releaseStalled();
      assert.equal(await content(page, '#candidate-label'), selected);
      assert.equal(await page.locator('#candidate-options').isVisible(), false);
      await assertGroups(page, ['101', '107', '102'], ['105', '106', '108', '104'], 160);
    });
  }
});

test('Chromium: copy address and selected role on desktop and phone, with manual fallback', {skip, timeout: 45_000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath: chromePath});
  t.after(() => browser.close());
  const address = 'Москва, ул. Коровий Вал, д. 1А, стр. 2';
  const store = {...point('101', 'Москва', [['auto', ['day', 'full'], 'Высокий', 5, 8],
    ['electric', [], 'Высокий', 2]]), address};
  const raw = 'По согласованию · 2 / 2 в ночь · 4 / 2\n' + 'Вечерние часы · '.repeat(16) + '5 / 2';
  Object.assign(store.roles[0], {scheduleRaw: raw, age: {min: 18, max: null}, conditions:
    'Формат: фултайм\nЧасы: 09:00–21:00\nМин. смена: 8 часов\nДокументы: Медкнижка обязательна\nПрочее: НСВ — нет'});
  const locations = {'101': {city: store.city, address, xy: [55, 37.01]}};
  const expected = [
    'ВкусВилл · ТТ №101', address, 'Авто-курьер', 'Формат занятости: Полная занятость',
    'График: Дневные смены, 2/2 в ночь, 4/2, 5/2', 'Часы работы: 09:00–21:00', 'Минимальная смена: 8 ч',
    'Возраст: От 18 лет', 'Документы: Медкнижка обязательна',
  ].join('\n');
  for (const viewport of [viewports[0], viewports[2], viewports[3], {width:360,height:800}]) {
    await t.test(viewport.width + ' px', async t => {
      const mobile = viewport.width < 760;
      const page = await browser.newPage({viewport, isMobile: mobile, hasTouch: mobile,
        permissions: ['clipboard-read', 'clipboard-write']});
      t.after(() => page.close());
      await openMap(page, [store], locations);
      await page.locator('#open-store-lookup').click();
      await page.locator('#search').fill('101');
      await page.getByRole('option', {name: /ТТ №101/}).click();
      assert.match(await page.locator('.distance-detail').innerText(), /км по прямой/);
      const addressText = page.locator('.detail-address');
      assert.equal(await addressText.innerText(), address);
      assert.equal(await addressText.evaluate(el => getComputedStyle(el).userSelect), 'text');
      const addressButton = page.getByRole('button', {name: 'Скопировать адрес', exact: true});
      assert.ok((await addressButton.boundingBox()).height >= 44);
      await (mobile ? addressButton.tap() : addressButton.click());
      await page.getByRole('button', {name: 'Адрес скопирован', exact: true}).waitFor();
      const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
      assert.equal(await clipboard(), address);
      const schedules = page.getByRole('button', {name: 'Скопировать графики', exact: true});
      assert.ok((await schedules.boundingBox()).height >= 44);
      assert.equal(await page.locator('.hrm-schedule p').textContent(), raw);
      assert.ok(await page.locator('#detail').evaluate(el => el.scrollWidth <= el.clientWidth));
      await (mobile ? schedules.tap() : schedules.click());
      await page.getByText('Графики скопированы', {exact:true}).waitFor();
      assert.equal((await clipboard()).replace(/\r\n/g, '\n'), raw);
      const copyDetails = page.getByRole('button', {name: 'Скопировать данные ТТ', exact: true});
      await (mobile ? copyDetails.tap() : copyDetails.click());
      await page.getByRole('button', {name: 'Данные скопированы', exact: true}).waitFor();
      assert.equal((await clipboard()).replace(/\r\n/g, '\n'), expected);
      await page.getByRole('button', {name: /Электровело-курьер/}).click();
      assert.equal(await schedules.count(), 0);
      assert.match(await page.locator('.hrm-schedule p').textContent(), /Требует уточнения/);
      await copyDetails.click();
      await page.getByRole('button', {name: 'Данные скопированы', exact: true}).waitFor();
      assert.equal((await clipboard()).replace(/\r\n/g, '\n'), [
        'ВкусВилл · ТТ №101', address, 'Электровело-курьер',
        'Формат занятости: Требует уточнения', 'График: Требует уточнения',
        'Часы работы: Требует уточнения', 'Минимальная смена: Требует уточнения', 'Возраст: Требует уточнения',
      ].join('\n'));
      await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true, value: () => Promise.reject(new Error('Clipboard unavailable')),
      }));
      await (mobile ? addressButton.tap() : addressButton.click());
      await page.getByText('Не удалось скопировать автоматически.', {exact: false}).waitFor();
      assert.equal(await page.locator('#copy-value').inputValue(), address);
      assert.equal(await page.getByRole('button', {name: 'Адрес скопирован', exact: true}).count(), 0);
    });
  }
});

test('Chromium: the store header keeps close and copy address separate on narrow screens', {skip, timeout: 45_000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath: chromePath});
  t.after(() => browser.close());
  const stores = [
    {...point('6875', 'Астрахань', [autoDay('Высокий', 4)]), address: 'Астрахань, ул. Кирова, д. 1'},
    {...point('6876', 'Александровско'.repeat(5), [autoDay('Высокий', 4)]),
      address: 'пос. Александровский, пр. Железнодорожный, павильон ' + 'СевероЗападный'.repeat(6)},
  ];
  for (const width of [320, 360, 390]) {
    await t.test(`${width} px`, async t => {
      const page = await browser.newPage({viewport: {width, height: 740}, isMobile: true, hasTouch: true,
        permissions: ['clipboard-read', 'clipboard-write']});
      t.after(() => page.close());
      await openMap(page, stores, {}, {selectCandidate: false});
      const dialog = page.locator('#detail');
      const close = dialog.getByRole('button', {name: 'Закрыть карточку'});
      const copy = dialog.getByRole('button', {name: 'Скопировать адрес'});
      for (const store of stores) {
        await page.locator('#open-store-lookup').tap();
        await page.locator('#search').fill(store.id);
        await page.getByRole('option', {name: new RegExp(`ТТ №${store.id}`)}).tap();
        assert.equal(await dialog.getByRole('heading', {level: 2}).textContent(), `ТТ №${store.id} — ${store.city}`);

        await page.keyboard.press('Tab');
        assert.equal(await copy.evaluate(button => button === document.activeElement), true);
        await page.keyboard.press('Shift+Tab');
        const layout = await dialog.evaluate(element => {
          const box = selector => element.querySelector(selector).getBoundingClientRect().toJSON();
          const button = element.querySelector('#close-detail');
          const {outlineOffset, outlineWidth} = getComputedStyle(button);
          return {
            close: box('#close-detail'), title: box('#detail-title'),
            address: box('.detail-address'), copy: box('[data-copy-address]'),
            outline: parseFloat(outlineOffset) + parseFloat(outlineWidth),
            keyboardFocus: button.matches(':focus-visible'),
            overflow: element.scrollWidth > element.clientWidth || document.documentElement.scrollWidth > innerWidth,
          };
        });
        assert.equal(layout.keyboardFocus, true);
        assert.ok(layout.outline > 0);
        for (const [label, box] of [['close', layout.close], ['copy', layout.copy]]) {
          assert.ok(box.width >= 44 && box.height >= 44, `${label} target must be at least 44×44 px`);
        }
        assert.ok(layout.title.right <= layout.close.left - layout.outline, 'close focus outline must clear the title');
        assert.ok(Math.min(layout.address.top, layout.copy.top) >= layout.close.bottom + layout.outline,
          'close focus outline must clear the address and copy button');
        assert.equal(layout.overflow, false);

        await copy.tap();
        await dialog.getByRole('button', {name: 'Адрес скопирован'}).waitFor();
        const expectedAddress = store.address.startsWith(store.city) ? store.address : `${store.city}, ${store.address}`;
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expectedAddress);
        await close.tap();
        await dialog.waitFor({state: 'hidden'});
      }
    });
  }
});

test('Chromium: superfocus markers, roles, count and sort agree across screen sizes and expire in the open map', {skip, timeout: 65_000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath: chromePath});
  t.after(() => browser.close());
  const stores = [
    point('121','Москва',[['electric','day','Низкий',2],autoDay('Высокий',4)]),
    point('122','Москва',[autoDay('Критичный',5)]),
    point('123','Москва',[autoDay('Средний',7)]),
    point('124','Москва',[autoDay('Высокий',3)]),
  ];
  for (const index of [0,2,3]) Object.assign(stores[index].roles[0], {superFocus:true,focusPeriods:[['2026-12-09','2026-12-10']]});
  const locations = Object.fromEntries([37.025,37.01,37.04].map((lon,i)=>[stores[i].id,
    {city:'Москва',address:stores[i].address,xy:[55,lon]}]));
  for (const width of [1440,320,360,390]) {
    await t.test(width+' px', async t => {
      const page = await browser.newPage({viewport:{width,height:900},isMobile:width<760,hasTouch:width<760});
      t.after(()=>page.close());
      await page.clock.install({time:new Date('2026-12-10T20:50:00Z')});
      await openMap(page,stores,locations);
      assert.equal(await content(page,'#focus-count'),'2');
      assert.deepEqual(await groupIds(page,'#results'),['122','121','123']);
      await page.getByRole('img',{name:'Всего ТТ: 3, суперфокусных: 2'}).first().waitFor();
      await page.locator('#focus-sort').click();
      assert.equal(await page.locator('#radius').inputValue(),'5');
      assert.deepEqual(await groupIds(page,'#results'),['121','123','122']);
      assert.equal(await page.locator('#results [data-point="122"] .focus-badge').count(),0);
      assert.equal(await page.locator('#results [data-point="121"] .focus-badge').count(),1);
      await page.locator('#focus-only').click();
      assert.deepEqual(await groupIds(page,'#results'),['121','123']);
      assert.equal(await content(page,'#focus-count'),'2');
      await page.locator('#list-view').click();
      await page.locator('#results [data-point="121"] [data-open-point]').click();
      assert.equal(await content(page,'#detail .detail-role h3'),'Электровело-курьер');
      assert.equal(await page.locator('#detail .detail-role .focus-badge').count(),1);
      await page.locator('#detail [data-role="121-2"]').click();
      assert.equal(await page.locator('#detail .detail-role .focus-badge').count(),0);
      assert.equal(await page.locator('#detail [data-role="121-1"] .focus-badge').count(),1);
      await page.locator('#close-detail').click();
      await applyFilters(page,()=>page.locator('[data-transport="auto"]').click(),2);
      assert.deepEqual(await groupIds(page,'#results'),['123']);
      assert.equal(await content(page,'#focus-count'),'1');
      await page.clock.setSystemTime(new Date('2026-12-10T21:00:00Z'));
      await page.clock.runFor(15000);
      assert.equal(await content(page,'#focus-count'),'0');
      await page.getByRole('heading',{name:'Подходящих суперфокусов нет'}).waitFor();
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true);
    });
  }
});

test('Chromium: station, district and settlement require a choice and use distinct coordinates', {skip,timeout:60000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath:chromePath});
  t.after(() => browser.close());
  for (const width of [1440,320,360,390]) {
    await t.test(width+' px', async t => {
      const mobile = width < 760;
      const page = await browser.newPage({viewport:{width,height:820},isMobile:mobile,hasTouch:mobile});
      t.after(()=>page.close());
      const stores = [point('101','Москва',[autoDay('Высокий',1)]), point('102','Москва',[autoDay('Средний',2)])];
      const coords = Object.fromEntries(stores.map(({id,address,city},i)=>[id,{address,city,xy:i?[55.6989,37.7715]:[55.7319,37.73]}]));
      await openMap(page,stores,coords,{selectCandidate:false});
      await page.unroute(geocoder);
      await page.route(geocoder, route => {
        const district = new URL(route.request().url()).searchParams.get('text').includes('Кузьминки');
        const properties = district ? {result_type:'suburb',name:'район Кузьминки',state:'Москва'} :
          {result_type:'city',name:'Нижегородская',state:'Краснодарский край',category:'populated_place'};
        route.fulfill({json:{features:[{properties:{country_code:'ru',...properties},
          geometry:{coordinates:district?[37.7715,55.6989]:[39.9217,44.2713]}}]}});
      });
      const input = page.locator('#candidate-search'), options = page.locator('#candidate-options li');
      const pick = option => mobile ? option.tap() : option.click();
      await input.fill('Нижегородская');
      await options.nth(2).waitFor();
      assert.match(await options.first().textContent(),/Метро.*Москва/);
      assert.match(await options.nth(2).textContent(),/Населённый пункт.*Краснодарский/);
      await input.press('Enter');
      assert.equal(await page.locator('.candidate-marker-wrap').count(),0);
      await pick(options.first());
      await page.locator('#radius').selectOption('1');
      assert.deepEqual(await groupIds(page,'#results'),['101']);
      await input.fill('Кузьминки');
      const district = options.filter({hasText:'Район ·'});
      await district.waitFor();
      await pick(district);
      assert.match(await content(page,'#candidate-label'),/район Кузьминки/);
      assert.deepEqual(await groupIds(page,'#results'),['102']);
      assert.equal(await page.locator('.candidate-marker-wrap').count(),1);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
    });
  }
});

test('Chromium: a previously opened map loads matching app, model and styles with a warm HTTP cache', {skip, timeout: 35_000}, async t => {
  const {chromium} = await import(pathToFileURL(playwrightPath));
  const browser = await chromium.launch({executablePath: chromePath});
  t.after(() => browser.close());

  const files = Object.fromEntries(await Promise.all(assets.map(async name =>
    [name, await readFile(new URL('../' + name, import.meta.url))])));
  const {data} = await mapTestData(points, coordinates);
  Object.assign(files, data);
  const html = files['index.html'].toString();
  const version = html.match(/src="\.\/app\.js\?v=([^"]+)"/)?.[1];
  assert.ok(version);
  assert.notEqual(version, '20261208-search');
  assert.notEqual(version, '20261211-location');
  assert.ok(html.includes('href="./styles.css?v=' + version + '"'));
  assert.ok(files['app.js'].toString().includes("from './model.js?v=" + version + "';"));
  for (const name of ['nearby.js', 'lookup.js', 'locations.js']) {
    assert.ok(files['app.js'].toString().includes(`from './${name}?v=${version}';`));
  }

  const previousHtml = html.replaceAll('?v=' + version, '?v=20261208-search');
  const legacyModel = files['model.js'].toString().split('\nexport function copyAddress(')[0];
  const previous = {
    '/app.js?v=20261208-search': [
      "import {UNKNOWN} from './model.js';",
      "document.getElementById('count').textContent = UNKNOWN ? 'Старая версия' : '';",
    ].join('\n'),
    '/model.js': legacyModel,
    '/styles.css?v=20261208-search': ':root { --fixture-old-css: 1; }',
  };
  let released = false;
  const server = createServer((request, response) => {
    const requestUrl = new URL(request.url, 'http://127.0.0.1');
    const asset = requestUrl.pathname === '/' ? 'index.html' : requestUrl.pathname.slice(1);
    const stale = previous[requestUrl.pathname + requestUrl.search];
    const body = stale ?? (asset === 'index.html' && !released ? previousHtml : files[asset]);
    if (body === undefined) {
      response.writeHead(404).end();
      return;
    }
    const type = mimeTypes[asset.split('.').pop()] || 'application/json';
    response.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': stale ? 'public, max-age=3600' : 'no-store',
    }).end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  // Request interception disables Chromium's network cache. Use a real local server.
  await page.goto(url, {waitUntil: 'domcontentloaded'});
  await page.waitForFunction(() => document.getElementById('count').textContent === 'Старая версия');
  for (const name of Object.keys(previous)) {
    const resource = new URL(name, url).href;
    assert.ok(await page.evaluate(address => performance.getEntriesByName(address).some(e => e.transferSize > 0), resource));
  }
  const warmPage = await context.newPage();
  await warmPage.goto(url, {waitUntil: 'domcontentloaded'});
  await warmPage.waitForFunction(() => document.getElementById('count').textContent === 'Старая версия');
  for (const name of Object.keys(previous)) {
    const resource = new URL(name, url).href;
    assert.ok(await warmPage.evaluate(address => performance.getEntriesByName(address).some(e => e.transferSize === 0), resource));
  }
  await warmPage.close();

  released = true;
  assert.equal(await content(page, '#count'), 'Старая версия');
  await page.reload({waitUntil: 'domcontentloaded'});
  await page.waitForFunction(expected => document.getElementById('count').textContent === expected, String(points.length));
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--fixture-old-css')), '');
  for (const file of ['app.js', 'model.js', 'styles.css', 'lookup.js', 'locations.js']) {
    assert.ok(await page.evaluate(address => performance.getEntriesByName(address).some(e => e.transferSize > 0),
      new URL(file + '?v=' + version, url).href));
  }
  await page.locator('#open-store-lookup').click();
  await page.locator('#search').fill('101');
  await page.getByRole('option', {name: /ТТ №101/}).click();
  assert.ok(await page.getByRole('button', {name: 'Скопировать адрес', exact: true}).isVisible());
  assert.deepEqual(errors, []);
});
