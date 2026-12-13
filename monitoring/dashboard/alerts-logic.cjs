// Логика журнала аварий: проверка файла состояния и фильтр по типу.
// Файл нужен в двух местах - странице (<script src="alerts-logic.cjs">)
// и тесту (require в node). Расширение .cjs выбрано специально: в папке
// dashboard/ лежит package.json с "type": "module", а .cjs всегда читается
// как обычный скрипт - поэтому его понимают и браузер, и node без сборщиков.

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

// Приводит время из ISO ("2026-12-03T09:12:00") к виду "2026-12-03 09:12:00":
// букву T в середине человеку читать неудобно. Пусто → длинное тире,
// как в остальных таблицах дашборда.
function formatAlertTime(isoTime) {
  if (typeof isoTime !== "string" || isoTime === "") {
    return "—";
  }
  return isoTime.replace("T", " ");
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

// Экспорт для node-теста. В браузере объекта module нет, поэтому эта ветка
// просто не выполнится - страница берёт функции из общей области видимости.
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    parseState,
    filterAlerts,
    formatAlertTime,
    targetLabel,
    alertTypeLabel,
    prepareDownload,
    ALERT_TYPES,
  };
}
