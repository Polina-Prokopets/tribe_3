// Логика вкладки «События»: разбор ответа GET /api/events, сортировка,
// фильтр по типу события и человеческие подписи.
// Файл отдельный по той же причине, что и alerts-logic.cjs: расширение .cjs
// читается и node-тестом, и сборщиком Vite, который импортирует его в компонент.

// Типы событий по карточке «Источник событий: GET /api/events»:
// raised - тревога появилась, cleared - тревога снята.
const EVENT_KINDS = ["raised", "cleared"];

// Человеческие подписи типов событий для таблицы и фильтра.
const EVENT_KIND_LABELS = {
  raised: "поднята",
  cleared: "снята",
};

// Разбирает метку времени из контракта в миллисекунды UTC.
// ВНИМАНИЕ: та же функция есть в alerts-logic.cjs и в src/loadSeries.js.
// Одна общая быть не может: src/*.js - ES-модули для Vite, а эти .cjs нужны
// node-тестам (require), и импортировать ESM из CommonJS нельзя.
// Меняешь правило разбора - правь во всех трёх местах.
// По карточке «Источник событий» метка идёт без зоны («2026-12-13T09:40:00»)
// и означает UTC: Date.parse без суффикса понял бы её как местное время.
// 'Z' дописываем только если зоны в строке нет — иначе «…Z» + 'Z' даёт NaN.
function parseContractTime(value) {
  if (typeof value !== "string" || value === "") {
    return NaN;
  }
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(value);
  return Date.parse(hasZone ? value : value + "Z");
}

// Достаёт массив событий из ответа API вида { generated_at, events: [...] }.
// Возвращает пустой массив, если ответ пустой или не в том формате:
// страница не должна падать из-за кривого ответа.
function eventsFromPayload(payload) {
  if (payload === null || typeof payload !== "object") {
    return [];
  }
  if (!Array.isArray(payload.events)) {
    return [];
  }
  return payload.events.slice();
}

// Сортирует события так, чтобы новые были сверху.
// Время разбираем через parseContractTime — один раз и как UTC: если сравнивать
// строки или Date.parse без зоны, события из разных зон встанут не по порядку.
// События без читаемого времени уходят в конец, а не ломают сортировку.
function sortEventsNewestFirst(events) {
  // slice() — чтобы не менять массив, который пришёл пропсом из приложения.
  return events.slice().sort((left, right) => {
    const leftTime = parseContractTime(left.at);
    const rightTime = parseContractTime(right.at);

    const leftBad = Number.isNaN(leftTime);
    const rightBad = Number.isNaN(rightTime);

    if (leftBad && rightBad) {
      return 0;
    }
    if (leftBad) {
      return 1;
    }
    if (rightBad) {
      return -1;
    }
    // Новое время больше — значит, должно стоять выше.
    return rightTime - leftTime;
  });
}

// Оставляет только события выбранного типа. kind = "all" — оставить все.
// Возвращает новый массив, исходный не меняет.
function filterEvents(events, kind) {
  if (kind === "all") {
    return events.slice();
  }
  return events.filter((event) => event.kind === kind);
}

// Подпись типа события: "raised" → "поднята", "cleared" → "снята".
// Незнакомый тип отдаём как есть — лучше показать сырое значение, чем пусто.
function eventKindLabel(kind) {
  return EVENT_KIND_LABELS[kind] || kind;
}

// Подпись объекта события: "node api-1" или "host server-2".
// Так в таблице сразу видно, о чём событие — о контейнере или о сервере.
function eventTargetLabel(event) {
  return event.target_type + " " + event.target_id;
}

// Время события из контракта — в местном времени зрителя:
// «2026-12-13T09:40:00» (UTC) → «2026-12-13 19:40:00» при UTC+10.
// Мусор и пусто → длинное тире, чтобы строка не выглядела как живые данные.
function formatEventTime(at) {
  const ms = parseContractTime(at);
  if (Number.isNaN(ms)) {
    return "—";
  }
  const date = new Date(ms);
  const pad = (number) => String(number).padStart(2, "0");
  return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) +
    " " + pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
}

// Экспорт для node-теста. В браузере ветка не выполняется: объекта module нет.
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    eventsFromPayload,
    parseContractTime,
    sortEventsNewestFirst,
    filterEvents,
    eventKindLabel,
    eventTargetLabel,
    formatEventTime,
    EVENT_KINDS,
  };
}
