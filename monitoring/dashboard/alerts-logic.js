// Логика журнала аварий: проверка файла состояния и фильтр по типу.
// Это ES-модуль: в папке dashboard/ package.json объявлен "type": "module",
// поэтому один и тот же файл импортирует и компонент src/components/AlertsLog.jsx
// (через Vite), и node-тест test-alerts.js. Расширение .js, а не .cjs:
// dev-сервер Vite отдаёт .cjs в браузер как есть, и именованный импорт
// падал с «does not provide an export named ...» — страница оставалась белой.

// Типы аварий и статусы - ровно те, что разрешает КОНТРАКТ.md v0.3.
const ALERT_TYPES = ["host_down", "node_dead", "cpu_hot"];
const STATUSES = ["active", "dead", "unknown"];

// Человеческие подписи типов аварий для таблицы и фильтра.
// Держим в одном месте, чтобы подпись не расходилась по копиям.
const ALERT_TYPE_LABELS = {
  host_down: "сервер упал",
  node_dead: "контейнер молчит",
  cpu_hot: "перегрев CPU",
};

// Порядок важности аварий в журнале: сверху то, что срочнее.
// Упавший сервер уносит все свои контейнеры, поэтому host_down выше
// молчащего контейнера, а молчащий контейнер выше перегрева CPU.
// Порядок задаётся здесь один раз: и сортировка, и фильтр-чипы берут типы отсюда.
const ALERT_PRIORITY = ["host_down", "node_dead", "cpu_hot"];

// Проверяет, что в списке сущностей у каждой правильный status.
// Возвращает текст ошибки или пустую строку, если всё в порядке.
function checkStatuses(list, listName) {
  for (let i = 0; i < list.length; i++) {
    const status = list[i].status;
    if (!STATUSES.includes(status)) {
      return "у " + listName + "[" + i + "] неизвестный статус: " + status;
    }
  }
  return "";
}

// Проверяет один объект аварии: все поля из КОНТРАКТ.md должны быть строками.
// Возвращает текст ошибки или пустую строку.
function checkAlert(alert, index) {
  const fields = ["target_type", "target_id", "type", "created_at", "message"];
  for (const field of fields) {
    if (typeof alert[field] !== "string" || alert[field] === "") {
      return "у alerts[" + index + "] поле " + field + " должно быть строкой";
    }
  }
  if (!ALERT_TYPES.includes(alert.type)) {
    return "у alerts[" + index + "] неизвестный тип аварии: " + alert.type;
  }
  return "";
}

// Главная проверка файла состояния по КОНТРАКТ.md v0.3.
// Возвращает { ok: true, state } или { ok: false, error: "что не так" }.
// Исключений не бросает: битый файл должен показать ошибку, а не уронить страницу.
function parseState(data) {
  // Шаг 1: это вообще объект? Массив или null файлом состояния не являются.
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, error: "файл состояния должен быть объектом JSON" };
  }

  // Шаг 2: версия формата. Карта и журнал работают только со схемой 1.
  if (data.schema_version !== 1) {
    return { ok: false, error: "неизвестная версия формата: " + data.schema_version };
  }

  // Шаг 3: hosts, nodes и alerts - обязательные массивы.
  // edges не проверяем: по контракту его может не быть вовсе.
  for (const field of ["hosts", "nodes", "alerts"]) {
    if (!Array.isArray(data[field])) {
      return { ok: false, error: "поле " + field + " должно быть массивом" };
    }
  }

  // Шаг 4: статусы серверов и контейнеров - только active/dead/unknown.
  const statusError = checkStatuses(data.hosts, "hosts") || checkStatuses(data.nodes, "nodes");
  if (statusError !== "") {
    return { ok: false, error: statusError };
  }

  // Шаг 5: каждая авария - объект с нужными полями.
  for (let i = 0; i < data.alerts.length; i++) {
    if (data.alerts[i] === null || typeof data.alerts[i] !== "object") {
      return { ok: false, error: "alerts[" + i + "] должен быть объектом" };
    }
    const alertError = checkAlert(data.alerts[i], i);
    if (alertError !== "") {
      return { ok: false, error: alertError };
    }
  }

  // Все проверки пройдены - файл можно показывать.
  return { ok: true, state: data };
}

// Оставляет только аварии выбранного типа. type = "all" - оставить все.
// Возвращает новый массив, исходный не меняет.
function filterAlerts(alerts, type) {
  if (type === "all") {
    return alerts.slice();
  }
  return alerts.filter((alert) => alert.type === type);
}

// Номер группы важности у типа аварии: 0 - сервер упал, 1 - контейнер молчит,
// 2 - перегрев. Незнакомый тип получает номер ALERT_PRIORITY.length, то есть
// встаёт в самый конец журнала: новая тревога не должна ломать сортировку и
// не должна лезть выше тех, чью важность мы уже знаем.
function priorityIndex(type) {
  const index = ALERT_PRIORITY.indexOf(type);
  return index === -1 ? ALERT_PRIORITY.length : index;
}

// Миллисекунды метки для сортировки; пустая или битая метка — минус бесконечность.
// Так в своей группе авария без читаемого времени уходит в конец, а не роняет
// порядок (NaN при сравнении делает результат случайным).
function sortableTime(createdAt) {
  const ms = parseContractTime(createdAt);
  return Number.isNaN(ms) ? -Infinity : ms;
}

// Ставит аварии по важности: группы host_down → node_dead → cpu_hot,
// внутри группы новые сверху. Возвращает новый массив, исходный не меняет:
// state приходит из приложения и передан компоненту пропсом.
function sortAlertsByImportance(alerts) {
  // slice() — копия, чтобы sort не переставил массив, пришедший из состояния.
  return alerts.slice().sort((left, right) => {
    const leftGroup = priorityIndex(left.type);
    const rightGroup = priorityIndex(right.type);
    if (leftGroup !== rightGroup) {
      return leftGroup - rightGroup;
    }
    // Внутри одной группы: сначала более свежие. Время сравниваем числами
    // через parseContractTime, а не строкой: метка из контракта — UTC.
    return sortableTime(right.created_at) - sortableTime(left.created_at);
  });
}

// Разбирает метку времени из контракта в миллисекунды UTC.
// ВНИМАНИЕ: та же функция есть в events-logic.js и в src/loadSeries.js.
// Сейчас это три копии: свести их в один модуль можно отдельной задачей,
// но менять правило разбора надо сразу во всех трёх местах, иначе шапка,
// график, журнал аварий и события начнут печатать время по-разному.
// По КОНТРАКТу метка идёт без зоны: «2026-12-13T10:14:00» — это UTC, а Date.parse
// без суффикса понял бы её как местное время. Поэтому 'Z' дописываем сами, но
// только если зоны в строке ещё нет: «…Z» или «…+03:00» плюс второй суффикс = NaN,
// и время молча пропало бы из таблицы. Мусор и не-строки возвращают NaN.
function parseContractTime(value) {
  if (typeof value !== "string" || value === "") {
    return NaN;
  }
  // Зона уже указана: буква Z или смещение вида +03:00 / -0300 в конце строки.
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(value);
  return Date.parse(hasZone ? value : value + "Z");
}

// Печатает метку из контракта в местном времени зрителя:
// «2026-12-13T10:14:00» (UTC) → «2026-12-13 20:14:00» при UTC+10.
// Пусто и мусор → длинное тире, как в остальных таблицах дашборда.
function formatAlertTime(isoTime) {
  const ms = parseContractTime(isoTime);
  if (Number.isNaN(ms)) {
    return "—";
  }
  const date = new Date(ms);
  const pad = (number) => String(number).padStart(2, "0");
  return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) +
    " " + pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
}

// Подпись цели аварии для таблицы: "host server-2" или "node cache-1".
// Так сразу видно, о чём тревога - о сервере или о контейнере.
function targetLabel(alert) {
  return alert.target_type + " " + alert.target_id;
}

// Человеческая подпись типа аварии: "cpu_hot" → "перегрев CPU".
// Незнакомый тип отдаём как есть, чтобы новая тревога не выглядела пустой.
function alertTypeLabel(type) {
  return ALERT_TYPE_LABELS[type] || type;
}

// Готовит данные для кнопки «Скачать JSON» (план Б из КОНТРАКТ.md).
// Возвращает имя файла и текст: компонент только заворачивает текст в Blob,
// поэтому подготовку данных можно проверять тестом без браузера.
function prepareDownload(state) {
  return {
    fileName: "state.json",
    text: JSON.stringify(state, null, 2),
  };
}

// Экспорт для компонента и node-теста: обе стороны работают с этим файлом
// как с обычным ES-модулем.
export {
  parseState,
  parseContractTime,
  filterAlerts,
  sortAlertsByImportance,
  formatAlertTime,
  targetLabel,
  alertTypeLabel,
  prepareDownload,
  ALERT_TYPES,
  ALERT_PRIORITY,
};
