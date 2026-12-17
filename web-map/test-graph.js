// test-graph.js - минимальный тест для graph.js без npm и без сборки.
// Запуск: node web-map/test-graph.js   (в консоли: "все тесты пройдены")
// Зачем: по AGENTS.md у JS-части должен быть тест, который подтверждает, что битый или пустой файл не роняет карту.
//
// Правило: каждый кейс начинается с prepare() - сброс фильтров, режима и темы в исходное состояние index.html.
// Иначе смена темы в одном кейсе красит граф в другом, и проверки падают не там, где ошибка.

// --- 1. Заглушки браузера и библиотеки 3d-force-graph -------------------------------------
// graph.js при загрузке обращается к document, window и ForceGraph3D()(element).
// В Node их нет, поэтому подкладываем заглушки, которые просто запоминают вызовы.

var savedData = null;        // что updateGraph отдал "библиотеке"
var lastCameraCall = null;   // куда граф хотел подвинуть камеру (для поиска)
var lastCameraLookAt = null; // на что смотрела камера: {x, y, z} или null
var lastCameraMs = null;     // длительность перелёта камеры
var lastZoomToFit = null;    // вызов «по центру» в 3D: {ms, padding}

// controls()/camera() - заглушки орбитальных контролов и камеры библиотеки (Граф v5: настройки 2D-вида).
var stubControls = {
  enableRotate: true, enablePan: true, screenSpacePanning: false,
  target: { x: 0, y: 0, z: 0 },
  mouseButtons: { LEFT: 0, MIDDLE: 1, RIGHT: 2 }
};
var stubCamera = {
  fov: 50, aspect: 1.5,
  up: { x: 0, y: 1, z: 0, set: function (x, y, z) { this.x = x; this.y = y; this.z = z; } },
  position: { x: 0, y: 0, z: 0 }
};

// Последние значения, которые graph.js передал библиотеке.
var seen = {};   // ключ -> значение: nodeColor, linkColor, linkWidth, linkVisibility, backgroundColor, ...
var lazyTicks = {};   // warmupTicks / cooldownTicks приходят функциями

// clickNode(node) - «клик по узлу так, как это сделала бы библиотека»: вызывает обработчик, который graph.js
// положил в onNodeClick. Висит на seen.onNodeClick.maybe: напрямую seen.onNodeClick(node) вызвать нельзя -
// это функция-сеттер библиотеки, и такой вызов лишь затирает обработчик, ничего не делая.
function clickNode(node) { return seen.onNodeClick(node); }

global.ForceGraph3D = function () {
  return function () {
    // Один объект-заглушка на граф: любые методы возвращают его же (как цепочка библиотеки).
    var target = {};
    var graph = new Proxy(target, {
      get: function (t, key) {
        if (key in t) return t[key];
        if (typeof key !== 'string') return undefined;
        // Неизвестный метод библиотеки (width, height, numDimensions, ...) - просто цепочка.
        return function () { return graph; };
      }
    });

    // Запоминаем, что graph.js прислал библиотеке, через геттер-функции.
    ['nodeColor', 'nodeOpacity', 'nodeVal', 'nodeThreeObject', 'linkColor', 'linkOpacity', 'linkWidth', 'linkVisibility',
      'backgroundColor', 'showNavInfo', 'enableNodeDrag', 'nodeThreeObjectExtend'].forEach(function (key) {
      target[key] = function (value) {
        if (value !== undefined) seen[key] = value;
        return graph;
      };
    });

    // Ленивые тики физики: библиотека зовёт их в момент пересборки.
    target.warmupTicks = function (value) { lazyTicks.warmup = value; return graph; };
    target.cooldownTicks = function (value) { lazyTicks.cooldown = value; return graph; };

    // graphData() без аргумента отдаёт то, что запомнили; с аргументом - раскладывает узлы.
    target.graphData = function (data) {
      if (data === undefined) return savedData || { nodes: [], links: [] };
      data.nodes.forEach(function (n, i) { n.x = i * 10; n.y = i * 5; n.z = i * 2; });
      savedData = data;
      return graph;
    };

    // Ширина/высота холста: fitSize пишет их при каждом пересчёте - по ним видно, поджался ли холст.
    target.width = function (value) { seen.width = value; return graph; };
    target.height = function (value) { seen.height = value; return graph; };

    // controls()/camera() - как у настоящей библиотеки: graph.js в 2D-режиме выставляет им поля.
    target.controls = function () { return stubControls; };
    target.camera = function () { return stubCamera; };

    target.cameraPosition = function (pos, lookAt, ms) {
      lastCameraCall = pos;
      lastCameraLookAt = lookAt === undefined ? null : lookAt;
      lastCameraMs = ms === undefined ? null : ms;
      return graph;
    };

    // zoomToFit - «по центру» в 3D: настоящая библиотека подгоняет камеру под облако узлов.
    target.zoomToFit = function (ms, padding) { lastZoomToFit = { ms: ms, padding: padding }; return graph; };

    // Обработчик клика по узлу: тесту он нужен, чтобы «щёлкнуть» по узлу, как это сделала бы библиотека.
    target.onNodeClick = function (fn) {
      if (fn !== undefined) seen.onNodeClick = fn;
      seen.onNodeClick = seen.onNodeClick && Object.assign(seen.onNodeClick, { maybe: clickNode });
      return graph;
    };

    proxyRef.current = graph;
    return graph;
  };
};
var proxyRef = {};

// --- 2. document и window ------------------------------------------------------------------

function createClassList() {
  var own = {};
  return {
    contains: function (name) { return own[name] === true; },
    has: function (name) { return own[name] === true; },
    add: function (name) { own[name] = true; },
    remove: function (name) { own[name] = false; },
    toggle: function (name, force) {
      own[name] = force === undefined ? !own[name] : !!force;
      return own[name];
    }
  };
}

function createElement(id) {
  return {
    id: id, className: '', style: {}, value: '', textContent: '', innerHTML: '',
    checked: false, clientWidth: 100, clientHeight: 100,
    classList: createClassList(), children: [], handlers: {},
    addEventListener: function (name, fn) { this.handlers[name] = fn; },
    appendChild: function (child) { this.children.push(child); }
  };
}

var elements = {};   // id -> элемент-заглушка

global.document = {
  // body нужен graph.js: по классу .theme-light он выбирает серый цвет линий и следит за кнопкой темы.
  body: { classList: createClassList() },
  getElementById: function (id) {
    if (!elements[id]) elements[id] = createElement(id);
    return elements[id];
  },
  createElement: function (tag) { return createElement(tag); },
  // fitSize() спрашивает размеры у панелей: .workspace шириной 1200,
  // .Rpanel - это сама панель инспектора (её classList решает, отнять 260 px или нет).
  querySelector: function (sel) {
    if (sel === '.Rpanel') return elements['inspector'];
    return { clientWidth: 1200, clientHeight: 800,
             classList: createClassList(), children: [], handlers: {} };
  },
  querySelectorAll: function () { return []; }
};

// window: graph.js вешает на него updateGraph, graphInstance, findHits и слушает resize.
var windowListeners = {};
global.window = {
  addEventListener: function (name, fn) { windowListeners[name] = fn; }
};

// MutationObserver нужен, чтобы поймать смену темы кнопкой в index.html.
var bodyObservers = [];
global.MutationObserver = function (callback) { bodyObservers.push(callback); };
global.MutationObserver.prototype.observe = function () {};

global.requestAnimationFrame = function (fn) { return fn(); };

// --- 3. Счёт провалов ----------------------------------------------------------------------

var failed = 0;
var passed = 0;

function expect(name, condition) {
  if (condition) { passed++; return; }
  console.error('ПРОВАЛ: ' + name);
  failed++;
}

// check(name, fn) - прогоняет кейс; исключение внутри кейса тоже считается провалом.
function check(name, fn) {
  try {
    prepare();
    syncColors();     // функции цвета могли быть переданы заново в прошлом кейсе
    fn();
  } catch (e) {
    console.error('ПРОВАЛ: ' + name + ' -> упало с ошибкой: ' + e.message);
    failed++;
  }
}

// --- 4. Состояние страницы: режим группировки, фильтры, тема -------------------------------

var groupMode = 'host';

elements['group-by'] = createElement('group-by');
Object.defineProperty(elements['group-by'], 'value', {
  get: function () { return groupMode; },
  set: function (v) { groupMode = v; }
});

elements['search-input'] = createElement('search-input');
elements['filter-show-hosts'] = createElement('filter-show-hosts');
elements['filter-hide-traffic'] = createElement('filter-hide-traffic');

// Исходное состояние index.html: серверы видны, трафик показан, тема светлая (body.theme-light).
function prepare() {
  groupMode = 'none';
  elements['filter-show-hosts'].checked = true;
  elements['filter-hide-traffic'].checked = false;
  elements['search-input'].value = '';
  savedData = null;
  lastCameraCall = null;
  lastCameraLookAt = null;
  lastCameraMs = null;
  lastZoomToFit = null;
  // Заглушки контролов и камеры - в исходное состояние (как у только что созданного графа в 3D).
  stubControls.enableRotate = true;
  stubControls.enablePan = true;
  stubControls.screenSpacePanning = false;
  stubControls.target = { x: 0, y: 0, z: 0 };
  stubCamera.position = { x: 0, y: 0, z: 0 };
  stubControls.mouseButtons.LEFT = 0;
  stubControls.mouseButtons.MIDDLE = 1;
  stubControls.mouseButtons.RIGHT = 2;
  stubCamera.up.set(0, 1, 0);
  graphInstance.refreshMounted(false);   // заглушка забыла карту - граф должен собрать её заново
  graphInstance.resetExpandState();      // раскрытие прошлого кейса к следующему не относится

  // Тема: страница светлая - как body class="theme-light" в index.html.
  document.body.classList.add('theme-light');
  if (global.window.graphInstance) global.window.graphInstance.setTheme('light');
}

// pageTheme(light) - «нажали кнопку темы»: меняет класс body и зовёт наблюдателя, как браузер.
function pageTheme(light) {
  document.body.classList.toggle('theme-light', !!light);
  bodyObservers.forEach(function (fn) { fn([], null); });
}

// Загружаем graph.js - он сам создастся на заглушках.
require('./graph.js');

// graph.js при загрузке сам переводит список #group-by в «Без группировки» -
// запомним, чтобы проверить это в тесте (дальше prepare() меняет режим под каждый кейс).
var groupModeAfterLoad = groupMode;

var updateGraph = global.window.updateGraph;
var graphInstance = global.window.graphInstance;
var openInspectorById = global.window.openInspectorById;

// lastFile - последний файл состояния, переданный в updateGraph: тестам нужны серверы и контейнеры,
// даже когда узел не нарисован (свёрнут или скрыт фильтром).
var lastFile = { hosts: [], nodes: [] };
var updateGraphOriginal = updateGraph;
updateGraph = function (data) {
  if (data) lastFile = { hosts: data.hosts || [], nodes: data.nodes || [] };
  else lastFile = { hosts: [], nodes: [] };
  return updateGraphOriginal(data);
};


// press(id, event) - «нажимает» элемент так, как это сделал бы человек:
// graph.js навесил на него обработчик, тест его вызывает.
function press(id, event) {
  var el = document.getElementById(id);
  if (el.handlers[event]) el.handlers[event]({ key: '', preventDefault: function () {} });
}

// --- 5. Помощники для проверок -------------------------------------------------------------

function idOf(end) { return (end && typeof end === 'object') ? end.id : end; }

// snapshot() - копия того, что граф получил: узлы и рёбра без служебных ссылок на библиотеку.
function snapshot() {
  var data = savedData || { nodes: [], links: [] };
  return {
    hosts: data.hosts || [],        // id серверов файла - нужны тестам раскрытия
    nodes: data.nodes.map(function (n) {
      return { id: n.id, kind: n.kind, status: n.status, label: n.label, group: n.group };
    }),
    links: data.links.map(function (l) {
      return {
        source: idOf(l.source), target: idOf(l.target), traffic: l.traffic,
        color: l.color, hidden: l.hidden, level: l.level
      };
    })
  };
}

// Цвет/толщина/видимость - так, как их посчитала бы библиотека для конкретного узла или ребра.
// graph.js передаёт функции цвета трижды: при создании графа, в setTheme и в applySearch.
// Заглушка помнит только последнюю, поэтому снимем верхние кадры стека вызовов:
// по имени функции в стеке видно, кем она передана (setTheme / applySearch / сам graph.js).
var colorFns = { nodeColor: seen.nodeColor, linkColor: seen.linkColor };

// syncColors() - взять функции цвета, переданные последними (вызывается в начале кейса).
function syncColors() {
  colorFns = { nodeColor: seen.nodeColor, linkColor: seen.linkColor };
}

// themeColor(name) - функция цвета в теме: setTheme передаёт именно её, поэтому
// вызываем одноимённую функцию того же файла, если та доступна из стека вызовов.
function colorByOrigin(name) {
  var stack = (new Error()).stack || '';
  return stack.indexOf(name) !== -1 && lastPassed[name] ? lastPassed[name] : null;
}

var lastPassed = { nodeColor: null, linkColor: null };

function nodeColorOf(node) { return colorFns.nodeColor(node); }
function linkColorOf(link) { return colorFns.linkColor(link); }
function widthOf(link) { return seen.linkWidth(link); }
function visibleOf(link) { return seen.linkVisibility(link); }

// drawnLinks() - рёбра, которые библиотека реально нарисует (скрытые связи физики она пропускает).
function drawnLinks() { return (savedData.links || []).filter(function (l) { return visibleOf(l); }); }

// expandAll() - вернуть прежний полный вид v1-v3: в режимах группировки раскрыть все группы,
// в плоском виде - снять все свёрнутые серверы (там контейнеры видны по умолчанию).
function expandAll() {
  var data = fullDataForTests();
  if (groupMode !== 'none') {
    data.hosts.forEach(function (h) { graphInstance.toggleExpand({ kind: 'host', id: h.id }); });
    (savedData.nodes || []).forEach(function (n) {
      if (n.kind === 'hostNode') graphInstance.toggleExpand(n);
    });
    return;
  }
  // Плоский вид: снимаем свёрнутое, если тест успел что-то свернуть.
  var collapsed = graphInstance.expandState().collapsed;
  collapsed.forEach(function (id) { graphInstance.toggleExpand({ kind: 'host', id: id }); });
}

// fullDataForTests() - серверы и контейнеры из последнего файла: тестам они нужны и когда граф пуст.
function fullDataForTests() {
  return { hosts: lastFile.hosts || [], nodes: lastFile.nodes || [] };
}

// --- 6. Тестовые файлы состояния -----------------------------------------------------------

// Маленький файл: 2 сервера в разных ЦОДах, 3 контейнера, связи, одна тревога.
function sampleState() {
  return {
    thresholds: { traffic_warn: 10000000, traffic_crit: 50000000 },
    hosts: [
      { id: 'server-1', datacenter: 'dc-1', status: 'active', cpu: 40, ram: 50 },
      { id: 'server-2', datacenter: 'dc-2', status: 'dead', cpu: null, ram: null }
    ],
    nodes: [
      { id: 'web-1', name: 'web-1', host_id: 'server-1', service_group: 'web', cpu: 30, ram: 45, status: 'active' },
      { id: 'auth-1', name: 'auth-1', host_id: 'server-1', service_group: 'auth', cpu: null, ram: null, status: 'unknown' },
      { id: 'db-1', name: 'db-1', host_id: 'server-2', service_group: 'db', cpu: null, ram: null, status: 'dead' }
    ],
    edges: [
      { source: 'web-1', target: 'db-1', traffic: 6000000 },
      { source: 'auth-1', target: 'db-1', traffic: 4000000 },
      { source: 'web-1', target: 'auth-1', traffic: 2000000 }   // связь внутри одного сервера
    ],
    alerts: [
      { target_type: 'node', target_id: 'db-1', type: 'node_dead', message: 'молчит больше 24 ч' }
    ]
  };
}

// Файл с трафиком всех трёх ступеней: связи идут между разными ЦОДами, поэтому видны в любом режиме.
function trafficState() {
  return {
    thresholds: { traffic_warn: 10000000, traffic_crit: 50000000 },
    hosts: [
      { id: 'server-1', datacenter: 'dc-1', status: 'active' },
      { id: 'server-2', datacenter: 'dc-2', status: 'active' }
    ],
    nodes: [
      { id: 'web-1', host_id: 'server-1', status: 'active' },
      { id: 'auth-1', host_id: 'server-1', status: 'active' },
      { id: 'db-1', host_id: 'server-2', status: 'dead' },
      { id: 'cache-1', host_id: 'server-2', status: 'active' }
    ],
    edges: [
      // По одному ребру на ступень: две группы ЦОДов склеиваются в одну связь,
      // поэтому в «По ЦОДам» их должно быть столько же, сколько ступеней.
      { source: 'web-1', target: 'db-1', traffic: 5000000 },      // норма
      { source: 'auth-1', target: 'cache-1', traffic: 30000000 }  // средняя
    ]
  };
}

// Большой файл: 3000 контейнеров, 100 серверов, 4 ЦОДа (как мок генератора нагрузки).
function buildBigState() {
  var big = { hosts: [], nodes: [], edges: [] };
  for (var i = 0; i < 3000; i++) {
    big.nodes.push({
      id: 'node-' + i, name: 'node-' + i, host_id: 'h-' + (i % 100),
      service_group: 'g' + (i % 10), cpu: 10, ram: 20, status: 'active'
    });
  }
  for (var j = 0; j < 100; j++) {
    big.hosts.push({ id: 'h-' + j, datacenter: 'dc-' + (j % 4), status: 'active' });
  }
  for (var k = 0; k < 500; k++) {
    big.edges.push({ source: 'node-' + k, target: 'node-' + (k + 7), traffic: 1000000 });
  }
  return big;
}

// Данные ручного теста с фильтрами (all_filters.json) - копия файла один в один:
// 6 серверов, 12 контейнеров, 14 связей во всех ступенях трафика, 4 тревоги.
// В репозитории мока нет (это зона Обуховой), поэтому держим полную копию здесь.
function allFiltersState() {
  return {
    thresholds: { dead_hours: 24, traffic_warn: 10000000, traffic_crit: 50000000, cpu_load: 90 },
    hosts: [
      { id: 'server-a1', datacenter: 'dc-a', status: 'active', cpu: 48, ram: 62 },
      { id: 'server-a2', datacenter: 'dc-a', status: 'active', cpu: 56, ram: 51 },
      { id: 'server-b1', datacenter: 'dc-b', status: 'active', cpu: 39, ram: 44 },
      { id: 'server-b2', datacenter: 'dc-b', status: 'active', cpu: 31, ram: 40 },
      { id: 'server-c1', datacenter: 'dc-c', status: 'dead', cpu: null, ram: null },
      { id: 'server-d1', datacenter: 'dc-d', status: 'active', cpu: 67, ram: 72 }
    ],
    nodes: [
      { id: 'web-a1', name: 'web-a1', host_id: 'server-a1', vm_id: 'vm-a1', service_group: 'web', cpu: 42, ram: 60, status: 'active', last_active_at: '2026-12-12T09:59:30' },
      { id: 'api-a1', name: 'api-a1', host_id: 'server-a1', vm_id: 'vm-a1', service_group: 'api', cpu: 96, ram: 70, status: 'active', last_active_at: '2026-12-12T09:59:20' },
      { id: 'batch-a1', name: 'batch-a1', host_id: 'server-a1', vm_id: 'vm-a1', service_group: 'batch', cpu: null, ram: null, status: 'unknown', last_active_at: null },
      { id: 'web-a2', name: 'web-a2', host_id: 'server-a2', vm_id: 'vm-a2', service_group: 'web', cpu: 55, ram: 50, status: 'active', last_active_at: '2026-12-12T09:59:10' },
      { id: 'cache-a2', name: 'cache-a2', host_id: 'server-a2', vm_id: 'vm-a2', service_group: 'db', cpu: 25, ram: 35, status: 'active', last_active_at: '2026-12-12T09:58:50' },
      { id: 'auth-b1', name: 'auth-b1', host_id: 'server-b1', vm_id: 'vm-b1', service_group: 'auth', cpu: 40, ram: 42, status: 'active', last_active_at: '2026-12-12T09:59:40' },
      { id: 'worker-b1', name: 'worker-b1', host_id: 'server-b1', vm_id: 'vm-b1', service_group: 'worker', cpu: 55, ram: 60, status: 'active', last_active_at: '2026-12-12T09:59:35' },
      { id: 'metrics-b2', name: 'metrics-b2', host_id: 'server-b2', vm_id: 'vm-b2', service_group: 'metrics', cpu: 30, ram: 40, status: 'active', last_active_at: '2026-12-12T09:59:15' },
      { id: 'dead-c1', name: 'dead-c1', host_id: 'server-c1', vm_id: 'vm-c1', service_group: 'legacy', cpu: null, ram: null, status: 'dead', last_active_at: '2026-12-10T09:00:00' },
      { id: 'dead-c2', name: 'dead-c2', host_id: 'server-c1', vm_id: 'vm-c1', service_group: 'legacy', cpu: null, ram: null, status: 'dead', last_active_at: '2026-12-10T08:30:00' },
      { id: 'db-d1', name: 'db-d1', host_id: 'server-d1', vm_id: 'vm-d1', service_group: 'db', cpu: 64, ram: 80, status: 'active', last_active_at: '2026-12-12T09:59:45' },
      { id: 'queue-d1', name: 'queue-d1', host_id: 'server-d1', vm_id: 'vm-d1', service_group: 'queue', cpu: 20, ram: 35, status: 'active', last_active_at: '2026-12-12T09:59:25' }
    ],
    edges: [
      { source: 'web-a1', target: 'api-a1', traffic: 2000000 },
      { source: 'web-a2', target: 'api-a1', traffic: 3000000 },
      { source: 'web-a1', target: 'auth-b1', traffic: 0 },
      { source: 'worker-b1', target: 'web-a2', traffic: 0 },
      { source: 'dead-c1', target: 'db-d1', traffic: 0 },
      { source: 'web-a2', target: 'dead-c2', traffic: 4000000 },
      { source: 'dead-c2', target: 'web-a1', traffic: 7000000 },
      { source: 'auth-b1', target: 'db-d1', traffic: 9000000 },
      { source: 'api-a1', target: 'db-d1', traffic: 15000000 },
      { source: 'queue-d1', target: 'cache-a2', traffic: 30000000 },
      { source: 'worker-b1', target: 'dead-c1', traffic: 45000000 },
      { source: 'dead-c1', target: 'auth-b1', traffic: 60000000 },
      { source: 'db-d1', target: 'dead-c2', traffic: 75000000 },
      { source: 'queue-d1', target: 'metrics-b2', traffic: 100000000 }
    ],
    alerts: [
      { target_type: 'host', target_id: 'server-c1', type: 'host_down', created_at: '2026-12-12T09:45:00', message: 'Сервер server-c1 недоступен' },
      { target_type: 'node', target_id: 'dead-c1', type: 'node_dead', created_at: '2026-12-11T09:00:00', message: 'Контейнер dead-c1 молчит больше 24 ч' },
      { target_type: 'node', target_id: 'dead-c2', type: 'node_dead', created_at: '2026-12-11T08:30:00', message: 'Контейнер dead-c2 молчит больше 24 ч' },
      { target_type: 'node', target_id: 'api-a1', type: 'cpu_load', created_at: '2026-12-12T09:55:00', message: 'Высокая загрузка CPU: 96%' }
    ]
  };
}


// normalMock() - копия web-map/mocks/normal.json: 1 сервер, 2 контейнера, одна связь 24 МБ/с.
function normalMock() {
  return {
    thresholds: { dead_hours: 24, traffic_warn: 10000000, traffic_crit: 50000000, cpu_load: 90 },
    hosts: [{ id: 'server-1', datacenter: 'dc-1', status: 'active', cpu: 38, ram: 55 }],
    nodes: [
      { id: 'web-1', host_id: 'server-1', status: 'active', cpu: 42, ram: 61 },
      { id: 'cache-1', host_id: 'server-1', status: 'active', cpu: 20, ram: 45 }
    ],
    edges: [{ source: 'web-1', target: 'cache-1', traffic: 24000000 }],
    alerts: []
  };
}

// ============================================================================================
// КЕЙСЫ
// ============================================================================================

// --- 7. Битый файл не роняет карту (AGENTS.md, КОНТРАКТ.md) --------------------------------

check('null', function () {
  updateGraph(null);
  expect('null: узлов 0', snapshot().nodes.length === 0);
});

check('undefined', function () {
  updateGraph(undefined);
  expect('undefined: узлов 0', snapshot().nodes.length === 0);
});

check('без аргумента', function () {
  updateGraph();
  expect('без аргумента: узлов 0', snapshot().nodes.length === 0);
});

check('пустой объект', function () {
  updateGraph({});
  expect('{}: узлов 0', snapshot().nodes.length === 0);
  expect('{}: рёбер 0', snapshot().links.length === 0);
});

check('пустые hosts/nodes/edges', function () {
  updateGraph({ hosts: [], nodes: [], edges: [] });
  expect('пустые массивы: узлов 0', snapshot().nodes.length === 0);
  expect('пустые массивы: рёбер 0', snapshot().links.length === 0);
});

check('edges отсутствует', function () {
  groupMode = 'none';              // плоский вид: контейнеры кликабельны
  updateGraph({
    hosts: [{ id: 'server-1', status: 'active', datacenter: 'dc-1' }],
    nodes: [{ id: 'web-1', name: 'web-1', host_id: 'server-1', status: 'dead' }]
  });
  var g = snapshot();
  expect('edges нет: 2 узла (сервер + контейнер)', g.nodes.length === 2);
  expect('edges нет: статус контейнера сохранён', g.nodes[1].status === 'dead');
  expect('edges нет: видимых рёбер 0', drawnLinks().length === 0);
});

check('узлы без статуса', function () {
  groupMode = 'none';              // плоский вид: контейнеры кликабельны
  updateGraph({ hosts: [{ id: 's1' }], nodes: [{ id: 'n1' }] });
  var g = snapshot();
  expect('без статуса: сервер -> unknown', g.nodes[0].status === 'unknown');
  expect('без статуса: контейнер -> unknown', g.nodes[1].status === 'unknown');
});

// --- 8. Цвета трафика (КОНТРАКТ.md: пороги traffic_warn / traffic_crit, байт/с) -------------

check('цвет трафика по порогам', function () {
  updateGraph({
    thresholds: { traffic_warn: 10000000, traffic_crit: 50000000 },
    hosts: [{ id: 'server-1', status: 'active' }],
    nodes: [{ id: 'web-1', status: 'active' }, { id: 'cache-1', status: 'unknown' }],
    edges: [
      { source: 'web-1', target: 'cache-1', traffic: 5000000 },   // норма
      { source: 'web-1', target: 'cache-1', traffic: 30000000 },  // средняя
      { source: 'web-1', target: 'cache-1', traffic: 90000000 },  // перегрузка
      { source: 'web-1', target: 'cache-1', traffic: null }       // нет трафика
    ]
  });
  expandAll();                     // v4: контейнеры видны после раскрытия сервера
  var links = savedData.links.filter(function (l) { return !l.hidden; });
  expect('норма - зелёный #00A62F', links[0].color === '#00A62F');
  expect('средняя - оранжевый #FF9137', links[1].color === '#FF9137');
  expect('перегрузка - красный #E92E4A', links[2].color === '#E92E4A');
  expect('нет трафика в светлой теме - #A5A7B0', linkColorOf(links[3]) === '#A5A7B0');
  expect('видимых рёбер 4 (скрытая связь физики не в счёт)', drawnLinks().length === 4);
});

// --- 9. Группировка (Граф v2) --------------------------------------------------------------

check('группировка по хостам', function () {
  groupMode = 'host';
  updateGraph(sampleState());
  var g = snapshot();
  expect('по хостам: 2 группы', g.nodes.length === 2);
  expect('по хостам: id группы server-1', g.nodes[0].id === 'host:server-1');
  expect('по хостам: группа server-2 наследует dead', g.nodes[1].status === 'dead');
  expect('по хостам: 1 связь (связи внутри сервера не рисуем)', g.links.length === 1);
  expect('по хостам: трафик суммируется (6+4 МБ)', g.links[0].traffic === 10000000);
});

check('группировка по ЦОДам', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  var g = snapshot();
  expect('по ЦОДам: 2 точки', g.nodes.length === 2);
  expect('по ЦОДам: id группы dc-1', g.nodes[0].id === 'dc:dc-1');
  expect('по ЦОДам: в dc-1 три узла (сервер + 2 контейнера)', g.nodes[0].group.itemsCount === 3);
  expect('по ЦОДам: средний CPU dc-1 = (40+30)/2 = 35%', g.nodes[0].group.cpu === 35);
});

check('смена группировки обратно', function () {
  groupMode = 'host';
  updateGraph(sampleState());
  expect('после возврата: снова host:server-1', snapshot().nodes[0].id === 'host:server-1');
});

// --- 10. Поиск ----------------------------------------------------------------------------

check('поиск по имени', function () {
  groupMode = 'none';              // плоский вид: контейнеры кликабельны после раскрытия сервера
  updateGraph(sampleState());
  var hits = window.findHits('web-1');
  expect('поиск web-1: ровно одна запись', hits.length === 1 && hits[0] === 'web-1');
  window.applySearch('web-1');
  expect('поиск: камера наводится на найденный узел', lastCameraCall !== null);
  window.applySearch('');
});

check('поиск по группе и ЦОДу', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  expect('поиск db: найден контейнер db-1', window.findHits('db').indexOf('db-1') !== -1);
  expect('поиск dc-2: найден сервер server-2', window.findHits('dc-2').indexOf('server-2') !== -1);

  groupMode = 'host';
  updateGraph(sampleState());
  expect('поиск в группах: server-1 -> host:server-1',
    window.findHits('server-1').indexOf('host:server-1') !== -1);
});

check('поиск на 3000 узлах быстрый', function () {
  groupMode = 'none';
  updateGraph(buildBigState());
  var start = Date.now();
  for (var k = 0; k < 20; k++) window.findHits('node-15');
  var total = Date.now() - start;
  expect('поиск на 3000 узлах: 20 прогонов быстрее 500 мс (было ' + total + ' мс)', total < 500);
});

check('группировка 3000 узлов быстрая', function () {
  groupMode = 'datacenter';
  var start = Date.now();
  updateGraph(buildBigState());
  var elapsed = Date.now() - start;
  expect('группировка 3000 узлов: 4 ЦОДа', snapshot().nodes.length === 4);
  expect('группировка 3000 узлов быстрее 1000 мс (было ' + elapsed + ' мс)', elapsed < 1000);
});

// --- 11. Инспектор ------------------------------------------------------------------------

check('инспектор: null -> н/д', function () {
  groupMode = 'none';              // контейнер - узел плоского вида
  updateGraph(sampleState());
  window.openInspectorById('db-1');
  expect('инспектор открыт (класс hidden снят)', elements['inspector'].classList.has('hidden') === false);
  expect('CPU null -> н/д', elements['inspector-cpu'].textContent === 'н/д');
  expect('RAM null -> н/д', elements['inspector-ram'].textContent === 'н/д');
  expect('у контейнера показан его хост', elements['param-host'].textContent === 'server-2');
});

check('инспектор: проценты и связи', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  window.openInspectorById('web-1');
  expect('CPU 30%', elements['inspector-cpu'].textContent === '30%');
  expect('в списке связей есть МБ/с', elements['inspector-edges'].children
    .filter(function (li) { return /МБ\/с/.test(li.textContent); }).length >= 1);
});

check('инспектор: тревоги', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  window.openInspectorById('db-1');
  expect('тревога db-1 показана', elements['inspector-alert-text'].textContent === 'молчит больше 24 ч');
  expect('плашка тревоги видна', elements['inspector-alert'].classList.has('hidden') === false);

  window.openInspectorById('web-1');
  expect('у web-1 тревог нет -> плашка скрыта', elements['inspector-alert'].classList.has('hidden') === true);
});

check('инспектор группы', function () {
  groupMode = 'host';
  updateGraph(sampleState());
  window.openInspectorById('host:server-2');
  expect('имя группы - сервер', /server-2/.test(elements['inspector-name'].textContent));
  expect('CPU группы null -> н/д', elements['inspector-cpu'].textContent === 'н/д');
  expect('тревога внутри группы видна', elements['inspector-alert'].classList.has('hidden') === false);
});

// --- 12. Фильтры «Серверы» / «Скрыть трафик» (коммит 7b06fda) -----------------------------

// Проверяемое свойство одно и то же в обоих режимах: если сервер скрыт, скрытая связь
// контейнера идёт от контейнера, а не от сервера, и не соединяет узел с самим собой.
// Остальное (id хабов и число связей) зависит от порядка узлов - его не фиксируем.
// Без раскрытия сервера связи контейнеров не рисуются (граф v4) - кейсы раскрывают их сами через expandAll().
function expectHiddenLinksFollowContainers(name) {
  var hidden = savedData.links.filter(function (l) { return l.hidden; });
  var hosts = {};                                 // id серверов файла - чтобы отличить их от контейнеров
  sampleState().hosts.forEach(function (h) { hosts[h.id] = true; });
  return {
    hidden: hidden,
    all: function () {
      expect(name + ': скрытые связи есть', hidden.length > 0);
      expect(name + ': ни одна скрытая связь не идёт с сервера',
        hidden.every(function (l) { return hosts[idOf(l.source)] !== true; }));
      expect(name + ': ни одна скрытая связь не ведёт на сервер',
        hidden.every(function (l) { return hosts[idOf(l.target)] !== true; }));
      expect(name + ': узел не держится сам за себя',
        hidden.every(function (l) { return idOf(l.source) !== idOf(l.target); }));
    }
  };
}

check('серверы скрыты: плоский вид', function () {
  groupMode = 'none';
  elements['filter-show-hosts'].checked = false;
  updateGraph(sampleState());
  var g = snapshot();
  // Скрываем только серверы: их контейнеры остаются на карте вместе со своими связями.
  expect('скрытые серверы: серверов на карте нет',
    g.nodes.filter(function (n) { return n.kind === 'host'; }).length === 0);
  expect('скрытые серверы: 3 контейнера видны', g.nodes.length === 3);
  expect('скрытые серверы: web-1, auth-1, db-1',
    ['web-1', 'auth-1', 'db-1'].every(function (id) { return g.nodes.some(function (n) { return n.id === id; }); }));
  expect('скрытые серверы: связи между контейнерами сохранены (3)',
    g.links.filter(function (l) { return !l.hidden; }).length === 3);

  // Склейка физики: контейнеры одного сервера держатся друг за друга, а не висят в пустоте.
  expectHiddenLinksFollowContainers('скрытые серверы').all();

  // Галочка вернулась: серверы на месте, как было.
  elements['filter-show-hosts'].checked = true;
  updateGraph(sampleState());
  var back = snapshot();
  expect('серверы вернулись: 5 узлов', back.nodes.length === 5);
  expect('серверы вернулись: 2 сервера', back.nodes.filter(function (n) { return n.kind === 'host'; }).length === 2);
});

check('серверы скрыты: normal.json - остаются web-1 и cache-1', function () {
  groupMode = 'none';
  elements['filter-show-hosts'].checked = false;
  updateGraph(normalMock());
  var g = snapshot();
  var ids = g.nodes.map(function (n) { return n.id; }).sort();
  expect('normal.json: узлов 2', g.nodes.length === 2);
  expect('normal.json: это web-1 и cache-1', ids.join(',') === 'cache-1,web-1');
  expect('normal.json: связь web-1 -> cache-1 сохранена', drawnLinks().length === 1);
  expect('normal.json: все узлы - контейнеры',
    g.nodes.every(function (n) { return n.kind === 'node'; }));

  elements['filter-show-hosts'].checked = true;
  updateGraph(normalMock());
  expect('normal.json: сервер вернулся (3 узла: сервер и его контейнеры)', snapshot().nodes.length === 3);
});

check('серверы скрыты: группы по хостам', function () {
  groupMode = 'host';
  elements['filter-show-hosts'].checked = false;
  updateGraph(sampleState());
  var g = snapshot();
  expect('скрытые серверы, по хостам: 2 группы', g.nodes.length === 2);
  expect('группа server-1: 2 контейнера', g.nodes[0].group.itemsCount === 2);
  expect('группа server-1: сервер не учтён в CPU (30, а не 35)', g.nodes[0].group.cpu === 30);
  expect('связь между группами сохранилась', g.links.length === 1);
});

check('серверы скрыты: группы по ЦОДам', function () {
  groupMode = 'datacenter';
  elements['filter-show-hosts'].checked = false;
  updateGraph(sampleState());
  var g = snapshot();
  expect('скрытые серверы, по ЦОДам: средний CPU = 30%', g.nodes[0].group.cpu === 30);
  expect('скрытые серверы, по ЦОДам: в dc-1 два контейнера', g.nodes[0].group.itemsCount === 2);
});

check('скрыть трафик: серые линии одинаковой толщины', function () {
  groupMode = 'none';              // плоский вид: контейнеры кликабельны
  elements['filter-hide-traffic'].checked = true;
  updateGraph(sampleState());
  var links = savedData.links.filter(function (l) { return !l.hidden; });
  expect('скрытый трафик: связи не пропали (3)', links.length === 3);
  // Тема страницы светлая (prepare), поэтому серый берётся светлый: тёмный #3A3D46 на #F6F7F9 не виден.
  window.applySearch('');
  colorFns = { nodeColor: seen.nodeColor, linkColor: seen.linkColor };
  expect('скрытый трафик: цвет светлый серый #C3C5CC',
    links.every(function (l) { return linkColorOf(l) === '#C3C5CC'; }));
  expect('скрытый трафик: толщина 0.8', widthesSame(links, 0.8));
});

// widthesSame(links, w) - у всех ли рёбер одна и та же толщина w.
function widthesSame(links, w) {
  return links.every(function (l) { return widthOf(l) === w; });
}

check('трафик виден: цвет по трафику и тонкая линия', function () {
  groupMode = 'none';              // плоский вид открывается со всеми контейнерами
  updateGraph(sampleState());                     // v4: связи контейнеров рисуются после раскрытия серверов
  var links = savedData.links.filter(function (l) { return !l.hidden; });
  expect('трафик виден: в плоском виде толщина 1.2', widthesSame(links, 1.2));
  expect('трафик виден: линии цветные, а не серые',
    links.every(function (l) { return linkColorOf(l) === '#00A62F'; }));
});

check('сервер выделен размером и подписью', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  var g = snapshot();
  var host = g.nodes.filter(function (n) { return n.kind === 'host'; })[0];
  var cont = g.nodes.filter(function (n) { return n.kind === 'node'; })[0];
  expect('сервер заметно крупнее контейнера',
    seen.nodeVal(host) >= 14 && seen.nodeVal(cont) <= 3);
  expect('у сервера подпись начинается с «СЕРВЕР:»', /^СЕРВЕР: /.test(host.label));
  expect('у контейнера префикса нет', !/^СЕРВЕР: /.test(cont.label));
  expect('своей 3D-обводки не строим (THREE в бандле нет)', seen.nodeThreeObject === null);
});

check('поиск при скрытых серверах', function () {
  groupMode = 'none';              // плоский вид: контейнеры кликабельны
  elements['filter-show-hosts'].checked = false;
  updateGraph(sampleState());
  // redraw() пересчитывает подсветку после пересборки данных - вызываем, как это делает библиотека.
  window.applySearch('');
  expect('скрытый сервер не попадает в поиск', window.findHits('server-1').length === 0);

  // Контейнеры при этом видны - поиск по ним работает и наводит камеру.
  expect('видимый контейнер находится', window.findHits('db-1').indexOf('db-1') !== -1);
  lastCameraCall = null;
  window.applySearch('db-1');
  expect('по видимому контейнеру камера наводится', lastCameraCall !== null);
  window.applySearch('');
});

check('повторная загрузка не теряет данные', function () {
  groupMode = 'none';              // плоский вид открывается со всеми контейнерами
  updateGraph(sampleState());                     // v4: контейнеры видны после раскрытия серверов
  updateGraph({ hosts: [], nodes: [], edges: [] });
  expect('после пустого файла узлов 0', snapshot().nodes.length === 0);

  updateGraph(sampleState());
  var after = snapshot();
  expect('данные восстановились (5 узлов)', after.nodes.length === 5);
  expect('контейнеры на месте (3)', after.nodes.filter(function (n) { return n.kind === 'node'; }).length === 3);
});

// --- 13. Граф v3: палитра по виду и статусу ------------------------------------------------

// Порядок узлов в sampleState: server-1 (active), server-2 (dead), web-1 (active), auth-1 (unknown), db-1 (dead).
check('палитра: цвет по виду и статусу', function () {
  groupMode = 'none';              // плоский вид открывается со всеми контейнерами
  updateGraph(sampleState());                     // v4: порядок узлов v3 - серверы, затем их контейнеры
  var g = snapshot();
  expect('активный сервер синий #417DF7', nodeColorOf(g.nodes[0]) === '#417DF7');
  expect('мёртвый сервер красный #E92E4A', nodeColorOf(g.nodes[1]) === '#E92E4A');
  expect('активный контейнер зелёный #00A62F', nodeColorOf(g.nodes[2]) === '#00A62F');
  expect('unknown серый #8A8C98', nodeColorOf(g.nodes[3]) === '#8A8C98');
  expect('мёртвый контейнер красный #E92E4A', nodeColorOf(g.nodes[4]) === '#E92E4A');
});

check('палитра: живой ЦОД фиолетовый, мёртвый красный', function () {
  groupMode = 'datacenter';
  updateGraph(trafficState());          // оба сервера живые, контейнеров-мертвецов нет
  var live = snapshot().nodes.filter(function (n) { return n.status === 'active'; })[0];
  expect('живой ЦОД - фиолетовый #A855F7', nodeColorOf(live) === '#A855F7');

  updateGraph(sampleState());           // в dc-2 лежит мёртвый db-1
  var dead = snapshot().nodes.filter(function (n) { return n.status === 'dead'; })[0];
  expect('ЦОД с мёртвым узлом внутри - красный', nodeColorOf(dead) === '#E92E4A');
});

// --- 14. Граф v3: толщина линий от трафика -------------------------------------------------

check('толщина по ЦОДам: полная шкала', function () {
  groupMode = 'datacenter';
  updateGraph(trafficState());
  // Функция толщины ждёт живое ребро graphData (у рёбер есть source/target), а не копию из снимка.
  var links = savedData.links;
  expect('по ЦОДам: средняя - 2.7', links.every(function (l) { return widthOf(l) === 2.7; }));
  // Остальные ступени проверяем на пробных рёбрах: функция толщины берёт ступень из самого ребра.
  expect('по ЦОДам: норма - 1.2', widthOf({ level: 'normal' }) === 1.2);
  expect('по ЦОДам: перегрузка - 3.9', widthOf({ level: 'crit' }) === 3.9);
});

check('толщина по хостам: приглушённая шкала', function () {
  groupMode = 'host';
  updateGraph(trafficState());
  var links = savedData.links;
  expect('по хостам: средняя (единственная связь) - 1.8', links.every(function (l) { return widthOf(l) === 1.8; }));
  expect('по хостам: норма - 1.2', widthOf({ level: 'normal' }) === 1.2);
  expect('по хостам: перегрузка - 2.4', widthOf({ level: 'crit' }) === 2.4);
});

check('толщина в плоском виде одна', function () {
  groupMode = 'none';              // плоский вид: контейнеры кликабельны
  updateGraph(trafficState());
  expect('плоский вид: все видимые рёбра 1.2',
    drawnLinks().every(function (l) { return widthOf(l) === 1.2; }));
  expect('непрозрачность линий 0.75 (а не 0.2 по умолчанию библиотеки)', seen.linkOpacity === 0.75);
  expect('шарики полупрозрачные: nodeOpacity 0.75', seen.nodeOpacity === 0.75);
});

// --- 15. Граф v3: темы ---------------------------------------------------------------------

check('тема: стартует светлой по классу body', function () {
  expect('стартовый фон #F6F7F9 (body.theme-light в index.html)', seen.backgroundColor === '#F6F7F9');
  expect('стартовая тема light', graphInstance.getTheme() === 'light');
});

check('тема: setTheme(dark) меняет фон и цвета', function () {
  pageTheme(false);                 // «нажали кнопку темы»: страница тоже тёмная, как на экране
  graphInstance.setTheme('dark');
  expect('фон #14141A', seen.backgroundColor === '#14141A');
  expect('тема dark', graphInstance.getTheme() === 'dark');

  // Класс body - зона Марсановой: setTheme его не трогает, иначе панели перекрасятся вслед за графом.
  graphInstance.setTheme('light');
  expect('setTheme(light) не включает body.theme-light сам', document.body.classList.contains('theme-light') === false);
  graphInstance.setTheme('dark');

  updateGraph(trafficState());
  // «Нет трафика» в trafficState нет - берём ребро с traffic: null отдельно.
  updateGraph({ hosts: [{ id: 'h1', status: 'active' }],
    nodes: [{ id: 'n1', host_id: 'h1', status: 'active' }],
    edges: [{ source: 'n1', target: 'h1', traffic: null }] });
  expandAll();
  var none = savedData.links.filter(function (l) { return !l.hidden; })[0];
  expect('тёмная тема: «нет трафика» #2C2D33', linkColorOf(none) === '#2C2D33');
  expect('тёмная тема: узлы по виду - сервер синий',
    nodeColorOf(snapshot().nodes[0]) === '#417DF7');
});

check('тема: setTheme(light) возвращает фон', function () {
  graphInstance.setTheme('dark');
  graphInstance.setTheme('light');
  expect('фон #F6F7F9', seen.backgroundColor === '#F6F7F9');
  expect('тема light', graphInstance.getTheme() === 'light');
});

check('тема: неизвестное имя безопасно', function () {
  graphInstance.setTheme('что-то');
  expect('неизвестная тема -> dark', graphInstance.getTheme() === 'dark');
});

check('тема: кнопка страницы подхватывается observer', function () {
  pageTheme(false);
  expect('body без класса -> граф dark и фон #14141A',
    graphInstance.getTheme() === 'dark' && seen.backgroundColor === '#14141A');
  pageTheme(true);
  expect('body.theme-light -> граф light и фон #F6F7F9',
    graphInstance.getTheme() === 'light' && seen.backgroundColor === '#F6F7F9');
});

check('светлая тема: серые линии читаются', function () {
  groupMode = 'none';              // плоский вид: контейнеры кликабельны
  updateGraph({ hosts: [{ id: 'h1', status: 'active' }],
    nodes: [{ id: 'n1', host_id: 'h1', status: 'active' }],
    edges: [{ source: 'n1', target: 'h1', traffic: null }] });
  expect('светлая тема: «нет трафика» #A5A7B0', linkColorOf(drawnLinks()[0]) === '#A5A7B0');

  elements['filter-hide-traffic'].checked = true;
  updateGraph({ hosts: [{ id: 'h1', status: 'active' }],
    nodes: [{ id: 'n1', host_id: 'h1', status: 'active' }],
    edges: [{ source: 'n1', target: 'h1', traffic: 1000 }] });
  expect('светлая тема: «скрыть трафик» - светлый серый #C3C5CC',
    colorFns.linkColor(drawnLinks()[0]) === '#C3C5CC');
  elements['filter-hide-traffic'].checked = false;

  updateGraph(sampleState());
  expandAll();
  window.applySearch('web-1');
  expect('светлая тема: ненайденные узлы погашены #D6D8DE',
    nodeColorOf(snapshot().nodes[3]) === '#D6D8DE');
  window.applySearch('');
});

// --- 16. Граф v3: скрытые связи плоского вида ----------------------------------------------

check('плоский вид: контейнеры склеены со своими серверами', function () {
  groupMode = 'none';              // плоский вид открывается со всеми контейнерами
  updateGraph(sampleState());                     // v4: контейнеры на карте после раскрытия серверов
  var g = snapshot();
  var hidden = g.links.filter(function (l) { return l.hidden; });
  var visible = g.links.filter(function (l) { return !l.hidden; });
  expect('скрытых связей столько же, сколько контейнеров (3)', hidden.length === 3);
  expect('каждая идёт с сервера на контейнер',
    hidden.every(function (l) { return /^server-/.test(l.source); }));
  expect('у web-1 связь с server-1',
    hidden.some(function (l) { return l.source === 'server-1' && l.target === 'web-1'; }));
  expect('скрытые связи библиотека не рисует', hidden.every(function (l) { return visibleOf(l) === false; }));
  expect('обычная связь видна', visible.every(function (l) { return visibleOf(l) === true; }));
  expect('скрытая связь тонкая (0.2)', hidden.every(function (l) { return widthOf(l) === 0.2; }));
  expect('видимых рёбер столько же, сколько в edges (3)', visible.length === 3);
});

check('скрытые связи не ломают группировку', function () {
  groupMode = 'host';
  updateGraph(sampleState());
  var g = snapshot();
  expect('по хостам: одна связь между группами', g.links.length === 1 && !g.links[0].hidden);
  expect('по хостам: трафик не задвоился (6+4 МБ)', g.links[0].traffic === 10000000);
});

check('плоский вид: без серверов склейка идёт от контейнера-хаба', function () {
  groupMode = 'none';              // плоский вид: контейнеры кликабельны
  elements['filter-show-hosts'].checked = false;
  updateGraph(sampleState());
  var g = snapshot();
  expect('серверы скрыты: контейнеры на карте (3)', g.nodes.length === 3);
  expectHiddenLinksFollowContainers('склейка без серверов').all();
});

// Лимит склейки 3500 узлов: полный мок генератора (~3100) склеивается, но и он не должен тормозить.
check('большой мок: склейка включается, физика не тормозит', function () {
  groupMode = 'none';              // плоский вид: контейнеры кликабельны
  var start = Date.now();
  updateGraph(buildBigState());   // 3000 контейнеров - в пределах HIDDEN_NODES_LIMIT (3500)
  var elapsed = Date.now() - start;
  var hidden = snapshot().links.filter(function (l) { return l.hidden; });
  expect('3000 узлов: скрытые связи есть', hidden.length > 0);
  expect('скрытые связи ведут от сервера к контейнеру',
    hidden.every(function (l) { return /^h-/.test(l.source); }));
  expect('обычные связи не тронуты (500)', drawnLinks().length === 500);
  expect('сборка 3000 узлов быстрее 1500 мс (было ' + elapsed + ' мс)', elapsed < 1500);
});

// Защита сверху: файл больше лимита склейку не получает (физика на 5000+ узлах встаёт).
check('сверх лимита: склейка выключена', function () {
  var huge = buildBigState();
  for (var i = 3000; i < 4000; i++) {
    huge.nodes.push({ id: 'extra-' + i, host_id: 'h-1', status: 'active' });
  }
  updateGraph(huge);
  var hidden = snapshot().links.filter(function (l) { return l.hidden; });
  expect('4000 узлов: скрытых связей 0', hidden.length === 0);
});

// --- 17. Граф v3: настройки графа ----------------------------------------------------------

check('настройки: подсказка, перетаскивание, физика', function () {
  expect('подсказка «Left-click: rotate...» выключена', seen.showNavInfo === false);
  expect('перетаскивание узлов включено', seen.enableNodeDrag === true);
  expect('рисунок узла - библиотечный (null) + nodeThreeObjectExtend(true)',
    seen.nodeThreeObject === null && seen.nodeThreeObjectExtend === true);
  expect('warmupTicks/cooldownTicks - ленивые функции',
    typeof lazyTicks.warmup === 'function' && typeof lazyTicks.cooldown === 'function');

  updateGraph(buildBigState());
  expandAll();                    // v4: 3000 узлов на карте - после раскрытия серверов
  expect('3000 узлов: прогрев короткий (5 тиков)', lazyTicks.warmup() === 5);
  updateGraph(sampleState());
  expect('маленький файл: прогрев обычный (30 тиков)', lazyTicks.warmup() === 30);
});

// --- 18. Инспектор: 4 бага карточки «Граф v3» ---------------------------------------------

// fitSize() при открытии/закрытии инспектора: панель отъедает 260 px, холст должен поджаться.
// Видна ли панель, fitSize смотрит по классу .hidden, поэтому проверяем и класс, и ширину.
check('инспектор: холст поджимается при открытии и закрытии', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  var closedWidth = seen.width;                     // ширина до открытия
  window.openInspectorById('web-1');
  var openWidth = seen.width;
  expect('инспектор виден', elements['inspector'].classList.has('hidden') === false);
  expect('при открытии холст стал уже на 260 (было ' + closedWidth + ', стало ' + openWidth + ')',
    openWidth === closedWidth - 260);

  // Закрываем так же, как человек: жмём крестик. Заглушка элемента запоминает обработчик клика.
  press('btn-close-inspector', 'click');
  expect('после closeInspector панель скрыта', elements['inspector'].classList.has('hidden') === true);
  expect('холст вернул ширину', seen.width === closedWidth);
});

// fmtLastActive(): «молчит N ч» считается от generated_at файла, а не от часов браузера.
// Файл создан 01.01.2026 12:00, узел молчит с 11:00 - это 1 час, сколько бы времени ни прошло на ноутбуке.
check('инспектор: время считается от generated_at', function () {
  var state = sampleState();
  state.generated_at = '2026-01-01T12:00:00';
  state.nodes[2].last_active_at = '2026-01-01T11:00:00';   // db-1
  groupMode = 'none';
  updateGraph(state);
  window.openInspectorById('db-1');
  expect('молчит 1 ч назад (от времени файла)', elements['param-last-active'].textContent === '1 ч назад');

  // Файл «полежал» сутки: тот же узел молчит 25 ч - считаем по файлу, а не по браузеру.
  state.generated_at = '2026-01-02T12:00:00';
  groupMode = 'none';
  updateGraph(state);
  window.openInspectorById('db-1');
  expect('файл создан сутками позже - молчит 25 ч', elements['param-last-active'].textContent === '25 ч назад');
});

// Без generated_at (или с битым) откатываемся на часы браузера - но не на «—».
check('инспектор: без generated_at время всё равно считается', function () {
  var state = sampleState();
  state.generated_at = 'битое время';
  // Время в контракте - местное, без часового пояса: toISOString() пишет UTC и съедает разницу с RTZ+10.
  var fiveHoursAgo = new Date(Date.now() - 5 * 3600000);
  var justNow = [fiveHoursAgo.getFullYear(),
    String(fiveHoursAgo.getMonth() + 1).padStart(2, '0'),
    String(fiveHoursAgo.getDate()).padStart(2, '0')].join('-') + 'T' +
    [String(fiveHoursAgo.getHours()).padStart(2, '0'),
     String(fiveHoursAgo.getMinutes()).padStart(2, '0'), '00'].join(':');
  state.nodes[2].last_active_at = justNow;
  groupMode = 'none';
  updateGraph(state);
  window.openInspectorById('db-1');
  expect('битый generated_at -> считаем от часов браузера (~5 ч)',
    /^5 ч назад$|^4 ч назад$/.test(elements['param-last-active'].textContent));
});

// Пустой last_active_at - это «нет данных» -> «—», а не 1970 год и не время сервера.
check('инспектор: без last_active_at — «—», а не «499214 ч назад»', function () {
  var state = sampleState();
  state.generated_at = '2026-01-01T12:00:00';
  state.hosts[0].last_active_at = '2026-01-01T10:00:00';   // у сервера время есть
  state.nodes[1].last_active_at = null;                    // auth-1: замера не было
  state.nodes[2].last_active_at = null;                    // db-1: замера не было
  groupMode = 'none';
  updateGraph(state);

  window.openInspectorById('auth-1');
  expect('auth-1: null при времени у сервера -> «—», а не время сервера',
    elements['param-last-active'].textContent === '—');

  window.openInspectorById('db-1');
  expect('db-1: null у всех -> «—», а не «~499000 ч назад»',
    elements['param-last-active'].textContent === '—');
});

// Дубли тревог схлопываются со счётчиком: три одинаковых текста -> «текст (3)».
check('инспектор: дубли тревог схлопнуты со счётчиком', function () {
  var state = sampleState();
  state.alerts = [
    { target_type: 'node', target_id: 'db-1', type: 'node_dead', message: 'молчит больше 24 ч' },
    { target_type: 'node', target_id: 'db-1', type: 'node_dead', message: 'молчит больше 24 ч' },
    { target_type: 'node', target_id: 'db-1', type: 'node_dead', message: 'молчит больше 24 ч' },
    { target_type: 'node', target_id: 'db-1', type: 'cpu_load', message: 'высокая загрузка CPU' }
  ];
  groupMode = 'none';
  updateGraph(state);
  window.openInspectorById('db-1');
  expect('одинаковые схлопнуты: «молчит больше 24 ч (3); высокая загрузка CPU»',
    elements['inspector-alert-text'].textContent === 'молчит больше 24 ч (3); высокая загрузка CPU');
});

// Одиночная тревога остаётся без скобок - счётчик (1) на экране лишний.
check('инспектор: одиночная тревога без счётчика', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  window.openInspectorById('db-1');
  expect('одна тревога - без «(1)»', elements['inspector-alert-text'].textContent === 'молчит больше 24 ч');
});

// nodeById: поиск и инспектор берут узел из словаря, а не перебором массива.
check('словарь nodeById: поиск на 3000 узлах быстрый', function () {
  groupMode = 'none';              // плоский вид: контейнеры кликабельны
  updateGraph(buildBigState());
  var start = Date.now();
  for (var k = 0; k < 50; k++) window.findHits('node-1500');
  var total = Date.now() - start;
  expect('50 поисков по 3000 узлам быстрее 500 мс (было ' + total + ' мс)', total < 500);

  // Инспектор на большом файле тоже открывается по словарю.
  window.openInspectorById('node-42');
  expect('инспектор нашёл узел по словарю', elements['param-host'].textContent === 'h-42');
});

// --- 19. Фильтры на all_filters.json: серверы, поиск и «Скрыть трафик» ----------------------

check('all_filters: серверы скрыты, контейнеры и связи на месте', function () {
  groupMode = 'none';              // плоский вид: контейнеры кликабельны
  elements['filter-show-hosts'].checked = false;
  updateGraph(allFiltersState());
  window.applySearch('');
  var g = snapshot();
  expect('all_filters: серверов на карте нет',
    g.nodes.filter(function (n) { return n.kind === 'host'; }).length === 0);
  expect('all_filters: 12 контейнеров', g.nodes.length === 12);
  expect('all_filters: все 14 связей сохранены', drawnLinks().length === 14);

  // Тревога сервера не должна всплывать в инспекторе контейнера скрытого сервера.
  window.openInspectorById('dead-c1');
  var alertText = elements['inspector-alert-text'].textContent;
  expect('all_filters: host_down скрытого сервера в инспекторе не показывается',
    alertText.indexOf('server-c1 недоступен') === -1);
  expect('all_filters: тревога самого контейнера видна',
    alertText.indexOf('Контейнер dead-c1') !== -1);

  elements['filter-show-hosts'].checked = true;
  updateGraph(allFiltersState());
  expect('all_filters: серверы вернулись (6+12 узлов)', snapshot().nodes.length === 18);
});

check('скрытый трафик + поиск: цвет не выдаёт нагрузку', function () {
  groupMode = 'none';              // плоский вид: контейнеры кликабельны
  elements['filter-hide-traffic'].checked = true;
  updateGraph(allFiltersState());
  window.applySearch('db-d1');
  // applySearch передаёт функцию цвета в библиотеку заново - растим список запомненных заглушкой.
  colorFns = { nodeColor: seen.nodeColor, linkColor: seen.linkColor };

  var trafficColors = ['#00A62F', '#FF9137', '#E92E4A'];
  // Берём только нарисованные рёбра: непрошедшие limit скрытые связи библиотека не рисует.
  var links = savedData.links.filter(function (l) {
    return !l.hidden && l.traffic !== null && l.traffic !== undefined;
  });
  expect('фильтр+поиск: есть найденные связи', links.some(function (l) { return linkColorOf(l) === '#C3C5CC'; }));
  expect('фильтр+поиск: ни одно ребро не окрашено по трафику',
    links.every(function (l) { return trafficColors.indexOf(linkColorOf(l)) === -1; }));
  expect('фильтр+поиск: остальные связи погашены #D6D8DE',
    links.some(function (l) { return linkColorOf(l) === '#DFE1E6'; }));
  expect('фильтр+поиск: толщина у всех 0.8', widthesSame(links, 0.8));

  // Поисковая подсветка осталась: найденное отличается от погашенного.
  var hitNodes = window.findHits('db-d1');
  expect('фильтр+поиск: узел db-d1 подсвечен',
    hitNodes.indexOf('db-d1') !== -1 && nodeColorOf(snapshot().nodes.filter(function (n) { return n.id === 'db-d1'; })[0]) === '#14141A');
  window.applySearch('');
  elements['filter-hide-traffic'].checked = false;
  expect('фильтр снят: цвета трафика вернулись',
    drawnLinks().some(function (l) { return linkColorOf(l) !== '#C3C5CC' && linkColorOf(l) !== '#D6D8DE'; }));
});

check('скрытый трафик: один цвет и толщина во всех режимах и в 2D/3D', function () {
  ['none', 'host', 'datacenter'].forEach(function (mode) {
    ['2d', '3d'].forEach(function (dim) {
      prepare();
      groupMode = mode;
      press('btn-mode-' + dim, 'click');
      elements['filter-hide-traffic'].checked = true;
      updateGraph(allFiltersState());
      expandAll();               // v4: контейнеры на карте во всех режимах
      window.applySearch('db-d1');

      var links = savedData.links.filter(function (l) {
        return !l.hidden && l.traffic !== null && l.traffic !== undefined;
      });
      var trafficColors = ['#00A62F', '#FF9137', '#E92E4A'];
      expect(mode + '/' + dim + ': ни одного цвета трафика',
        links.every(function (l) { return trafficColors.indexOf(linkColorOf(l)) === -1; }));
      // В плоском режиме ступень у плоских рёбер не пишется - там толщину решает сам фильтр.
      expect(mode + '/' + dim + ': ступень ребра погашена',
        (mode === 'none' || links.every(function (l) { return l.level === 'none'; })));
      expect(mode + '/' + dim + ': все линии 0.8', widthesSame(links, 0.8));
      window.applySearch('');
    });
  });
});

// --- 20. Граф v4: раскрытие и сворачивание по двойному клику -------------------------------

// click(nodeId, times) - «щёлкает» по узлу на карте так, как это делает библиотека: зовёт onNodeClick.
// Один раз - обычный клик, два раза подряд - двойной клик.
function click(nodeId, times) {
  var node = savedData.nodes.filter(function (n) { return n.id === nodeId; })[0];
  if (!node) return false;
  for (var i = 0; i < (times || 1); i++) clickNode(node);
  return true;
}

// settle() - время «прошло»: одиночный клик дожил до конца задержки и открыл инспектор.
// Так делает браузерный таймер; graph.flushClick() - тот же шаг, только сразу.
function settle() { graphInstance.flushClick(); }

function nodeIds() { return snapshot().nodes.map(function (n) { return n.id; }); }
// edgeList(links) - рёбра карты строками «source -> target»: так проверять связи нагляднее.
function edgeList(links) {
  return (links || []).map(function (l) { return idOf(l.source) + ' -> ' + idOf(l.target); });
}
// containersOnMap() - id контейнеров на карте: только узлы вида node, серверы и группы сюда не входят.
function containersOnMap() {
  return snapshot().nodes.filter(function (n) { return n.kind === 'node'; }).map(function (n) { return n.id; });
}

// --- Плоский вид: развёрнут по умолчанию, двойной клик сворачивает и разворачивает ---

check('плоский вид: контейнеры видны сразу', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  expect('на карте 2 сервера и 3 контейнера', nodeIds().length === 5 && containersOnMap().length === 3);
  expect('состояние раскрытия пустое (всё развёрнуто)', graphInstance.expandState().collapsed.length === 0);
});

check('плоский вид: двойной клик сворачивает и разворачивает контейнеры', function () {
  groupMode = 'none';
  updateGraph(sampleState());

  click('server-1', 2);                          // двойной клик - свернуть
  expect('свёрнут: остались web-2-контейнеры server-2 (db-1)',
    containersOnMap().sort().join(',') === 'db-1');
  expect('сервер server-1 на месте', nodeIds().indexOf('server-1') !== -1);

  click('server-1', 2);                          // двойной клик - развернуть снова
  expect('развёрнут обратно: все 3 контейнера', containersOnMap().length === 3);
});

check('плоский вид: сворачивание одного сервера не трогает соседний', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  click('server-1', 2);
  expect('у server-1 контейнеров нет', containersOnMap().sort().join(',') === 'db-1');
  click('server-2', 2);
  expect('у server-2 тоже свернулись - на карте 0 контейнеров', containersOnMap().length === 0);
  click('server-2', 2);
  expect('server-2 развёрнут, server-1 всё ещё свёрнут', containersOnMap().sort().join(',') === 'db-1');
});

// --- Клик против двойного клика ---

check('клик и двойной клик не мешают друг другу', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  elements['inspector'].classList.add('hidden');

  click('server-1', 2);                          // двойной клик
  expect('двойной клик: инспектор не открылся', elements['inspector'].classList.has('hidden') === true);
  expect('двойной клик: сервер свернулся', containersOnMap().sort().join(',') === 'db-1');
  expect('двойной клик: инспектор не ждёт в очереди', graphInstance.pendingClick() === null);

  click('server-2', 1);                          // один клик - ждём задержку
  expect('одинарный клик: инспектор ещё не открыт (ждём 250 мс)',
    elements['inspector'].classList.has('hidden') === true);
  expect('одинарный клик: ничего не свернулось', containersOnMap().sort().join(',') === 'db-1');
  settle();
  expect('одинарный клик: после задержки открылся инспектор',
    elements['inspector'].classList.has('hidden') === false);
  expect('одинарный клик: имя в инспекторе - server-2',
    /server-2/.test(elements['inspector-name'].textContent));
});

check('контейнер двойным кликом не раскрывается', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  var before = nodeIds().length;
  elements['inspector'].classList.add('hidden');
  click('web-1', 2);
  expect('клик по контейнеру: число узлов не изменилось', nodeIds().length === before);
  expect('клик по контейнеру: инспектор тоже не открылся', elements['inspector'].classList.has('hidden') === true);
});

// --- Автообновление: раскрытие должно переживать повторную загрузку ---

check('автообновление: то же раскрытие остаётся, граф не пересобирается', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  click('dc:dc-1', 2);
  expect('ЦОД раскрыт: серверы на карте', nodeIds().indexOf('srv:server-1') !== -1);

  // Пришёл тот же файл - как каждые 10 секунд от data-filters.js.
  updateGraph(sampleState());
  expect('после автообновления раскрытие на месте', nodeIds().indexOf('srv:server-1') !== -1);
  expect('раскрытие помнит ЦОД', graphInstance.expandState().datacenters.join(',') === 'dc-1');
  expect('второй ЦОД по-прежнему свёрнут', nodeIds().indexOf('srv:server-2') === -1);
});

check('автообновление с другим generated_at не сбрасывает раскрытие', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  click('dc:dc-1', 2);

  var next = sampleState();
  next.generated_at = '2026-12-13T21:00:00';         // файл пересобран, узлы те же
  updateGraph(next);
  expect('тот же состав: ЦОД остался раскрыт', nodeIds().indexOf('srv:server-1') !== -1);
});

check('автообновление: исчезнувший сервер забывается', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  click('dc:dc-1', 2);
  click('srv:server-1', 2);                          // раскрыли контейнеры сервера
  expect('контейнеры server-1 на карте', nodeIds().indexOf('web-1') !== -1);

  // Новый файл: server-2 пропал вместе со своим контейнером db-1.
  var next = sampleState();
  next.hosts = next.hosts.filter(function (h) { return h.id !== 'server-2'; });
  next.nodes = next.nodes.filter(function (n) { return n.host_id !== 'server-2'; });
  next.edges = [];
  next.alerts = [];
  updateGraph(next);

  var state = graphInstance.expandState();
  expect('раскрытый server-1 остался', state.hosts.indexOf('server-1') !== -1);
  expect('раскрытие по исчезнувшему server-2 убрано', state.hosts.indexOf('server-2') === -1);
  expect('раскрытие dc-1 на месте', state.datacenters.indexOf('dc-1') !== -1);
  expect('dc-2 из данных не пропал', state.datacenters.indexOf('dc-2') === -1);
});

check('автообновление в плоском виде сохраняет свёрнутые серверы', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  click('server-1', 2);                              // свернули
  expect('свёрнут: остался один контейнер', containersOnMap().sort().join(',') === 'db-1');

  updateGraph(sampleState());                        // автообновление
  expect('свёрнутость пережила обновление', containersOnMap().sort().join(',') === 'db-1');
  expect('новый файл: свёрнутый сервер помнится', graphInstance.expandState().collapsed.join(',') === 'server-1');
});

check('раскрытие не сбрасывается фильтром и сменой режима', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  click('server-1', 2);                              // свернули один сервер
  expect('до фильтра: у server-1 контейнеров нет', containersOnMap().sort().join(',') === 'db-1');

  elements['filter-hide-traffic'].checked = true;    // фильтр пересобирает граф
  press('filter-hide-traffic', 'change');
  expect('после фильтра «Скрыть трафик» свёрнутость сохранилась',
    containersOnMap().sort().join(',') === 'db-1');

  groupMode = 'host';                                // смена группировки пересобирает граф
  press('group-by', 'change');
  groupMode = 'none';
  press('group-by', 'change');
  expect('после смены режима туда-обратно свёрнутость сохранилась',
    containersOnMap().sort().join(',') === 'db-1');

  elements['filter-hide-traffic'].checked = false;
  press('filter-hide-traffic', 'change');
});

check('новый файл: свёрнутость держится за id сервера, пропавшие забываются', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  click('server-1', 2);
  expect('до смены файла: server-1 свёрнут', graphInstance.expandState().collapsed.join(',') === 'server-1');

  // В normal.json тоже есть server-1 - тот же сервер, значит остаётся свёрнутым.
  updateGraph(normalMock());
  expect('тот же id сервера: остался свёрнут (на карте только сервер)', snapshot().nodes.length === 1);
  expect('в свёрнутых по-прежнему только server-1', graphInstance.expandState().collapsed.join(',') === 'server-1');

  // Файл, в котором server-1 исчез: свёрнутость по нему должна уйти.
  var other = normalMock();
  other.hosts = [{ id: 'server-9', datacenter: 'dc-9', status: 'active' }];
  other.nodes = [{ id: 'cache-9', host_id: 'server-9', status: 'active' }];
  other.edges = [];
  updateGraph(other);
  expect('новый сервер развёрнут: сервер и контейнер', snapshot().nodes.length === 2);
  expect('свёрнутость пропавшего server-1 забыта', graphInstance.expandState().collapsed.length === 0);
});

// --- Режимы группировки ---

// «По ЦОДам»: раскрытие ЦОДа не должно гасить трафиковые рёбра, которые на карте уже были.
// Ребро web-1 -> db-1 идёт из dc-1 в dc-2. После раскрытия ЦОДа его конец переезжает с ЦОДа
// на узел сервера (srv:server-1), но само ребро остаётся: раньше фильтр по группам выкидывал
// его до того, как сервер появлялся, и связь пропадала молча.
// Раскрытие задаём флагами ДО загрузки (так же делают кейсы автообновления): в заглушке библиотеки
// двойной клик не доводит управление до rebuild() - заглушка onNodeClick лишь запоминает вызов.
function openDcBeforeLoad(key) { graphInstance.toggleExpand({ kind: 'datacenter', id: 'dc:' + key, group: { key: key } }); }
function openHostBeforeLoad(id) { graphInstance.toggleExpand({ kind: 'hostNode', id: 'srv:' + id, hostId: id }); }

check('по ЦОДам: раскрытие ЦОДа не стирает трафиковые рёбра', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  var before = drawnLinks().length;
  expect('свёрнуто: ребро dc-1 -> dc-2 (1)', before === 1 &&
    edgeList(drawnLinks())[0] === 'dc:dc-1 -> dc:dc-2');

  openDcBeforeLoad('dc-1');                  // у dc-1 появился узел сервера srv:server-1
  updateGraph(sampleState());
  expect('раскрыт ЦОД: ребро не пропало', drawnLinks().length >= before);
  expect('раскрыт ЦОД: ребро идёт от узла сервера srv:server-1 -> dc:dc-2',
    edgeList(drawnLinks()).join(',') === 'srv:server-1 -> dc:dc-2');

  openHostBeforeLoad('server-1');            // у сервера появились контейнеры web-1 и auth-1
  updateGraph(sampleState());
  // Рёбра идут от своего контейнера: web-1 -> dc:dc-2, auth-1 -> dc:dc-2 и связь внутри сервера web-1 -> auth-1
  // (раньше оба внешних ребра висели на первом контейнере, а внутреннее пропадало).
  expect('раскрыт сервер: связи от своих контейнеров web-1 -> dc:dc-2, auth-1 -> dc:dc-2, web-1 -> auth-1',
    edgeList(drawnLinks()).sort().join(',') === 'auth-1 -> dc:dc-2,web-1 -> auth-1,web-1 -> dc:dc-2');
  expect('рёбер после раскрытия не меньше, чем до', drawnLinks().length >= before);
});

check('по ЦОДам: раскрыты оба ЦОДа - связь web-1 -> db-1', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  var before = drawnLinks().length;

  openDcBeforeLoad('dc-1');
  openDcBeforeLoad('dc-2');
  updateGraph(sampleState());
  expect('оба ЦОДа раскрыты: связи кончаются на серверах',
    edgeList(drawnLinks()).join(',') === 'srv:server-1 -> srv:server-2');

  openHostBeforeLoad('server-1');
  openHostBeforeLoad('server-2');
  updateGraph(sampleState());
  // Все контейнеры нарисованы: каждое ребро идёт от своего контейнера, связи между серверами внутри ЦОДа
  // не пропадают (web-1 -> auth-1), а трафик на одной паре не теряется (6, 4 и 2 МБ).
  expect('все узлы раскрыты: связи web-1 -> db-1, auth-1 -> db-1, web-1 -> auth-1',
    edgeList(drawnLinks()).sort().join(',') === 'auth-1 -> db-1,web-1 -> auth-1,web-1 -> db-1');
  expect('трафик на связи web-1 -> db-1 - 6 МБ (своё ребро, а не сумма)',
    drawnLinks().filter(function (l) { return idOf(l.source) === 'web-1' && idOf(l.target) === 'db-1'; })[0].traffic === 6000000);
  expect('рёбер после раскрытия не меньше, чем до', drawnLinks().length >= before);
});

// Каждое ребро карты должно кончаться существующим узлом, а не id, которого на карте нет.
check('по ЦОДам: концы рёбер - узлы карты', function () {
  groupMode = 'datacenter';
  openDcBeforeLoad('dc-1');
  openHostBeforeLoad('server-1');
  updateGraph(sampleState());
  var ids = nodeIds();
  var ends = edgeList(drawnLinks());
  expect('все концы рёбер есть среди узлов карты',
    ends.length > 0 && ends.every(function (e) {
      var pair = e.split(' -> ');
      return ids.indexOf(pair[0]) !== -1 && ids.indexOf(pair[1]) !== -1;
    }));
});

// В «По хостам» раскрытая группа показывает связи своих контейнеров (как в «По ЦОДам»),
// а в плоском виде рёбра при сворачивании сервера уходят вместе с его контейнерами.
check('по хостам и плоский вид: рёбра при раскрытии', function () {
  groupMode = 'host';
  updateGraph(sampleState());
  expect('по хостам: свёрнуто - одна связь между группами host:server-1 -> host:server-2',
    edgeList(drawnLinks()).sort().join(',') === 'host:server-1 -> host:server-2');
  click('host:server-1', 2);
  // Раскрыт сервер-1: web-1 -> host:server-2 (6 МБ) и auth-1 -> host:server-2 (4 МБ), плюс web-1 -> auth-1 (2 МБ).
  expect('по хостам: после раскрытия группы связи от её контейнеров',
    edgeList(drawnLinks()).sort().join(',') ===
      'auth-1 -> host:server-2,web-1 -> auth-1,web-1 -> host:server-2');
  expect('по хостам: трафик на связи с server-2 - 6 МБ (не сумма всех рёбер)',
    drawnLinks().filter(function (l) { return idOf(l.target) === 'host:server-2' && idOf(l.source) === 'web-1'; })[0].traffic === 6000000);

  groupMode = 'none';
  updateGraph(sampleState());
  var flatLinks = edgeList(drawnLinks()).sort();
  click('server-1', 2);
  expect('плоский вид: после сворачивания сервера связи внутри него ушли',
    edgeList(drawnLinks()).sort().join(',') !== flatLinks.join(','));
  // Контейнеры свёрнутого сервера на карте не рисуются, и рёбра к ним тоже не рисуем.
  expect('плоский вид: связей web-1 и auth-1 нет, у db-1 вторая связь на склейку не считается',
    drawnLinks().every(function (e) { return e.indexOf('web-1') === -1 && e.indexOf('auth-1') === -1; }));
});

check('по хостам: двойной клик по группе раскрывает контейнеры, группа остаётся якорем', function () {
  groupMode = 'host';
  updateGraph(sampleState());
  expect('до раскрытия: 2 группы', snapshot().nodes.length === 2);

  click('host:server-1', 2);
  var ids = nodeIds();
  expect('после раскрытия: якорь host:server-1 на карте', ids.indexOf('host:server-1') !== -1);
  expect('после раскрытия: контейнеры web-1 и auth-1 рядом',
    ids.indexOf('web-1') !== -1 && ids.indexOf('auth-1') !== -1);
  expect('после раскрытия: контейнеры держатся за якорь скрытой связью',
    savedData.links.some(function (l) { return l.hidden && idOf(l.source) === 'host:server-1' && idOf(l.target) === 'web-1'; }));

  click('host:server-1', 2);
  expect('свёрнуто обратно: снова 2 группы', snapshot().nodes.length === 2);
});

// Конец ребра, привязанный к самому серверу, по КОНТРАКТУ не встречается (source/target - id узлов),
// но карта не должна на нём ломаться: в «По хостам» такое ребро уходит на группу-якорь сервера.
check('по хостам: ребро с концом-сервером не роняет карту и идёт к группе сервера', function () {
  var state = sampleState();
  state.edges.push({ source: 'server-1', target: 'db-1', traffic: 3000000 });
  groupMode = 'host';
  updateGraph(state);
  click('host:server-1', 2);   // раскрываем группу сервера-1

  var hostEdges = drawnLinks().filter(function (l) { return l.traffic === 3000000; });
  expect('ребро с концом-сервером нарисовано одно', hostEdges.length === 1);
  expect('начало ребра - группа host:server-1 (якорь), а не случайный контейнер',
    idOf(hostEdges[0].source) === 'host:server-1');
});

check('по ЦОДам: ЦОД -> серверы -> контейнеры, и обратно', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  expect('до раскрытия: 2 точки ЦОДов', snapshot().nodes.length === 2);

  click('dc:dc-1', 2);
  var ids = nodeIds();
  expect('ЦОД dc:dc-1 остался на карте якорем', ids.indexOf('dc:dc-1') !== -1);
  expect('под ЦОДом появился сервер server-1', ids.indexOf('srv:server-1') !== -1);
  expect('второй ЦОД не раскрылся', ids.indexOf('srv:server-2') === -1);
  expect('контейнеры пока не видны', ids.indexOf('web-1') === -1);
  expect('у ЦОДа в подписи «раскрыт»',
    snapshot().nodes.filter(function (n) { return n.id === 'dc:dc-1'; })[0].label.indexOf('раскрыт') !== -1);

  click('srv:server-1', 2);
  ids = nodeIds();
  expect('сервер раскрыт: контейнеры web-1 и auth-1',
    ids.indexOf('web-1') !== -1 && ids.indexOf('auth-1') !== -1);
  expect('узел сервера остался якорем', ids.indexOf('srv:server-1') !== -1);

  click('srv:server-1', 2);
  expect('контейнеры свернулись, сервер на месте',
    nodeIds().indexOf('web-1') === -1 && nodeIds().indexOf('srv:server-1') !== -1);

  click('dc:dc-1', 2);
  expect('ЦОД свёрнут: снова 2 точки', snapshot().nodes.length === 2);
});

check('по ЦОДам: сворачивание ЦОДа убирает и раскрытые серверы внутри', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  click('dc:dc-1', 2);
  click('srv:server-1', 2);
  expect('контейнеры видны', nodeIds().indexOf('web-1') !== -1);
  click('dc:dc-1', 2);
  click('dc:dc-1', 2);
  var ids = nodeIds();
  expect('ЦОД раскрыт снова, сервер снова раскрыт (флаг сервера не потерян)',
    ids.indexOf('srv:server-1') !== -1 && ids.indexOf('web-1') !== -1);
});

check('инспектор раскрытого сервера внутри ЦОДа', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  click('dc:dc-1', 2);
  window.openInspectorById('srv:server-1');
  expect('в инспекторе - сервер, а не группа',
    elements['param-type'].textContent === 'Сервер');
  expect('CPU сервера 40%', elements['inspector-cpu'].textContent === '40%');
  expect('блок параметров сервера виден', elements['params-host'].classList.has('hidden') === false);
});

check('поиск ищет только нарисованное: свёрнутое не подсвечивается', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  window.applySearch('');
  expect('развёрнуто: поиск по web-1 его находит', window.findHits('web-1').indexOf('web-1') !== -1);
  click('server-1', 2);                    // свернули
  expect('свернули: поиск по web-1 ничего не находит', window.findHits('web-1').indexOf('web-1') === -1);
  click('server-1', 2);                    // развернули
  expect('развернули: поиск снова находит', window.findHits('web-1').indexOf('web-1') !== -1);
  window.applySearch('');
});

// --- Автообновление не закрывает инспектор (сценарий предзащиты) ---------------------------
// data-filters.js перечитывает state.json каждые 10 секунд. Панель открыта на узле web-1,
// в файле поменялся только cpu - панель должна остаться и показать новое число.

// nextFile(cpu) - тот же sampleState(), пересобранный «на стенде»: новый generated_at и новый cpu у web-1.
function nextFile(cpu) {
  var next = sampleState();
  next.generated_at = '2026-12-13T21:00:00';
  next.nodes[0].cpu = cpu;
  return next;
}

check('автообновление: инспектор остаётся и показывает новый cpu', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  click('web-1', 1);
  settle();                                        // одиночный клик дошёл до инспектора
  expect('до обновления панель открыта', elements['inspector'].classList.has('hidden') === false);
  expect('до обновления cpu 30%', elements['inspector-cpu'].textContent === '30%');

  updateGraph(nextFile(42));                       // «стенд» переписал файл: поменялся только cpu
  expect('после обновления панель не скрыта', elements['inspector'].classList.has('hidden') === false);
  expect('после обновления имя то же (web-1)', /web-1/.test(elements['inspector-name'].textContent));
  expect('после обновления cpu новый 42%', elements['inspector-cpu'].textContent === '42%');
});

check('автообновление: узел исчез - панель скрыта', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  window.openInspectorById('db-1');
  expect('до обновления панель открыта', elements['inspector'].classList.has('hidden') === false);

  // Новый файл без server-2: db-1 пропал вместе со своим сервером.
  var next = sampleState();
  next.hosts = next.hosts.filter(function (h) { return h.id !== 'server-2'; });
  next.nodes = next.nodes.filter(function (n) { return n.id !== 'db-1'; });
  next.edges = next.edges.filter(function (e) { return e.source !== 'db-1' && e.target !== 'db-1'; });
  updateGraph(next);
  expect('узла нет - панель скрыта', elements['inspector'].classList.has('hidden') === true);

  // Узел в файле остался, но свёрнут вместе с сервером: на карте его нет - панель тоже не открываем.
  updateGraph(sampleState());
  window.openInspectorById('db-1');
  click('server-2', 2);                            // двойной клик по серверу - контейнеры спрятаны
  expect('свёрнутый узел - панель скрыта', elements['inspector'].classList.has('hidden') === true);
});

check('автообновление: закрытую вручную панель не открывает', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  window.openInspectorById('web-1');
  press('btn-close-inspector', 'click');           // человек закрыл панель крестиком
  expect('после закрытия панель скрыта', elements['inspector'].classList.has('hidden') === true);

  updateGraph(nextFile(42));
  expect('новый файл не открыл панель снова', elements['inspector'].classList.has('hidden') === true);
});

// --- Граф v4: замечания по ревью (цвет раскрытого ЦОДа, связи, поиск, инспектор, тема) ------

// В «По ЦОДам» у группы нет отдельного «цвета ЦОДа»: status = active/dead/unknown, и точный цвет
// живого ЦОДа задаётся не им. Поэтому здесь проверяем ровно то, что просил ревью:
// 1) раскрытый ЦОД (node.open === true) - всегда фиолетовый, даже с мёртвым узлом внутри;
// 2) свёрнутый ЦОД красится по статусу: dc-2 (dead внутри) - красный; dc-1 (active внутри) - НЕ серый/не красный.
check('по ЦОДам: раскрытый ЦОД всегда фиолетовый, свёрнутый - по статусу', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  var dc1 = function () { return savedData.nodes.filter(function (n) { return n.id === 'dc:dc-1'; })[0]; };
  var dc2 = function () { return savedData.nodes.filter(function (n) { return n.id === 'dc:dc-2'; })[0]; };
  expect('свёрнутый dc-2 (внутри dead) - красный', nodeColorOf(dc2()) === '#E92E4A');
  // Цвет dc-1 в «По ЦОДам» не закрепляем (статус группы active: не красный и не серый) - в ревью он не менялся.
  expect('свёрнутый dc-1 (внутри active) - не красный и не серый',
    nodeColorOf(dc1()) !== '#E92E4A' && nodeColorOf(dc1()) !== '#8A8C98');

  click('dc:dc-1', 2);
  syncColors();
  expect('раскрытый dc-1 - фиолетовый #A855F7', nodeColorOf(dc1()) === '#A855F7');
  expect('у раскрытого dc:dc-1 node.open истинный', dc1().open === true);

  click('dc:dc-1', 2);
  syncColors();
  expect('dc-1 свернули - node.open снова ложный', dc1().open === false);

  click('dc:dc-2', 2);
  syncColors();
  expect('раскрытый dc-2 (внутри dead) - всё равно фиолетовый #A855F7', nodeColorOf(dc2()) === '#A855F7');

  click('dc:dc-2', 2);
  syncColors();
  expect('dc-2 свернули - снова красный', nodeColorOf(dc2()) === '#E92E4A');
});

check('по ЦОДам: связи между серверами внутри раскрытого ЦОДа не пропадают', function () {
  var file = {
    thresholds: { traffic_warn: 10000000, traffic_crit: 50000000 },
    hosts: [
      { id: 's1', datacenter: 'dc-1', status: 'active' },
      { id: 's2', datacenter: 'dc-1', status: 'active' }
    ],
    nodes: [
      { id: 'a1', host_id: 's1', status: 'active' },
      { id: 'b1', host_id: 's2', status: 'active' }
    ],
    edges: [{ source: 'a1', target: 'b1', traffic: 3000000 }]
  };
  groupMode = 'datacenter';
  updateGraph(file);
  expect('свёрнут ЦОД: связь внутри группы не рисуем', drawnLinks().length === 0);

  openDcBeforeLoad('dc-1');
  updateGraph(file);
  expect('ЦОД раскрыт: связь srv:s1 -> srv:s2 (каждый конец на своём сервере)',
    edgeList(drawnLinks()).join(',') === 'srv:s1 -> srv:s2');

  openHostBeforeLoad('s1');
  openHostBeforeLoad('s2');
  updateGraph(file);
  expect('серверы раскрыты: связь a1 -> b1', edgeList(drawnLinks()).join(',') === 'a1 -> b1');
});

check('по хостам: у раскрытого контейнера связи со своими серверами', function () {
  groupMode = 'host';
  updateGraph(sampleState());
  expect('свёрнуто: одна связь между группами', drawnLinks().length === 1 &&
    edgeList(drawnLinks()).join(',') === 'host:server-1 -> host:server-2');
  click('host:server-1', 2);
  expect('раскрыт host:server-1: связи идут от его контейнеров (web-1 и auth-1 -> host:server-2)',
    drawnLinks().filter(function (l) { return idOf(l.target) === 'host:server-2'; })
      .map(function (l) { return idOf(l.source); }).sort().join(',') === 'auth-1,web-1');
});

check('поиск: узел srv:server-1 находится по id сервера', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  click('dc:dc-1', 2);
  var hits = window.findHits('server-1');
  expect('найдены и ЦОД, и узел сервера', hits.indexOf('dc:dc-1') !== -1 && hits.indexOf('srv:server-1') !== -1);
  expect('найдено ровно 2: dc:dc-1 и srv:server-1', hits.length === 2);

  // Поиск находит и ЦОД, и узел сервера; камера наводится на конкретный узел !n.group, а не на группу.
  window.openInspectorById('srv:server-1');        // ставим selectedNodeId - applySearch его переоткроет
  window.applySearch('server-1');
  expect('в инспекторе остался конкретный узел srv:server-1 (камера - на него, а не на группу)',
    /server-1/.test(elements['inspector-name'].textContent) && elements['param-type'].textContent === 'Сервер');
  window.applySearch('');

  expect('свёрнутый dc-2: поиск по server-2 находит группу dc:dc-2', window.findHits('server-2').join(',') === 'dc:dc-2');
});

check('поиск: srv:… в ЦОДе с несколькими серверами ищется по своему серверу', function () {
  var file = sampleState();
  file.hosts.push({ id: 'server-10', datacenter: 'dc-1', status: 'active' });
  file.nodes.push({ id: 'api-1', host_id: 'server-10', status: 'active' });
  groupMode = 'datacenter';
  openDcBeforeLoad('dc-1');
  updateGraph(file);
  // Запрос «server-1» содержит и id server-10, поэтому srv:server-10 находится;
  // важно, что каждый узел ищется по своему hostId (раньше srv:… не находились вовсе).
  expect('server-10: найден узел своего сервера srv:server-10',
    window.findHits('server-10').indexOf('srv:server-10') !== -1);
  expect('server-1: найдены оба узла серверов, чьё имя содержит server-1',
    window.findHits('server-1').indexOf('srv:server-1') !== -1 &&
    window.findHits('server-1').indexOf('srv:server-10') !== -1);
});

check('инспектор: узел srv:… показывает тревоги сервера и связи без служебных пружин', function () {
  var file = sampleState();
  file.alerts.push({ target_type: 'host', target_id: 'server-2', type: 'host_down', message: 'сервер не отвечает' });
  file.edges.push({ source: 'db-1', target: 'server-1', traffic: 8000000 });   // ребро на сервер, не на контейнер
  groupMode = 'datacenter';
  updateGraph(file);
  click('dc:dc-1', 2);
  window.openInspectorById('srv:server-1');
  var rows = elements['inspector-edges'].children.map(function (li) { return li.textContent; });
  // Скрытая пружина «dc:dc-1 - srv:server-1» в инспектор не попадает: иначе была бы строка dc:dc-1 — 0.00 МБ/с.
  expect('нет строки-пружины к dc:dc-1', rows.every(function (t) { return t.indexOf('dc:dc-1') === -1; }));
  expect('есть настоящие связи (dc:dc-2)', rows.some(function (t) { return t.indexOf('dc:dc-2') !== -1; }));
  // Связи сервера server-1: web-1 -> dc:dc-2 (6 МБ), auth-1 -> dc:dc-2 (4 МБ) и два ребра на server-1
  // из db-1 (8 МБ) - все четыре идут на одну пару srv:server-1 <-> dc:dc-2 и суммируются в 18 МБ.
  expect('связь srv:server-1 -> dc:dc-2 с суммой 18.00 МБ/с', rows.some(function (t) {
    return t.indexOf('dc:dc-2') !== -1 && t.indexOf('18.00 МБ/с') !== -1;
  }));
  expect('тревог сервера server-1 нет - плашка скрыта', elements['inspector-alert'].classList.has('hidden') === true);

  // srv:server-2 в этом файле не раскрыт (dc-2 свёрнут): открыть его нельзя - плашка на srv:server-1 остаётся скрытой.
  expect('srv:server-2 нет на карте, пока dc-2 свёрнут', window.openInspectorById('srv:server-2') === false);

  // Тревога сетевого сервера server-1 видна у его узла srv:server-1 (node.hostId), а не только у контейнеров.
  file.alerts.push({ target_type: 'host', target_id: 'server-1', type: 'host_down', message: 'сервер 1 не отвечает' });
  updateGraph(file);
  window.openInspectorById('srv:server-1');
  expect('у srv:server-1 плашка показана (тревога его сервера)', elements['inspector-alert'].classList.has('hidden') === false);
  expect('в тексте тревоги - сообщение сервера server-1', /сервер 1 не отвечает/.test(elements['inspector-alert-text'].textContent));
});

check('инспектор: связь, кончающаяся на сервере (server-1), суммируется у srv:server-1', function () {
  var file = sampleState();
  file.edges.push({ source: 'db-1', target: 'server-1', traffic: 8000000 });
  groupMode = 'datacenter';
  openDcBeforeLoad('dc-1');
  openDcBeforeLoad('dc-2');
  updateGraph(file);
  window.openInspectorById('srv:server-1');
  var rows = elements['inspector-edges'].children.map(function (li) { return li.textContent; });
  // Ребро db-1 -> server-1 (8 МБ) кончается на сервере: его конец - srv:server-1. Вместе с ребром web-1 -> db-1
  // (6 МБ) и auth-1 -> db-1 (4 МБ) это сумма 18 МБ на паре srv:server-1 <-> srv:server-2.
  expect('на карте два ребра к srv:server-2: 10 МБ и 8 МБ', edgeList(drawnLinks()).sort().join(',') ===
    'srv:server-1 -> srv:server-2,srv:server-2 -> srv:server-1' &&
    drawnLinks().filter(function (l) { return idOf(l.target) === 'srv:server-2'; })[0].traffic === 10000000 &&
    drawnLinks().filter(function (l) { return idOf(l.source) === 'srv:server-2'; })[0].traffic === 8000000);
  expect('в списке связей есть строка с srv:server-2', rows.some(function (t) { return t.indexOf('srv:server-2') !== -1; }));
  expect('в списке есть строка → srv:server-2 и нет пружины к dc:dc-1', rows[rows.length - 1].indexOf('→ srv:server-2') === 0 &&
    rows.every(function (t) { return t.indexOf('dc:dc-1') === -1; }));
});

check('фильтр «Серверы» снят + ЦОД раскрыт: серверы не рисуются, контейнеры на месте', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  click('dc:dc-1', 2);
  expect('серверы видны при включённой галочке', nodeIds().indexOf('srv:server-1') !== -1);

  elements['filter-show-hosts'].checked = false;
  press('filter-show-hosts', 'change');
  var g = snapshot();
  expect('серверы srv:… не нарисованы', g.nodes.every(function (n) { return n.kind !== 'hostNode'; }));
  expect('контейнеры раскрытого ЦОДа нарисованы (web-1, auth-1)', containersOnMap().sort().join(',') === 'auth-1,web-1');
  expect('DC-якорь на месте', nodeIds().indexOf('dc:dc-1') !== -1);
  expect('связей-пружин к невидимым серверам нет', savedData.links.every(function (l) {
    return idOf(l.source).indexOf('srv:') === -1 && idOf(l.target).indexOf('srv:') === -1;
  }));
  expect('концы всех рёбер есть на карте', edgeList(drawnLinks()).every(function (e) {
    var p = e.split(' -> '); return nodeIds().indexOf(p[0]) !== -1 && nodeIds().indexOf(p[1]) !== -1;
  }));

  elements['filter-show-hosts'].checked = true;
  press('filter-show-hosts', 'change');
  expect('галочку вернули - сервер снова на карте', nodeIds().indexOf('srv:server-1') !== -1);
});

check('по ЦОДам: группы без контейнеров; пустых в данных графа нет', function () {
  groupMode = 'datacenter';
  var file = sampleState();
  file.hosts.push({ id: 'server-3', datacenter: 'dc-3', status: 'active' });
  openDcBeforeLoad('dc-3');
  updateGraph(file);
  // ЦОД из одних серверов не выкинут: иначе его srv:… не открыть. Сервер без контейнеров - на карте.
  expect('dc-3 с сервером без контейнеров на карте, рядом srv:server-3 (после раскрытия)',
    nodeIds().indexOf('dc:dc-3') !== -1 && nodeIds().indexOf('srv:server-3') !== -1);

  groupMode = 'host';
  updateGraph(file);
  // В «По хостам» сервер без контейнеров ничего не раскрывает, но v3 рисовал группу сервера (метрики сервера).
  expect('по хостам группа host:server-3 есть (как в v3), раскрывать в ней нечего', nodeIds().indexOf('host:server-3') !== -1);

  // Пустой группы с itemsCount 0 не осталось в данных: у всех групп на карте есть узлы.
  expect('в данных только группы с узлами', snapshot().nodes.every(function (n) {
    return !n.group || n.group.itemsCount > 0 || n.kind === 'datacenter';
  }));
});

check('тревоги скрытого сервера не возвращаются в карточку группы', function () {
  var file = sampleState();
  file.alerts.push({ target_type: 'host', target_id: 'server-1', type: 'host_down', message: 'сервер не отвечает' });
  groupMode = 'host';
  elements['filter-show-hosts'].checked = false;
  updateGraph(file);
  window.openInspectorById('host:server-1');
  expect('группа server-1: тревоги host_down скрытого сервера в плашке нет',
    elements['inspector-alert'].classList.has('hidden') === true);
  elements['filter-show-hosts'].checked = true;
  updateGraph(file);
  window.openInspectorById('host:server-1');
  expect('галочка включена - тревога сервера видна', elements['inspector-alert'].classList.has('hidden') === false);
});

check('тема: старые серые линии перекрашиваются при смене темы', function () {
  groupMode = 'none';
  updateGraph({ hosts: [{ id: 'h1', status: 'active' }],
    nodes: [{ id: 'n1', host_id: 'h1', status: 'active' }],
    edges: [{ source: 'n1', target: 'h1', traffic: null }, { source: 'n1', target: 'h1', traffic: 1000 }] });
  var grey = drawnLinks()[0], green = drawnLinks()[1];
  expect('светлая: «нет трафика» #A5A7B0, норма #00A62F',
    linkColorOf(grey) === '#A5A7B0' && linkColorOf(green) === '#00A62F');

  graphInstance.setTheme('dark');
  expect('тёмная (link из прошлой сборки): «нет трафика» #2C2D33', linkColorOf(grey) === '#2C2D33');
  expect('тёмная: норма остаётся зелёной', linkColorOf(green) === '#00A62F');

  graphInstance.setTheme('light');
  expect('обратно светлая: снова #A5A7B0', linkColorOf(grey) === '#A5A7B0');
});

// --- 23. Граф v5: плоский 2D, автообновление без пересборки, свежие метрики ---------------

check('v5 2D: вид сверху по Z, вращение выключено, левая кнопка тащит плоскость', function () {
  groupMode = 'host';
  updateGraph(sampleState());
  press('btn-mode-2d', 'click');
  expect('2D: вращение выключено', stubControls.enableRotate === false);
  expect('2D: pan включён, плоскость экрана',
    stubControls.enablePan === true && stubControls.screenSpacePanning === true);
  expect('2D: левая кнопка - pan (2), правая - rotate (0)',
    stubControls.mouseButtons.LEFT === 2 && stubControls.mouseButtons.RIGHT === 0);
  expect('2D: узлы легли в плоскость z = 0',
    savedData.nodes.length > 0 && savedData.nodes.every(function (n) { return n.z === 0; }));
  expect('2D: камера строго сверху (x = 0, y = 0, z > 0)',
    !!lastCameraCall && lastCameraCall.x === 0 && lastCameraCall.y === 0 && lastCameraCall.z > 0);

  press('btn-mode-3d', 'click');
  expect('3D: вращение вернулось', stubControls.enableRotate === true);
  expect('3D: кнопки мыши исходные (LEFT 0, RIGHT 2)',
    stubControls.mouseButtons.LEFT === 0 && stubControls.mouseButtons.RIGHT === 2);
  expect('3D: камера снова наклонная (x > 0, y > 0, z > 0)',
    !!lastCameraCall && lastCameraCall.x > 0 && lastCameraCall.y > 0 && lastCameraCall.z > 0);
  expect('3D: глубина вернулась (z снова разные, не плоскость)',
    savedData.nodes.some(function (n) { return Math.abs(n.z) > 1; }));
});

check('v5 автообновление: смена статуса при том же составе перекрашивает узлы', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  var hostNode = savedData.nodes.filter(function (n) { return n.id === 'server-1'; })[0];
  var web = savedData.nodes.filter(function (n) { return n.id === 'web-1'; })[0];
  expect('до обновления: server-1 активен, синий', nodeColorOf(hostNode) === '#417DF7');
  expect('до обновления: web-1 активен, зелёный', nodeColorOf(web) === '#00A62F');

  // Тот же состав, но сервер и контейнер упали (новый state.json от генератора или стенда).
  var next = sampleState();
  next.hosts[0].status = 'dead';
  next.hosts[0].cpu = null;
  next.nodes[0].status = 'dead';
  next.nodes[0].cpu = 95;
  updateGraph(next);

  expect('граф не пересобран: тот же объект узла сервера',
    savedData.nodes.filter(function (n) { return n.id === 'server-1'; })[0] === hostNode);
  expect('у нарисованного server-1 статус dead', hostNode.status === 'dead');
  expect('server-1 перекрашен в красный #E92E4A', nodeColorOf(hostNode) === '#E92E4A');
  expect('у нарисованного web-1 статус dead', web.status === 'dead');
  expect('web-1 перекрашен в красный #E92E4A', nodeColorOf(web) === '#E92E4A');
  expect('свежий cpu попал в raw узла', !!web.raw && web.raw.cpu === 95);
});

check('v5 автообновление: трафик ребра при том же составе обновляется', function () {
  groupMode = 'none';
  updateGraph(trafficState());
  var link = savedData.links.filter(function (l) {
    return idOf(l.source) === 'web-1' && idOf(l.target) === 'db-1';
  })[0];
  expect('ребро web-1 → db-1 есть', !!link);
  expect('было: норма, зелёное #00A62F', linkColorOf(link) === '#00A62F');

  var next = trafficState();
  next.edges[0].traffic = 90000000;   // стало выше traffic_crit
  updateGraph(next);
  expect('трафик на том же ребре обновлён', link.traffic === 90000000);
  expect('ребро перекрашено в красный #E92E4A', linkColorOf(link) === '#E92E4A');
});

check('v5 «По хостам»: раскрытая группа красится по статусу сервера, а не контейнеров', function () {
  groupMode = 'host';
  var data = sampleState();
  data.nodes.push({ id: 'dead-1', name: 'dead-1', host_id: 'server-1', service_group: 'legacy',
    cpu: null, ram: null, status: 'dead' });
  data.alerts = data.alerts.concat([
    { target_type: 'node', target_id: 'dead-1', type: 'node_dead', message: 'молчит' }
  ]);
  updateGraph(data);
  var grp = savedData.nodes.filter(function (n) {
    return n.kind === 'group' && n.group.key === 'server-1';
  })[0];
  expect('свёрнутая группа server-1 красная (внутри dead-1)', nodeColorOf(grp) === '#E92E4A');

  graphInstance.toggleExpand(grp);
  grp = savedData.nodes.filter(function (n) {
    return n.kind === 'group' && n.group.key === 'server-1';
  })[0];
  expect('группа раскрыта', grp.open === true);
  expect('раскрытая группа — по активному серверу, синяя #417DF7', nodeColorOf(grp) === '#417DF7');

  // Тот же состав, но упал сам сервер: раскрытая группа в «По хостам» краснеет.
  var next = sampleState();
  next.nodes.push({ id: 'dead-1', name: 'dead-1', host_id: 'server-1', service_group: 'legacy',
    cpu: null, ram: null, status: 'dead' });
  next.alerts = data.alerts;
  next.hosts[0].status = 'dead';
  updateGraph(next);
  expect('сервер упал — раскрытая группа стала красной', nodeColorOf(grp) === '#E92E4A');
});

check('v5: смена #group-by закрывает открытую карточку', function () {
  groupMode = 'host';
  updateGraph(sampleState());
  var grp = savedData.nodes.filter(function (n) {
    return n.kind === 'group' && n.group.key === 'server-1';
  })[0];
  openInspectorById(grp.id);
  expect('карточка открыта', !elements['inspector'].classList.contains('hidden'));
  groupMode = 'none';
  press('group-by', 'change');
  expect('смена группировки закрыла карточку', elements['inspector'].classList.contains('hidden'));
});

check('при открытии карты выбран режим «Без группировки»', function () {
  expect('graph.js при загрузке сам поставил список в none', groupModeAfterLoad === 'none');
  groupMode = '';                  // пустое значение списка - как в старой сборке без выбранного пункта
  updateGraph(sampleState());
  var g = snapshot();
  expect('пустое значение #group-by: граф собран без группировки (видны контейнеры)',
    g.nodes.filter(function (n) { return n.kind === 'node'; }).length === 3);
  prepare();
});

// --- 24. Панель управления камерой (+, −, по центру, свернуть всё) --------------------------

// prepare() не сбрасывает размерность: кейс сам возвращает 3D, иначе 2D-флажок утечёт в следующий.
check('камера: «+» приближает, «−» отдаляет, обе не двигают цель', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  press('btn-mode-3d', 'click');

  // Ставим камеру и цель как у настоящего графа: цель не в начале координат.
  stubCamera.position = { x: 100, y: 0, z: 400 };
  stubControls.target = { x: 0, y: 0, z: 0 };
  lastCameraCall = null;
  press('btn-zoom-in', 'click');

  expect('«+» вызвал cameraPosition', lastCameraCall !== null);
  expect('«+» приблизил: расстояние меньше 400 (стало 300)', lastCameraCall !== null &&
    Math.abs(lastCameraCall.x - 75) < 0.001 && Math.abs(lastCameraCall.z - 300) < 0.001);
  expect('«+» смотрит в ту же цель', !!lastCameraLookAt &&
    lastCameraLookAt.x === 0 && lastCameraLookAt.y === 0 && lastCameraLookAt.z === 0);

  // «−» от самой текущей позиции (а не от замороженной в prepare): приблизили - отдаляем.
  stubCamera.position = { x: lastCameraCall.x, y: lastCameraCall.y, z: lastCameraCall.z };
  lastCameraCall = null;
  press('btn-zoom-out', 'click');
  expect('«−» отдалил: расстояние выросло', lastCameraCall !== null &&
    Math.abs(lastCameraCall.x - 101.25) < 0.001 && Math.abs(lastCameraCall.z - 405) < 0.001);

  press('btn-mode-3d', 'click');   // возвращаем 3D для следующего кейса
});

check('камера: ближе 30 «+» не приближает в пустоту (защита от перелёта)', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  press('btn-mode-3d', 'click');

  stubCamera.position = { x: 0, y: 0, z: 10 };   // ближе порога 30
  stubControls.target = { x: 0, y: 0, z: 0 };
  lastCameraCall = null;
  press('btn-zoom-in', 'click');
  expect('ближе 30: «+» камеру не двигает', lastCameraCall === null);

  stubCamera.position = { x: 0, y: 0, z: 40 };   // чуть дальше порога - приближать можно
  press('btn-zoom-in', 'click');
  expect('дальше 30: «+» снова двигает', lastCameraCall !== null &&
    Math.abs(lastCameraCall.z - 30) < 0.001);
});

check('камера: «по центру» в 3D зовёт zoomToFit, в 2D ставит камеру по узлам', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  press('btn-mode-3d', 'click');
  lastZoomToFit = null;
  lastCameraCall = null;
  press('btn-center', 'click');
  expect('3D: «по центру» - zoomToFit', lastZoomToFit !== null);
  expect('3D: zoomToFit(500, 40)', !!lastZoomToFit &&
    lastZoomToFit.ms === 500 && lastZoomToFit.padding === 40);
  expect('3D: cameraPosition не трогали', lastCameraCall === null);

  press('btn-mode-2d', 'click');
  lastCameraCall = null;
  lastZoomToFit = null;
  press('btn-center', 'click');
  // В 2D заглушка раскладывает узлы: x = i*10, y = i*5 (5 узлов: 0..40 и 0..20).
  // Центр bbox = (20, 10); z считается по fov 50 и aspect 1.5, только что > 0.
  expect('2D: «по центру» - cameraPosition на центр облака', lastCameraCall !== null &&
    Math.abs(lastCameraCall.x - 20) < 0.001 && Math.abs(lastCameraCall.y - 10) < 0.001 &&
    lastCameraCall.z > 0);
  expect('2D: камера смотрит в центр облака (z = 0)',
    !!lastCameraLookAt && lastCameraLookAt.x === 20 && lastCameraLookAt.y === 10 && lastCameraLookAt.z === 0);
  expect('2D: zoomToFit не звали', lastZoomToFit === null);

  press('btn-mode-3d', 'click');
});

check('камера: «свернуть всё» в плоском виде сворачивает и разворачивает серверы', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  expect('до «свернуть всё»: видны контейнеры (web-1)', nodeIds().indexOf('web-1') !== -1);

  press('btn-collapse-all', 'click');
  expect('свернули: только серверы, контейнеров нет', nodeIds().sort().join(',') === 'server-1,server-2');
  expect('свернутость запомнена по серверам', graphInstance.expandState().collapsed.sort().join(',') === 'server-1,server-2');
  expect('инспектор закрыт', elements['inspector'].classList.contains('hidden') === true);

  press('btn-collapse-all', 'click');
  expect('нажали ещё раз: контейнеры вернулись', nodeIds().indexOf('web-1') !== -1);
  expect('свернутость сброшена', graphInstance.expandState().collapsed.length === 0);
});

check('камера: «свернуть всё» в «По ЦОДам» сворачивает раскрытые ЦОДы', function () {
  groupMode = 'datacenter';
  openDcBeforeLoad('dc-1');
  updateGraph(sampleState());
  expect('до: ЦОД раскрыт (srv:server-1 на карте)', nodeIds().indexOf('srv:server-1') !== -1);

  press('btn-collapse-all', 'click');
  expect('после: srv:server-1 ушёл', nodeIds().indexOf('srv:server-1') === -1);
  expect('после: состояния раскрытия пусты',
    graphInstance.expandState().datacenters.length === 0 && graphInstance.expandState().hosts.length === 0);
});

// --- Итог ----------------------------------------------------------------------------------

if (failed === 0) {
  console.log('все тесты пройдены (' + passed + ' проверок)');
  process.exit(0);
}
console.error('провалено проверок: ' + failed + ', пройдено: ' + passed);
process.exit(1);
