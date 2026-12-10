export const UNKNOWN = 'Требует уточнения';

export const TRANSPORT = {
  auto: 'Авто', electric: 'Электровело', moto: 'Мото', walk: 'Пеший',
  'auto-night': 'Авто · ночь', 'electric-night': 'Электровело · ночь',
  'moto-night': 'Мото · ночь', 'walk-night': 'Пеший · ночь',
};

export const SCHEDULE = {
  day: 'Дневные', evening: 'Вечерние', night: 'Ночные', part: 'Подработка', full: 'Фултайм',
};

export const normalize = value => String(value ?? '').toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/[^\p{L}\d]+/gu, ' ').trim();
const priorityOrder = ['критичный', 'наивысший', 'горящий', 'высокий', 'средний', 'обычный', 'низкий'];
export function rank(priority) {
  const index = priorityOrder.indexOf(normalize(priority));
  return index < 0 ? priorityOrder.length : index;
}

export function tone(priority) {
  return ['urgent', 'top', 'top', 'high'][rank(priority)] ?? 'normal';
}

const moscowDate = new Intl.DateTimeFormat('ru-RU', {timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit'});
export const focusDay = (now = new Date()) => moscowDate.format(now).split('.').reverse().join('-');

export function withActiveFocus(points, day, sourceDate) {
  const legacyDay = String(sourceDate ?? '').split('.').reverse().join('-');
  return points.map(point => ({...point, roles: point.roles.map(role => ({
    ...role,
    superFocus: role.superFocus && (Array.isArray(role.focusPeriods)
      ? role.focusPeriods.some(period => Array.isArray(period) && period.length === 2 &&
        /^\d{4}-\d{2}-\d{2}$/.test(period[0]) && /^\d{4}-\d{2}-\d{2}$/.test(period[1]) &&
        period[0] <= day && day <= period[1])
      : day === legacyDay),
  }))}));
}

export const hasFocus = point => point.matched.some(role => role.superFocus);
export const focusedRole = point => point.matched.find(role => role.superFocus) ?? point.matched[0];
export function focusFirst(points) {
  // Stable sort preserves distance within each group, or the usual HRM order without an origin.
  return points.sort((a, b) => Number(hasFocus(b)) - Number(hasFocus(a)));
}

const underageNote = /(?<![\p{L}\p{N}])(?:нсв|несовершеннолетн\p{L}*|(?:от|с)\s+1[0-7]\s+лет|(?:до|младше)\s+18\s+лет)(?![\p{L}\p{N}])/iu;
const ageField = /^возраст(?:ные ограничения)?\s*[:—–-]/iu;
const agencyPay = /100\s*зз|(?:доход\p{L}*|доплат\p{L}*|итого|вознаграждени\p{L}*|ставк\p{L}*|выплат\p{L}*|бонус\p{L}*|преми\p{L}*)[^;·\n]{0,40}?(?<!\p{L})(?:ка(?!\p{L})|агент\p{L}*)|агентск\p{L}*\s+(?:доход|доплат|вознаграждени|ставк|выплат|бонус|преми)/iu;

export function withoutAgencyPay(value) {
  const text = String(value ?? '');
  if (!agencyPay.test(text)) return text;
  return text.split(/\r?\n/u).map(line => {
    if (!agencyPay.test(line)) return line;
    return line.split(/[;·]/u).map(part => part.trim()).filter(part => part && !agencyPay.test(part))
      .join(line.includes('·') ? ' · ' : '; ');
  }).filter(Boolean).join('\n');
}

function withoutAgeNotes(text) {
  return text.split(/\r?\n/u).flatMap(line => {
    const prefix = line.match(/^\s*Прочее:\s*/iu)?.[0] ?? '';
    const parts = line.slice(prefix.length).split(/[;·]/u).map(part => part.trim());
    const kept = parts.filter(part => !underageNote.test(part) && !ageField.test(part));
    if (kept.length === parts.length) return [line];
    const remaining = kept.filter(Boolean).join(line.includes('·') ? ' · ' : '; ');
    return remaining ? [prefix + remaining] : [];
  }).join('\n');
}

// The project owner confirmed an 18+ policy for every role at this store.
// Apply it to each display snapshot without changing the verified release or cache.
export function applyPointRules(points) {
  return points.map(point => point.id !== '4743' ? point : {
    ...point,
    adultOnly: true,
    roles: point.roles.map(role => ({
      ...role,
      age: {min: 18, max: null},
      ageRaw: '18',
      nsv: false,
      conditions: withoutAgeNotes(role.conditions),
      scheduleRaw: withoutAgeNotes(role.scheduleRaw),
    })),
  });
}

export function findPoints(points, filters) {
  const terms = normalize(filters.search).split(' ').filter(term => term && term !== 'тт');
  const conditionTerms = normalize(filters.conditions).split(' ').filter(Boolean);
  const byRole = (role) => {
    const {transport, priority, superFocus, need, schedule, format, minor, shift, age, incomeFrom, incomeTo} = filters;
    const acceptsMinor = role.nsv === true && (!role.age || role.age.min < 18 && (role.age.max === null || role.age.max >= 14));
    return (!transport.length || transport.includes(role.transport))
      && (!priority || role.priority === priority)
      && (need === null || role.need >= need)
      && (!schedule || role.schedule.includes(schedule))
      && (!format || role.schedule.includes(format))
      && (!(minor || (age !== null && age < 18)) || acceptsMinor)
      && (!conditionTerms.length || conditionTerms.every(term => normalize(role.conditions).includes(term)))
      && (shift === null || (role.shift !== null && role.shift <= shift))
      && (age === null || (role.age && age >= role.age.min && (role.age.max === null || age <= role.age.max)))
      && (incomeFrom === null || (role.income && role.income.max >= incomeFrom))
      && (incomeTo === null || (role.income && role.income.min <= incomeTo))
      && (!superFocus || role.superFocus === (superFocus === 'yes'));
  };
  if (filters.incomeFrom !== null && filters.incomeTo !== null && filters.incomeFrom > filters.incomeTo) return [];
  return points.flatMap(point => {
    if (filters.city && filters.city !== point.city) return [];
    if (terms.length && !terms.every(term => point.searchText.includes(term))) return [];
    const roles = point.roles.filter(byRole);
    if (!roles.length) return [];
    return [{...point, matched: roles, need: roles.reduce((total, role) => total + role.need, 0)}];
  }).sort((a, b) => rank(a.matched[0].priority) - rank(b.matched[0].priority) || b.need - a.need || a.id.localeCompare(b.id, 'ru'));
}

export const number = value => new Intl.NumberFormat('ru-RU', {maximumFractionDigits: 2}).format(value);
export const incomeText = value => value ? `${number(value.min)}${value.max === value.min ? '' : `–${number(value.max)}`} ₽/день` : UNKNOWN;
export const ageText = value => {
  if (!value) return UNKNOWN;
  if (value.min === 0 && value.max === null) return 'Ограничения не указаны в листе';
  if (value.min === 0) return `До ${value.max} лет`;
  return value.max === null ? `От ${value.min} лет` : `${value.min}–${value.max} лет`;
};

export function copyAddress(point) {
  const {address, city} = point;
  const text = address?.trim();
  if (!meaningful(text)) return '';
  const cityKey = normalize(city);
  return cityKey && !(' ' + normalize(text) + ' ').includes(' ' + cityKey + ' ')
    ? city.trim() + ', ' + text : text;
}

const notConfirmed = /^(?:⚠\uFE0F?\s*)?(?:[-–—]+|нет данных|н\s*\/\s*д|не (?:указан[оаы]?|подтвержден[оаы]?)|уточнить|требует уточнения|см\.?\s*график\s*hrm)[.!]?$/iu;
const nsvNote = /(?<![\p{L}\d])нсв(?![\p{L}\d])/iu;
const workHours = /^(?:подработка:\s*)?(?:с\s+)?(?:[01]?\d|2[0-3])(?::[0-5]\d)?\s+до\s+(?:(?:[01]?\d|2[0-3])(?::[0-5]\d)?|24:00)$/iu;
const clockHours = /^(?:подработка:\s*)?(?:[01]?\d|2[0-3]):[0-5]\d\s*[–—-]\s*(?:(?:[01]?\d|2[0-3]):[0-5]\d|24:00)$/iu;
const structuredHours = value => Boolean(value) && value.split(/\s*[;,·/]\s*/u)
  .every(part => workHours.test(part) || clockHours.test(part));
const rotation = /^\d{1,2}\s*\/\s*\d{1,2}(?:\s+(?:в\s+)?(?:день|ночь))?$/iu;
const dayParts = {day: 'Дневные смены', evening: 'Вечерние смены', night: 'Ночные смены'};
const meaningful = text => Boolean(text) && !notConfirmed.test(text);
const withoutJargon = text => text.replace(/фул[\s-]*тайм/giu, 'полная занятость');

function candidateAge(role) {
  const age = role.age;
  const listed = age && (age.min || age.max !== null) ? ageText(age) : UNKNOWN;
  if (role.nsv !== false || age?.min >= 18) return listed;
  if (age && (age.min > 0 || (age.max !== null && age.max < 18))) {
    const limit = age.max >= 18 ? ' Верхняя граница по HRM — ' + age.max + ' лет.' : '';
    return UNKNOWN + '. Кандидатов младше 18 лет не направляют.' + limit;
  }
  return ageText({min: 18, max: age?.max ?? null});
}

export function candidateCopy(point, role) {
  const formats = [];
  if (role.schedule.includes('full')) formats.push('Полная занятость');
  if (role.schedule.includes('part')) formats.push('Подработка');
  const rawSchedule = withoutAgencyPay(role.scheduleRaw).split(/\s*[·;\n]\s*/u);
  const shifts = role.schedule.map(key => dayParts[key]).filter(Boolean);
  const rotations = rawSchedule.filter(value => rotation.test(value))
    .map(value => value.replace(/\s*\/\s*/u, '/'));
  const clocks = new Map();
  const notes = new Set();
  const extras = [];
  const shift = role.shift === null ? UNKNOWN : number(role.shift) + ' ч';
  const age = candidateAge(role);
  const addHours = value => {
    const time = value.match(/\d{1,2}(?::\d{2})?/gu).map(part => {
      const [hour, minute = '00'] = part.split(':');
      return hour.padStart(2, '0') + ':' + minute;
    });
    const label = /^подработка:/iu.test(value) ? 'Подработка: ' : '';
    const interval = label + time.join('–');
    clocks.set(interval, interval);
  };

  for (const raw of withoutAgencyPay(role.conditions).split(/\r?\n/u)) {
    const line = withoutJargon(raw.replace(/^\s*⚠\uFE0F?\s*/u, '').trim());
    if (!meaningful(line)) continue;
    const field = /^([\p{L}.\s]+):\s*(.*)$/u.exec(line);
    const label = normalize(field?.[1]);
    const value = (field?.[2] ?? line).trim();
    if (!meaningful(value)) continue;
    const minimumShiftField = label === 'мин смена' || label === 'минимальная смена';
    const repeatedMinimum = /^кандидатов на смены короче (\d+) часов не направляем[.!]?$/iu.exec(value);
    if (repeatedMinimum && Number(repeatedMinimum[1]) === role.shift) continue;
    if (label === 'возраст' && (normalize(value) === normalize(ageText(role.age)) ||
        (role.age?.max === null && value === role.age.min + '+') || age.startsWith(UNKNOWN + '.'))) continue;
    if (label === 'формат' || label === 'формат занятости') {
      const words = normalize(value);
      if (words === normalize(formats.join(' ')) || words === normalize(formats.toReversed().join(' '))) continue;
      if (!formats.length) {
        formats.push(value.charAt(0).toUpperCase() + value.slice(1));
        continue;
      }
    }
    const hoursField = label === 'часы' || label === 'часы работы';
    if (hoursField && structuredHours(value)) {
      for (const part of value.split(/\s*[;,·/]\s*/u)) addHours(part);
      continue;
    }
    if (nsvNote.test(label)) continue;
    const clarification = /^(?:⚠\uFE0F?\s*)?уточнить\s*[:,—–-]\s*/iu;
    const parts = value.split(/\s*[;·]\s*/u)
      .map(part => minimumShiftField ? part.replace(clarification, '') : part);
    const remaining = parts.filter(part => {
      if (minimumShiftField && role.shift !== null) {
        const duration = /^(\d+(?:[,.]\d+)?)\s*ч(?:\.|ас(?:а|ов)?)?$/iu.exec(part);
        if (duration && Number(duration[1].replace(',', '.')) === role.shift) return false;
      }
      const key = normalize(part);
      if (!meaningful(part) || nsvNote.test(part) || !key || notes.has(key)) return false;
      notes.add(key);
      return true;
    });
    if (remaining.length) {
      const plain = !label || label === 'прочее';
      const prefix = minimumShiftField ? 'Условия выхода: ' :
        hoursField ? 'Комментарий о выходах: ' : plain ? '' : field[1].trim() + ': ';
      extras.push(prefix + remaining.join('; '));
    }
  }

  if (!clocks.size) {
    rawSchedule.filter(structuredHours).flatMap(value => value.split(/\s*[;,·/]\s*/u)).forEach(addHours);
  }
  const schedule = [...new Set([...shifts, ...rotations])].join(', ') || UNKNOWN;
  const hours = [...clocks.values()].join('; ') || UNKNOWN;
  return [
    'ВкусВилл · ТТ №' + point.id, copyAddress(point) || 'Адрес требует уточнения', role.title,
    'Формат занятости: ' + (formats.join(', ') || UNKNOWN),
    'График: ' + schedule,
    'Часы работы: ' + hours,
    'Минимальная смена: ' + shift,
    'Возраст: ' + age,
    ...(role.income ? ['Ориентир дохода: ' + incomeText(role.income) + '. Зависит от выполненных заказов.'] : []),
    ...extras,
  ].join('\n');
}
