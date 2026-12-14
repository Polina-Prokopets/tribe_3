// Минимальный тест журнала аварий. Запуск: node monitoring/dashboard/test-alerts.js
// Проверяет две вещи из карточки: файл состояния разбирается/проверяется
// по КОНТРАКТ.md v0.3, и фильтр аварий по типу работает правильно.
// Сторонних библиотек нет - только встроенный в node модуль assert.

import assert from "node:assert/strict";
import {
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
} from "./alerts-logic.js";

// Ожидаемая подпись времени, собранная местными геттерами Date.
// Нужна, чтобы тест не зависел от часового пояса машины: на UTC+10 будет
// «2026-12-13 20:14:00», в CI на UTC — «2026-12-13 10:14:00», и оба верны.
function localStamp(ms) {
  const date = new Date(ms);
  const pad = (number) => String(number).padStart(2, "0");
  return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) +
    " " + pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
}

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

// --- Проверки сортировки по важности ------------------------------------
// Порядок: host_down → node_dead → cpu_hot, внутри группы новые сверху.
// Упавший сервер уносит все свои контейнеры, поэтому он выше молчащего
// контейнера, а молчащий контейнер выше перегрева CPU.

// Короткая заготовка аварии: важен только тип, время и id цели.
function makeAlert(type, createdAt, id) {
  return { target_type: "node", target_id: id || "node-1", type, created_at: createdAt, message: "проверка" };
}

check("порядок важности задан константой рядом с подписями типов", () => {
  assert.deepEqual(ALERT_PRIORITY, ["host_down", "node_dead", "cpu_hot"]);
});

check("группы идут по важности: сервер упал → контейнер молчит → перегрев", () => {
  // В файле состояния порядок «как пришло»: перегрев, потом молчащий
  // контейнер, потом упавший сервер. Журнал должен показать наоборот.
  const alerts = [
    makeAlert("cpu_hot", "2026-12-13T10:00:00", "s-1"),
    makeAlert("node_dead", "2026-12-13T09:00:00", "n-1"),
    makeAlert("host_down", "2026-12-13T08:00:00", "s-2"),
  ];
  assert.deepEqual(
    sortAlertsByImportance(alerts).map((alert) => alert.type),
    ["host_down", "node_dead", "cpu_hot"],
  );
});

check("внутри группы новые сверху", () => {
  const alerts = [
    makeAlert("node_dead", "2026-12-13T08:00:00", "старая"),
    makeAlert("node_dead", "2026-12-13T10:00:00", "новая"),
    makeAlert("node_dead", "2026-12-13T09:00:00", "средняя"),
  ];
  assert.deepEqual(
    sortAlertsByImportance(alerts).map((alert) => alert.target_id),
    ["новая", "средняя", "старая"],
  );
});

check("время в сортировке сравнивается как UTC, а не как строка", () => {
  // «12:30+03:00» — это 09:30 UTC, то есть раньше, чем «10:00» UTC.
  // При сравнении строк порядок получился бы обратным.
  const alerts = [
    makeAlert("cpu_hot", "2026-12-13T12:30:00+03:00", "раньше по факту"),
    makeAlert("cpu_hot", "2026-12-13T10:00:00", "позже по факту"),
  ];
  assert.deepEqual(
    sortAlertsByImportance(alerts).map((alert) => alert.target_id),
    ["позже по факту", "раньше по факту"],
  );
});

check("незнакомый тип уходит в конец и не роняет сортировку", () => {
  const alerts = [
    makeAlert("fire", "2026-12-13T11:00:00", "незнакомая"),
    makeAlert("cpu_hot", "2026-12-13T08:00:00", "перегрев"),
    makeAlert("host_down", "2026-12-13T07:00:00", "сервер"),
    makeAlert("node_dead", "2026-12-13T09:00:00", "контейнер"),
  ];
  assert.deepEqual(
    sortAlertsByImportance(alerts).map((alert) => alert.type),
    ["host_down", "node_dead", "cpu_hot", "fire"],
  );
});

check("авария с битым временем уходит в конец своей группы", () => {
  const alerts = [
    makeAlert("node_dead", "не дата", "без времени"),
    makeAlert("node_dead", "2026-12-13T08:00:00", "старая"),
    makeAlert("node_dead", "2026-12-13T10:00:00", "новая"),
    makeAlert("host_down", "2026-12-13T07:00:00", "сервер"),
  ];
  assert.deepEqual(
    sortAlertsByImportance(alerts).map((alert) => alert.target_id),
    ["сервер", "новая", "старая", "без времени"],
  );
});

check("сортировка не меняет исходный массив аварий", () => {
  const alerts = validState().alerts;
  const before = alerts.map((alert) => alert.type).join(",");
  sortAlertsByImportance(alerts);
  assert.equal(alerts.map((alert) => alert.type).join(","), before);
});

check("пустой список и список из одной аварии сортируются без ошибок", () => {
  assert.deepEqual(sortAlertsByImportance([]), []);
  const one = sortAlertsByImportance([makeAlert("cpu_hot", "2026-12-13T08:00:00", "одна")]);
  assert.equal(one.length, 1);
});

check("фильтр по типу работает вместе с сортировкой", () => {
  // Так это делает компонент: filterAlerts, затем sortAlertsByImportance.
  const state = validState();
  const all = sortAlertsByImportance(state.alerts);
  assert.deepEqual(all.map((alert) => alert.type), ["host_down", "node_dead", "cpu_hot"]);

  const onlyHost = sortAlertsByImportance(filterAlerts(state.alerts, "host_down"));
  assert.deepEqual(onlyHost.map((alert) => alert.type), ["host_down"]);
});

// --- Проверки вспомогательных функций -----------------------------------

check("метка из контракта разбирается как UTC", () => {
  // «2026-12-13T10:14:00» без зоны — это UTC по КОНТРАКТу, а не местное время.
  assert.equal(parseContractTime("2026-12-13T10:14:00"), Date.UTC(2026, 11, 13, 10, 14, 0));
  assert.equal(parseContractTime("не дата"), Number.NaN);
  assert.equal(parseContractTime(null), Number.NaN);
  assert.equal(parseContractTime(""), Number.NaN);
});

check("метка со своей зоной не получает второй суффикс Z", () => {
  // Если дописать 'Z' к строке, где зона уже есть, получится NaN и вместо
  // времени в таблице оказалась бы сырая строка.
  assert.equal(parseContractTime("2026-12-13T10:14:00Z"), Date.UTC(2026, 11, 13, 10, 14, 0));
  assert.equal(parseContractTime("2026-12-13T10:14:00+03:00"), Date.UTC(2026, 11, 13, 7, 14, 0));
  assert.equal(parseContractTime("2026-12-13T10:14:00-0300"), Date.UTC(2026, 11, 13, 13, 14, 0));
  assert.equal(parseContractTime("2026-12-13T10:14:00.500Z"), Date.UTC(2026, 11, 13, 10, 14, 0, 500));
});

check("время печатается в местном времени зрителя", () => {
  const utcMs = Date.UTC(2026, 11, 13, 10, 14, 0);
  assert.equal(formatAlertTime("2026-12-13T10:14:00"), localStamp(utcMs));
  // Та же метка со зоной должна дать тот же момент времени.
  assert.equal(formatAlertTime("2026-12-13T10:14:00Z"), localStamp(utcMs));
});

check("битая метка превращается в тире, а не в сырую строку", () => {
  assert.equal(formatAlertTime("не дата"), "—");
  assert.equal(formatAlertTime(null), "—");
  assert.equal(formatAlertTime(""), "—");
});

check("цель аварии подписана типом и id", () => {
  assert.equal(targetLabel({ target_type: "node", target_id: "cache-1" }), "node cache-1");
});

// --- Подписи типов и подготовка к скачиванию ----------------------------
// Эти функции использует React-компонент AlertsLog: тест проверяет
// ровно тот модуль, который работает в приложении, а не его копию.

check("типы аварий подписаны по-русски", () => {
  assert.equal(alertTypeLabel("host_down"), "сервер упал");
  assert.equal(alertTypeLabel("node_dead"), "контейнер молчит");
  assert.equal(alertTypeLabel("cpu_hot"), "перегрев CPU");
});

check("незнакомый тип аварии не превращается в пустую подпись", () => {
  assert.equal(alertTypeLabel("fire"), "fire");
});

check("все три типа аварий подписаны, список из контракта не разошёлся", () => {
  assert.deepEqual(ALERT_TYPES, ["host_down", "node_dead", "cpu_hot"]);
  for (const type of ALERT_TYPES) {
    assert.notEqual(alertTypeLabel(type), type);
  }
});

check("скачивание отдаёт имя файла и разбираемый JSON", () => {
  const state = validState();
  const { fileName, text } = prepareDownload(state);

  assert.equal(fileName, "state.json");
  assert.equal(typeof text, "string");

  // Текст должен собираться обратно в тот же объект — иначе карта
  // получит испорченный файл состояния.
  const parsed = JSON.parse(text);
  assert.deepEqual(parsed, state);
});

check("в скачиваемый файл попадает весь файл состояния, а не только alerts", () => {
  const parsed = JSON.parse(prepareDownload(validState()).text);
  for (const field of ["schema_version", "generated_at", "source", "thresholds", "hosts", "nodes", "alerts"]) {
    assert.ok(field in parsed, "нет поля " + field);
  }
});

check("подготовка к скачиванию не меняет состояние", () => {
  const state = validState();
  const before = JSON.stringify(state);
  prepareDownload(state);
  assert.equal(JSON.stringify(state), before);
});

// --- Итог ---------------------------------------------------------------

console.log("");
console.log("Пройдено: " + passed + ", провалено: " + failed);

// Ненулевой код выхода нужен CI: провал теста должен «красить» сборку.
if (failed > 0) {
  process.exit(1);
}
