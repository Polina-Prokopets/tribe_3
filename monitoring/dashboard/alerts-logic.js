// Логика журнала аварий: фильтр по типу, сортировка по важности, подписи и
// подготовка файла к скачиванию. Проверку файла состояния дашборд делает в
// src/state.js (validateState) — второй валидатор здесь не держим.
// Это ES-модуль: в папке dashboard/ package.json объявлен "type": "module",
// поэтому один и тот же файл импортирует и компонент src/components/AlertsLog.jsx
// (через Vite), и node-тест test-alerts.js. Расширение .js, а не .cjs:
// dev-сервер Vite отдаёт .cjs в браузер как есть, и именованный импорт
// падал с «does not provide an export named ...» — страница оставалась белой.

// Правило разбора метки времени из контракта одно на весь дашборд — в loadSeries.js.
import { parseContractTime } from "./src/loadSeries.js";

// Типы аварий - ровно те, что разрешает КОНТРАКТ.md v0.3.
const ALERT_TYPES = ["host_down", "node_dead", "cpu_load"];

// Человеческие подписи типов аварий для таблицы и фильтра.
// Держим в одном месте, чтобы подпись не расходилась по копиям.
const ALERT_TYPE_LABELS = {
  host_down: "сервер упал",
  node_dead: "контейнер молчит",
  cpu_load: "загрузка CPU",
};

// Порядок важности аварий в журнале: сверху то, что срочнее.
// Упавший сервер уносит все свои контейнеры, поэтому host_down выше
// молчащего контейнера, а молчащий контейнер выше тревоги о загрузке CPU.
// Порядок задаётся здесь один раз: и сортировка, и фильтр-чипы берут типы отсюда.
const ALERT_PRIORITY = ["host_down", "node_dead", "cpu_load"];

// Оставляет только аварии выбранного типа. type = "all" - оставить все.
// Возвращает новый массив, исходный не меняет.
function filterAlerts(alerts, type) {
  if (type === "all") {
    return alerts.slice();
  }
  return alerts.filter((alert) => alert.type === type);
}

// Номер группы важности у типа аварии: 0 - сервер упал, 1 - контейнер молчит,
// 2 - загрузка CPU. Незнакомый тип получает номер ALERT_PRIORITY.length, то есть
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

// Ставит аварии по важности: группы host_down → node_dead → cpu_load,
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

// Печатает метку из контракта в местном времени зрителя:
// «2026-12-13T10:14:00» (UTC) → «2026-12-13 20:14:00» при UTC+10.
// Пусто и мусор → длинное тире, как в остальных таблицах дашборда.
// Разбор метки — общий parseContractTime из src/loadSeries.js.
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

// Человеческая подпись типа аварии: "cpu_load" → "загрузка CPU".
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
