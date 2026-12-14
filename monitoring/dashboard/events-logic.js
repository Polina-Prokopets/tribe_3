// Логика вкладки «События»: разбор ответа GET /api/events, сортировка,
// фильтр по типу события и человеческие подписи.
// Это ES-модуль (package.json с "type": "module"): его импортирует компонент
// src/components/EventsLog.jsx и node-тест test-events.js — одна копия кода
// на оба места. Раньше файл был .cjs, и dev-сервер Vite отдавал его в браузер
// как CommonJS — именованный импорт падал, страница оставалась белой.

// Типы событий по карточке «Источник событий: GET /api/events»:
// raised - тревога появилась, cleared - тревога снята.
const EVENT_KINDS = ["raised", "cleared"];

// Человеческие подписи типов события. Пишем фразой целиком, а не «поднята»/
// «снята»: строка таблицы — это «событие» (средний род), и прилагательное без
// подлежащего рядом читалось непонятно. Фраза самодостаточна и в фильтре.
const EVENT_KIND_LABELS = {
  raised: "появление тревоги",
  cleared: "снятие тревоги",
};

// Разбирает метку времени из контракта в миллисекунды UTC.
// ВНИМАНИЕ: та же функция есть в alerts-logic.js и в src/loadSeries.js.
// Сейчас это три копии: свести их в один модуль можно отдельной задачей,
// но менять правило разбора надо сразу во всех трёх местах.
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

// Подпись типа события: "raised" → "появление тревоги", "cleared" → "снятие тревоги".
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

// Экспорт для компонента и node-теста: обе стороны работают с этим файлом
// как с обычным ES-модулем.
export {
  eventsFromPayload,
  parseContractTime,
  sortEventsNewestFirst,
  filterEvents,
  eventKindLabel,
  eventTargetLabel,
  formatEventTime,
  EVENT_KINDS,
};
