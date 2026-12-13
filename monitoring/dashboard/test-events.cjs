// Тест логики вкладки «События». Запуск: node monitoring/dashboard/test-events.cjs
// Проверяет то, что компонент EventsLog берёт из events-logic.cjs:
// разбор ответа API, сортировку (новые сверху), фильтр по типу события
// и подписи типов. Сторонних библиотек нет — только встроенный assert.

const assert = require("node:assert/strict");
const {
  eventsFromPayload,
  sortEventsNewestFirst,
  filterEvents,
  eventKindLabel,
  eventTargetLabel,
  formatEventTime,
  EVENT_KINDS,
} = require("./events-logic.cjs");

let passed = 0;
let failed = 0;

// Запускает одну проверку и печатает результат.
// Провал не останавливает остальные — сразу видно все поломки.
function check(name, testFunction) {
  try {
    testFunction();
    passed = passed + 1;
    console.log("ок - " + name);
  } catch (error) {
    failed = failed + 1;
    console.log("ПРОВАЛ - " + name);
    console.log("   " + error.message);
  }
}

// События в формате из карточки «Источник событий: GET /api/events».
// Специально вперемешку по времени, чтобы сортировка реально работала.
function sampleEvents() {
  return [
    {
      id: "node:api-1:node_dead:1770000000",
      at: "2026-12-13T09:40:00",
      kind: "raised",
      type: "node_dead",
      target_type: "node",
      target_id: "api-1",
      message: "молчит больше 24 ч",
    },
    {
      id: "host:server-2:host_down:1770000100",
      at: "2026-12-13T10:05:00",
      kind: "cleared",
      type: "host_down",
      target_type: "host",
      target_id: "server-2",
      message: "сервер снова отвечает",
    },
    {
      id: "node:web-1:cpu_hot:1770000200",
      at: "2026-12-13T09:55:00",
      kind: "raised",
      type: "cpu_hot",
      target_type: "node",
      target_id: "web-1",
      message: "CPU 97% дольше 5 минут",
    },
  ];
}

// --- Разбор ответа API ---------------------------------------------------

check("события достаются из ответа {generated_at, events}", () => {
  const events = eventsFromPayload({ generated_at: "2026-12-13T10:00:00", events: sampleEvents() });
  assert.equal(events.length, 3);
});

check("пустая история даёт пустой массив, а не падение", () => {
  assert.deepEqual(eventsFromPayload({ generated_at: "2026-12-13T10:00:00", events: [] }), []);
});

check("кривой ответ API не роняет страницу", () => {
  assert.deepEqual(eventsFromPayload(null), []);
  assert.deepEqual(eventsFromPayload({ events: "нет" }), []);
  assert.deepEqual(eventsFromPayload({}), []);
});

// --- Сортировка ---------------------------------------------------------

check("сортировка ставит новые события сверху", () => {
  const sorted = sortEventsNewestFirst(sampleEvents());
  assert.deepEqual(
    sorted.map((event) => event.at),
    ["2026-12-13T10:05:00", "2026-12-13T09:55:00", "2026-12-13T09:40:00"],
  );
});

check("сортировка не меняет массив, пришедший пропсом", () => {
  const events = sampleEvents();
  const firstAt = events[0].at;
  sortEventsNewestFirst(events);
  assert.equal(events[0].at, firstAt);
});

check("событие без времени уходит в конец, а не ломает сортировку", () => {
  const events = sampleEvents();
  events.push({ id: "broken", at: "не дата", kind: "raised", type: "cpu_hot",
    target_type: "host", target_id: "server-9", message: "битая метка" });
  const sorted = sortEventsNewestFirst(events);
  assert.equal(sorted[sorted.length - 1].id, "broken");
  assert.equal(sorted.length, 4);
});

// --- Фильтр по типу события ---------------------------------------------

check("фильтр all оставляет все события", () => {
  assert.equal(filterEvents(sampleEvents(), "all").length, 3);
});

check("фильтр raised оставляет только поднятые тревоги", () => {
  const raised = filterEvents(sampleEvents(), "raised");
  assert.equal(raised.length, 2);
  assert.ok(raised.every((event) => event.kind === "raised"));
});

check("фильтр cleared оставляет только снятые тревоги", () => {
  const cleared = filterEvents(sampleEvents(), "cleared");
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].target_id, "server-2");
});

check("фильтр по отсутствующему типу даёт пустой список", () => {
  assert.equal(filterEvents([], "raised").length, 0);
});

check("фильтр не портит исходный массив", () => {
  const events = sampleEvents();
  filterEvents(events, "raised");
  assert.equal(events.length, 3);
});

// --- Подписи ------------------------------------------------------------

check("типы событий подписаны по-русски", () => {
  assert.equal(eventKindLabel("raised"), "поднята");
  assert.equal(eventKindLabel("cleared"), "снята");
});

check("незнакомый тип события показывается как есть", () => {
  assert.equal(eventKindLabel("unknown_kind"), "unknown_kind");
});

check("подписи есть у всех типов из формата API", () => {
  assert.deepEqual(EVENT_KINDS, ["raised", "cleared"]);
  for (const kind of EVENT_KINDS) {
    assert.notEqual(eventKindLabel(kind), kind);
  }
});

check("объект события подписан типом и id", () => {
  assert.equal(eventTargetLabel({ target_type: "node", target_id: "api-1" }), "node api-1");
});

check("время события печатается без буквы T, пусто — тире", () => {
  assert.equal(formatEventTime("2026-12-13T09:40:00"), "2026-12-13 09:40:00");
  assert.equal(formatEventTime(null), "—");
  assert.equal(formatEventTime(""), "—");
});

// --- Итог ---------------------------------------------------------------

console.log("");
console.log("Пройдено: " + passed + ", провалено: " + failed);

// Ненулевой код выхода нужен CI: провал теста должен «красить» сборку.
if (failed > 0) {
  process.exit(1);
}
