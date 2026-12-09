// graph.js - карта сети в #graph через 3d-force-graph: отрисовка, группировка, поиск, инспектор.
// Данные приходят из data-filters.js вызовом window.updateGraph(data) по формату КОНТРАКТ.md v0.3.

// Цвета. unknown - серый, а не красный (правило контракта).
var STATUS_COLORS = { active: '#00A62F', dead: '#E92E4A', unknown: '#8A8C98' };
var TRAFFIC_COLORS = { normal: '#00A62F', warn: '#FF5A00', crit: '#E92E4A', none: '#2C2D33' };

// Размеры шариков: сервер крупнее контейнера, чтобы его было видно среди тысяч узлов.
var HOST_SIZE = 14, NODE_SIZE = 2;
// Пороги, если в файле нет thresholds.
var DEFAULT_THRESHOLDS = { traffic_warn: 10000000, traffic_crit: 50000000 };

// Подсветка поиска: найденное белым, остальное гасим, а не удаляем - граф не пересобирается.
var HIT_COLOR = '#FFFFFF', DIM_COLOR = '#2C2D33', DIM_LINK_COLOR = '#24252C';

// Фильтры из левой панели: data-filters.js их не передаёт, поэтому граф читает чекбоксы сам.
var FILTER_SHOW_HOSTS = 'filter-show-hosts';       // показывать серверы
var FILTER_HIDE_TRAFFIC = 'filter-hide-traffic';   // не показывать разницу в трафике

// «Скрыть трафик»: все линии одного серого цвета и фоновой толщины.
var NEUTRAL_LINK_COLOR = '#3A3D46', FIXED_LINK_WIDTH = 0.4;
var DEFAULT_LINK_WIDTH = 0.8;   // толщина, когда трафик показываем

// fullData - полный файл без фильтра «Серверы», mapData - то, что реально рисуем.
// Два хранилища нужны, чтобы data-filters.js, приславший пустые nodes, не стёр данные навсегда.
var fullData = { hosts: [], nodes: [], edges: [], alerts: [], thresholds: DEFAULT_THRESHOLDS };
var mapData = { hosts: [], nodes: [], edges: [], alerts: [], thresholds: DEFAULT_THRESHOLDS };
var hostById = {};        // id сервера -> сервер
var currentGroupMode = 'none';   // режим, по которому граф собран сейчас
var currentHits = null;   // найденные id; null - поиск пустой
var searchTimer = null;   // задержка поиска при вводе, чтобы не искать на каждую букву

// Граф создаём один раз при загрузке страницы, а updateGraph только меняет данные.
var graph = ForceGraph3D()(document.getElementById('graph'))
  .backgroundColor('#14141A')
  // 30 тиков прогрева и 120 остывания: 2-3 тыс. узлов успевают устояться, дальше уже тормоза.
  .warmupTicks(30)
  .cooldownTicks(120)
  // Цвет и размер задаём функциями - дешевле, чем свои 3D-объекты.
  .nodeColor(nodeColor)
  .nodeVal(nodeSize)
  .nodeLabel(function (n) { return n.label; })
  .linkColor(linkColor)
  .linkWidth(DEFAULT_LINK_WIDTH)   // толще в 3D - цилиндры роняют fps; с фильтром толщину меняет rebuild
  .linkDirectionalParticles(0)
  .enableNodeDrag(false)
  .onNodeClick(openInspector);

// updateGraph(data) - принимает файл состояния по КОНТРАКТ.md v0.3 и перерисовывает граф.
// data-filters.js вызывает её при каждой загрузке и при фильтрах (там серверы не фильтруются).
window.updateGraph = function (data) {
  data = data || {};                        // вызов без аргумента не должен падать
  fullData.thresholds = data.thresholds || DEFAULT_THRESHOLDS;
  fullData.hosts = data.hosts || [];
  fullData.nodes = data.nodes || [];
  fullData.edges = data.edges || [];
  fullData.alerts = data.alerts || [];

  hostById = {};
  fullData.hosts.forEach(function (h) { hostById[h.id] = h; });

  currentHits = null;                       // старый поиск к новым данным не относится
  closeInspector();
  rebuild();
};

// rebuild() - строит узлы и рёбра под текущий режим #group-by и отдаёт их графу.
function rebuild() {
  var select = document.getElementById('group-by');
  currentGroupMode = (select && select.value) || 'host';

  mapData = filterServers(fullData);        // текущие данные с учётом чекбокса «Серверы»

  var view = currentGroupMode === 'none' ? buildFlatData() : buildGroupedData(currentGroupMode);
  fitSize();                                // канвас под текущий размер окна

  // После graphData библиотека держит старые материалы и радиусы - передаём функции заново,
  // иначе группы остаются того же размера и цвета, что и обычные узлы.
  graph.nodeColor(nodeColor).nodeVal(nodeSize).nodeThreeObject(nodeObject);
  graph.linkColor(linkColor);
  graph.linkWidth(linkWidth);
  graph.graphData({ nodes: view.nodes, links: view.links });
  applySearch(currentSearchText());         // поиск применяем к новым данным заново
}

// isChecked(id) - состояние чекбокса левой панели; фильтра на странице нет - считаем включённым.
function isChecked(id) {
  var box = document.getElementById(id);
  return !box || box.checked !== false;
}

// hideTrafficOn() - включён ли фильтр «Скрыть трафик» (галочка стоит -> трафик скрыт).
function hideTrafficOn() {
  return isChecked(FILTER_HIDE_TRAFFIC);
}

// filterServers(data) - убирает серверы из данных, если снят чекбокс «Серверы».
// Контейнер скрытого сервера тоже убираем (он висел бы в пустоте), а с ним и его рёбра.
function filterServers(data) {
  if (isChecked(FILTER_SHOW_HOSTS)) return data;

  var hosts = [], nodes = [], edges = [];
  var hiddenHostIds = {};
  data.hosts.forEach(function (h) { hiddenHostIds[h.id] = true; });

  data.nodes.forEach(function (n) {
    if (!hiddenHostIds[n.host_id]) nodes.push(n);   // контейнер живёт на видимом сервере
  });

  var visibleIds = {};
  nodes.forEach(function (n) { visibleIds[n.id] = true; });

  data.edges.forEach(function (e) {
    if (visibleIds[e.source] && visibleIds[e.target]) edges.push(e);
  });

  return { hosts: hosts, nodes: nodes, edges: edges, alerts: data.alerts, thresholds: data.thresholds };
}

// fitSize() - подгоняет холст под место, которое графу реально оставили панели.
// Ширины панелей берём их желаемые (из CSS), а не текущие: текущие уже сжаты раздутым canvas-
// поэтому считаем по Lpanel 240 + Rpanel 260 (или 0, если инспектор скрыт).
function fitSize() {
  var row = document.querySelector('.workspace');
  var left = document.querySelector('.Lpanel');
  var right = document.querySelector('.Rpanel');
  var rightW = (right && !right.classList.contains('hidden')) ? 260 : 0;

  var w = row.clientWidth - (left ? 240 : 0) - rightW;
  if (w > 0) graph.width(w).height(row.clientHeight);
}

// buildFlatData() - каждый сервер и каждый контейнер отдельным узлом (как в графе v1).
function buildFlatData() {
  var nodes = mapData.hosts.map(function (h) {
    return {
      id: h.id, kind: 'host', status: h.status || 'unknown', raw: h,
      searchText: textOf([h.id, h.datacenter]),
      label: 'СЕРВЕР: ' + h.id + ' (ЦОД ' + (h.datacenter || '—') + ')'
    };
  });

  mapData.nodes.forEach(function (n) {
    nodes.push({
      id: n.id, kind: 'node', status: n.status || 'unknown', raw: n,
      searchText: textOf([n.id, n.name, n.host_id, n.service_group, n.vm_id]),
      label: (n.name || n.id) + ', хост: ' + (n.host_id || '—')
    });
  });

  var links = mapData.edges.map(function (e) {
    return { source: e.source, target: e.target, traffic: e.traffic, color: trafficColor(e.traffic) };
  });

  return { nodes: nodes, links: links };
}

// buildGroupedData(mode) - сворачивает контейнеры в группы: "host" - по хостам, "datacenter" - по ЦОДам.
// Рёбра считаются уже между группами, а не между контейнерами.
// Работает по fullData: снятый чекбокс «Серверы» меняет метрики группы, но не сами группы.
function buildGroupedData(mode) {
  var showHosts = isChecked(FILTER_SHOW_HOSTS);
  var groups = {}, nodes = [], pairs = {}, usedIds = {};

  // Ключ группы: по хостам - id сервера, по ЦОДам - название ЦОДа.
  function keyOf(hostId, datacenter) {
    return mode === 'datacenter' ? (datacenter || 'Без ЦОДа') : hostId;
  }

  // group(key) - находит группу по ключу или создаёт новую и её узел на карте.
  function group(key) {
    if (groups[key]) return groups[key];

    var id = (mode === 'datacenter' ? 'dc:' : 'host:') + key;
    while (usedIds[id]) id += '·';          // id не должен совпасть с id настоящего узла или другой группой
    usedIds[id] = true;

    var g = {
      id: id, key: key, mode: mode, items: [], hostIds: [], itemsCount: 0, hiddenCount: 0,
      hasDead: false, hasActive: false, cpuSum: 0, cpuCount: 0, ramSum: 0, ramCount: 0
    };
    groups[key] = g;
    nodes.push({ id: id, kind: mode === 'datacenter' ? 'datacenter' : 'group', status: 'unknown', group: g, label: key });
    return g;
  }

  // Суммируем метрику: null пропускаем, чтобы «нет данных» не превратилось в 0.
  // skip - элемент скрыт фильтром: считаем его отдельно, чтобы группа без него не исчезла.
  function addMetrics(g, item, isHost, skip) {
    if (skip) { g.hiddenCount += 1; return; }
    g.itemsCount += 1;
    if (item.status === 'dead') g.hasDead = true;
    if (item.status === 'active') g.hasActive = true;
    if (typeof item.cpu === 'number') { g.cpuSum += item.cpu; g.cpuCount += 1; }
    if (typeof item.ram === 'number') { g.ramSum += item.ram; g.ramCount += 1; }
    if (isHost) g.hostIds.push(item.id); else g.items.push(item);
  }

  // 1. Серверы и 2. их контейнеры сворачиваем в общую группу.
  // При снятом чекбоксе «Серверы» сервер не идёт в метрики, но порождает группу для контейнеров.
  fullData.hosts.forEach(function (h) {
    addMetrics(group(keyOf(h.id, h.datacenter)), h, true, !showHosts);
  });

  fullData.nodes.forEach(function (n) {
    var host = hostById[n.host_id];
    var key = keyOf(n.host_id || 'Без хоста', host && host.datacenter);
    addMetrics(group(key), n, false, false);  // сервера нет в hosts - группа создастся и без него
  });

  // 3. Рёбра: суммируем трафик между группами; связи внутри одной группы на карте не рисуем.
  fullData.edges.forEach(function (e) {
    var from = keyOfInEdge(e.source), to = keyOfInEdge(e.target);
    if (!from || !to || from === to) return;

    var pair = from + '|' + to;
    pairs[pair] = pairs[pair] || { source: group(from).id, target: group(to).id, traffic: 0 };
    pairs[pair].traffic += (typeof e.traffic === 'number' && e.traffic > 0) ? e.traffic : 0;
  });

  // keyOfInEdge(id) - в какую группу попадёт id из edges (там бывает и контейнер, и сервер).
  function keyOfInEdge(id) {
    var node = fullData.nodes.find(function (x) { return x.id === id; });
    var host = node ? hostById[node.host_id] : hostById[id];
    if (!node && !host) return null;        // связь с несуществующим узлом просто не рисуем
    return keyOf(node ? node.host_id : id, host && host.datacenter);
  }

  // 4. Итог: пустые группы не рисуем, у остальных статус (dead важнее active), средние метрики и подпись.
  var drawn = nodes.filter(function (x) { return x.group.itemsCount > 0; });
  drawn.forEach(function (node) {
    var g = node.group;
    g.status = g.hasDead ? 'dead' : (g.hasActive ? 'active' : 'unknown');
    g.cpu = g.cpuCount ? Math.round(g.cpuSum / g.cpuCount) : null;
    g.ram = g.ramCount ? Math.round(g.ramSum / g.ramCount) : null;

    node.status = g.status;
    node.label = g.key + ' (' + (mode === 'datacenter' ? 'ЦОД' : 'сервер') + ', узлов: ' + g.itemsCount + ')';
  });
  var drawnIds = {};
  drawn.forEach(function (node) { drawnIds[node.id] = true; });

  var links = Object.keys(pairs).map(function (k) { return pairs[k]; })
    .filter(function (p) { return drawnIds[p.source] && drawnIds[p.target]; })
    .map(function (p) {
      return {
        source: p.source, target: p.target, traffic: p.traffic,
        color: trafficColor(p.traffic), sum: true   // трафик ребра - сумма связей внутри групп
      };
    });

  return { nodes: drawn, links: links };
}

// textOf(parts) - строка для поиска: все части в нижнем регистре, null пропускаем.
function textOf(parts) {
  return parts
    .filter(function (p) { return p !== null && p !== undefined && p !== ''; })
    .map(function (p) { return String(p).toLowerCase(); })
    .join(' ');
}

// trafficColor(traffic) - цвет линии по трафику в байт/с: null -> нет трафика, дальше по порогам файла.
function trafficColor(traffic) {
  var t = mapData.thresholds;
  if (typeof traffic !== 'number' || traffic <= 0) return TRAFFIC_COLORS.none;
  if (traffic < t.traffic_warn) return TRAFFIC_COLORS.normal;
  if (traffic < t.traffic_crit) return TRAFFIC_COLORS.warn;
  return TRAFFIC_COLORS.crit;
}

// --- Поиск ---------------------------------------------------------------

// currentSearchText() - что введено в #search-input, в нижнем регистре.
function currentSearchText() {
  var input = document.getElementById('search-input');
  return input && input.value ? input.value.trim().toLowerCase() : '';
}

// findHits(query) - id узлов на карте, подходящих под запрос.
// Ищем по всем узлам файла, а отмечаем на карте только то, что реально нарисовано:
// скрытое фильтром (серверы, контейнеры скрытых серверов) не подсвечиваем.
function findHits(query) {
  var q = query.trim().toLowerCase();
  if (!q) return [];

  var matchedHosts = fullData.hosts
    .filter(function (h) { return textOf([h.id, h.datacenter]).indexOf(q) !== -1; })
    .map(function (h) { return h.id; });

  var matchedNodes = fullData.nodes
    .filter(function (n) { return textOf([n.id, n.name, n.host_id, n.service_group, n.vm_id]).indexOf(q) !== -1; })
    .map(function (n) { return n.id; });

  var drawnIds = {};   // что сейчас есть на экране
  graph.graphData().nodes.forEach(function (node) { drawnIds[node.id] = true; });

  function isDrawn(id) { return drawnIds[id] === true; }

  return graph.graphData().nodes.filter(function (node) {
    if (!node.group) {
      var found = matchedHosts.indexOf(node.id) !== -1 || matchedNodes.indexOf(node.id) !== -1;
      return found && isDrawn(node.id);
    }
    return node.group.hostIds.some(function (id) { return matchedHosts.indexOf(id) !== -1; }) ||
           node.group.items.some(function (n) { return matchedNodes.indexOf(n.id) !== -1; });
  }).map(function (node) { return node.id; });
}

// applySearch(query) - подсвечивает найденное; пустой запрос возвращает карту в обычный цвет.
function applySearch(query) {
  currentHits = query ? findHits(query) : null;

  // Передаём функции цвета заново: иначе библиотека рисует старые материалы и подсветка не видна.
  graph.nodeColor(nodeColor).linkColor(linkColor);

  if (!currentHits || !currentHits.length) return;

  // Камеру подводим к первому найденному, но не вплотную: дистанция растёт с размером карты.
  var target = graph.graphData().nodes.find(function (n) { return n.id === currentHits[0]; });
  if (!target || typeof target.x !== 'number') return;    // узел ещё не разложен - камеру не трогаем

  var dist = 300 + 120 * Math.cbrt(Math.max(1, graph.graphData().nodes.length));
  var len = Math.sqrt(target.x * target.x + target.y * target.y + target.z * target.z) || 1;
  var r = 1 + dist / len;

  graph.cameraPosition({ x: target.x * r, y: target.y * r, z: target.z * r }, target, 800);
}

// isHitId(id) - есть ли id среди найденного (массив маленький, обычный indexOf).
function isHitId(id) {
  return currentHits ? currentHits.indexOf(id) !== -1 : false;
}

// idOfLinkEnd(end) - у ребра source/target бывает и id (строка), и объект узла.
function idOfLinkEnd(end) {
  return (end && typeof end === 'object') ? end.id : end;
}

// --- Цвет и размер узлов ------------------------------------------------

// nodeColor(node) - найденное белым, остальное погашено; без поиска - цвет статуса.
function nodeColor(node) {
  if (!currentHits) return STATUS_COLORS[node.status] || STATUS_COLORS.unknown;
  return isHitId(node.id) ? HIT_COLOR : DIM_COLOR;
}

// linkColor(link) - при поиске гаснет всё, что не касается найденных узлов;
// при «Скрыть трафик» все линии одного серого цвета.
function linkColor(link) {
  if (currentHits) {
    return (isHitId(idOfLinkEnd(link.source)) || isHitId(idOfLinkEnd(link.target))) ? link.color : DIM_LINK_COLOR;
  }
  return hideTrafficOn() ? NEUTRAL_LINK_COLOR : link.color;
}

// linkWidth(link) - «Скрыть трафик» включает одинаковую тонкую толщину, иначе фоновая.
// Разницу в трафике показываем цветом, поэтому толщина одна на весь граф.
function linkWidth() {
  return hideTrafficOn() ? FIXED_LINK_WIDTH : DEFAULT_LINK_WIDTH;
}

// nodeObject(node) - возвращаем null: библиотека рисует свой шар.
// Свою 3D-обводку не строим: в локальном 3d-force-graph.min.js нет глобального THREE,
// а классы внутри бандла минифицированы (Kr, Vs) - опираться на них нельзя.
// Серверы отличаем размером (HOST_SIZE) и префиксом «СЕРВЕР» в подписи узла.
function nodeObject() {
  return null;
}

// nodeSize(node) - радиус шарика: ЦОД крупнее группы, группа крупнее сервера, контейнер мелкий.
function nodeSize(node) {
  if (node.kind === 'datacenter') return HOST_SIZE * 2.2;
  if (node.kind === 'group') return HOST_SIZE * 1.9;   // группа заметно крупнее отдельного сервера
  return node.kind === 'host' ? HOST_SIZE : NODE_SIZE;
}

// --- Инспектор узла ------------------------------------------------------

// openInspector(node) - клик по узлу: заполняет и показывает правую панель.
function openInspector(node) {
  if (!node) return;

  var isGroup = node.kind === 'group' || node.kind === 'datacenter';
  var raw = node.raw || {};
  var host = raw.host_id ? hostById[raw.host_id] : null;

  setText('inspector-name', node.label || node.id);
  setText('param-type', { host: 'Сервер', node: 'Контейнер', group: 'Сервер (группа)', datacenter: 'ЦОД (группа)' }[node.kind]);

  var badge = document.getElementById('inspector-status');
  if (badge) {
    badge.className = 'status-badge status-' + (node.status || 'unknown');
    badge.textContent = (node.status || 'unknown').toUpperCase();
  }

  // null -> «н/д» (правило контракта: нет данных - это не 0).
  setText('inspector-cpu', fmtPercent(isGroup ? node.group.cpu : raw.cpu));
  setText('inspector-ram', fmtPercent(isGroup ? node.group.ram : raw.ram));

  showBlock('params-host', node.kind === 'host');
  showBlock('params-node', node.kind === 'node');

  if (node.kind === 'host') {
    setText('param-datacenter', raw.datacenter || '—');
    setText('param-containers-count', mapData.nodes.filter(function (n) { return n.host_id === raw.id; }).length);
  }
  if (node.kind === 'node') {
    setText('param-host', raw.host_id || '—');
    setText('param-vm', raw.vm_id || '—');
    setText('param-group', raw.service_group || '—');
    setText('param-last-active', fmtLastActive(raw.last_active_at || (host && host.last_active_at)));
  }

  fillAlerts(node);
  fillEdges(node);
  document.getElementById('inspector').classList.remove('hidden');   // .hidden есть в style.css
}

// closeInspector() - скрывает панель классом .hidden.
function closeInspector() {
  document.getElementById('inspector').classList.add('hidden');
}

// fillAlerts(node) - тревоги по самому узлу, его серверу и (у группы) по всем узлам внутри.
function fillAlerts(node) {
  var box = document.getElementById('inspector-alert');
  var ids = [node.id];

  if (node.kind === 'node') ids.push(node.raw.host_id);
  if (node.group) {
    node.group.items.forEach(function (n) { ids.push(n.id, n.host_id); });
    ids = ids.concat(node.group.hostIds);
  }

  var found = mapData.alerts.filter(function (a) { return ids.indexOf(a.target_id) !== -1; });
  box.classList.toggle('hidden', found.length === 0);
  if (found.length) {
    setText('inspector-alert-text', found.map(function (a) { return a.message || a.type; }).join('; '));
  }
}

// fillEdges(node) - связи узла с трафиком в МБ/с (в файле трафик в байт/с).
function fillEdges(node) {
  var list = document.getElementById('inspector-edges');
  var rows = [];

  if (node.group) {
    // Связи групп суммируем по паре: у двух групп одна итоговая линия.
    var byPeer = {};
    graph.graphData().links.forEach(function (l) {
      var from = idOfLinkEnd(l.source), to = idOfLinkEnd(l.target);
      if (from !== node.id && to !== node.id) return;
      var peer = from === node.id ? to : from;
      byPeer[peer] = (byPeer[peer] || 0) + (typeof l.traffic === 'number' ? l.traffic : 0);
    });
    rows = Object.keys(byPeer).map(function (peer) { return { id: peer, traffic: byPeer[peer], sum: true }; });
  } else {
    mapData.edges.forEach(function (e) {
      if (e.source === node.id) rows.push({ id: e.target, traffic: e.traffic });
      if (e.target === node.id) rows.push({ id: e.source, traffic: e.traffic });
    });
  }

  list.innerHTML = '';
  if (!rows.length) {
    list.innerHTML = '<li class="edges-empty">Нет данных о связях</li>';
    return;
  }

  // Первые 50: у хаба связей тысячи, панель от них не должна вешать страницу.
  rows.slice(0, 50).forEach(function (row) {
    var li = document.createElement('li');
    li.textContent = (row.sum ? '→ ' : '') + row.id + ' — ' + fmtTraffic(row.traffic);
    list.appendChild(li);
  });
}

// --- Мелочи для инспектора ----------------------------------------------

// setText(id, value) - ставит текст, если элемент есть на странице.
function setText(id, value) {
  var el = document.getElementById(id);
  if (el) el.textContent = value;
}

// showBlock(id, show) - показывает или прячет блок параметров.
function showBlock(id, show) {
  document.getElementById(id).classList.toggle('hidden', !show);
}

// fmtPercent(value) - процент для панели; null/не число -> «н/д».
function fmtPercent(value) {
  return (typeof value === 'number' && !isNaN(value)) ? Math.round(value) + '%' : 'н/д';
}

// fmtTraffic(bytes) - байт/с в МБ/с; null -> «н/д».
function fmtTraffic(bytes) {
  return (typeof bytes === 'number' && !isNaN(bytes)) ? (bytes / 1000000).toFixed(2) + ' МБ/с' : 'н/д';
}

// fmtLastActive(iso) - сколько часов узел молчит; пустое или битое время -> «—».
function fmtLastActive(iso) {
  var then = new Date(iso);
  if (isNaN(then.getTime())) return '—';
  var hours = Math.floor((Date.now() - then.getTime()) / 3600000);
  return hours < 1 ? 'только что' : hours + ' ч назад';
}

// --- Обработчики интерфейса ---------------------------------------------

// Смена группировки перестраивает граф с нуля.
document.getElementById('group-by').addEventListener('change', rebuild);

// Поиск: ждём 150 мс после последней буквы, Esc очищает.
var searchInput = document.getElementById('search-input');
searchInput.addEventListener('input', function () {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(function () { applySearch(currentSearchText()); }, 150);
});
searchInput.addEventListener('keydown', function (event) {
  if (event.key === 'Escape') {
    searchInput.value = '';
    applySearch('');
  }
});

document.getElementById('btn-close-inspector').addEventListener('click', closeInspector);

// Чекбоксы «Серверы» и «Скрыть трафик» пересобирают граф из уже загруженного файла.
[FILTER_SHOW_HOSTS, FILTER_HIDE_TRAFFIC].forEach(function (id) {
  var box = document.getElementById(id);
  if (box) box.addEventListener('change', rebuild);
});

// setMode(dimension) - переключает 2D/3D и переносит класс .active на нужную кнопку.
function setMode(dimension) {
  // В 1.80 переключение размерности - только numDimensions(2|3): он сам убирает/возвращает ось z.
  graph.numDimensions(dimension);
  document.getElementById('btn-mode-2d').classList.toggle('active', dimension === 2);
  document.getElementById('btn-mode-3d').classList.toggle('active', dimension === 3);
}

document.getElementById('btn-mode-2d').addEventListener('click', function () { setMode(2); });
document.getElementById('btn-mode-3d').addEventListener('click', function () { setMode(3); });

graph.numDimensions(3);   // стартовый режим 3D (в index.html у кнопки 3D уже .active)

// При изменении окна холст тоже должен подрасти/поджаться.
window.addEventListener('resize', fitSize);
fitSize();

// Наружу - для отладки и проверки из консоли браузера.
window.graphInstance = graph;
window.findHits = findHits;
window.applySearch = applySearch;
window.openInspectorById = function (id) {
  var node = graph.graphData().nodes.find(function (n) { return n.id === id; });
  if (node) openInspector(node);
  return !!node;
};