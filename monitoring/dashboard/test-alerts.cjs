// Минимальный тест журнала аварий. Запуск: node monitoring/dashboard/test-alerts.cjs
// Проверяет две вещи из карточки: файл состояния разбирается/проверяется
// по КОНТРАКТ.md v0.3, и фильтр аварий по типу работает правильно.
// Сторонних библиотек нет - только встроенный в node модуль assert.

const assert = require("node:assert/strict");
const { parseState, filterAlerts, formatAlertTime, targetLabel } = require("./alerts-logic.cjs");

let passed = 0;
let failed = 0;

// Запускает одну проверку и печатает результат.
// Ошибка внутри проверки не останавливает остальные - так сразу видно все поломки.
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

// Валидный файл состояния по КОНТРАКТ.md v0.3 - основа для проверок.
function validState() {
  return {
    schema_version: 1,
    generated_at: "2026-12-08T09:00:00",
    source: "mocks",
    thresholds: { dead_hours: 24, traffic_warn: 10000000, traffic_crit: 50000000 },
    hosts: [
      { id: "server-1", datacenter: "dc-1", status: "active", cpu: 38, ram: 55 },
      { id: "server-2", datacenter: "dc-1", status: "dead", cpu: null, ram: null }
    ],
    nodes: [
      { id: "web-1", name: "web-1", host_id: "server-1", vm_id: "vm-11", service_group: "web",
        cpu: 42, ram: 61, status: "active", last_active_at: "2026-12-08T08:59:00" }
    ],
    alerts: [
      { target_type: "host", target_id: "server-2", type: "host_down",
        created_at: "2026-12-08T08:30:00", message: "сервер не отвечает" },
      { target_type: "host", target_id: "server-1", type: "cpu_hot",
        created_at: "2026-12-08T08:45:00", message: "CPU 97%" },
      { target_type: "node", target_id: "web-1", type: "node_dead",
        created_at: "2026-12-08T08:50:00", message: "молчит 25 ч" }
    ]
  };
}

// --- Проверки разбора файла состояния -----------------------------------

check("валидный файл проходит проверку", () => {
  const result = parseState(validState());
  assert.equal(result.ok, true);
  assert.equal(result.state.alerts.length, 3);
});

check("пустой объект (битый файл) не проходит, но и не роняет", () => {
  const result = parseState({});
  assert.equal(result.ok, false);
  assert.match(result.error, /версия/);
});

check("null вместо объекта - понятная ошибка", () => {
  const result = parseState(null);
  assert.equal(result.ok, false);
  assert.match(result.error, /объектом/);
});

check("alerts не массив - ошибка", () => {
  const state = validState();
  state.alerts = "пока нет";
  const result = parseState(state);
  assert.equal(result.ok, false);
  assert.match(result.error, /alerts/);
});

check("неизвестный статус сервера - ошибка", () => {
  const state = validState();
  state.hosts[0].status = "сломан";
  const result = parseState(state);
  assert.equal(result.ok, false);
  assert.match(result.error, /статус/);
});

check("авария без message - ошибка", () => {
  const state = validState();
  delete state.alerts[0].message;
  const result = parseState(state);
  assert.equal(result.ok, false);
  assert.match(result.error, /message/);
});

check("неизвестный тип аварии - ошибка", () => {
  const state = validState();
  state.alerts[0].type = "fire";
  const result = parseState(state);
  assert.equal(result.ok, false);
  assert.match(result.error, /тип/);
});

check("отсутствие edges не мешает: по контракту связей может не быть", () => {
  const state = validState();
  delete state.edges;
  assert.equal(parseState(state).ok, true);
});

// --- Проверки фильтра аварий --------------------------------------------

check("фильтр all оставляет все аварии", () => {
  const result = filterAlerts(validState().alerts, "all");
  assert.equal(result.length, 3);
});

check("фильтр по типу оставляет только свои аварии", () => {
  const result = filterAlerts(validState().alerts, "cpu_hot");
  assert.equal(result.length, 1);
  assert.equal(result[0].type, "cpu_hot");
});

check("фильтр по типу, которого нет в данных, даёт пустой список", () => {
  const onlyCpu = [{ target_type: "host", target_id: "server-1", type: "cpu_hot",
    created_at: "2026-12-08T08:45:00", message: "CPU 97%" }];
  assert.equal(filterAlerts(onlyCpu, "host_down").length, 0);
  assert.equal(filterAlerts([], "host_down").length, 0);
});

check("фильтр не портит исходный массив", () => {
  const alerts = validState().alerts;
  filterAlerts(alerts, "host_down");
  assert.equal(alerts.length, 3);
});

// --- Проверки вспомогательных функций -----------------------------------

check("время печатается без буквы T", () => {
  assert.equal(formatAlertTime("2026-12-08T08:30:00"), "2026-12-08 08:30:00");
  assert.equal(formatAlertTime(null), "-");
});

check("цель аварии подписана типом и id", () => {
  assert.equal(targetLabel({ target_type: "node", target_id: "cache-1" }), "node cache-1");
});

// --- Итог ---------------------------------------------------------------

console.log("");
console.log("Пройдено: " + passed + ", провалено: " + failed);

// Ненулевой код выхода нужен CI: провал теста должен «красить» сборку.
if (failed > 0) {
  process.exit(1);
}
