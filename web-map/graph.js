// graph.js - отрисовка карты сети в #graph через библиотеку 3d-force-graph.
// Данные приходят из data-filters.js вызовом window.updateGraph(data) по формату КОНТРАКТ.md v0.3.

// Цвета статусов узлов. unknown - серый, а не красный (правило контракта).
var STATUS_COLORS = {
  active: '#2ECC71',  // жив
  dead: '#E92E4A',    // мёртв
  unknown: '#A8ABB3'  // нет данных (светлее - видно на тёмном фоне)
};

// Цвета линий трафика: норма / средняя нагрузка / перегрузка / нет трафика.
var TRAFFIC_COLORS = {
  normal: '#2ECC71',
  warn: '#FF5A00',
  crit: '#E92E4A',
  none: '#3A3D46'
};

// Размеры шариков: сервер крупнее контейнера, чтобы его было видно среди тысяч узлов.
var HOST_SIZE = 9;
var NODE_SIZE = 2;

// Пороги по умолчанию - на случай, если в файле нет thresholds.
var DEFAULT_THRESHOLDS = { traffic_warn: 10000000, traffic_crit: 50000000 };

// Граф создаём один раз при загрузке страницы, а updateGraph только меняет данные.
var graph = ForceGraph3D()(document.getElementById('graph'))
  .backgroundColor('#0C0D10')
  // Сколько тиков "прогрева" сделать до показа и сколько тиков остужать физику.
  .warmupTicks(30)      // предварительная укладка (быстро и без мигания)
  .cooldownTicks(120)   // 120: 2-3 тыс. узлов успевают устояться, дольше - уже тормоза
  // Цвет и размер узла задаём функциями - это дешевле, чем свои 3D-объекты.
  .nodeColor(function (n) { return STATUS_COLORS[n.status] || STATUS_COLORS.unknown; })
  .nodeVal(function (n) { return n.kind === 'host' ? HOST_SIZE : NODE_SIZE; })
  .nodeLabel(function (n) { return n.label; })     // подсказка при наведении
  .linkColor(function (l) { return l.color; })     // цвет рёбра посчитан заранее
  .linkWidth(0.8)                                  // 0.8: линии видны на тёмном фоне, 3D-цилиндры ещё дешёвые
  .linkDirectionalParticles(0)                     // частицы анимации выключены
  .enableNodeDrag(false);                          // без перетаскивания - меньше событий мышью

// updateGraph(data) - перерисовывает граф по новому файлу состояния.
// data: { hosts, nodes, edges, thresholds } - по КОНТРАКТ.md v0.3.
window.updateGraph = function (data) {
  if (!data) data = {};                                    // вызов без аргумента не должен падать

  var thresholds = data.thresholds || DEFAULT_THRESHOLDS;  // нет порогов -> берём дефолт
  var hosts = data.hosts || [];                            // hosts отсутствует -> пустой массив
  var nodes = data.nodes || [];                            // nodes отсутствует -> пустой массив
  var edges = data.edges || [];                            // edges === undefined обрабатываем как []

  // --- 1. Узлы: серверы и контейнеры в один список для графа ---
  var graphNodes = [];

  hosts.forEach(function (h) {
    graphNodes.push({
      id: h.id,
      kind: 'host',                       // нужно, чтобы отличать сервер от контейнера
      status: h.status || 'unknown',      // статус не пришёл -> unknown (серый)
      label: h.id + ' (сервер, ЦОД: ' + (h.datacenter || '—') + ')'
    });
  });

  nodes.forEach(function (n) {
    graphNodes.push({
      id: n.id,
      kind: 'node',
      status: n.status || 'unknown',
      label: (n.name || n.id) + ', хост: ' + (n.host_id || '—')
    });
  });

  // --- 2. Рёбра: только edges (трафик). Связи "хост -> контейнер" не рисуем. ---
  var graphLinks = [];

  edges.forEach(function (e) {
    graphLinks.push({
      source: e.source,
      target: e.target,
      color: trafficColor(e.traffic, thresholds)   // цвет решаем один раз, при сборке данных
    });
  });

  // --- 3. Отдаём данные графу. Пустые списки допустимы: просто нет узлов/линий. ---
  graph.graphData({ nodes: graphNodes, links: graphLinks });
};

// trafficColor(traffic, thresholds) - выбирает цвет линии по трафику в байт/с.
// null/0 -> "нет трафика", меньше traffic_warn -> норма, меньше traffic_crit -> средняя, иначе перегрузка.
function trafficColor(traffic, thresholds) {
  if (traffic === null || traffic === undefined || traffic <= 0) return TRAFFIC_COLORS.none;
  if (traffic < thresholds.traffic_warn) return TRAFFIC_COLORS.normal;
  if (traffic < thresholds.traffic_crit) return TRAFFIC_COLORS.warn;
  return TRAFFIC_COLORS.crit;
}

// setMode(dimension) - переключает 2D/3D и переносит класс .active на нужную кнопку.
function setMode(dimension) {
  // В этой версии библиотеки (1.80) переключение размерности - метод numDimensions(2|3).
  // Он же сам убирает/возвращает ось z, поэтому сцена пересобирается корректно.
  graph.numDimensions(dimension);
  var btn2d = document.getElementById('btn-mode-2d');
  var btn3d = document.getElementById('btn-mode-3d');

  btn2d.classList.toggle('active', dimension === 2);  // в 2D активна кнопка 2D
  btn3d.classList.toggle('active', dimension === 3);  // в 3D активна кнопка 3D
}

// Обработчики кнопок режима ставим один раз при загрузке страницы.
document.getElementById('btn-mode-2d').addEventListener('click', function () { setMode(2); });
document.getElementById('btn-mode-3d').addEventListener('click', function () { setMode(3); });

// Стартовый режим - 3D (в index.html у кнопки 3D уже стоит класс .active).
graph.numDimensions(3);

// Экземпляр графа наружу - пригодится для карточки v2 (поиск, инспектор) и отладки.
window.graphInstance = graph;
