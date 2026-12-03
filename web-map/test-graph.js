// test-graph.js - минимальный тест для updateGraph без npm и без сборки.
// Запуск: node web-map/test-graph.js   (в консоли: "все тесты пройдены")
// Зачем: по AGENTS.md у JS-части должен быть тест, который подтверждает, что битый или пустой файл не роняет карту.

// --- 1. Подкладываем "пустышки" вместо браузера и библиотеки графа ---
// graph.js при загрузке вызывает ForceGraph3D() и document.getElementById(...).
// В Node их нет, поэтому подменяем на заглушки, которые просто запоминают вызовы.

var savedData = null;   // сюда запишем, что updateGraph отдал "библиотеке"

global.ForceGraph3D = function () {
  // Возвращаем конструктор цепочки: каждый метод возвращает себя же.
  function createGraph() {
    return new Proxy({}, {
      get: function (target, key) {
        if (key === 'graphData') {
          // graphData(data) - запоминаем данные; graphData() - отдаём, что запомнили.
          return function (data) {
            if (data === undefined) return savedData;
            savedData = data;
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

// Заглушка для HTML-элементов: нужны только classList и addEventListener.
var fakeElement = { classList: { toggle: function () {} }, addEventListener: function () {} };

global.document = {
  getElementById: function () { return fakeElement; }
};

// graph.js пишет функцию в window.updateGraph - в Node подкладываем пустой объект.
global.window = {};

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
  savedData = null;   // каждый кейс начинаем с чистого листа
  try {
    fn();
  } catch (e) {
    console.error('ПРОВАЛ: ' + name + ' -> упало с ошибкой: ' + e.message);
    failed++;
  }
}

// Загружаем graph.js как обычный файл - он сам создастся на заглушках.
require('./graph.js');

var updateGraph = global.window.updateGraph;   // graph.js положил функцию сюда

// --- 3. Набор кейсов по контракту и по AGENTS.md ("битый файл не роняет программу") ---

// updateGraph(null) - битый/пустой JSON
check('null', function () {
  updateGraph(null);
  expect('null: узлов должно быть 0', savedData.nodes.length === 0);
});

// updateGraph(undefined) - вызов без данных
check('undefined', function () {
  updateGraph(undefined);
  expect('undefined: узлов должно быть 0', savedData.nodes.length === 0);
});

// updateGraph() - совсем без аргумента
check('без аргумента', function () {
  updateGraph();
  expect('без аргумента: узлов должно быть 0', savedData.nodes.length === 0);
});

// Объект без полей - "битый" файл, в котором нет ни hosts, ни nodes
check('пустой объект', function () {
  updateGraph({});
  expect('{}: узлов должно быть 0', savedData.nodes.length === 0);
  expect('{}: рёбер должно быть 0', savedData.links.length === 0);
});

// hosts/nodes/edges есть, но пустые массивы
check('пустые hosts/nodes/edges', function () {
  updateGraph({ hosts: [], nodes: [], edges: [] });
  expect('пустые массивы: узлов 0', savedData.nodes.length === 0);
  expect('пустые массивы: рёбер 0', savedData.links.length === 0);
});

// data.edges === undefined (ключа нет) - узлы должны нарисоваться
check('edges отсутствует', function () {
  updateGraph({
    hosts: [{ id: 'server-1', status: 'active', datacenter: 'dc-1' }],
    nodes: [{ id: 'web-1', name: 'web-1', host_id: 'server-1', status: 'dead' }]
  });
  expect('edges нет: должно быть 2 узла (сервер + контейнер)', savedData.nodes.length === 2);
  expect('edges нет: рёбер 0', savedData.links.length === 0);
  expect('статус контейнера должен сохраниться', savedData.nodes[1].status === 'dead');
});

// Узлы без статуса - должен получиться unknown, а не падение
check('узлы без статуса', function () {
  updateGraph({ hosts: [{ id: 's1' }], nodes: [{ id: 'n1' }] });
  expect('без статуса: сервер -> unknown', savedData && savedData.nodes[0].status === 'unknown');
  expect('без статуса: контейнер -> unknown', savedData && savedData.nodes[1].status === 'unknown');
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
  expect('должно быть 3 узла', savedData.nodes.length === 3);
  expect('должно быть 4 ребра', savedData.links.length === 4);
  expect('трафик < warn: зелёный', savedData.links[0].color === '#2ECC71');
  expect('warn..crit: оранжевый', savedData.links[1].color === '#FF5A00');
  expect('>= crit: красный', savedData.links[2].color === '#E92E4A');
  expect('null: серый "нет трафика"', savedData.links[3].color === '#3A3D46');
});

// Итог: 0 провалов - успех и код 0, иначе код 1 (чтобы CI покраснел).
if (failed === 0) {
  console.log('все тесты пройдены');
  process.exit(0);
} else {
  console.error('провалено проверок: ' + failed);
  process.exit(1);
}
