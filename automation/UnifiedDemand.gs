/* Add alongside the existing normalization/history script and Projection.gs. */
var VV_UPDATE = {
  site: 'https://nik199494-star.github.io/vv-agent-map/',
  api: 'https://api.github.com/repos/nik199494-star/vv-agent-map/',
  workflow: 'actions/workflows/update-demand.yml',
  state: 'VV_UNIFIED_UPDATE_STATE',
  freshness: 'VV_UNIFIED_UPDATE_FRESHNESS',
  queue: 'VV_UNIFIED_UPDATE_QUEUE',
  worker: 'VV_UNIFIED_UPDATE_WORKER',
  heartbeat: 'VV_UNIFIED_UPDATE_HEARTBEAT',
  token: 'VV_PREVIEW_DISPATCH_TOKEN'
};

function vvUnifiedOnOpen() {
  var menu = SpreadsheetApp.getUi().createMenu('ВВ Потребность')
    .addItem('Обновить потребность', 'vvUpdateDemand')
    .addItem('Повторить публикацию карты', 'vvRetryDemandMap')
    .addItem('Проверить обновление', 'vvCheckDemandUpdate');
  if (PropertiesService.getScriptProperties().getProperty('VV_UNIFIED_READY') !== '1') {
    menu.addSeparator().addItem('Принять RAW (прежняя схема)', 'refreshDemand');
  }
  menu.addToUi();
}

function vvInstallUnifiedUpdate() {
  vvUpdateAuthorize_();
  var book = vvUpdateBook_();
  vvUpdateBookId_('VV_KNOWLEDGE_BOOK_ID'); vvUpdateBookId_('VV_AGENT_BOOK_ID');
  if (typeof refreshDemand !== 'function' || typeof vvProjection_ !== 'function') throw Error('Нет действующей нормализации или Projection.gs.');
  vvUpdateApi_(VV_UPDATE.workflow); // Read-only preflight; no release is started.
  PropertiesService.getScriptProperties().setProperty('VV_UNIFIED_READY', '1');
  ['vvUnifiedOnOpen', 'vvContinueDemandUpdate'].forEach(function (handler) {
    ScriptApp.getProjectTriggers().filter(function (trigger) { return trigger.getHandlerFunction() === handler; })
      .forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
  });
  vvInstallDemandWorker();
  vvUpdateStatus_(book, {message: 'Готово к обновлению. Вставьте свежую FULL-выгрузку в HRM FULL и выберите «Обновить потребность».', stage: 'Готово'});
  vvUnifiedOnOpen();
}

function vvUpdateBook_() {
  var active = SpreadsheetApp.getActiveSpreadsheet();
  var id = vvUpdateBookId_('VV_WORK_BOOK_ID');
  if (active && active.getId() !== id) throw Error('Команда доступна только в основной рабочей книге.');
  return active || SpreadsheetApp.openById(id);
}

function vvUpdateBookId_(name) {
  var value = PropertiesService.getScriptProperties().getProperty(name) || '';
  if (!/^[A-Za-z0-9_-]{30,100}$/.test(value)) throw Error('Техническая настройка не завершена: задайте ' + name + '.');
  return value;
}

function vvUpdateHash_(text) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)
    .map(function (n) { return ('0' + (n & 255).toString(16)).slice(-2); }).join('');
}

function vvUpdateReadState_() {
  return JSON.parse(PropertiesService.getScriptProperties().getProperty(VV_UPDATE.state) || 'null');
}

function vvUpdateSave_(state) {
  PropertiesService.getScriptProperties().setProperty(VV_UPDATE.state, JSON.stringify(state));
  return state;
}

function vvUpdateStamp_(at) {
  return at ? Utilities.formatDate(new Date(at), 'Europe/Moscow', 'dd.MM.yyyy HH:mm:ss') + ' МСК' : '';
}

function vvUpdateFreshness_(state) {
  var props = PropertiesService.getScriptProperties();
  var fresh = JSON.parse(props.getProperty(VV_UPDATE.freshness) || '{}');
  if (state.tablesReady || state.success) fresh.tables = state.acceptedAt;
  if (state.success || state.mapVerified) fresh.map = state.acceptedAt;
  if (state.tablesReady || state.success || state.mapVerified) props.setProperty(VV_UPDATE.freshness, JSON.stringify(fresh));
  return fresh;
}

function vvUpdateStatus_(book, state) {
  var sh = book.getSheetByName('Обновление') || book.insertSheet('Обновление');
  var fresh = vvUpdateFreshness_(state);
  var rows = [
    ['Обновление потребности', ''], ['Этап', state.stage || ''], ['Результат', state.message || ''],
    ['Данные приняты', vvUpdateStamp_(state.acceptedAt)], ['Запрос', state.marker || ''], ['Снимок карты', state.id || ''],
    ['Сообщение агентам', state.announcement || 'Пока не отправлять: обновление карты не подтверждено.'],
    ['Карта', VV_UPDATE.site], ['Как обновить', '1. Замените выгрузку на листе HRM FULL целиком, с заголовками. 2. ВВ Потребность → Обновить потребность.'],
    ['Если обработка ещё идёт', 'Дождитесь результата здесь или выберите ВВ Потребность → Проверить обновление.'],
    ['Важно', 'Время выше — принятие данных системой. Дата формирования выгрузки HRM отсутствует в её столбцах.'],
    ['Актуальность таблиц', vvUpdateStamp_(fresh.tables) || 'Ожидает подтверждения'],
    ['Актуальность карты', vvUpdateStamp_(fresh.map) || 'Ожидает подтверждения'],
    ['ТТ для геопроверки', state.locationWarning || '']
  ];
  sh.getRange(1, 1, rows.length, 2).setValues(rows).setWrap(true).setVerticalAlignment('top');
  sh.setColumnWidth(1, 180); sh.setColumnWidth(2, 660);
  sh.getRange('A1:B1').setBackground('#287a35').setFontColor('#ffffff').setFontWeight('bold');
  sh.setFrozenRows(1); sh.autoResizeRows(1, rows.length);
  return state;
}

// A2:P803 is manual. A804:P1003 is reserved for the array result, never for corrections.
// Input ranges are explicit so Sheets recalculates on edits, without permissions or side effects.
/**
 * @customfunction
 */
function VV_TT_DIRECTORY(titles, cities, manualIds) {
  var manual = new Set(manualIds.map(function (r) { return vvId_(r[0]); }));
  var entries = new Map();
  titles.forEach(function (row, n) {
    var title = vvText_(row[0]);
    var match = title.match(/^\s*(\d{3,6})[\s_,]*(ДС|ГС|М|Ш|Ж)(?=[^А-Яа-яЁё]|$)[\s_,]*(.*)$/iu);
    if (!match) return;
    var id = vvId_(match[1]);
    if (!id || manual.has(id)) return;
    var city = vvCity_(cities[n][0]);
    if (/^(не определ|город уточняется|уточнить)/iu.test(city)) city = '';
    var previous = entries.get(id);
    if (previous) {
      if (previous.title !== title || previous.city !== city) previous.conflict = true;
      return;
    }
    entries.set(id, {title: title, tag: match[2], city: city, tail: match[3]});
  });
  if (entries.size > 200) throw Error('Нет места в автоматической части справочника ТТ.');
  if (!entries.size) return '';
  return Array.from(entries, function (pair) {
    var id = pair[0], row = pair[1], city = row.conflict ? '' : row.city;
    var tail = row.tail, address = '';
    // A city embedded in the title must match the independent city field exactly.
    // Keep an empty directory address for ambiguous names so the raw label cannot leak through XLOOKUP.
    if (city && /^[А-Яа-яЁё-]{3,}\d+[А-Яа-я]?$/.test(tail)) {
      address = city + ', ' + tail.replace(/([А-Яа-яЁё])(\d)/, '$1 $2');
    } else if (city && tail.split('_').length === 2 && vvKey_(tail.split('_')[0]) === vvKey_(city)) {
      var part = tail.split('_')[1].trim();
      if (/^(?:\d{1,3}-(?:й|я|е)\s+)?(?:мкр\.?|микрорайон|ул\.?\s+[а-яё -]+|улица\s+[а-яё -]+)[,\s]+д(?:\.|ом)?\s*\d{1,4}[а-яё]?(?:\/\d{1,3})?(?:[,\s]+(?:к\.?|корпус|стр\.?|строение)\s*\d{1,3}[а-яё]?)*$/iu.test(part)) {
        address = city + ' ' + part;
      }
    }
    var note = address ? 'Название ТТ в HRM FULL; координаты не подтверждены' : 'Адрес требует проверки';
    return [id, row.tag, city, address, '', '', '', '', '', '', city ? 'Город из HRM FULL' : '', '', '', note, address, note];
  });
}

function vvCheckDirectory_(book) {
  var sheet = book.getSheetByName('Справочник ТТ');
  if (!sheet) throw Error('Контроль: нет справочника ТТ.');
  if (!/^=VV_TT_DIRECTORY\(/i.test(sheet.getRange('A804').getFormula())) {
    throw Error('Контроль: проверьте формулу справочника ТТ в A804. Обновление остановлено.');
  }
  var ids = new Set();
  sheet.getRange('A2:D1003').getDisplayValues().forEach(function (row, n) {
    if (row.some(function (cell) { return /^#/.test(vvText_(cell)); })) {
      throw Error('Контроль: ошибка в справочнике ТТ, строка ' + (n + 2) + '. Проверьте автоматический диапазон и ручные записи.');
    }
    var id = vvId_(row[0]);
    if (id && ids.has(id)) throw Error('Контроль: повтор ID в справочнике ТТ №' + id + '.');
    if (id) ids.add(id);
  });
}

function vvUpdateFull_(book) {
  vvCheckDirectory_(book);
  var sheet = book.getSheetByName('HRM FULL');
  if (!sheet || sheet.getLastRow() < 2 || sheet.getLastRow() >= 1200) throw Error('HRM FULL пуст или достиг предела 1200 строк. Нужна полная выгрузка и проверка диапазонов.');
  var rows = sheet.getDataRange().getValues();
  var cols = vvColumns_(rows[0], ['ID', 'Название', 'Вакансия', 'Кол-во позиций', 'Закрыто позиций', 'Недобор', 'Дата создания']);
  var ids = new Set();
  rows.slice(1).forEach(function (row, i) {
    if (!row.some(function (v) { return vvText_(v); })) return;
    var id = vvText_(row[cols[0]]);
    if (!/^\d+$/.test(id) || /^0+$/.test(id) || ids.has(id) ||
        !vvText_(row[cols[1]]) || !vvText_(row[cols[2]])) throw Error('Дубль ID или некорректная заявка HRM FULL в строке ' + (i + 2) + '.');
    ids.add(id);
    if (!vvUpdateWaveDate_(row[cols[6]])) throw Error('Неверная дата создания заявки HRM FULL, строка ' + (i + 2) + '.');
    var counts = cols.slice(3, 6).map(function (c) { return vvNumber_(row[c]); });
    if (counts.some(function (n) { return n === null; }) || counts[0] !== counts[1] + counts[2]) throw Error('Неверный план, факт или недобор HRM FULL, строка ' + (i + 2) + '.');
  });
  if (!ids.size) throw Error('В HRM FULL нет заявок.');
  return vvUpdateHash_(JSON.stringify(rows.map(function (row) { return row.map(function (v) { return v instanceof Date ? v.toISOString() : v; }); })));
}

function vvUpdateControl_(book) {
  var rows = book.getSheetByName('Контроль').getRange('A1:B18').getDisplayValues();
  if (!/^Снимок принят/.test(rows[1][1])) throw Error('Снимок HRM не принят. Исправьте замечания в Контроле.');
  // B13 counts missing directory entries. A valid HRM ID and city still belong in the views.
  [8, 9, 11, 16, 17].forEach(function (i) {
    if (vvNumber_(rows[i][1]) !== 0) throw Error('Контроль: ' + rows[i][0] + ' = ' + rows[i][1] + '. Обновление остановлено.');
  });
}

function vvUpdateGrid_(book, name, width) {
  var sh = book.getSheetByName(name);
  if (!sh || sh.getLastRow() >= 4999) throw Error('Отсутствует витрина или превышен диапазон ' + name + '.');
  return sh.getRange(1, 1, Math.max(4, sh.getLastRow()), width).getDisplayValues();
}

// Name the delayed view and keep the same checks for business columns and dates.
function vvUpdateCheckView_(work, points, cities, label) {
  var core = vvProjection_(work, 'core'), detail, totals;
  try { detail = vvProjection_(points, 'core'); totals = vvProjection_(cities, 'cities'); }
  catch (error) {
    if (!/^(В витрине отсутствует дата|Ошибка формулы в витрине|Пустая витрина)/.test(error.message)) throw error;
    throw Error('Витрины ещё не совпали: ' + label + '; ' + error.message);
  }
  if (core.core !== detail.core || core.cities !== totals.cities) {
    throw Error('Витрины ещё не совпали: ' + label + '; ожидаем пересчёт точек и городов.');
  }
  if (detail.date !== core.date || totals.date !== core.date) {
    throw Error('Витрины ещё не совпали: ' + label + '; дата не обновилась.');
  }
  // Check all common published role conditions, not only totals.
  var columns = ['ID ТТ', 'Роль', 'Город', 'Адрес', 'Приоритет', 'Недобор', 'В работе', 'Покрытие воронкой',
    'Доход, ₽/день', 'Средний ₽/заказ', 'Пробег, км/день', 'Возраст', 'График HRM', 'Доп. условия'];
  var signature = function (grid) {
    var ix = vvColumns_(grid[3], columns);
    return JSON.stringify(grid.slice(4).filter(function (r) { return ix.some(function (c) { return vvText_(r[c]); }); })
      .map(function (r) { return JSON.stringify(ix.map(function (c) { return vvText_(r[c]); })); }).sort());
  };
  if (signature(work) !== signature(points)) {
    throw Error('Витрины ещё не совпали: ' + label + '; условия ролей расходятся.');
  }
}

// Compare business columns across the three existing views, preserving their formulas/layouts.
function vvUpdateCompare_(work, agentPoints, agentCities, bzPoints, bzCities, date) {
  var normalizedWork = work.slice(0, 3).concat(work.slice(4)); // Working header is row 5.
  vvUpdateCheckView_(normalizedWork, bzPoints, bzCities, 'база знаний');
  vvUpdateCheckView_(normalizedWork, agentPoints, agentCities, 'агентская таблица');
  var points = agentPoints.map(function (r) { return r.slice(); });
  var cities = agentCities.map(function (r) { return r.slice(); });
  var focus = vvColumns_(points[3], ['Супер фокус'])[0];
  points.slice(4).forEach(function (r) { if (vvText_(r[focus]) === '—') r[focus] = ''; });
  points[2] = ['Данные приняты ' + date + ' · время формирования HRM не указано'];
  cities[2] = points[2].slice();
  var projection = vvProjection_(points, 'agent');
  return {points: points, cities: cities, projection: projection};
}

function vvUpdateRefreshImports_(book) {
  // Rewriting the same IMPORTRANGE formula triggers its reload (Google Sheets help).
  // Touch only existing import anchors: preserve formulas, formatting and column Q.
  ['Потребность точки', 'Потребность города'].forEach(function (name) {
    var sheet = book.getSheetByName(name);
    if (!sheet) throw Error('Отсутствует витрина ' + name + '.');
    ['A3', 'A5'].forEach(function (address) {
      var cell = sheet.getRange(address), formula = cell.getFormula();
      if (/\bIMPORTRANGE\s*\(/i.test(formula)) cell.setFormula(formula);
    });
  });
  SpreadsheetApp.flush();
}

function vvUpdateMissingAddresses_(points) {
  var ix = vvColumns_(points[3], ['ID ТТ', 'Адрес', 'Недобор']), addresses = new Map();
  points.slice(4).forEach(function (row) {
    if (!(vvNumber_(row[ix[2]]) > 0)) return;
    var id = vvId_(row[ix[0]]);
    addresses.set(id, Boolean(addresses.get(id) || vvHasAddress_(row[ix[1]])));
  });
  return Array.from(addresses).filter(function (entry) { return !entry[1]; })
    .map(function (entry) { return [entry[0], 'missing']; });
}

function vvUpdateLocationWarning_(issues) {
  if (!Array.isArray(issues)) return '';
  var missing = [], unresolved = [];
  issues.forEach(function (issue) {
    if (!Array.isArray(issue) || !vvId_(issue[0])) return;
    (issue[1] === 'missing' ? missing : unresolved).push('№' + vvId_(issue[0]));
  });
  return [missing.length ? 'Без адреса: ' + missing.join(', ') : '',
    unresolved.length ? 'Координаты требуют проверки: ' + unresolved.join(', ') : ''].filter(Boolean).join('\n');
}

function vvUpdateViews_(book, state) {
  var work = vvUpdateGrid_(book, 'Потребность точки v2', 17);
  var agent = SpreadsheetApp.openById(vvUpdateBookId_('VV_AGENT_BOOK_ID')),
    knowledge = SpreadsheetApp.openById(vvUpdateBookId_('VV_KNOWLEDGE_BOOK_ID'));
  if (state.refreshImports && !state.knowledgeImportsRefreshed) {
    state.phase = 'Обновление импорта базы знаний';
    vvUpdateRefreshImports_(knowledge); state.knowledgeImportsRefreshed = true; vvUpdateSave_(state);
  }
  var bzPoints = vvUpdateGrid_(knowledge, 'Потребность точки', 16),
    bzCities = vvUpdateGrid_(knowledge, 'Потребность города', 13);
  // The agent imports from the knowledge book. Refresh this second hop only
  // after its source is current, and never churn formulas on every timer tick.
  vvUpdateCheckView_(work.slice(0, 3).concat(work.slice(4)), bzPoints, bzCities, 'база знаний');
  if (state.refreshImports && !state.agentImportsRefreshed) {
    state.phase = 'Обновление импорта агентской витрины';
    vvUpdateRefreshImports_(agent); state.agentImportsRefreshed = true; vvUpdateSave_(state);
  }
  var views = vvUpdateCompare_(work,
    vvUpdateGrid_(agent, 'Потребность точки', 16), vvUpdateGrid_(agent, 'Потребность города', 13),
    bzPoints, bzCities, state.sourceDate);
  var matrix = vvUpdateFocusMatrix_(knowledge);
  var current = vvUpdateActiveRates_(matrix, state.sourceDate);
  vvUpdateCheckFocus_(bzPoints, views.points, current);
  views.focusPeriods = vvUpdateFocusPeriods_(matrix, state.sourceDate);
  views.matrix = matrix;
  views.waveMessage = vvUpdateWaveMessage_(matrix, state.sourceDate);
  views.missingAddresses = vvUpdateMissingAddresses_(views.points);
  return views;
}

function vvUpdateFocusMatrix_(knowledge) {
  var sheet = knowledge.getSheetByName('Периоды 100зз');
  if (!sheet) throw Error('В базе знаний отсутствует лист «Периоды 100зз».');
  var grid = sheet.getRange(3, 1, Math.max(sheet.getLastRow() - 2, 1), 9).getValues();
  var cols = vvColumns_(grid[0], ['ID ТТ', 'Точка', 'Регион', 'ЦД-1', 'Бонус 100зз', 'Итого агенту', 'Период с', 'Период по', 'Волна']);
  var ids = new Set();
  return grid.slice(1).map(function (r, index) {
    if (!r.some(vvText_)) return null;
    var row = cols.map(function (c) { return r[c]; });
    var id = vvId_(row[0]), from = vvUpdateWaveDate_(row[6]), to = vvUpdateWaveDate_(row[7]);
    var key = id + ':' + from;
    if (!id || !from || !to || to < from || ids.has(key) || !vvText_(row[1]) || !vvCity_(row[2]) ||
        !row.slice(3, 6).every(function (n) { return Number.isSafeInteger(n) && n >= 0; }) || row[3] + row[4] !== row[5]) {
      throw Error('Неверные ID, ставки или даты бонусной матрицы в строке ' + (index + 4) + '.');
    }
    ids.add(key);
    return {id: id, title: row[1], region: row[2], rate: row[4], from: from, to: to,
      fromDate: row[6], toDate: row[7], wave: row[8]};
  }).filter(Boolean);
}

function vvUpdateWaveDate_(value) {
  return value instanceof Date && !isNaN(value) ? Utilities.formatDate(value, 'Europe/Moscow', 'yyyy-MM-dd') : '';
}

function vvUpdateFocusPeriods_(matrix, sourceDate) {
  var today = sourceDate.split('.').reverse().join('-');
  return matrix.filter(function (row) { return row.rate > 0 && row.to >= today; })
    .map(function (row) { return JSON.stringify([row.id, row.from, row.to]); }).sort()
    .map(function (row) { return JSON.parse(row); });
}

function vvUpdateActiveRates_(matrix, sourceDate) {
  var day = sourceDate.split('.').reverse().join('-'), rates = new Map();
  matrix.forEach(function (r) {
    var prev = rates.get(r.id);
    if (r.rate > 0 && r.from <= day && day <= r.to && (!prev || prev.from < r.from)) rates.set(r.id, r);
  });
  return rates;
}

function vvUpdateCheckFocus_(bz, agent, rates) {
  function check(grid, column, label, match) {
    var ix = vvColumns_(grid[3], ['ID ТТ', column]);
    grid.slice(4).forEach(function (row) {
      var id = vvId_(row[ix[0]]);
      if (!id) return;
      var rate = rates.get(id)?.rate || 0;
      if (!match(vvText_(row[ix[1]]), rate)) {
        throw Error('Витрины ещё не совпали: ' + label + ', бонусная матрица ТТ №' + id + '.');
      }
    });
  }
  check(bz, 'Бонус 100зз', 'база знаний', function (value, rate) {
    return rate ? /^\+\s*[\d\s]+\s*₽$/u.test(value) && Number(value.replace(/[^\d]/g, '')) === rate : value === '—' || !value;
  });
  check(agent, 'Супер фокус', 'агентская таблица', function (value, rate) {
    return rate ? vvKey_(value) === 'да' : !value || value === '—';
  });
}

function vvUpdateWaveMessage_(matrix, sourceDate) {
  var day = sourceDate.split('.').reverse().join('-');
  var periods = new Set();
  matrix.forEach(function (r) {
    if (r.rate > 0 && r.from <= day && day <= r.to) {
      var display = function (date) { return date.split('-').reverse().join('.'); };
      periods.add(display(r.from) + '–' + display(r.to));
    }
  });
  return periods.size ? '🎯 Действующие периоды суперфокусов · ' + Array.from(periods).join(', ') +
    '. Актуальные ТТ и условия — База знаний → «Бонус 100зз».' : 'Действующих периодов суперфокусов на эту дату нет.';
}

// The payout book keeps its original source notes and past rates. Only append
// canonical periods after the existing mirror matches the source row by row.
function vvUpdatePayout_(matrix, sync) {
  var sheet = SpreadsheetApp.openById(vvUpdateBookId_('VV_PAYOUT_BOOK_ID')).getSheetByName('Периоды 100зз');
  if (!sheet) throw Error('Неверные настройки реестра оплат: нет матрицы периодов.');
  var grid = sheet.getRange(3, 1, Math.max(sheet.getLastRow() - 2, 1), 8).getValues();
  var columns = vvColumns_(grid[0], ['ID ТТ', 'Точка', 'Регион', 'Бонус 100зз', 'Период с', 'Период по', 'Волна', 'Источник']);
  if (!columns.every(function (c, i) { return c === i; })) throw Error('Неверные столбцы бонусной матрицы реестра оплат.');
  var length = grid.length - 1;
  if (length > matrix.length || (!sync && length !== matrix.length)) throw Error('Витрины не совпали: число периодов реестра оплат.');
  grid.slice(1).forEach(function (r, i) {
    var m = matrix[i];
    if (vvId_(r[0]) !== m.id || vvText_(r[1]) !== vvText_(m.title) || vvText_(r[2]) !== vvText_(m.region) ||
        r[3] !== m.rate || vvUpdateWaveDate_(r[4]) !== m.from || vvUpdateWaveDate_(r[5]) !== m.to) {
      throw Error('Витрины не совпали: ставка, ID или даты реестра оплат в строке ' + (i + 4) + '.');
    }
  });
  if (length === matrix.length) return;
  if (sheet.getMaxRows() < matrix.length + 3) sheet.insertRowsAfter(sheet.getMaxRows(), matrix.length + 3 - sheet.getMaxRows());
  var rows = matrix.slice(length).map(function (m) {
    return [m.id, m.title, m.region, m.rate, m.fromDate, m.toDate, m.wave, 'ВВ Агент | База знаний → Периоды 100зз']
      .map(function (v) { return typeof v === 'string' && /^[=+\-@]/.test(v) ? "'" + v : v; });
  });
  var start = length + 4;
  sheet.getRange(start, 5, rows.length, 2).setNumberFormat('dd.MM.yyyy');
  sheet.getRange(start, 1, rows.length, 8).setValues(rows);
  SpreadsheetApp.flush();
  vvUpdatePayout_(matrix, false);
}

function vvUpdateProjectionDigest_(views) {
  return vvUpdateHash_(views.projection.signature + (views.focusPeriods ? '\n' + JSON.stringify(views.focusPeriods) : ''));
}

function vvUpdateFreeze_(state, views) {
  var agent = SpreadsheetApp.openById(vvUpdateBookId_('VV_AGENT_BOOK_ID')), p = views.projection;
  var passport = {kind: 'production', sourceDateKind: 'accepted', id: state.id, sourceSnapshotId: state.sourceSnapshotId,
    sourceDate: state.sourceDate, acceptedAt: state.acceptedAt, requestedAt: state.requestedAt, rawDigest: state.rawDigest,
    digest: vvUpdateProjectionDigest_(views),
    metrics: {points: p.points, roles: p.roles, deficit: p.deficit}, geo: []};
  if (views.focusPeriods) passport.focusPeriods = views.focusPeriods;
  var write = function (name, grid, width) {
    var sh = agent.getSheetByName(name) || agent.insertSheet(name);
    if (sh.getMaxRows() < grid.length) sh.insertRowsAfter(sh.getMaxRows(), grid.length - sh.getMaxRows());
    if (sh.getMaxColumns() < width) sh.insertColumnsAfter(sh.getMaxColumns(), width - sh.getMaxColumns());
    sh.clearContents();
    var range = sh.getRange(1, 1, grid.length, width);
    // clearContents retains old currency/date formats when rows move between updates.
    range.setNumberFormat('@');
    range.setValues(grid.map(function (row) {
      return Array.from({length: width}, function (_, i) { var v = row[i] == null ? '' : String(row[i]); return /^[=+\-@]/.test(v) ? "'" + v : v; });
    }));
    SpreadsheetApp.flush();
    var actual = range.getDisplayValues();
    var equal = grid.every(function (row, r) {
      return Array.from({length: width}, function (_, i) { return row[i] == null ? '' : String(row[i]); })
        .every(function (value, i) { return actual[r] && actual[r][i] === value; });
    });
    if (!equal) throw Error('Витрина публикации изменила формат значений. Выпуск остановлен до записи паспорта.');
    sh.hideSheet();
  };
  // Commit marker is written last; readers reject a partially replaced projection by digest.
  write('Публикация точки', views.points, 16);
  write('Публикация города', views.cities, 13);
  SpreadsheetApp.flush();
  write('Паспорт публикации', [['Маркер', 'Паспорт'], [state.marker, JSON.stringify(passport)]], 2);
  SpreadsheetApp.flush();
  state.digest = passport.digest; state.metrics = passport.metrics;
  if (passport.focusPeriods) state.focusProtocol = 1;
}

function vvUpdateFetchError_(cause, posting) {
  // Classify locally: UrlFetch exceptions can contain URLs, headers or credentials.
  var detail = String(cause && cause.message || ''), code = 'NETWORK';
  var hint = 'Google не получил ответ от GitHub. Повторите проверку позже.';
  if (/script\.external_request|required permissions|you do not have permission to call|authorization is required|invalid scope|oauth scope|необходима авторизация|недостаточно разрешений/i.test(detail)) {
    code = 'OAUTH'; hint = 'Разрешите Google подключение к внешнему сервису для своей учётной записи и повторите обновление.';
  } else if (/not permitted by your admin|not allowed by your admin|allowlist|whitelist|запрещ[её]н[оа]? администратором/i.test(detail)) {
    code = 'POLICY'; hint = 'Администратору Google Workspace нужно проверить доступ к api.github.com.';
  } else if (/quota|invoked too many times|превышен[ао]? квот/i.test(detail)) {
    code = 'QUOTA'; hint = 'Google ограничил внешние запросы. Повторите обновление после восстановления квоты.';
  } else if (/invalid argument|invalid url|malformed url|invalid.*header|illegal.*header/i.test(detail)) {
    code = 'ARGUMENT'; hint = 'Техническому владельцу нужно проверить параметры запроса GitHub.';
  }
  var error = Error('[VV_FETCH_' + code + '] ' + hint + (posting ?
    ' Результат отправки уточняется по UUID; повторная отправка не выполняется.' : ' Новый запрос публикации не отправлялся.'));
  error.fetchCode = code;
  return error;
}

function vvUpdateApi_(path, body) {
  var token = (PropertiesService.getScriptProperties().getProperty(VV_UPDATE.token) || '').trim();
  if (!/^github_pat_[A-Za-z0-9_-]+$/.test(token)) throw Error('Техническая настройка не завершена: отсутствует токен запуска обновления.');
  var options = {method: body ? 'post' : 'get', muteHttpExceptions: true, followRedirects: false,
    escaping: false,
    headers: {Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10'}};
  if (body) { options.contentType = 'application/json'; options.payload = JSON.stringify(body); }
  var response;
  try { response = UrlFetchApp.fetch(VV_UPDATE.api + path, options); }
  catch (cause) { throw vvUpdateFetchError_(cause, Boolean(body)); }
  var status = response.getResponseCode();
  if (status === 204) return {};
  if (status < 200 || status >= 300) { var error = Error('GitHub вернул HTTP ' + status + '. Техническому владельцу нужно проверить настройку.'); error.httpStatus = status; throw error; }
  try { return JSON.parse(response.getContentText()); }
  catch (_) { throw Error('GitHub вернул некорректный ответ.'); }
}

function vvUpdateRunMatches_(run, state) {
  return run && run.event === 'workflow_dispatch' && run.head_branch === 'main' &&
    run.path === '.github/workflows/update-demand.yml' && run.display_title === 'VV update ' + state.marker;
}

function vvUpdateFindRun_(state) {
  var since = new Date(Date.parse(state.requestedAt) - 300000).toISOString();
  var runs = vvUpdateApi_(VV_UPDATE.workflow + '/runs?event=workflow_dispatch&branch=main&per_page=100&created=' + encodeURIComponent('>=' + since));
  if (!Array.isArray(runs.workflow_runs) || runs.total_count !== runs.workflow_runs.length) throw Error('Получен неполный список запусков. Автоповтор остановлен.');
  var matches = runs.workflow_runs.filter(function (r) { return vvUpdateRunMatches_(r, state); });
  if (matches.length > 1) throw Error('Найдено несколько запусков с одним UUID. Требуется техническая проверка.');
  return matches.length ? matches[0].id : null;
}

function vvUpdateSchedule_() {
  // The permanent worker is installed once by the owner, never by an operator.
}

function vvUpdateStopSchedule_() {
  // Keep the owner trigger alive for the next daily request; idle ticks do no work.
}

function vvUpdateAuthorize_() {
  // Run outside the error handler: let Google show consent to the actual operator.
  ScriptApp.requireScopes(ScriptApp.AuthMode.FULL, [
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/script.external_request',
    'https://www.googleapis.com/auth/script.scriptapp'
  ]);
}

function vvInstallDemandWorker() {
  vvUpdateAuthorize_();
  vvUpdateBook_(); vvUpdateBookId_('VV_KNOWLEDGE_BOOK_ID'); vvUpdateBookId_('VV_AGENT_BOOK_ID');
  vvUpdateApi_(VV_UPDATE.workflow);
  var props = PropertiesService.getScriptProperties();
  var trigger = ScriptApp.newTrigger('vvContinueDemandUpdate').timeBased().everyMinutes(1).create();
  var id = String(trigger.getUniqueId());
  props.setProperty(VV_UPDATE.worker, id);
  props.setProperty(VV_UPDATE.heartbeat, String(Date.now()));
  ScriptApp.getProjectTriggers().filter(function (t) {
    return t.getHandlerFunction() === 'vvContinueDemandUpdate' && String(t.getUniqueId()) !== id;
  }).forEach(function (t) { ScriptApp.deleteTrigger(t); });
  console.info('Фоновый обработчик обновления установлен. Публикация не запускалась.');
}

function vvUpdateQueueStatus_(book, queue) {
  var last = Number(PropertiesService.getScriptProperties().getProperty(VV_UPDATE.heartbeat));
  var stale = !last || Date.now() - last > 10 * 60000;
  return vvUpdateStatus_(book, {stage: stale ? 'Ожидание обработчика' : 'В очереди', marker: queue.marker,
    message: stale ? 'Запрос сохранён, но фоновый обработчик не отвечает более 10 минут. Техническому владельцу нужно проверить его триггер.' :
      queue.kind === 'check' ? 'Проверяем ранее отправленный запрос. Повторная публикация не запускается.' :
      queue.kind === 'map' ? 'В очереди только публикация карты по принятому снимку.' :
      'Запрос принят. Фоновый обработчик проверит HRM и обновит карту. Можно закрыть таблицу.'});
}

function vvUpdateMenu_(start, retryMap) {
  // Operators need access to the working book only: no external books, tokens or triggers.
  ScriptApp.requireScopes(ScriptApp.AuthMode.FULL, ['https://www.googleapis.com/auth/spreadsheets']);
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    var book = vvUpdateBook_(), props = PropertiesService.getScriptProperties();
    var queue = JSON.parse(props.getProperty(VV_UPDATE.queue) || 'null');
    var state = vvUpdateReadState_();
    if (queue) return vvUpdateQueueStatus_(book, queue);
    if (retryMap) {
      if (!state?.tablesReady || state.success || !state.done) return vvUpdateStatus_(book, state || {
        stage: 'Ошибка', message: 'Сначала примите выгрузку командой «Обновить потребность».'
      });
      queue = {marker: Utilities.getUuid(), kind: 'map'};
      props.setProperty(VV_UPDATE.queue, JSON.stringify(queue));
      return vvUpdateQueueStatus_(book, queue);
    }
    if (!start && state && state.done && state.runId && state.dispatchAttempted && !state.success) {
      queue = {marker: Utilities.getUuid(), kind: 'check'};
      props.setProperty(VV_UPDATE.queue, JSON.stringify(queue));
      return vvUpdateQueueStatus_(book, queue);
    }
    if (!start || (state && !state.done)) {
      return vvUpdateStatus_(book, state || {stage: 'Готово', message: 'Обновление ещё не запускалось.'});
    }
    if (!props.getProperty(VV_UPDATE.worker)) throw Error('Техническая настройка: владелец должен установить фоновый обработчик обновления.');
    queue = {marker: Utilities.getUuid(), kind: 'update', rawDigest: vvUpdateFull_(book), requestedAt: new Date().toISOString()};
    props.setProperty(VV_UPDATE.queue, JSON.stringify(queue));
    return vvUpdateQueueStatus_(book, queue);
  } catch (error) {
    var failed = {done: true, stage: 'Ошибка', message: vvUpdateErrorMessage_(error)};
    if (book && (!state || state.done) && !queue) {
      return vvUpdateStatus_(book, failed);
    }
    throw error;
  } finally { lock.releaseLock(); }
}

function vvUpdateDemand() { return vvUpdateMenu_(true); }
function vvCheckDemandUpdate() { return vvUpdateMenu_(false); }
function vvRetryDemandMap() { return vvUpdateMenu_(false, true); }
function vvContinueDemandUpdate(event) {
  var props = PropertiesService.getScriptProperties(), id = props.getProperty(VV_UPDATE.worker);
  // Ignore legacy operator-owned triggers and calls without the registered event ID.
  if (!id || !event || String(event.triggerUid) !== id) return;
  props.setProperty(VV_UPDATE.heartbeat, String(Date.now()));
  var queue = JSON.parse(props.getProperty(VV_UPDATE.queue) || 'null'), state = vvUpdateReadState_();
  if (!queue && (!state || state.done)) return;
  return vvUpdateLocked_(Boolean(queue && queue.kind === 'update'), queue);
}

function vvUpdateErrorMessage_(error) {
  if (/permission|access denied|protected cell|protected sheet|нет доступа|недостаточно прав/i.test(String(error.message))) {
    return 'Нет прав на изменение служебной витрины. Обновление должен выполнять установленный фоновый обработчик владельца.';
  }
  return /^\[VV_FETCH_(?:NETWORK|OAUTH|POLICY|QUOTA|ARGUMENT)\] |^GitHub |^Связь с GitHub|^Техническая |^Витрины |^Контроль:|^HRM FULL |^Снимок HRM|^Неверн|^Дубль ID|^В HRM FULL|^Опубликованная карта|^Обновление превысило|^Получен неполный|^Найдено несколько/.test(error.message) ? error.message : 'Обновление остановлено. Техническому владельцу нужно проверить выполнение скрипта.';
}

function vvUpdateLocked_(start, queued) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  var book, state;
  try {
    book = vvUpdateBook_(); state = vvUpdateReadState_();
    if (state?.success) vvUpdateFreshness_(state);
    if (queued) {
      var props = PropertiesService.getScriptProperties();
      var currentQueue = JSON.parse(props.getProperty(VV_UPDATE.queue) || 'null');
      if (!currentQueue || currentQueue.marker !== queued.marker) return state;
      if (state && !state.done) return vvUpdateAdvance_(book, state);
      props.deleteProperty(VV_UPDATE.queue); // Claim only after acquiring the shared script lock.
      if (queued.kind === 'map') return vvUpdateRetryMap_(book, state);
    }
    if (state && !state.done) return vvUpdateAdvance_(book, state);
    if (!start) {
      // A failed cloud job may have been retried; check its existing ID without dispatching again.
      if (state && state.runId && state.dispatchAttempted && !state.success) {
        state.done = false; vvUpdateSave_(state); vvUpdateSchedule_();
        return vvUpdateAdvance_(book, state);
      }
      vvUpdateStopSchedule_();
      return vvUpdateStatus_(book, state || {stage: 'Готово', message: 'Обновление ещё не запускалось.'});
    }
    var previous = state;
    state = {done: true, phase: 'Принятие HRM'};
    var rawDigest = vvUpdateFull_(book);
    if (queued && queued.rawDigest !== rawDigest) throw Error('HRM FULL изменился после нажатия кнопки. Дождитесь окончания вставки и повторите обновление.');
    var now = new Date(), sourceDate = Utilities.formatDate(now, 'Europe/Moscow', 'dd.MM.yyyy');
    var matrix = vvUpdateFocusMatrix_(SpreadsheetApp.openById(vvUpdateBookId_('VV_KNOWLEDGE_BOOK_ID')));
    vvUpdatePayout_(matrix, true);
    var sameAccepted = previous && (previous.tablesReady || previous.success) &&
      previous.rawDigest === rawDigest && previous.sourceDate === sourceDate;
    if (sameAccepted) {
      var current = vvUpdateViews_(book, previous);
      if (vvUpdateProjectionDigest_(current) === previous.digest) {
        state = previous;
        return state.success ? vvUpdateStatus_(book, state) : vvUpdateRetryMap_(book, state);
      }
    }
    // Only a script lock is held: refreshDemand has its own document lock.
    if (!sameAccepted) {
      SpreadsheetApp.setActiveSpreadsheet(book);
      refreshDemand(); SpreadsheetApp.flush();
    }
    vvUpdateControl_(book);
    if (vvUpdateFull_(book) !== rawDigest) throw Error('HRM FULL изменился во время принятия. Повторите обновление после завершения вставки.');
    now = new Date();
    var log = book.getSheetByName('Снимки'), sourceSnapshotId = String(log.getRange(log.getLastRow(), 1).getValue());
    if (sameAccepted && sourceSnapshotId !== previous.sourceSnapshotId) throw Error('Снимок HRM изменился в истории. Повторите принятие после сверки.');
    state = {marker: Utilities.getUuid(), id: Utilities.getUuid(), sourceSnapshotId: sourceSnapshotId,
      sourceDate: sourceDate, rawDigest: rawDigest, acceptedAt: now.toISOString(), requestedAt: now.toISOString(),
      stage: 'Сверка витрин', message: 'Снимок принят. Проверяем базу знаний и агентскую таблицу.', refreshImports: true, done: false};
    vvUpdateSave_(state); vvUpdateStatus_(book, state); vvUpdateSchedule_();
    return vvUpdateAdvance_(book, state);
  } catch (error) {
    // Never expose raw network exceptions or credentials in a cell.
    var message = vvUpdateErrorMessage_(error);
    if (book) {
      state = state || {done: true};
      state.stage = state.tablesReady ? 'Частично готово' : 'Ошибка'; state.message = message;
      state.lastError = message; state.prepareErrors = (state.prepareErrors || 0) + 1;
      // A broken preparation must not repeat for six hours and lose its cause.
      // An uncertain POST is different: keep reconciling its UUID without resending.
      if (state.done || error.httpStatus === 401 || (!state.dispatchAttempted && state.prepareErrors >= 3)) { state.done = true; vvUpdateStopSchedule_(); }
      console.error(JSON.stringify({event: 'vv_update_error', marker: state.marker || '', phase: state.phase || '', message: message}));
      state.announcement = state.tablesReady ? vvUpdatePartialAnnouncement_(state) : '';
      vvUpdateSave_(state); vvUpdateStatus_(book, state);
    }
    // Keep an ambiguous dispatch pending; scheduled reads may recover it, never resend it.
    return state;
  } finally { lock.releaseLock(); }
}

function vvUpdatePartialAnnouncement_(state) {
  return 'Потребность в таблице обновлена. Данные приняты ' + vvUpdateStamp_(state.acceptedAt) +
    '. Актуальная потребность: https://docs.google.com/spreadsheets/d/' + vvUpdateBookId_('VV_AGENT_BOOK_ID') +
    '/edit\nОбновление карты пока недоступно. ' + (state.waveMessage || '');
}

function vvUpdateRetryMap_(book, state) {
  if (!state?.tablesReady || state.success) return vvUpdateStatus_(book, state);
  if (state.rawDigest !== vvUpdateFull_(book) ||
      state.sourceDate !== Utilities.formatDate(new Date(), 'Europe/Moscow', 'dd.MM.yyyy')) {
    throw Error('HRM FULL изменился или наступил новый день. Запустите «Обновить потребность».');
  }
  if (state.dispatchAttempted) {
    // A lost POST response is ambiguous. Read the original run; never send a
    // new request until GitHub confirms the previous run terminated.
    state.runId = state.runId || vvUpdateFindRun_(state);
    if (!state.runId) throw Error('GitHub ещё не подтвердил исходный запуск. Повторный запрос не отправлен.');
    var run = vvUpdateApi_('actions/runs/' + state.runId);
    if (!vvUpdateRunMatches_(run, state) || run.id !== state.runId) throw Error('Найдено несколько или несоответствующий запуск.');
    if (run.status !== 'completed' || run.conclusion === 'success') {
      state.done = false;
      vvUpdateSave_(state);
      return vvUpdateAdvance_(book, state);
    }
  }
  state.marker = Utilities.getUuid();
  state.requestedAt = new Date().toISOString();
  state.dispatchAttempted = false;
  state.runId = null;
  state.prepareErrors = 0;
  state.done = false;
  vvUpdateSave_(state);
  return vvUpdateAdvance_(book, state);
}

function vvUpdateAdvance_(book, state) {
  if (!state.tablesReady && !state.dispatchAttempted && Date.now() - Date.parse(state.requestedAt) > 15 * 60000) {
    state.done = true; state.stage = 'Ошибка';
    state.message = 'Подготовка публикации не завершилась за 15 минут. ' + (state.lastError || 'Проверьте пересчёт базы знаний и агентской таблицы.');
    vvUpdateStopSchedule_(); vvUpdateSave_(state); return vvUpdateStatus_(book, state);
  }
  if (Date.now() - Date.parse(state.requestedAt) > 6 * 3600000) {
    state.done = true; state.message = 'Обновление превысило 6 часов. Карта не подтверждена. Запустите новое обновление.';
    if (state.lastError) state.message += ' Последняя причина: ' + state.lastError;
    state.stage = state.tablesReady ? 'Частично готово' : 'Ошибка';
    vvUpdateStopSchedule_(); vvUpdateSave_(state); return vvUpdateStatus_(book, state);
  }
  if (!state.dispatchAttempted) {
    if (vvUpdateFull_(book) !== state.rawDigest) {
      state.done = true; state.message = 'HRM FULL изменился. Дождитесь завершения вставки и нажмите «Обновить потребность».';
      state.stage = state.tablesReady ? 'Частично готово' : 'Ошибка';
      vvUpdateStopSchedule_(); vvUpdateSave_(state); return vvUpdateStatus_(book, state);
    }
    var views;
    state.phase = 'Сверка витрин';
    try { views = vvUpdateViews_(book, state); }
    catch (error) {
      if (String(error.message).indexOf('Витрины ещё не совпали') !== 0) throw error;
      state.stage = state.tablesReady ? 'Частично готово' : 'Сверка витрин'; state.message = error.message; state.lastError = error.message;
      console.warn(JSON.stringify({event: 'vv_views_wait', marker: state.marker, message: error.message}));
      vvUpdateSave_(state); return vvUpdateStatus_(book, state);
    }
    vvUpdatePayout_(views.matrix, false);
    var digest = vvUpdateProjectionDigest_(views);
    if (state.tablesReady && digest !== state.digest) {
      state.done = true; state.stage = 'Частично готово';
      state.message = 'Матрица или витрины изменились после принятия. Запустите «Обновить потребность».';
      vvUpdateSave_(state); return vvUpdateStatus_(book, state);
    }
    if (!state.tablesReady) {
      state.phase = 'Формирование сообщения агентам';
      book.getSheetByName('Telegram').getRange('A3').setValue(views.waveMessage);
      SpreadsheetApp.flush();
      state.waveMessage = views.waveMessage;
      state.digest = digest;
      state.tablesReady = true; // Persist before any GitHub request.
      state.locationWarning = vvUpdateLocationWarning_(views.missingAddresses);
      state.announcement = vvUpdatePartialAnnouncement_(state);
      state.prepareErrors = 0;
      vvUpdateSave_(state); vvUpdateStatus_(book, state);
    }
    state.phase = 'Сохранение пакета'; vvUpdateSave_(state);
    vvUpdateFreeze_(state, views);
    state.phase = 'Поиск запуска'; vvUpdateSave_(state);
    var found = vvUpdateFindRun_(state);
    state.runId = found; state.dispatchAttempted = true; state.stage = 'Обновление карты';
    state.phase = 'Отправка запроса'; state.prepareErrors = 0;
    state.message = 'Таблицы сверены. Идёт резервирование, публикация и проверка карты.';
    vvUpdateSave_(state); vvUpdateStatus_(book, state); // Persist BEFORE the non-idempotent POST.
    if (!found) {
      try { vvUpdateApi_(VV_UPDATE.workflow + '/dispatches', {ref: 'main', inputs: {request_id: state.marker}}); }
      catch (error) {
        if ([401, 403, 404, 422, 429].indexOf(error.httpStatus) >= 0) {
          state.dispatchAttempted = false; // Definitive rejection by GitHub.
          state.done = true; vvUpdateStopSchedule_(); vvUpdateSave_(state);
        }
        throw error;
      }
    }
    return state;
  }
  state.runId = state.runId || vvUpdateFindRun_(state);
  if (!state.runId) { state.message = 'Запрос отправлен. Ожидаем номер запуска, повторно не отправляем.'; vvUpdateSave_(state); return vvUpdateStatus_(book, state); }
  var run = vvUpdateApi_('actions/runs/' + state.runId);
  if (!vvUpdateRunMatches_(run, state) || run.id !== state.runId) throw Error('Найдено несколько или несоответствующий запуск.');
  if (run.status !== 'completed') { state.message = 'Обновление карты выполняется. Можно закрыть таблицу: проверка продолжится автоматически.'; vvUpdateSave_(state); return vvUpdateStatus_(book, state); }
  state.success = false;
  if (run.conclusion !== 'success') {
    state.done = true; vvUpdateStopSchedule_();
    state.stage = state.tablesReady ? 'Частично готово' : 'Ошибка';
    state.message = 'Выпуск карты не подтверждён. Техническому владельцу: запуск #' + state.runId;
  } else {
    var jobs = vvUpdateApi_('actions/runs/' + state.runId + '/jobs?per_page=100');
    var publish = (jobs.jobs || []).filter(function (j) { return j.name === 'publish'; });
    var steps = publish.length === 1 ? publish[0].steps || [] : [];
    var verified = steps.filter(function (s) { return s.name === 'Опубликовать и сверить 24 файла' && s.conclusion === 'success'; });
    if (jobs.total_count !== (jobs.jobs || []).length || verified.length !== 1) throw Error('Опубликованная карта не подтверждена шагом сверки.');
    var result = UrlFetchApp.fetch(VV_UPDATE.site + 'demand.json?request=' + state.marker, {muteHttpExceptions: true, followRedirects: false});
    var publicSnapshot;
    try { publicSnapshot = result.getResponseCode() === 200 ? JSON.parse(result.getContentText()) : null; } catch (_) {}
    if (!publicSnapshot || publicSnapshot.snapshotId !== state.id || publicSnapshot.sourceDateKind !== 'accepted' ||
        publicSnapshot.acceptedAt !== state.acceptedAt ||
        (state.focusProtocol === 1 && publicSnapshot.focusProtocol !== 1)) throw Error('Опубликованная карта не совпала с запросом таблицы.');
    state.mapVerified = true;
    if (Array.isArray(publicSnapshot.locationIssues)) {
      state.locationWarning = vvUpdateLocationWarning_(publicSnapshot.locationIssues);
    }
    var latest = vvUpdateViews_(book, state);
    vvUpdatePayout_(latest.matrix, false);
    if (vvUpdateFull_(book) !== state.rawDigest || vvUpdateProjectionDigest_(latest) !== state.digest) {
      state.stage = 'Частично готово'; state.message = 'Предыдущий снимок опубликован. HRM или условия изменились: нажмите «Обновить потребность» для новых данных.';
    } else {
      state.success = true; state.stage = 'Готово'; state.message = 'Потребность обновлена в базе знаний и на карте. Можно сообщать агентам.';
      state.announcement = 'Потребность обновлена. Данные приняты ' + vvUpdateStamp_(state.acceptedAt) +
        '. Берите в работу: ' + VV_UPDATE.site + '\n' + (state.waveMessage || '') +
        '\nЕсли карта была открыта, нажмите «Обновить». Сверяйте время обновления.';
    }
    state.done = true; vvUpdateStopSchedule_();
  }
  vvUpdateSave_(state); return vvUpdateStatus_(book, state);
}
