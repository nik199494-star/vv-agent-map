import assert from 'node:assert/strict';
import test from 'node:test';
import {candidateCopy, copyAddress} from '../model.js';

const address = 'Москва, ул. Коровий Вал, д. 1А, стр. 2';
const point = {id: '101', city: 'Москва', address, distance: 1.8};
const role = {
  title: 'Авто-курьер', schedule: ['full', 'day'], scheduleRaw: 'По 8 часов',
  shift: 8, age: {min: 18, max: null}, income: null,
  conditions: 'Формат: фултайм\nМин. смена: 8 часов\nЧасы: с 9 до 21; 09:00—21:00\n⚠️ Важно: кандидатов на смены короче 8 часов не направляем\n\nПрочее: —\nДокументы: Медкнижка обязательна; НСВ — нет\nМедкнижка обязательна\nВозраст: 18+',
};

test('address uses only the source address and adds a missing city once', () => {
  assert.equal(copyAddress(point), address);
  assert.equal(copyAddress({...point, address: 'ул. Коровий Вал, д. 1А, стр. 2'}), address);
  assert.equal(copyAddress({...point, address: 'Москва ш. МКАД 14-й км, д. 1'}), 'Москва ш. МКАД 14-й км, д. 1');
  assert.equal(copyAddress({...point, address: ''}), '');
});

test('candidate text separates shift type, opening hours and minimum duration', () => {
  assert.equal(candidateCopy(point, role), [
    'ВкусВилл · ТТ №101', address, 'Авто-курьер',
    'Формат занятости: Полная занятость', 'График: Дневные смены',
    'Часы работы: 09:00–21:00', 'Минимальная смена: 8 ч', 'Возраст: От 18 лет',
    'Документы: Медкнижка обязательна',
  ].join('\n'));
});

test('a partially filled role keeps uncertainty and preserves qualified notes', () => {
  const unknown = {...role, title: 'Электровело-курьер', schedule: [], shift: null, age: null,
    conditions: 'Важно: —\nПрочее: —\nЧасы: Полная смена 12 часов\nДокументы: Паспорт обязателен',
  };
  assert.equal(candidateCopy(point, unknown), [
    'ВкусВилл · ТТ №101', address, 'Электровело-курьер',
    'Формат занятости: Требует уточнения', 'График: Требует уточнения',
    'Часы работы: Требует уточнения', 'Минимальная смена: Требует уточнения',
    'Возраст: Требует уточнения', 'Комментарий о выходах: Полная смена 12 часов', 'Документы: Паспорт обязателен',
  ].join('\n'));
  const night = {...unknown, schedule: ['part', 'night'], scheduleRaw: '2 / 2 в ночь · По 8 часов',
    conditions: 'Часы: подработка: с 19:00 до 00:00\nПрочее: НСВ — да; Выходные — да'};
  const text = candidateCopy(point, night);
  assert.match(text, /График: Ночные смены, 2\/2 в ночь\nЧасы работы: Подработка: 19:00–00:00/);
  assert.match(text, /Выходные — да/);
  assert.doesNotMatch(text, /НСВ|Ориентир дохода/);
});

test('confirmed refusal of minors is preserved even if the age field is absent or contradictory', () => {
  const limited = {...role, nsv: false, age: {min: 16, max: 60},
    conditions: 'Возраст: 16–60 лет\nДокументы: Паспорт обязателен\nПрочее: НСВ — нет'};
  const text = candidateCopy(point, limited);
  assert.match(text, /Возраст: Требует уточнения\. Кандидатов младше 18 лет не направляют\. Верхняя граница по HRM — 60 лет\./);
  assert.doesNotMatch(text, /16–60|НСВ/);
  assert.match(candidateCopy(point, {...limited, age: null, conditions: ''}), /Возраст: От 18 лет/);
});

const shiftExamples = [
  {
    "id": "8145",
    "city": "Москва",
    "address": "Москва, ул. Коровий Вал, д. 1А, стр. 2",
    "role": {
      "title": "Электровело-курьер (ночь)",
      "conditions": "Формат: фултайм\nМин. смена: ⚠ уточнить\nЧасы: полный день\n⚠️ Важно: —\nПрочее: НСВ — нет",
      "schedule": [
        "full",
        "night"
      ],
      "scheduleRaw": "5 / 2 ночь · 5 / 1 ночь · 6 / 1 только ночь · 2 / 2 в ночь · 4 / 2 ночь · 3 / 3 ночь · 3 / 2 ночь",
      "shift": null,
      "age": {
        "min": 18,
        "max": null
      },
      "nsv": false,
      "income": {
        "min": 7000,
        "max": 7000
      }
    }
  },
  {
    "id": "6849",
    "city": "Москва",
    "address": "Москва, ш. Рублёвское, д. 70, к. 6",
    "role": {
      "title": "Электровело-курьер",
      "conditions": "Формат: фултайм\nМин. смена: ⚠ уточнить\nЧасы: см. График HRM\n⚠️ Важно: —\nПрочее: НСВ — нет",
      "schedule": [
        "full"
      ],
      "scheduleRaw": "6 / 1 · 5 / 2 · По согласованию с куратором",
      "shift": null,
      "age": {
        "min": 23,
        "max": null
      },
      "nsv": false,
      "income": {
        "min": 5000,
        "max": 5000
      }
    }
  }
];

test('real 8145 and 6849 show one minimum shift line and keep their role conditions', () => {
  for (const {role, ...store} of shiftExamples) {
    const text = candidateCopy(store, role);
    const minimum = text.split('\n').filter(line => /^(?:мин\.|минимальная) смена:/iu.test(line));
    assert.deepEqual(minimum, ['Минимальная смена: Требует уточнения']);
    assert.doesNotMatch(text, /⚠|НСВ/iu);
    assert.ok(text.includes(store.address));
  }
  const [night, day] = shiftExamples.map(({role, ...store}) => candidateCopy(store, role));
  assert.match(night, /График: Ночные смены/);
  assert.match(night, /Комментарий о выходах: полный день/);
  assert.match(night, /Возраст: От 18 лет/);
  assert.match(day, /График: 6\/1, 5\/2/);
  assert.match(day, /Возраст: От 23 лет/);
});

test('minimum shift placeholders and repeated hours do not erase additional restrictions', () => {
  const cases = [
    {shift: null, line: 'Мин. смена: ⚠️ уточнить; Только в выходные'},
    {shift: null, line: 'Минимальная смена: ⚠ уточнить — Только в выходные'},
    {shift: 8, line: 'Мин. смена: 8 часов; Только в выходные'},
  ];
  for (const {shift, line} of cases) {
    const text = candidateCopy(point, {...role, shift, conditions: line});
    assert.deepEqual(text.split('\n').filter(row => /^(?:мин\.|минимальная) смена:/iu.test(row)),
      ['Минимальная смена: ' + (shift === null ? 'Требует уточнения' : '8 ч')]);
    assert.match(text, /^Условия выхода: Только в выходные$/m);
    assert.doesNotMatch(text, /⚠/u);
  }
});
