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
// Время сравниваем через Date.parse (ISO-строка → миллисекунды).
// События без читаемого времени уходят в конец, а не ломают сортировку.
function sortEventsNewestFirst(events) {
  // slice() — чтобы не менять массив, который пришёл пропсом из приложения.
  return events.slice().sort((left, right) => {
    const leftTime = Date.parse(left.at);
    const rightTime = Date.parse(right.at);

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

// Время события из ISO к виду "2026-12-13 09:40:00"; пусто → длинное тире.
function formatEventTime(at) {
  if (typeof at !== "string" || at === "") {
    return "—";
  }
  return at.replace("T", " ");
}

// Экспорт для node-теста. В браузере ветка не выполняется: объекта module нет.
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    eventsFromPayload,
    sortEventsNewestFirst,
    filterEvents,
    eventKindLabel,
    eventTargetLabel,
    formatEventTime,
    EVENT_KINDS,
  };
}
