// graph.js - карта сети в #graph через 3d-force-graph: отрисовка, группировка, поиск, инспектор.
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

// Подсветка поиска: найденное - белым, остальное гасим, а не удаляем (граф не пересобирается).
var HIT_COLOR = '#FFFFFF';
var DIM_COLOR = '#1E2128';
var DIM_LINK_COLOR = '#16181E';

// Данные последнего файла состояния - поиск и смена группировки берут их отсюда, файл не перечитывают.
var mapData = { hosts: [], nodes: [], edges: [], alerts: [], thresholds: DEFAULT_THRESHOLDS };
var nodeIndex = {};          // справочник "id контейнера -> { node, host }", чтобы не перебирать узлы
var currentGroups = [];      // группы текущего режима (для инспектора)
var currentGroupMode = 'none';   // режим #group-by, по которому граф собран сейчас
var currentHits = null;      // id, найденные поиском; null - поиск пустой
var searchTimer = null;      // задержка поиска при вводе, чтобы не искать на каждую букву

// Граф создаём один раз при загрузке страницы, а updateGraph только меняет данные.
var graph = ForceGraph3D()(document.getElementById('graph'))
  .backgroundColor('#0C0D10')
  // Сколько тиков "прогрева" сделать до показа и сколько тиков остужать физику.
  .warmupTicks(30)      // предварительная укладка (быстро и без мигания)
  .cooldownTicks(120)   // 120: 2-3 тыс. узлов успевают устояться, дольше - уже тормоза
  // Цвет и размер узла задаём функциями - это дешевле, чем свои 3D-объекты.
  .nodeColor(nodeColor)
  .nodeVal(nodeSize)
  .nodeLabel(function (n) { return n.label; })     // подсказка при наведении
  .linkColor(linkColor)                            // цвет посчитан при сборке; гасим - при поиске
  .linkWidth(0.8)                                  // 0.8: линии видны на тёмном фоне, 3D-цилиндры ещё дешёвые
  .linkDirectionalParticles(0)                     // частицы анимации выключены
  .enableNodeDrag(false)                           // без перетаскивания - меньше событий мышью
  .onNodeClick(openInspector);                     // клик по узлу -> инспектор

// updateGraph(data) - принимает новый файл состояния и перерисовывает граф.
// data: { hosts, nodes, edges, alerts, thresholds } - по КОНТРАКТ.md v0.3.
window.updateGraph = function (data) {
  if (!data) data = {};                                    // вызов без аргумента не должен падать

  mapData.thresholds = data.thresholds || DEFAULT_THRESHOLDS;  // нет порогов -> берём дефолт
  mapData.hosts = data.hosts || [];                            // hosts отсутствует -> пустой массив
  mapData.nodes = data.nodes || [];                            // nodes отсутствует -> пустой массив
  mapData.edges = data.edges || [];                            // edges === undefined обрабатываем как []
  mapData.alerts = data.alerts || [];                          // тревоги показываем в инспекторе

  nodeIndex = buildNodeIndex();   // данные новые - справочник пересобираем
  currentHits = null;             // старый поиск к новым данным не относится
  closeInspector();

  rebuild();
};

// rebuild() - строит узлы/рёбра под текущий режим #group-by и отдаёт их графу.
function rebuild() {
  currentGroupMode = getGroupMode();
  var view;

  if (currentGroupMode === 'host' || currentGroupMode === 'datacenter') {
    var grouped = buildGroupedView(currentGroupMode);   // свёрнутые группы
    currentGroups = grouped.groups;
    view = grouped.view;
  } else {
    currentGroupMode = 'none';
    currentGroups = [];
    view = buildFlatData();                             // обычный граф: серверы и контейнеры раздельно
  }

  graph.graphData({ nodes: view.nodes, links: view.links });
  applySearch(currentSearchText());                      // поиск применяем к новым данным заново
}

// getGroupMode() - значение #group-by; без поля считаем "по хостам".
function getGroupMode() {
  var select = document.getElementById('group-by');
  return select && select.value ? select.value : 'host';
}

// buildFlatData() - каждый сервер и каждый контейнер отдельным узлом (как в графе v1).
function buildFlatData() {
  var nodes = [];
  var links = [];

  mapData.hosts.forEach(function (h) {
    nodes.push({
      id: h.id,
      kind: 'host',                       // сервер, а не контейнер
      status: h.status || 'unknown',      // статус не пришёл -> unknown (серый)
      raw: h,                             // исходные поля нужны инспектору
      searchText: textOf([h.id, h.datacenter]),
      label: h.id + ' (сервер, ЦОД: ' + (h.datacenter || '—') + ')'
    });
  });

  mapData.nodes.forEach(function (n) {
    nodes.push({
      id: n.id,
      kind: 'node',
      status: n.status || 'unknown',
      raw: n,
      searchText: textOf([n.id, n.name, n.host_id, n.service_group, n.vm_id]),
      label: (n.name || n.id) + ', хост: ' + (n.host_id || '—')
    });
  });

  mapData.edges.forEach(function (e) {
    links.push({
      source: e.source,
      target: e.target,
      traffic: e.traffic,
      color: trafficColor(e.traffic, mapData.thresholds)   // цвет решаем один раз, при сборке данных
    });
  });

  return { nodes: nodes, links: links };
}

// buildGroupedView(mode) - сворачивает контейнеры в группы: "host" - по хостам, "datacenter" - по ЦОДам.
// Возвращает { groups, view }; рёбра считаются уже между группами, а не между контейнерами.
function buildGroupedView(mode) {
  var groups = [];        // все группы по порядку
  var index = {};         // ключ группы -> группа (чтобы найти свою без перебора)
  var usedIds = {};       // id, уже занятые узлами-группами
  var nodes = [];
  var pairs = {};         // "откуда|куда" -> суммарный трафик между группами

  // 1. Серверы: группа запоминает id серверов и суммы метрик для инспектора.
  mapData.hosts.forEach(function (h) {
    var key = groupKeyOfHost(h, mode);
    var group = getOrCreateGroup(key, mode, index, usedIds, groups, nodes);
    group.hostIds.push(h.id);
    group.itemsCount += 1;                    // сам сервер тоже считаем узлом группы
    addStatus(group, h.status);
    addMetric(group, 'cpu', h.cpu);
    addMetric(group, 'ram', h.ram);
  });

  // 2. Контейнеры: сворачиваем в группу своего сервера/ЦОДа.
  mapData.nodes.forEach(function (n) {
    var key = groupKeyOfNode(n, mode);
    if (!index[key] && n.host_id) {
      // Сервера нет в hosts (битые данные) - создаём для его контейнеров свою группу.
      getOrCreateGroup(key, mode, index, usedIds, groups, nodes);
    }
    if (!index[key]) return;   // группа всё равно не нашлась - контейнер не показываем

    var group = index[key];
    group.items.push(n);
    group.itemsCount += 1;
    addStatus(group, n.status);
    addMetric(group, 'cpu', n.cpu);
    addMetric(group, 'ram', n.ram);
  });

  // 3. Рёбра: суммируем трафик между группами; связи внутри одной группы на карте не рисуем.
  mapData.edges.forEach(function (e) {
    var from = groupKeyOfId(e.source, mode);
    var to = groupKeyOfId(e.target, mode);
    if (!from || !to || from === to) return;

    var pairKey = from + '|' + to;
    if (!pairs[pairKey]) {
      pairs[pairKey] = { source: groupIdOfKey(from, mode), target: groupIdOfKey(to, mode), traffic: 0 };
    }
    pairs[pairKey].traffic += trafficOf(e.traffic);
  });

  var links = Object.keys(pairs).map(function (k) {
    return {
      source: pairs[k].source,
      target: pairs[k].target,
      traffic: pairs[k].traffic,
      color: trafficColor(pairs[k].traffic, mapData.thresholds),
      sum: true                            // трафик этого ребра - сумма связей внутри групп
    };
  });

  // 4. Итоговые статус, метрики и подпись групп.
  groups.forEach(function (g) {
    g.status = worstStatus(g);
    g.cpu = averageOrNull(g.cpuSum, g.cpuCount);
    g.ram = averageOrNull(g.ramSum, g.ramCount);
    g.label = groupLabel(g);

    var node = findNodeById(nodes, g.id);
    if (node) {
      node.label = g.label;                // подсказка при наведении - та же подпись
      node.status = g.status;              // цвет узла группы = статус группы (есть dead - красный)
    }
  });

  return { groups: groups, view: { nodes: nodes, links: links } };
}

// groupKeyOfHost(host, mode) - ключ группы сервера: сам сервер или его ЦОД.
function groupKeyOfHost(host, mode) {
  if (mode === 'datacenter') return host.datacenter || 'Без ЦОДа';
  return host.id;
}

// groupKeyOfNode(node, mode) - ключ группы контейнера: его сервер или ЦОД сервера.
function groupKeyOfNode(node, mode) {
  var host = hostOf(node);
  if (mode === 'datacenter') return (host && host.datacenter) || 'Без ЦОДа';
  return node.host_id || 'Без хоста';
}

// groupKeyOfId(id, mode) - ключ группы для id из edges (там может быть и контейнер, и сервер).
function groupKeyOfId(id, mode) {
  var item = nodeIndex[id];
  if (item) return groupKeyOfNode(item.node, mode);

  var host = hostOfId(id);
  if (host) return groupKeyOfHost(host, mode);

  return null;                            // связь с несуществующим узлом просто не рисуем
}

// groupIdOfKey(key, mode) - id узла-группы в графе. Префикс нужен, чтобы не спутать группу с реальным узлом.
function groupIdOfKey(key, mode) {
  return (mode === 'datacenter' ? 'dc:' : 'host:') + key;
}

// getOrCreateGroup(...) - находит группу по ключу или создаёт новую вместе с её узлом в графе.
function getOrCreateGroup(key, mode, index, usedIds, groups, nodes) {
  if (index[key]) return index[key];

  var id = groupIdOfKey(key, mode);
  while (usedIds[id]) id = id + '·';      // id совпал с занятым - метим, чтобы граф не слил узлы
  usedIds[id] = true;

  var group = {
    id: id,
    key: key,
    mode: mode,
    kind: mode === 'datacenter' ? 'datacenter' : 'group',
    status: 'unknown',
    statusSum: { active: 0, dead: 0, unknown: 0 },
    cpuSum: 0, cpuCount: 0, cpu: null,
    ramSum: 0, ramCount: 0, ram: null,
    items: [], itemsCount: 0, hostIds: [],
    label: key
  };

  index[key] = group;
  groups.push(group);

  nodes.push({
    id: id,
    kind: group.kind,                        // группа рисуется крупнее контейнера
    status: 'unknown',
    group: group,                            // инспектор берёт сводку отсюда
    searchText: textOf([key, mode === 'datacenter' ? 'цод datacenter' : 'сервер хост']),
    label: key
  });

  return group;
}

// groupLabel(group) - подпись группы: что внутри и сколько узлов.
function groupLabel(g) {
  if (g.mode === 'datacenter') return g.key + ' (ЦОД, узлов: ' + g.itemsCount + ')';
  return g.key + ' (сервер, узлов: ' + g.itemsCount + ')';
}

// addStatus(group, status) - считает статусы внутри группы: есть dead - группа станет dead.
function addStatus(group, status) {
  var s = status || 'unknown';
  if (s !== 'active' && s !== 'dead') s = 'unknown';   // чужие значения не доверяем
  group.statusSum[s] += 1;
}

// addMetric(group, field, value) - добавляет метрику в сумму; null пропускаем (нет данных - не 0).
function addMetric(group, field, value) {
  if (typeof value !== 'number' || isNaN(value)) return;
  group[field + 'Sum'] += value;
  group[field + 'Count'] += 1;
}

// worstStatus(group) - статус группы: dead важнее active, active важнее unknown.
function worstStatus(group) {
  if (group.statusSum.dead > 0) return 'dead';
  if (group.statusSum.active > 0) return 'active';
  return 'unknown';
}

// averageOrNull(sum, count) - среднее по группе или null, если замеров не было.
function averageOrNull(sum, count) {
  if (count <= 0) return null;
  return Math.round(sum / count);
}

// buildNodeIndex() - справочник "id контейнера -> { node, host }", чтобы связи искались без перебора.
function buildNodeIndex() {
  var hostById = {};
  mapData.hosts.forEach(function (h) { hostById[h.id] = h; });

  var index = {};
  mapData.nodes.forEach(function (n) {
    index[n.id] = { node: n, host: hostById[n.host_id] || null };
  });
  return index;
}

// hostOf(node) - запись сервера для контейнера или null.
function hostOf(node) {
  var item = nodeIndex[node.id];
  return item ? item.host : null;
}

// hostOfId(id) - запись сервера по id (если id из edges - это сервер, а не контейнер).
function hostOfId(id) {
  for (var i = 0; i < mapData.hosts.length; i++) {
    if (mapData.hosts[i].id === id) return mapData.hosts[i];
  }
  return null;
}

// trafficOf(traffic) - трафик для сумм: null/отрицательное считаем нулём, сумму не ломаем.
function trafficOf(traffic) {
  if (typeof traffic !== 'number' || traffic < 0) return 0;
  return traffic;
}

// textOf(parts) - строка для поиска: все части в нижнем регистре, null пропускаем.
function textOf(parts) {
  var out = [];
  parts.forEach(function (p) {
    if (p !== null && p !== undefined && p !== '') out.push(String(p).toLowerCase());
  });
  return out.join(' ');
}

// findNodeById(nodes, id) - узел графа по id (нужен при сборке групп).
function findNodeById(nodes, id) {
  for (var i = 0; i < nodes.length; i++) {
    if (nodes[i].id === id) return nodes[i];
  }
  return null;
}

// trafficColor(traffic, thresholds) - выбирает цвет линии по трафику в байт/с.
// null/0 -> "нет трафика", меньше traffic_warn -> норма, меньше traffic_crit -> средняя, иначе перегрузка.
function trafficColor(traffic, thresholds) {
  if (traffic === null || traffic === undefined || traffic <= 0) return TRAFFIC_COLORS.none;
  if (traffic < thresholds.traffic_warn) return TRAFFIC_COLORS.normal;
  if (traffic < thresholds.traffic_crit) return TRAFFIC_COLORS.warn;
  return TRAFFIC_COLORS.crit;
}

// --- Поиск ---------------------------------------------------------------

// currentSearchText() - что сейчас введено в #search-input (в нижнем регистре).
function currentSearchText() {
  var input = document.getElementById('search-input');
  return input && input.value ? input.value.trim().toLowerCase() : '';
}

// findHits(query) - id узлов на карте, которые подходят под запрос.
// Ищем по всем узлам файла (контейнер и его сервер), а потом отмечаем на карте всё,
// что к найденному относится: при группировке ищется контейнер, а подсвечивается его группа.
// Сравниваем готовую строку searchText: даже 3 тыс. строк в цикле - это доли миллисекунды.
function findHits(query) {
  var q = query.trim().toLowerCase();
  if (!q) return [];

  // 1. Кто подошёл по данным: id серверов и id контейнеров.
  var matchedHosts = {};
  var matchedNodes = {};

  mapData.hosts.forEach(function (h) {
    if (textOf([h.id, h.datacenter, 'сервер']).indexOf(q) !== -1) matchedHosts[h.id] = true;
  });

  mapData.nodes.forEach(function (n) {
    if (textOf([n.id, n.name, n.host_id, n.service_group, n.vm_id]).indexOf(q) !== -1) matchedNodes[n.id] = true;
  });

  // 2. Что показать на карте: группы, внутри которых есть совпадение, или сами узлы.
  var nodes = graphNodesOfCurrentView();
  var hits = [];

  for (var i = 0; i < nodes.length; i++) {
    var node = nodes[i];

    if (currentGroupMode === 'host' || currentGroupMode === 'datacenter') {
      if (node.group && groupHasMatch(node.group, matchedHosts, matchedNodes)) {
        hits.push(node.id);
        continue;
      }
    }

    // Плоский граф: совпал сам сервер или сам контейнер.
    if (!node.group && (matchedHosts[node.id] || matchedNodes[node.id])) hits.push(node.id);
  }

  return hits;
}

// groupHasMatch(group, matchedHosts, matchedNodes) - есть ли внутри группы хоть один подходящий узел.
function groupHasMatch(group, matchedHosts, matchedNodes) {
  for (var i = 0; i < group.hostIds.length; i++) {
    if (matchedHosts[group.hostIds[i]]) return true;
  }
  for (var j = 0; j < group.items.length; j++) {
    if (matchedNodes[group.items[j].id]) return true;
  }
  return false;
}

// graphNodesOfCurrentView() - узлы, которые сейчас отданы графу.
function graphNodesOfCurrentView() {
  var data = graph.graphData();
  return (data && data.nodes) ? data.nodes : [];
}

// applySearch(query) - подсвечивает найденное и гасит остальное; пустой запрос возвращает всё.
function applySearch(query) {
  currentHits = query ? findHits(query) : null;

  // Цвета перечитывать вручную не нужно: граф сам спросит nodeColor/linkColor при отрисовке.
  if (currentHits && currentHits.length > 0) focusFirstHit();
}

// focusFirstHit() - подводит камеру к первому найденному узлу, не дёргая остальные.
function focusFirstHit() {
  var nodes = graphNodesOfCurrentView();
  var target = null;

  for (var i = 0; i < nodes.length; i++) {
    if (nodes[i].id === currentHits[0]) { target = nodes[i]; break; }
  }
  if (!target || typeof target.x !== 'number') return;   // узел ещё не разложен - камеру не трогаем

  // Берём текущие координаты узла и отодвигаем камеру на расстояние, зависящее от размера графа:
  // на 20 узлах не подлетаем вплотную, на 3 тыс. - видно соседей найденного узла.
  var count = Math.max(1, graphNodesOfCurrentView().length);
  var dist = 300 + 120 * Math.cbrt(count);
  var length = Math.sqrt(target.x * target.x + target.y * target.y + target.z * target.z) || 1;
  var ratio = 1 + dist / length;

  graph.cameraPosition(
    { x: target.x * ratio, y: target.y * ratio, z: target.z * ratio },
    target,
    800
  );
}

// isHitId(id) - есть ли id в результатах поиска (быстрая проверка для цветов).
function isHitId(id) {
  for (var i = 0; i < currentHits.length; i++) {
    if (currentHits[i] === id) return true;
  }
  return false;
}

// idOfLinkEnd(end) - у ребра source/target бывает и id (строка), и объект узла.
function idOfLinkEnd(end) {
  return (end && typeof end === 'object') ? end.id : end;
}

// --- Цвет и размер узлов ------------------------------------------------

// nodeColor(node) - цвет узла: при поиске найденное белое, остальное погашено, иначе цвет статуса.
function nodeColor(node) {
  if (!currentHits) return STATUS_COLORS[node.status] || STATUS_COLORS.unknown;
  return isHitId(node.id) ? HIT_COLOR : DIM_COLOR;
}

// linkColor(link) - цвет ребра: при поиске гасим всё, что не касается найденных узлов.
function linkColor(link) {
  if (!currentHits) return link.color;
  var touches = isHitId(idOfLinkEnd(link.source)) || isHitId(idOfLinkEnd(link.target));
  return touches ? link.color : DIM_LINK_COLOR;
}

// nodeSize(node) - радиус шарика: ЦОД крупнее группы, группа крупнее сервера, контейнер мелкий.
function nodeSize(node) {
  if (node.kind === 'datacenter') return HOST_SIZE * 1.8;
  if (node.kind === 'group') return HOST_SIZE * 1.4;
  if (node.kind === 'host') return HOST_SIZE;
  return NODE_SIZE;
}

// --- Инспектор узла ------------------------------------------------------

// openInspector(node) - клик по узлу: заполняет и показывает правую панель.
function openInspector(node) {
  if (!node) return;

  var inspector = document.getElementById('inspector');
  if (!inspector) return;

  var isGroup = node.kind === 'group' || node.kind === 'datacenter';
  var raw = node.raw || {};

  setText('inspector-name', node.label || node.id);
  setStatusBadge(node.status);
  setText('param-type', typeLabel(node.kind));

  // У группы показываем среднее по её узлам, у обычного узла - свой замер (null -> "н/д").
  var cpu = isGroup ? node.group.cpu : numberOrNull(raw.cpu);
  var ram = isGroup ? node.group.ram : numberOrNull(raw.ram);
  setText('inspector-cpu', formatPercent(cpu));
  setText('inspector-ram', formatPercent(ram));

  // Параметры: у сервера - ЦОД и число контейнеров, у контейнера - хост/VM/группа/активность.
  showBlock('params-host', node.kind === 'host');
  showBlock('params-node', node.kind === 'node');

  if (node.kind === 'host') {
    setText('param-datacenter', raw.datacenter || '—');
    setText('param-containers-count', countContainers(raw.id));
  }

  if (node.kind === 'node') {
    var host = hostOf(raw);
    setText('param-host', raw.host_id || '—');
    setText('param-vm', raw.vm_id || '—');
    setText('param-group', raw.service_group || '—');
    setText('param-last-active', formatLastActive(raw.last_active_at || (host && host.last_active_at)));
  }

  fillAlerts(node);
  fillEdges(node);

  inspector.classList.remove('hidden');   // класс .hidden описан в style.css (display: none)
}

// closeInspector() - скрывает инспектор классом .hidden.
function closeInspector() {
  var inspector = document.getElementById('inspector');
  if (inspector) inspector.classList.add('hidden');
}

// fillAlerts(node) - показывает тревоги по узлу и его серверу (у группы - по всем внутри).
function fillAlerts(node) {
  var box = document.getElementById('inspector-alert');
  if (!box) return;

  var ids = alertTargetIds(node);
  var found = mapData.alerts.filter(function (a) {
    return ids.indexOf(a.target_id) !== -1;
  });

  if (found.length === 0) {
    box.classList.add('hidden');
    return;
  }

  var text = found.map(function (a) { return a.message || a.type; }).join('; ');
  setText('inspector-alert-text', text);
  box.classList.remove('hidden');
}

// alertTargetIds(node) - какие id ищем среди тревог: сам узел, его сервер, содержимое группы.
function alertTargetIds(node) {
  var ids = [node.id];

  if (node.kind === 'node') ids.push(node.raw.host_id);
  if (node.kind === 'group' || node.kind === 'datacenter') {
    node.group.items.forEach(function (n) {
      ids.push(n.id, n.host_id);
    });
    node.group.hostIds.forEach(function (id) { ids.push(id); });
  }

  return ids.filter(function (id) { return id; });
}

// fillEdges(node) - список связей узла с трафиком в МБ/с (в файле трафик в байт/с).
function fillEdges(node) {
  var list = document.getElementById('inspector-edges');
  if (!list) return;

  list.innerHTML = '';   // очищаем предыдущий список

  var rows = collectEdgeRows(node);
  if (rows.length === 0) {
    var empty = document.createElement('li');
    empty.className = 'edges-empty';
    empty.textContent = 'Нет данных о связях';
    list.appendChild(empty);
    return;
  }

  // В панель - первые 50 связей: у хаба их могут быть тысячи, панель от них не должна вешать страницу.
  rows.slice(0, 50).forEach(function (row) {
    var li = document.createElement('li');
    li.textContent = (row.sum ? '→ ' : '') + row.id + ' — ' + formatTraffic(row.traffic);
    list.appendChild(li);
  });
}

// collectEdgeRows(node) - связи узла: для группы - связи групп, для обычного узла - его рёбра.
function collectEdgeRows(node) {
  var rows = [];

  if (node.group) {
    // Режим группировки: связи двух групп одной пары считаем одной строкой с суммарным трафиком.
    var byPeer = {};
    graph.graphData().links.forEach(function (l) {
      var from = idOfLinkEnd(l.source);
      var to = idOfLinkEnd(l.target);
      if (from !== node.id && to !== node.id) return;

      var peer = from === node.id ? to : from;
      if (!byPeer[peer]) byPeer[peer] = { id: peer, traffic: 0, sum: true };
      byPeer[peer].traffic += trafficOf(l.traffic);
    });

    // Объект-словарь превращаем в список строк - порядок тот же, в каком встретились связи.
    Object.keys(byPeer).forEach(function (peer) { rows.push(byPeer[peer]); });
    return rows;
  }

  mapData.edges.forEach(function (e) {
    if (e.source !== node.id && e.target !== node.id) return;
    rows.push({ id: e.source === node.id ? e.target : e.source, traffic: e.traffic, sum: false });
  });
  return rows;
}

// --- Мелочи для инспектора ----------------------------------------------

// setText(id, value) - ставит текст в элемент, если элемент есть.
function setText(id, value) {
  var el = document.getElementById(id);
  if (el) el.textContent = value;
}

// showBlock(id, show) - показывает/скрывает блок параметров классом .hidden.
function showBlock(id, show) {
  var el = document.getElementById(id);
  if (!el) return;
  el.classList.toggle('hidden', !show);
}

// typeLabel(kind) - человеческий тип узла для панели.
function typeLabel(kind) {
  if (kind === 'host') return 'Сервер';
  if (kind === 'node') return 'Контейнер';
  if (kind === 'group') return 'Сервер (группа)';
  if (kind === 'datacenter') return 'ЦОД (группа)';
  return 'Узел';
}

// setStatusBadge(status) - бейдж статуса в инспекторе с человеческим текстом.
function setStatusBadge(status) {
  var el = document.getElementById('inspector-status');
  if (!el) return;
  el.className = 'status-badge status-' + (status || 'unknown');
  el.textContent = statusLabel(status);
}

// statusLabel(status) - подпись статуса для панели.
function statusLabel(status) {
  if (status === 'active') return 'ACTIVE';
  if (status === 'dead') return 'DEAD';
  return 'UNKNOWN';
}

// numberOrNull(value) - число или null: метрики могут прийти как null (правило контракта).
function numberOrNull(value) {
  return typeof value === 'number' ? value : null;
}

// formatPercent(value) - процент для панели: null/undefined -> "н/д" (правило контракта).
function formatPercent(value) {
  if (typeof value !== 'number' || isNaN(value)) return 'н/д';
  return Math.round(value) + '%';
}

// formatTraffic(bytes) - байт/с в МБ/с для панели; null -> "н/д".
function formatTraffic(bytes) {
  if (typeof bytes !== 'number' || isNaN(bytes)) return 'н/д';
  return (bytes / 1000000).toFixed(2) + ' МБ/с';
}

// formatLastActive(iso) - когда узел отвечал последний раз: "N ч назад" или "—".
function formatLastActive(iso) {
  if (!iso) return '—';
  var then = new Date(iso);
  if (isNaN(then.getTime())) return '—';

  var hours = Math.floor((Date.now() - then.getTime()) / 3600000);
  if (hours < 1) return 'только что';
  return hours + ' ч назад';
}

// countContainers(hostId) - сколько контейнеров живёт на сервере (одна цифра в инспекторе).
function countContainers(hostId) {
  var count = 0;
  for (var i = 0; i < mapData.nodes.length; i++) {
    if (mapData.nodes[i].host_id === hostId) count += 1;
  }
  return String(count);
}

// --- Обработчики интерфейса ---------------------------------------------

// Смена группировки перестраивает граф с нуля.
var groupSelect = document.getElementById('group-by');
if (groupSelect) {
  groupSelect.addEventListener('change', function () {
    rebuild();
  });
}

// Поиск: ждём 150 мс после последней буквы, чтобы не пересчитывать на каждый символ.
var searchInput = document.getElementById('search-input');
if (searchInput) {
  searchInput.addEventListener('input', function () {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      applySearch(currentSearchText());
    }, 150);
  });

  // Esc очищает поиск и возвращает полную карту.
  searchInput.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      searchInput.value = '';
      applySearch('');
    }
  });
}

// Кнопка закрытия инспектора.
var closeInspectorBtn = document.getElementById('btn-close-inspector');
if (closeInspectorBtn) {
  closeInspectorBtn.addEventListener('click', closeInspector);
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

// Наружу для отладки и проверки из консоли браузера.
window.graphInstance = graph;
window.findHits = findHits;
window.applySearch = applySearch;
window.openInspectorById = function (id) {
  var nodes = graphNodesOfCurrentView();
  for (var i = 0; i < nodes.length; i++) {
    if (nodes[i].id === id) { openInspector(nodes[i]); return true; }
  }
  return false;
};