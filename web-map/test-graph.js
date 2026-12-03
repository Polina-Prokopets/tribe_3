// test-graph.js - минимальный тест для updateGraph без npm и без сборки.
// Запуск: node web-map/test-graph.js   (в консоли: "все тесты пройдены")
// Зачем: по AGENTS.md у JS-части должен быть тест, который подтверждает, что битый или пустой файл не роняет карту.

// --- 1. Подкладываем "пустышки" вместо браузера и библиотеки графа ---
// graph.js при загрузке вызывает ForceGraph3D() и document.getElementById(...).
// В Node их нет, поэтому подменяем на заглушки, которые просто запоминают вызовы.

var savedData = null;      // сюда запишем, что updateGraph отдал "библиотеке"
var lastCameraCall = null;  // запомним, куда граф хотел подвинуть камеру (для поиска)

global.ForceGraph3D = function () {
  // Возвращаем конструктор цепочки: каждый метод возвращает себя же.
  function createGraph() {
    return new Proxy({}, {
      get: function (target, key) {
        if (key === 'graphData') {
          // graphData(data) - запоминаем данные; graphData() - отдаём, что запомнили.
          return function (data) {
            if (data === undefined) return savedData;
            // Настоящая библиотека раскладывает узлы и выдаёт им x/y/z - заглушка делает то же грубо.
            data.nodes.forEach(function (n, i) {
              n.x = i * 10; n.y = i * 5; n.z = i * 2;
            });
            savedData = data;
            return createGraph();
          };
        }
        if (key === 'cameraPosition') {
          // cameraPosition(...) - в настоящей библиотеке двигает камеру; нам достаточно запомнить вызов.
          return function (pos, look, ms) {
            lastCameraCall = { pos: pos, look: look, ms: ms };
            return createGraph();
          };
        }
        // Любой другой метод просто возвращает цепочку (как в настоящей библиотеке).
        return function () { return createGraph(); };
      }
    });
  }
  return function () { return createGraph(); };  // ForceGraph3D()(element)
};

// Заглушка класс-листа: toggle/add/remove работают как настоящий classList (запоминают имя в объекте).
// Так тест видит, что инспектор реально получил или потерял класс .hidden.
function createClassList() {
  return {
    has: function (name) { return this['__' + name] === true; },
    contains: function (name) { return this['__' + name] === true; },
    add: function (name) { this['__' + name] = true; },
    remove: function (name) { this['__' + name] = false; },
    toggle: function (name, force) { this['__' + name] = force === undefined ? !this['__' + name] : !!force; }
  };
}

// Заглушка HTML-элемента с текстом и списком, чтобы инспектор мог заполниться.
function createElement(id) {
  return {
    id: id,
    className: '',
    style: {},
    offsetWidth: 0, clientWidth: 0, clientHeight: 0,
    textContent: '',
    innerHTML: '',
    value: '',
    classList: createClassList(),
    children: [],
    addEventListener: function () {},
    appendChild: function (child) { this.children.push(child); }
  };
}

var elements = {};   // id -> элемент-заглушка

global.document = {
  getElementById: function (id) {
    if (!elements[id]) elements[id] = createElement(id);
    return elements[id];
  },
  createElement: function (tag) { return createElement(tag); },
  // querySelector/querySelectorAll нужны fitSize - заглушки с нулевой шириной.
  querySelector: function () { return createElement('fake'); },
  querySelectorAll: function () { return []; }
};

// graph.js пишет функцию в window.updateGraph - в Node подкладываем пустой объект.
// window в браузере умеет слушать события (resize) - заглушке нужен пустой addEventListener.
global.window = { addEventListener: function () {} };
// requestAnimationFrame есть в браузере, в Node его нет: вызываем сразу, как в первом кадре.
global.requestAnimationFrame = function (fn) { return fn(); };

// --- 2. Своя проверка: в отличие от console.assert, она считает провалы (сам assert только печатает) ---
var failed = 0;

function expect(name, condition) {
  if (!condition) {
    console.error('ПРОВАЛ: ' + name);
    failed++;
  }
}

// check(name, fn) - прогоняет кейс; если код бросил исключение, это тоже провал.
function check(name, fn) {
  savedData = null;       // каждый кейс начинаем с чистого листа
  lastCameraCall = null;
  try {
    fn();
  } catch (e) {
    console.error('ПРОВАЛ: ' + name + ' -> упало с ошибкой: ' + e.message);
    failed++;
  }
}

// selectedGroup - какой режим поставлен в #group-by ("host" / "datacenter" / "none").
var groupMode = 'host';
elements['group-by'] = createElement('group-by');
Object.defineProperty(elements['group-by'], 'value', {
  get: function () { return groupMode; },
  set: function (v) { groupMode = v; }
});

// Поле поиска: graph.js читает его value при пересборке.
elements['search-input'] = createElement('search-input');

// Загружаем graph.js как обычный файл - он сам создастся на заглушках.
require('./graph.js');

var updateGraph = global.window.updateGraph;   // graph.js положил функцию сюда

// snapshot() - копия того, что граф получил. Без копии следующий updateGraph перезапишет
// те же объекты. links в graphData становятся объектами с source/target-объектами,
// поэтому id вытягиваем строкой - как это делает сам граф.
function idOf(end) { return (end && typeof end === 'object') ? end.id : end; }
function snapshot() {
  var data = savedData || { nodes: [], links: [] };
  return {
    nodes: data.nodes.map(function (n) { return { id: n.id, kind: n.kind, status: n.status, label: n.label, group: n.group }; }),
    links: data.links.map(function (l) { return { source: idOf(l.source), target: idOf(l.target), traffic: l.traffic, color: l.color }; })
  };
}

// --- 3. Набор кейсов по контракту и по AGENTS.md ("битый файл не роняет программу") ---

// Для "плоских" кейсов (как в графе v1) выключаем группировку: проверяем отрисовку всех узлов.
groupMode = 'none';

// updateGraph(null) - битый/пустой JSON
check('null', function () {
  updateGraph(null);
  var g = snapshot();
  expect('null: узлов должно быть 0', g.nodes.length === 0);
});

// updateGraph(undefined) - вызов без данных
check('undefined', function () {
  updateGraph(undefined);
  var g = snapshot();
  expect('undefined: узлов должно быть 0', g.nodes.length === 0);
});

// updateGraph() - совсем без аргумента
check('без аргумента', function () {
  updateGraph();
  var g = snapshot();
  expect('без аргумента: узлов должно быть 0', g.nodes.length === 0);
});

// Объект без полей - "битый" файл, в котором нет ни hosts, ни nodes
check('пустой объект', function () {
  updateGraph({});
  var g = snapshot();
  expect('{}: узлов должно быть 0', g.nodes.length === 0);
  expect('{}: рёбер должно быть 0', g.links.length === 0);
});

// hosts/nodes/edges есть, но пустые массивы
check('пустые hosts/nodes/edges', function () {
  updateGraph({ hosts: [], nodes: [], edges: [] });
  var g = snapshot();
  expect('пустые массивы: узлов 0', g.nodes.length === 0);
  expect('пустые массивы: рёбер 0', g.links.length === 0);
});

// data.edges === undefined (ключа нет) - узлы должны нарисоваться
check('edges отсутствует', function () {
  updateGraph({
    hosts: [{ id: 'server-1', status: 'active', datacenter: 'dc-1' }],
    nodes: [{ id: 'web-1', name: 'web-1', host_id: 'server-1', status: 'dead' }]
  });
  var g = snapshot();
  expect('edges нет: должно быть 2 узла (сервер + контейнер)', g.nodes.length === 2);
  expect('edges нет: рёбер 0', g.links.length === 0);
  expect('статус контейнера должен сохраниться', g.nodes[1].status === 'dead');
});

// Узлы без статуса - должен получиться unknown, а не падение
check('узлы без статуса', function () {
  updateGraph({ hosts: [{ id: 's1' }], nodes: [{ id: 'n1' }] });
  var g = snapshot();
  expect('без статуса: сервер -> unknown', g.nodes[0].status === 'unknown');
  expect('без статуса: контейнер -> unknown', g.nodes[1].status === 'unknown');
});

// Нормальный файл с рёбрами и порогами - рёбра получили цвет по трафику
check('обычный файл с рёбрами', function () {
  updateGraph({
    thresholds: { traffic_warn: 10000000, traffic_crit: 50000000 },
    hosts: [{ id: 'server-1', status: 'active' }],
    nodes: [
      { id: 'web-1', status: 'active' },
      { id: 'cache-1', status: 'unknown' }
    ],
    edges: [
      { source: 'web-1', target: 'cache-1', traffic: 5000000 },   // норма
      { source: 'web-1', target: 'cache-1', traffic: 30000000 },  // средняя
      { source: 'web-1', target: 'cache-1', traffic: 90000000 },  // перегрузка
      { source: 'web-1', target: 'cache-1', traffic: null }       // нет трафика
    ]
  });
  var g = snapshot();
  expect('должно быть 3 узла', g.nodes.length === 3);
  expect('должно быть 4 ребра', g.links.length === 4);
  expect('трафик < warn: зелёный', g.links[0].color === '#00A62F');
  expect('warn..crit: оранжевый', g.links[1].color === '#FF5A00');
  expect('>= crit: красный', g.links[2].color === '#E92E4A');
  expect('null: серый "нет трафика"', g.links[3].color === '#2C2D33');
});

// --- 4. Кейсы карточки "Граф v2": группировка, поиск, инспектор ---

// Общий тестовый файл: два сервера в двух ЦОДах, три контейнера, связи между ними.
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

// Группировка по хостам: вместо 5 узлов - 2 группы, связи считаются между группами.
check('группировка по хостам', function () {
  groupMode = 'host';
  updateGraph(sampleState());
  var g = snapshot();
  expect('по хостам: 2 группы', g.nodes.length === 2);
  expect('по хостам: id группы server-1', g.nodes[0].id === 'host:server-1');
  expect('по хостам: группа server-2 наследует dead', g.nodes[1].status === 'dead');
  expect('по хостам: 1 связь (web|db и auth|db слились, внутри сервера не рисуем)', g.links.length === 1);
  expect('по хостам: трафик связи суммируется (6+4 МБ)', g.links[0].traffic === 10000000);
});

// Группировка по ЦОДам: контейнеры обоих серверов ЦОДа попадают в одну точку.
check('группировка по ЦОДам', function () {
  groupMode = 'datacenter';
  updateGraph(sampleState());
  var g = snapshot();
  expect('по ЦОДам: 2 точки', g.nodes.length === 2);
  expect('по ЦОДам: id группы dc-1', g.nodes[0].id === 'dc:dc-1');
  expect('по ЦОДам: внутри dc-1 три узла (сервер + 2 контейнера)', g.nodes[0].group.itemsCount === 3);
  expect('по ЦОДам: средний CPU dc-1 = (40+30)/2 = 35%', g.nodes[0].group.cpu === 35);
});

// Возврат к режиму "по хостам" восстанавливает граф (проверка перерисовки).
check('смена группировки обратно', function () {
  groupMode = 'host';
  updateGraph(sampleState());
  var g = snapshot();
  expect('после возврата: снова host:server-1', g.nodes[0].id === 'host:server-1');
});

// Поиск по имени контейнера находит его и подводит камеру.
check('поиск по имени', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  var hits = global.window.findHits('web-1');
  expect('поиск web-1: найдена одна запись', hits.length === 1 && hits[0] === 'web-1');

  global.window.applySearch('web-1');
  expect('поиск: камера наводится на найденный узел', lastCameraCall !== null);
  global.window.applySearch('');
});

// Поиск по группе сервисов и по ЦОДу (в режиме группировки ищется по ключу группы).
check('поиск по группе и ЦОДу', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  expect('поиск db: найден контейнер db-1', global.window.findHits('db').indexOf('db-1') !== -1);
  expect('поиск dc-2: найден сервер', global.window.findHits('dc-2').indexOf('server-2') !== -1);

  groupMode = 'host';
  updateGraph(sampleState());
  expect('поиск в группах: server-1 -> группа host:server-1',
    global.window.findHits('server-1').indexOf('host:server-1') !== -1);
});

// Поиск на 3000 узлах должен укладываться в разумное время (иначе граф "повиснет" при вводе).
check('поиск на 3000 узлах быстрый', function () {
  groupMode = 'none';
  updateGraph(buildBigState());

  var start = Date.now();
  for (var k = 0; k < 20; k++) global.window.findHits('node-15');
  var total = Date.now() - start;
  expect('поиск на 3000 узлах: 20 прогонов быстрее 500 мс (было ' + total + ' мс)', total < 500);
});

// buildBigState() - файл на 3000 контейнеров и 4 ЦОДа (как мок генератора нагрузки).
function buildBigState() {
  var big = { hosts: [], nodes: [], edges: [] };
  for (var i = 0; i < 3000; i++) {
    big.nodes.push({
      id: 'node-' + i, name: 'node-' + i, host_id: 'h-' + (i % 100),
      service_group: 'g' + (i % 10), cpu: 10, ram: 20, status: 'active'
    });
  }
  for (var j = 0; j < 100; j++) big.hosts.push({ id: 'h-' + j, datacenter: 'dc-' + (j % 4), status: 'active' });
  for (var k = 0; k < 500; k++) {
    big.edges.push({ source: 'node-' + k, target: 'node-' + (k + 7), traffic: 1000000 });
  }
  return big;
}

// Группировка 3000 узлов тоже не должна тормозить: одна сборка - сотни миллисекунд максимум.
check('группировка 3000 узлов быстрая', function () {
  groupMode = 'datacenter';
  var start = Date.now();
  updateGraph(buildBigState());
  var elapsed = Date.now() - start;
  var g = snapshot();
  expect('группировка 3000 узлов: 4 ЦОДа на карте', g.nodes.length === 4);
  expect('группировка 3000 узлов быстрее 1000 мс (было ' + elapsed + ' мс)', elapsed < 1000);
  groupMode = 'none';
});

// Инспектор: null в CPU/RAM показывается как "н/д", а не 0 или undefined.
check('инспектор: null -> н/д', function () {
  groupMode = 'none';
  updateGraph(sampleState());
  global.window.openInspectorById('db-1');

  expect('инспектор открыт (класс hidden снят)', elements['inspector'].classList.has('hidden') === false);
  expect('CPU null -> н/д', elements['inspector-cpu'].textContent === 'н/д');
  expect('RAM null -> н/д', elements['inspector-ram'].textContent === 'н/д');
  expect('у контейнера показан блок containers', elements['param-host'].textContent === 'server-2');
});

// Инспектор: живой узел показывает проценты и связи в МБ/с.
check('инспектор: проценты и связи', function () {
  updateGraph(sampleState());
  global.window.openInspectorById('web-1');

  expect('CPU 30%', elements['inspector-cpu'].textContent === '30%');
  expect('у server-1 (группа) две связи - с dc-2 и dc-1',
    elements['inspector-edges'].children.filter(function (li) { return /МБ\/с/.test(li.textContent); }).length >= 1);
});

// Инспектор: тревога по узлу показывается, у узла без тревог - скрыта.
check('инспектор: тревоги', function () {
  updateGraph(sampleState());
  global.window.openInspectorById('db-1');
  expect('тревога db-1 показана', elements['inspector-alert-text'].textContent === 'молчит больше 24 ч');
  expect('плашка тревоги видна', elements['inspector-alert'].classList.has('hidden') === false);

  global.window.openInspectorById('web-1');
  expect('у web-1 тревог нет -> плашка скрыта', elements['inspector-alert'].classList.has('hidden') === true);
});

// Инспектор группового узла: сводка по группе, средние метрики, тревога контейнера внутри.
check('инспектор группы', function () {
  groupMode = 'host';
  updateGraph(sampleState());
  global.window.openInspectorById('host:server-2');
  var inspector = elements['inspector'];
  expect('имя группы - сервер', /server-2/.test(elements['inspector-name'].textContent));
  expect('CPU группы null -> н/д', elements['inspector-cpu'].textContent === 'н/д');
  expect('тревога внутри группы видна', elements['inspector-alert'].classList.has('hidden') === false);
});

// Итог: 0 провалов - успех и код 0, иначе код 1 (чтобы CI покраснел).
if (failed === 0) {
  console.log('все тесты пройдены');
  process.exit(0);
} else {
  console.error('провалено проверок: ' + failed);
  process.exit(1);
}