// graph.js - карта сети в #graph через 3d-force-graph: отрисовка, группировка, поиск, инспектор.
// Данные приходят из data-filters.js вызовом window.updateGraph(data) по формату КОНТРАКТ.md v0.3.

// Цвета по виду узла (активный): ЦОД фиолетовый, сервер синий, контейнер зелёный.
var NODE_KIND_COLORS = { datacenter: '#A855F7', host: '#417DF7', node: '#00A62F', group: '#417DF7' };
// Статус сильнее вида: мёртвый красный, unknown - серый и не красный (правило контракта).
var STATUS_COLORS = { dead: '#E92E4A', unknown: '#8A8C98' };
// Трафик по порогам: нет - серый, норма - зелёный, средняя - оранжевая, перегрузка - красная.
var TRAFFIC_COLORS = { none: '#2C2D33', normal: '#00A62F', warn: '#FF9137', crit: '#E92E4A' };

// Тёмная тема - цвета style.css. В светлой меняются только серые: #2C2D33 и #3A3D46
// на #F6F7F9 почти не видны, поэтому берём --line-none из светлой темы style.css.
var LIGHT_BG = '#F6F7F9', DARK_BG = '#14141A';
var THEME_COLORS = {
  dark: { none: '#2C2D33', neutral: '#3A3D46', dim: '#2C2D33', dimLink: '#24252C', hit: '#FFFFFF' },
  light: { none: '#A5A7B0', neutral: '#C3C5CC', dim: '#D6D8DE', dimLink: '#DFE1E6', hit: '#14141A' }
};

// Толщина линий по трафику - только в режимах группировки: в «По ЦОДам» рёбер единицы,
// в «По хостам» - сотни. В плоском виде толщина одна: 3000 рёбер-цилиндров роняют fps.
var WIDTH_DATACENTER = { normal: 0.8, warn: 1.8, crit: 2.6 };
var WIDTH_HOST = { normal: 0.8, warn: 1.2, crit: 1.6 };

// Скрытые связи «сервер - контейнер» для плоского вида.
// ВАЖНО: толщина линии на физику не влияет (это только вид), поэтому стягивает
// контейнеры к серверу не ширина, а сила пружины - её задаёт setupForces() ниже.
var HIDDEN_LINK_WIDTH = 0.2;
// У сервера-хаба сотни связей, и физика от них может встать, поэтому на очень больших
// файлах пружины не строим вовсе. Лимит по id раньше был 1200 и молча оставлял
// половину контейнеров на полном моке (3000 узлов) без пружин - это и была «каша».
// TODO(доделать): выше HIDDEN_NODES_LIMIT пружин нет и гроздей тоже - поведение не проверено.
var HIDDEN_NODES_LIMIT = 3500;
// Физика: короткая и сильная пружина «контейнер - свой сервер», слабая и длинная у трафика.
// Числа подобраны замером на полном моке (3100 узлов, 100 серверов): 2D - кольцо контейнеров
// медианно 37 вокруг сервера при радиусе облака ~2360, 3D - медиана 20, радиус 945, 85 fps.
var HIDDEN_LINK_DISTANCE = 30, TRAFFIC_LINK_DISTANCE = 90;
var HIDDEN_LINK_STRENGTH = 1, TRAFFIC_LINK_STRENGTH = 0.03;
// Отталкивание между узлами: без него контейнеры соседних серверов слипаются в одно пятно.
var CHARGE_STRENGTH = -14;

// Размеры шариков: сервер крупнее контейнера, чтобы его было видно среди тысяч узлов.
var HOST_SIZE = 14, NODE_SIZE = 2;
// Пороги, если в файле нет thresholds.
var DEFAULT_THRESHOLDS = { traffic_warn: 10000000, traffic_crit: 50000000 };

// Найденное выделяем, остальное гасим, а не удаляем - граф не пересобирается.
// Сами цвета зависят от темы: в светлой белая подсветка не видна, а #2C2D33 не гасит.
var HIT_COLOR = THEME_COLORS.dark.hit, DIM_COLOR = THEME_COLORS.dark.dim, DIM_LINK_COLOR = THEME_COLORS.dark.dimLink;

// Фильтры из левой панели: data-filters.js их не передаёт, поэтому граф читает чекбоксы сам.
var FILTER_SHOW_HOSTS = 'filter-show-hosts';       // показывать серверы
var FILTER_HIDE_TRAFFIC = 'filter-hide-traffic';   // не показывать разницу в трафике

// «Скрыть трафик»: все линии одного серого цвета и фоновой толщины.
var NEUTRAL_LINK_COLOR = THEME_COLORS.dark.neutral, FIXED_LINK_WIDTH = 0.4;
var DEFAULT_LINK_WIDTH = 0.8;   // толщина, когда трафик показываем

// fullData - полный файл без фильтра «Серверы», mapData - то, что реально рисуем.
// Два хранилища нужны, чтобы data-filters.js, приславший пустые nodes, не стёр данные навсегда.
var fullData = { hosts: [], nodes: [], edges: [], alerts: [], thresholds: DEFAULT_THRESHOLDS, generated_at: null };
var mapData = { hosts: [], nodes: [], edges: [], alerts: [], thresholds: DEFAULT_THRESHOLDS, generated_at: null };
var hostById = {};        // id сервера -> сервер
var nodeById = {};        // id контейнера -> контейнер (поиск и инспектор без перебора массива)
var currentGroupMode = 'none';   // режим, по которому граф собран сейчас
var currentHits = null;   // найденные id; null - поиск пустой
var searchTimer = null;   // задержка поиска при вводе, чтобы не искать на каждую букву
var currentTheme = 'dark';   // тема графа: dark/light; index.html по умолчанию ставит body.theme-light
var firstPaintDone = false;   // первый кадр после розыгрыша физики уже был - тогда досчитываем 30 тиков

// Раскрытие по двойному клику (Граф v4). Храним только раскрытое: свёрнутое - это состояние по умолчанию.
var expandedDc = {};      // ключ ЦОДа -> true: у ЦОДа видны его серверы
var expandedHost = {};    // id сервера -> true: у сервера видны его контейнеры
// Плоский вид («Без группировки») открывается со всеми контейнерами, поэтому помним СВЁРНУТЫЕ серверы:
// пустой список = развёрнуто всё, и новый сервер в следующем файле тоже будет развёрнут.
var collapsedHost = {};   // id сервера -> true: его контейнеры в плоском виде спрятаны
// mountedView - на карте нарисован текущий fullData. Автообновление с тем же составом тогда
// ничего не пересобирает; смена режима или фильтра ставит false, и следующая загрузка перестроит граф.
var mountedView = false;
var mountedHideTraffic = false;   // состояние фильтра «Скрыть трафик» на момент отрисовки
var mountedShowHosts = true;      // состояние фильтра «Серверы» на момент отрисовки
// Клик по узлу ждёт 250 мс: за это время может прийти второй клик, а он уже двойной (раскрытие).
var CLICK_DELAY = 250;
var clickTimer = null;    // таймер одиночного клика
var pendingNode = null;   // узел, по которому ждём решения: клик это или двойной клик
// selectedNodeId - узел, панель которого сейчас открыта. Зачем глобально: data-filters.js перечитывает
// state.json каждые 10 секунд, updateGraph пересобирает граф, и без запомненного id панель захлопывалась бы.
var selectedNodeId = null;

// Граф создаём один раз при загрузке страницы, а updateGraph только меняет данные.
// warmupTicks/cooldownTicks - ленивые функции: библиотека зовёт их в момент пересборки,
// иначе 150 тиков считаются ещё при пустых данных и первый кадр рисует неразложенный граф.
var graph = ForceGraph3D()(document.getElementById('graph'))
  .backgroundColor(initialBackground())
  // 30 тиков прогрева и 120 остывания: 2-3 тыс. узлов успевают устояться, дальше уже тормоза.
  .warmupTicks(takeWarmupTicks)
  .cooldownTicks(takeCooldownTicks)
  .showNavInfo(false)      // без подсказки «Left-click: rotate...» внизу
  // Цвет и размер задаём функциями - дешевле, чем свои 3D-объекты.
  .nodeColor(nodeColor)
  .nodeVal(nodeSize)
  .nodeLabel(function (n) { return n.label; })
  // nodeThreeObject возвращает null: без этого флага библиотека рисует большой белый шар
  // вместо своего маленького шарика с нашими цветами.
  .nodeThreeObject(null)
  .nodeThreeObjectExtend(true)
  .linkColor(linkColor)
  .linkWidth(DEFAULT_LINK_WIDTH)   // в плоском виде одна толщина: 3000 рёбер-цилиндров роняют fps
  .linkVisibility(linkVisibility)  // скрытые связи физики не рисуем
  .linkDirectionalParticles(0)
  .enableNodeDrag(true)    // узлы можно перетаскивать мышкой; клик после перетаскивания библиотека не считает
  // Клик по узлу - не сразу инспектор: ждём 250 мс, вдруг это первая половина двойного клика (раскрытие).
  .onNodeClick(handleNodeClick);

// setupForces() - сила физики: контейнеры притягиваются к своему серверу, трафик держит слабо.
// Звать нужно ПОСЛЕ numDimensions: библиотека 1.80.3 в numDimensions любое число измерений
// переписывает силу charge на -60/-30 (numDimensions:{onChange → i.strength(...)}), и наши
// настройки иначе молча пропадают - это и была «каша» вместо гроздей вокруг серверов.
function setupForces() {
  graph.d3Force('link')
    .distance(function (l) { return l.hidden ? HIDDEN_LINK_DISTANCE : TRAFFIC_LINK_DISTANCE; })
    .strength(function (l) { return l.hidden ? HIDDEN_LINK_STRENGTH : TRAFFIC_LINK_STRENGTH; });

  // Отталкивание узлов: на 3000 контейнеров облако слишком раздувается, поэтому чуть мягче дефолта.
  var charge = graph.d3Force('charge');
  if (charge) charge.strength(CHARGE_STRENGTH);
}

// initialBackground() - фон по теме страницы: index.html помнит тему в localStorage и ставит класс body.
function initialBackground() {
  var light = document.body && document.body.classList && document.body.classList.contains('theme-light');
  return light ? LIGHT_BG : DARK_BG;
}

// takeWarmupTicks() - сколько тиков прогреть до первого кадра: укладываемся в 80 мс,
// остальное дорисовывает cooldownTicks - страница не должна замирать на загрузке.
function takeWarmupTicks() {
  var n = graph.graphData().nodes.length;
  return n > 1500 ? 5 : 30;
}

// takeCooldownTicks() - тики остывания; первые 30 считаются после первого кадра, дальше лимит общий.
function takeCooldownTicks() {
  var first = !firstPaintDone;
  firstPaintDone = true;
  return first ? 150 : 120;
}

// updateGraph(data) - принимает файл состояния по КОНТРАКТ.md v0.3 и перерисовывает граф.
// data-filters.js вызывает её при каждой загрузке и при фильтрах (там серверы не фильтруются).
window.updateGraph = function (data) {
  data = data || {};                        // вызов без аргумента не должен падать
  // Автообновление присылает файл каждые 10 секунд. Если состав узлов и связей тот же -
  // не пересобираем граф: раскрытие, места узлов и камера остаются как были.
  // Сравнивать только когда на карте уже этот же вид: после смены режима пересборка нужна.
  if (mountedView && currentGroupMode === currentMode() && sameHostsAndNodes(data) &&
      hideTrafficOn() === mountedHideTraffic && isChecked(FILTER_SHOW_HOSTS) === mountedShowHosts) {
    fullData.thresholds = data.thresholds || fullData.thresholds;   // пороги могли поменяться в бэкенде
    fullData.alerts = data.alerts || fullData.alerts;
    fullData.generated_at = data.generated_at || fullData.generated_at;
    return;
  }
  mountedView = false;                      // ниже rebuild() отрисует данные заново
  fullData.thresholds = data.thresholds || DEFAULT_THRESHOLDS;
  fullData.hosts = data.hosts || [];
  fullData.nodes = data.nodes || [];
  fullData.edges = data.edges || [];
  fullData.alerts = data.alerts || [];
  // whenMade - когда файл состояния создан: от него считается «молчит N ч», а не от часов браузера.
  fullData.generated_at = data.generated_at || null;

  hostById = {};
  fullData.hosts.forEach(function (h) { hostById[h.id] = h; });

  // Словарь узлов по id: поиск и инспектор не перебирают 2-3 тыс. элементов на каждый клик.
  nodeById = {};
  fullData.nodes.forEach(function (n) { nodeById[n.id] = n; });

  currentHits = null;                       // старый поиск к новым данным не относится
  // Раскрытие при автообновлении сохраняем: карта перечитывает state.json каждые 10 секунд,
  // и без этого раскрытие схлопывалось бы само. Убираем только то, чего в новом файле не стало.
  forgetMissingExpands();
  rebuild();
  // Панель узла переоткрываем уже на новых данных: в старом узле лежит old raw (прошлые cpu/ram).
  // Узла в новом файле нет - openInspectorById вернёт false, и панель честно закроется.
  if (selectedNodeId && !window.openInspectorById(selectedNodeId)) closeInspector();
};

// sameHostsAndNodes(data) - файл отличается от предыдущего только полями метрик и тревог.
// Тогда пересобирать граф незачем: узел, по которому кликнули, от перестройки теряет место на экране.
function sameHostsAndNodes(data) {
  if (signatureJson(data.hosts) !== signatureJson(fullData.hosts)) return false;
  if (signatureJson(data.nodes) !== signatureJson(fullData.nodes)) return false;
  if (signatureJson(data.edges) !== signatureJson(fullData.edges)) return false;
  return true;
}

// signatureJson(list) - сравнимое описание состава данных: поля идут по алфавиту, порядок узлов не важен.
// Порядок берём отсортированным: генератор может перемешать список, а карта от этого меняться не должна.
function signatureJson(list) {
  return (list || []).map(function (item) {
    return Object.keys(item || {}).sort().map(function (key) { return key + '=' + item[key]; }).join(';');
  }).sort().join('|');
}

// forgetMissingExpands() - забыть раскрытые узлы, которых нет в новом файле.
// ЦОД без серверов и сервер без контейнеров раскрывать нечего - держать их в памяти бессмысленно.
function forgetMissingExpands() {
  var dcKeys = {}, hostIds = {};
  fullData.hosts.forEach(function (h) {
    dcKeys[h.datacenter || 'Без ЦОДа'] = true;
    hostIds[h.id] = true;
  });
  // Группа «Без хоста» и сервер без контейнеров: в плоском виде раскрывать их нечем.
  fullData.nodes.forEach(function (n) { if (n.host_id) hostIds[n.host_id] = true; });

  Object.keys(expandedDc).forEach(function (key) { if (!dcKeys[key]) delete expandedDc[key]; });
  Object.keys(expandedHost).forEach(function (id) { if (!hostIds[id]) delete expandedHost[id]; });
  Object.keys(collapsedHost).forEach(function (id) { if (!hostIds[id]) delete collapsedHost[id]; });
}

// currentMode() - режим группировки, выбранный в #group-by; в старых сборках по умолчанию «По хостам».
function currentMode() {
  var select = document.getElementById('group-by');
  return (select && select.value) || 'host';
}

// rebuild() - строит узлы и рёбра под текущий режим #group-by и отдаёт их графу.
function rebuild() {
  currentGroupMode = currentMode();

  mapData = filterServers(fullData);        // текущие данные с учётом чекбокса «Серверы»
  if (window.graphInstance) mapData.graph = window.graphInstance;   // ссылка туда же, куда index.html кладёт граф

  var view = currentGroupMode === 'none' ? buildFlatData() : buildGroupedData(currentGroupMode);
  fitSize();                                // канвас под текущий размер окна

  // После graphData библиотека держит старые материалы и радиусы - передаём функции заново,
  // иначе группы остаются того же размера и цвета, что и обычные узлы.
  graph.nodeColor(nodeColor).nodeVal(nodeSize).nodeThreeObject(null);
  graph.linkColor(linkColor);
  graph.linkWidth(linkWidth);
  graph.linkVisibility(linkVisibility);
  graph.graphData({ nodes: view.nodes, links: view.links });
  applySearch(currentSearchText());         // поиск применяем к новым данным заново
  mountedView = true;                       // на карте текущий fullData - автообновление с тем же составом её не тронет
  mountedHideTraffic = hideTrafficOn();
  mountedShowHosts = isChecked(FILTER_SHOW_HOSTS);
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
// Скрываем только серверы: контейнеры и связи между ними остаются на карте.
function filterServers(data) {
  if (isChecked(FILTER_SHOW_HOSTS)) return data;

  // node.host_id оставляем: по нему контейнеры находят свой сервер для физики и инспектора.
  return {
    hosts: [], nodes: data.nodes, edges: data.edges, alerts: data.alerts,
    thresholds: data.thresholds, generated_at: data.generated_at
  };
}

// isShownHost(id) - сервер рисуется сейчас: он в файле и не скрыт фильтром «Серверы».
// Смотрим fullData, а не mapData: в плоском виде связи контейнеров скрытого сервера всё равно рисуются.
function isShownHost(id) {
  if (!id) return false;
  return !!hostById[id] && isChecked(FILTER_SHOW_HOSTS);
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

// buildFlatData() - каждый сервер отдельным узлом (как в графе v1), контейнеры - только у раскрытых серверов.
// Свёрнутый сервер прячет свои контейнеры: по двойному клику они появляются, по второму - снова уходят.
function buildFlatData() {
  var nodes = mapData.hosts.map(function (h) {
    return {
      id: h.id, kind: 'host', status: h.status || 'unknown', raw: h,
      searchText: textOf([h.id, h.datacenter]),
      label: 'СЕРВЕР: ' + h.id + ' (ЦОД ' + (h.datacenter || '—') + ')'
    };
  });

  // Хаб для физики в плоском виде - сам сервер, а если он скрыт фильтром или свёрнут - null:
  // тогда addHiddenLinks сам возьмёт первый нарисованный контейнер сервера.
  var hostOnMap = {};
  mapData.hosts.forEach(function (h) { hostOnMap[h.id] = true; });
  function hubFor(hostId) {
    return hostOnMap[hostId] ? hostId : null;
  }

  mapData.nodes.forEach(function (n) {
    if (!isHostOpen(n.host_id)) return;         // контейнер свёрнутого сервера на карте не рисуем
    nodes.push({
      id: n.id, kind: 'node', status: n.status || 'unknown', raw: n,
      searchText: textOf([n.id, n.name, n.host_id, n.service_group, n.vm_id]),
      label: (n.name || n.id) + ', хост: ' + (n.host_id || '—')
    });
  });

  var links = mapData.edges.filter(function (e) {
    // Связь с контейнером свёрнутого сервера библиотека всё равно не нарисует - не передаём её вовсе.
    return isEdgeEndOpen(e.source) && isEdgeEndOpen(e.target);
  }).map(function (e) {
    return { source: e.source, target: e.target, traffic: e.traffic, color: trafficColor(e.traffic) };
  });

  addHiddenLinks(links, nodes, hubFor);   // физика: контейнеры держатся у своего сервера

  return { nodes: nodes, links: links, hosts: mapData.hosts };   // hosts - по ним тесты видят состав карты
}

// isHostOpen(hostId) - видны ли контейнеры сервера в плоском виде.
// Плоский вид открывается развёрнутым: скрывают контейнеры только явно свёрнутые серверы.
// Контейнер без host_id раскрывать нечем - его показываем всегда, иначе он молча исчез бы с карты.
function isHostOpen(hostId) {
  if (!hostId) return true;
  return collapsedHost[hostId] !== true;
}

// isEdgeEndOpen(id) - конец ребра (контейнер или сервер) сейчас на карте.
// Сервера свёрнуты никогда, поэтому для него проверка сводится к «не скрыт фильтром».
// Хост ищем в fullData: при снятом фильтре «Серверы» в mapData.hosts его уже нет, а связь рисуется.
function isEdgeEndOpen(id) {
  var node = nodeById[id];
  if (node) return isHostOpen(node.host_id);
  return !!hostById[id] && isShownHost(id);
}

// addHiddenLinks(links, nodes, hubFor) - добавляет невидимые связи «сервер - его контейнер».
// Зачем: без них в плоском виде контейнеры разлетаются, а связи из edges есть не у всех.
// В 2D это настоящие пружины физики; в 3D их не видно - рисуем меньше 3000 линий и не тормозим.
// hubFor(id) - откуда тянуть пружину, когда самого сервера на карте нет (сервер скрыт или свёрнут).
// Возвращает null: «сервер на карте не представлен, тянуть некуда».
function addHiddenLinks(links, nodes, hubFor) {
  if (nodes.length > HIDDEN_NODES_LIMIT) return;   // на полном моке физику склейки не тянем

  var isDrawn = {};                               // на карте бывает только то, что прошло фильтры
  nodes.forEach(function (n) { isDrawn[n.id] = true; });

  // Сервера на карте нет (скрыт фильтром или свёрнут): пружину тянем к первому нарисованному
  // контейнеру сервера. Нет и его - значит сервер на карте вообще не представлен, тянуть некуда.
  var firstContOf = {};
  function hubInFlat(hostId) {
    if (isDrawn[hostId]) return hostId;
    if (firstContOf[hostId] === undefined) {
      var first = null;
      mapData.nodes.forEach(function (n) {
        if (!first && n.host_id === hostId && isDrawn[n.id]) first = n.id;
      });
      firstContOf[hostId] = first;
    }
    return firstContOf[hostId];
  }

  var hostOnMap = {};
  mapData.hosts.forEach(function (h) { hostOnMap[h.id] = true; });

  mapData.nodes.forEach(function (n) {
    if (!isDrawn[n.id]) return;
    var hostId = n.host_id;
    if (!hostId) return;
    // Хаб: сервер, если он нарисован; иначе - общий хаб сервера (переданный сборкой или первый контейнер).
    var hub = hostOnMap[hostId] ? hostId : (hubFor ? hubFor(hostId) : null);
    if (!hub || !isDrawn[hub]) hub = hubInFlat(hostId);
    // Хаб - сам узел: сервер свёрнут и нарисован только этот контейнер, тянуться не к кому.
    if (!hub || hub === n.id) return;
    links.push({ source: hub, target: n.id, traffic: null, hidden: true });
  });
}


// buildGroupedData(mode) - сворачивает контейнеры в группы: "host" - по хостам, "datacenter" - по ЦОДам.
// Раскрытые узлы остаются на карте якорями, а рядом с ними появляется следующий уровень:
// ЦОД -> его серверы -> их контейнеры; группа сервера -> его контейнеры.
// Работает по fullData: снятый чекбокс «Серверы» меняет метрики группы, но не сами группы.
function buildGroupedData(mode) {
  var showHosts = isChecked(FILTER_SHOW_HOSTS);
  var groups = {}, nodes = [], pairs = {}, usedIds = {};
  var hostNodeIds = {};   // id сервера -> id его узла srv:… (его делает hostNodeId)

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

  // 3. Рёбра. Каждое ребро запоминаем вместе с концами: сами связи считаются в шаге 6,
  // когда на карте есть все узлы, включая раскрытые серверы srv:… и контейнеры.
  var edgeEnds = fullData.edges.map(function (e) {
    return { e: e, from: endOf(e.source, mode), to: endOf(e.target, mode) };
  });

  // endOf(id, mode) - к какой ГРУППЕ относится конец ребра (в edges бывает и контейнер, и сервер).
  // Это не конечный узел: у раскрытого ЦОДа ребро показывают от сервера (см. edgeEndId).
  function endOf(id, mode) {
    if (id === null || id === undefined) return null;
    var node = nodeById[id];
    var host = node ? hostById[node.host_id] : hostById[id];
    if (!node && !host) return null;        // связь с несуществующим узлом просто не рисуем
    var hostId = node ? node.host_id : id;
    var group = groups[keyOf(hostId, host && host.datacenter)];
    if (mode === 'datacenter' && expandedDc[group.key] === true) hostNodeIds[hostId] = hostNodeId(hostId);
    return group.id;
  }

  // edgeEndId(p, drawn, byServer) - на какой узел карты натягивается конец ребра. По хостам всё как в v3.
  // По ЦОДам: ЦОД раскрыт - конец уходит на узел его сервера srv:… (или на сам контейнер, если он уже
  // нарисован и его сервер раскрыт); свёрнут - остаётся точкой ЦОДа. drawn - id узлов карты.
  function edgeEndId(p, drawn) {
    if (mode !== 'datacenter') return p;
    var dcKey = dcKeyOfGroupId(p);
    if (!dcKey || expandedDc[dcKey] !== true) return p;   // ЦОД свёрнут - ребро на самой точке ЦОДа
    return firstServerOf(dcKey, drawn);
  }

  // dcKeyOfGroupId(id) - ключ ЦОДа по id точки 'dc:<ключ>'; id не группы ЦОДа - null.
  // Сравниваем с groups, а не по префиксу: у группы бывает суффикс «·» при совпадении id.
  function dcKeyOfGroupId(id) {
    for (var key in groups) {
      if (groups.hasOwnProperty(key) && groups[key].id === id) return key;
    }
    return null;
  }

  // edgeEndAtContainer(id, drawn) - если id - узел сервера с раскрытыми контейнерами, вернуть первый
  // нарисованный контейнер этого сервера (связь показывается на уровне, который открыли); иначе id как есть.
  function edgeEndAtContainer(id, drawn) {
    for (var i = 0; i < nodes.length; i++) {
      var x = nodes[i];
      if (x.kind === 'node' && x.raw && x.raw.host_id && expandedHost[x.raw.host_id] === true &&
          hostNodeId(x.raw.host_id) === id && drawn[x.id]) return x.id;
    }
    return id;
  }

  // firstServerOf(dcKey, drawn) - первый нарисованный узел сервера этого ЦОДа; нет - сама точка ЦОДа.
  function firstServerOf(dcKey, drawn) {
    for (var i = 0; i < nodes.length; i++) {
      var x = nodes[i];
      if (x.kind === 'hostNode' && keyOfDc(x.dcKey) === dcKey && drawn[x.id]) return x.id;
    }
    return groups[dcKey] ? groups[dcKey].id : null;
  }

  // edgePair(e, from, to) - прибавить трафик ребра к паре узлов карты; одинаковые id - одна пара.
  function edgePair(e, from, to) {
    if (!from || !to) return;
    var pair = from + '|' + to;
    if (!pairs[pair]) pairs[pair] = { source: from, target: to, traffic: 0 };
    var traffic = (typeof e.traffic === 'number' && e.traffic > 0) ? e.traffic : 0;
    pairs[pair].traffic += traffic;
  }

  // 4. Итог: пустые группы не рисуем, у остальных статус (dead важнее active), средние метрики и подпись.
  var drawn = nodes.filter(function (x) { return x.group.itemsCount > 0; });
  drawn.forEach(function (node) {
    var g = node.group;
    g.status = groupStatus(g.hasDead, g.hasActive);
    g.cpu = g.cpuCount ? Math.round(g.cpuSum / g.cpuCount) : null;
    g.ram = g.ramCount ? Math.round(g.ramSum / g.ramCount) : null;

    node.status = g.status;
    var open = node.kind === 'datacenter' ? expandedDc[g.key] === true : expandedHost[g.key] === true;
    node.open = open;
    node.label = g.key + ' (' + (mode === 'datacenter' ? 'ЦОД' : 'сервер') + ', узлов: ' + g.itemsCount +
      (open ? ', раскрыт' : '') + ')';
  });
  var drawnIds = {};
  drawn.forEach(function (node) { drawnIds[node.id] = true; });

  // 5. Раскрытие: второй уровень кладём рядом с якорем, поводок физики - к самому якорю.
  var links = [];

  addExpandedNodes(drawn, nodes, links);
  // 6. Рёбра - только теперь, когда на карте есть ВСЕ узлы, включая раскрытые (серверы srv:… и контейнеры).
  // Фильтр стоит здесь, а не раньше: ребро раскрытого ЦОДа кончается на его сервере, а такого узла
  // до addExpandedNodes ещё нет - ранний фильтр молча выбросил бы все связи этого ЦОДа.
  var finalDrawnIds = {};
  nodes.forEach(function (x) { finalDrawnIds[x.id] = true; });
  edgeEnds.forEach(function (p) {
    var from = edgeEndId(p.from, finalDrawnIds), to = edgeEndId(p.to, finalDrawnIds);
    edgePair(p.e, from, to);
  });

  // Сразу после раскрытия: ребро, привязанное к узлу сервера, у которого раскрыли контейнеры,
  // переезжает на сами контейнеры - так связь «видна» на уровне, который человек только что открыл.
  Object.keys(pairs).forEach(function (k) {
    var pr = pairs[k];
    pr.source = edgeEndAtContainer(pr.source, finalDrawnIds);
    pr.target = edgeEndAtContainer(pr.target, finalDrawnIds);
  });

  var trafficLinks = Object.keys(pairs).map(function (k) { return pairs[k]; })
    .filter(function (p) { return p.source !== p.target; })   // оба конца ушли в один узел (связь внутри группы)
    .sort(function (a, b) { return b.traffic - a.traffic; })   // крупный трафик первым: рисуется поверх тонкого
    .map(function (p) {
      return {
        source: p.source, target: p.target, traffic: p.traffic,
        level: trafficLevel(p.traffic),        // ступень для толщины линии
        color: trafficColor(p.traffic), sum: true   // трафик ребра - сумма связей внутри групп
      };
    });
  links.push.apply(links, trafficLinks);   // сначала связи, потом пружины физики - порядок для библиотеки не важен

  // Ступень трафика пишем в каждое ребро: при скрытом трафике её гасит linkWidth.
  // Зачем гасить в ребре, а не только в функции толщины: ступень не должна утекать в данные карты.
  if (hideTrafficOn()) {
    links.forEach(function (l) { l.level = 'none'; });
  }

  return { nodes: nodes, links: links };
}

// addExpandedNodes(drawn, nodes, links) - второй уровень раскрытия.
// По ЦОДам: у раскрытого ЦОДа появляются его серверы (ЦОД остаётся якорем), у раскрытого сервера - контейнеры.
// По хостам: у раскрытой группы появляются её контейнеры, сама группа остаётся якорем.
// nodes - все узлы сборки (включая пустые группы), links - уже посчитанные связи.
function addExpandedNodes(drawn, nodes, links) {
  var usedIds = {};                       // контейнер уже нарисован в другой группе - второй раз не рисуем
  drawn.forEach(function (node) { usedIds[node.id] = true; });

  // Узел сервера внутри раскрытого ЦОДа: отдельный вид, чтобы клик открывал инспектор сервера,
  // а двойной - его контейнеры. Префикс srv: не даёт id совпасть с id контейнера.
  // hostNodeId(hostId) - id узла сервера в раскрытом ЦОДе: 'srv:' + id сервера (функция есть выше)
  function hostNode(h) {
    var id = hostNodeId(h.id);
    usedIds[id] = true;
    return {
      id: id, kind: 'hostNode', hostId: h.id, dcKey: h.datacenter || 'Без ЦОДа',
      status: h.status || 'unknown', raw: h,
      label: 'СЕРВЕР: ' + h.id + ' (ЦОД ' + (h.datacenter || '—') + ')'
    };
  }

  // Контейнеры группы: те же, что считались в метриках, - список уже готов внутри группы.
  function addItems(g) {
    g.items.forEach(function (n) {
      if (usedIds[n.id]) return;
      usedIds[n.id] = true;
      nodes.push({
        id: n.id, kind: 'node', status: n.status || 'unknown', raw: n,
        searchText: textOf([n.id, n.name, n.host_id, n.service_group, n.vm_id]),
        label: (n.name || n.id) + ', хост: ' + (n.host_id || '—')
      });
      links.push({ source: g.id, target: n.id, traffic: null, hidden: true });   // пружина «якорь - контейнер»
    });
  }

  drawn.forEach(function (node) {
    var g = node.group;
    if (node.kind !== 'datacenter') {      // «По хостам»: группа раскрыта - рядом её контейнеры
      if (node.open) addItems(g);
      return;
    }
    if (!node.open) return;                // «По ЦОДам»: свёрнутый ЦОД - как в v3, одна точка

    // Серверы ЦОДа: только те, что реально есть в hosts этого ЦОДа (по ЦОДу без серверов нечего раскрывать).
    fullData.hosts.forEach(function (h) {
      if (keyOfDc(h.datacenter) !== g.key) return;
      var hostNodeItem = hostNode(h);
      nodes.push(hostNodeItem);
      links.push({ source: g.id, target: hostNodeItem.id, traffic: null, hidden: true });   // пружина «ЦОД - сервер»
      if (expandedHost[h.id] === true) addItemsForHost(hostNodeItem.id, h.id);
    });
  });

  // addItemsForHost(anchorId, hostId) - контейнеры сервера вокруг узла сервера.
  function addItemsForHost(anchorId, hostId) {
    mapData.nodes.forEach(function (n) {
      if (n.host_id !== hostId || usedIds[n.id]) return;
      usedIds[n.id] = true;
      nodes.push({
        id: n.id, kind: 'node', status: n.status || 'unknown', raw: n,
        searchText: textOf([n.id, n.name, n.host_id, n.service_group, n.vm_id]),
        label: (n.name || n.id) + ', хост: ' + (n.host_id || '—')
      });
      links.push({ source: anchorId, target: n.id, traffic: null, hidden: true });
    });
  }
}

var LOG = [];
window.__trace = function () { return LOG; };

function logDbg(msg) { LOG.push(msg); }
// dcKeyOfId(id) - ключ ЦОДа по id группы 'dc:<ключ>'; id другой группы - null.
function dcKeyOfId(id) {
  return (currentGroupMode === 'datacenter' && id.indexOf('dc:') === 0) ? id.slice(3) : null;
}

// keyOfDc(datacenter) - ключ ЦОДа так же, как в keyOf(): свёрнутые и раскрытые считают одинаково.
function keyOfDc(datacenter) {
  return datacenter || 'Без ЦОДа';
}

// hostNodeId(hostId) - id узла сервера в раскрытом ЦОДе: 'srv:' + id сервера.
// Одна функция на двух пользователей: узел сервера создаёт hostNode() в addExpandedNodes,
// а ребро на него натягивает edgeEndId(). Id строится в одном месте, иначе ребро могло уйти
// в узел, которого на карте нет. Суффикса «·» при коллизии нет: id контейнера с двоеточием
// в файле не бывает, а id ребра должен совпадать с id узла буквально.
function hostNodeId(hostId) {
  return String(hostId).indexOf('srv:') === 0 ? String(hostId) : 'srv:' + hostId;
}

// Статус группы: мёртвый узел внутри делает группу мёртвой; иначе живой - активной, а без данных - unknown.
function groupStatus(hasDead, hasActive) {
  if (hasDead) return 'dead';
  return hasActive ? 'active' : 'unknown';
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
  return TRAFFIC_COLORS[trafficLevel(traffic)];
}

// trafficLevel(traffic) - ступень трафика по порогам файла: none / normal / warn / crit.
// Цвет и толщина линии берут одну и ту же ступень и не могут разойтись.
function trafficLevel(traffic) {
  var t = mapData.thresholds;
  if (typeof traffic !== 'number' || traffic <= 0) return 'none';
  if (traffic < t.traffic_warn) return 'normal';
  if (traffic < t.traffic_crit) return 'warn';
  return 'crit';
}

// --- Раскрытие узлов по двойному клику (Граф v4) -------------------------

// handleNodeClick(node) - клик по узлу приходит дважды подряд при двойном клике.
// Первый клик ждёт CLICK_DELAY: если за это время пришёл второй по тому же узлу - это двойной клик (раскрытие),
// иначе обычный клик (инспектор). Так инспектор не открывается дважды и не мешает раскрытию.
function handleNodeClick(node) {
  if (!node) return;

  if (pendingNode && pendingNode.id === node.id) {   // вторая половина двойного клика
    clearTimeout(clickTimer);
    clickTimer = null;
    pendingNode = null;
    toggleExpand(node);
    return;
  }

  clearTimeout(clickTimer);                          // клик по другому узлу: прошлое ожидание уже неважно
  pendingNode = node;
  clickTimer = setTimeout(function () {
    clickTimer = null;
    pendingNode = null;
    openInspector(node);
  }, CLICK_DELAY);
}

// toggleExpand(node) - двойной клик: раскрыть или свернуть узлы следующего уровня.
// ЦОД раскрывает серверы, сервер - контейнеры; режимы группировки по умолчанию свёрнуты,
// плоский вид - наоборот, развёрнут, и двойной клик по серверу прячет его контейнеры.
function toggleExpand(node) {
  if (node.kind === 'datacenter') {
    flipFlag(expandedDc, node.group ? node.group.key : node.key);
  } else if (node.kind === 'hostNode') {
    flipFlag(expandedHost, node.hostId);            // сервер внутри раскрытого ЦОДа
  } else if (node.kind === 'group' && node.group) {
    flipFlag(expandedHost, node.group.key);         // группа сервера в режиме «По хостам»
  } else if (node.kind === 'host') {
    flipFlag(collapsedHost, node.id);               // сервер в плоском виде: помним свёрнутые
  } else {
    return;                                         // контейнер раскрывать нечего
  }

  closeInspector();       // данные узла изменились (раскрыт/свёрнут) - старый инспектор не к месту
  rebuild();              // граф пересобирается с новым видом, поиск и фильтры применяются заново
}

// flipFlag(store, key) - переключает флаг «раскрыт» и возвращает новое значение.
function flipFlag(store, key) {
  if (!key) return false;
  store[key] = store[key] !== true;
  return store[key];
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

  var matchedHosts = {};
  fullData.hosts.forEach(function (h) {
    // Скрытый фильтром сервер не ищем: иначе его имя подсвечивало бы контейнеры с тем же префиксом.
    if (!isShownHost(h.id)) return;
    if (textOf([h.id, h.datacenter]).indexOf(q) !== -1) matchedHosts[h.id] = true;
  });

  var matchedNodes = {};
  fullData.nodes.forEach(function (n) {
    // node.host_id в поиск не берём: запрос по серверу находил бы все его контейнеры
    // даже при снятом фильтре «Серверы», а это выглядит как подсветка скрытого сервера.
    if (textOf([n.id, n.name, n.service_group, n.vm_id]).indexOf(q) !== -1) matchedNodes[n.id] = true;
  });

  // Рисуемое сейчас - тоже словарём: на 3000 узлах indexOf по массиву дороже на порядки.
  var drawnIds = {};
  graph.graphData().nodes.forEach(function (node) { drawnIds[node.id] = true; });

  function isDrawn(id) { return drawnIds[id] === true; }

  return graph.graphData().nodes.filter(function (node) {
    if (!node.group) {
      return (matchedHosts[node.id] === true || matchedNodes[node.id] === true) && isDrawn(node.id);
    }
    // Раскрытый ЦОД: ищем и по серверам, которые под ним сейчас на карте (server-1 -> его узел).
    if (node.kind === 'datacenter') {
      return node.group.hostIds.some(function (id) { return matchedHosts[id] === true; }) ||
             node.group.items.some(function (n) { return matchedNodes[n.id] === true; });
    }
    // Группа сервера: поиск по самому серверу и по контейнерам внутри - они ещё могут быть и не раскрыты.
    return matchedHosts[node.group.key] === true || matchedHosts[node.id.replace(/^host:/, '')] === true ||
           node.group.items.some(function (n) { return matchedNodes[n.id] === true; });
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

// nodeColor(node) - найденное выделено, остальное погашено; без поиска - статус (dead/unknown) или цвет вида.
function nodeColor(node) {
  if (currentHits) return isHitId(node.id) ? HIT_COLOR : DIM_COLOR;
  // Узел сервера внутри раскрытого ЦОДа - синий, как сервер: иначе он выглядел бы группой.
  if (node.kind === 'hostNode') return STATUS_COLORS[node.status] || NODE_KIND_COLORS.host;
  return STATUS_COLORS[node.status] || NODE_KIND_COLORS[node.kind] || STATUS_COLORS.unknown;
}

// linkColor(link) - цвет линии. Порядок важен: фильтр «Скрыть трафик» сильнее поиска, иначе при
// активном поиске линия оставалась зелёной/оранжевой/красной и выдавала уровень нагрузки.
// Найденное при фильтре гасим сильнее, остальное - нейтральный серый: подсветка видна, трафик - нет.
function linkColor(link) {
  var hit = currentHits &&
    (isHitId(idOfLinkEnd(link.source)) || isHitId(idOfLinkEnd(link.target)));

  if (hideTrafficOn()) return hit ? DIM_LINK_COLOR : NEUTRAL_LINK_COLOR;
  if (currentHits) return hit ? link.color : DIM_LINK_COLOR;
  return linkTint(link.color);   // цвет берём у link
}

// linkTint(color) - «нет трафика»: серый берём по теме страницы (её ставит кнопка в index.html),
// в светлой он светлее - тёмный #2C2D33 на #F6F7F9 почти не виден.
function linkTint(color) {
  if (color !== TRAFFIC_COLORS.none) return color;
  return document.body.classList.contains('theme-light') ? THEME_COLORS.light.none : THEME_COLORS.dark.none;
}

// linkWidth(link) - толщина от ступени трафика. Ступень лежит в самом ребре: плоские рёбра её не несут
// (там толщина одна), а «По хостам» при скрытом трафике помечает её как none - все тонкие.
// В плоском виде одна толщина: 2-3 тыс. рёбер-цилиндров роняют fps, а разницу там видно цветом.
// Скрытая связь тонкая - библиотека берёт из толщины её «длину», и пружина стягивает контейнеры крепче.
function linkWidth(link) {
  if (link.hidden) return HIDDEN_LINK_WIDTH;
  if (hideTrafficOn()) return FIXED_LINK_WIDTH;   // фильтр сильнее трафика: одна тонкая линия во всех режимах
  if (link.level === 'warn') return currentGroupMode === 'datacenter' ? WIDTH_DATACENTER.warn : WIDTH_HOST.warn;
  if (link.level === 'crit') return currentGroupMode === 'datacenter' ? WIDTH_DATACENTER.crit : WIDTH_HOST.crit;
  return DEFAULT_LINK_WIDTH;
}

// linkVisibility(link) - скрытые связи физики не рисуем: они есть, но линий не видно.
function linkVisibility(link) {
  return !link.hidden;
}

// nodeSize(node) - радиус шарика: ЦОД крупнее группы, группа крупнее сервера, контейнер мелкий.
function nodeSize(node) {
  if (node.kind === 'datacenter') return HOST_SIZE * 2.2;
  if (node.kind === 'group') return HOST_SIZE * 1.9;   // группа заметно крупнее отдельного сервера
  return (node.kind === 'host' || node.kind === 'hostNode') ? HOST_SIZE : NODE_SIZE;
}

// --- Тема ---------------------------------------------------------------

// setTheme(name) - тёмная/светлая тема графа: фон и цвета линий, узлов, подсветки и поиска.
// Наружу доступна как window.graphInstance.setTheme('dark'|'light').
// Класс body не трогаем: его ведёт кнопка темы из index.html (зона Марсановой), а граф - подхватывает.
function setTheme(name) {
  currentTheme = name === 'light' ? 'light' : 'dark';
  var colors = THEME_COLORS[currentTheme];

  HIT_COLOR = colors.hit;
  DIM_COLOR = colors.dim;
  DIM_LINK_COLOR = colors.dimLink;
  NEUTRAL_LINK_COLOR = colors.neutral;
  TRAFFIC_COLORS.none = colors.none;

  graph.backgroundColor(currentTheme === 'light' ? LIGHT_BG : DARK_BG);
  graph.nodeColor(nodeColor).linkColor(linkColor);
}

// getTheme() - какая тема сейчас у графа (для проверки из консоли и тестов).
function getTheme() {
  return currentTheme;
}

// followPageTheme(mutations) - кнопка темы в index.html меняет класс body: подхватываем его,
// чтобы граф и панели не расходились по цвету. Файл кнопки - зона Марсановой, поэтому слушаем класс.
function followPageTheme(mutations) {
  var light = document.body.classList.contains('theme-light');
  if ((light ? 'light' : 'dark') !== currentTheme) setTheme(light ? 'light' : 'dark');
}

if (typeof MutationObserver === 'function') {
  new MutationObserver(followPageTheme).observe(document.body, { attributes: true, attributeFilter: ['class'] });
}

// --- Инспектор узла ------------------------------------------------------

// openInspector(node) - клик по узлу: заполняет и показывает правую панель.
function openInspector(node) {
  if (!node) return;

  var isGroup = node.kind === 'group' || node.kind === 'datacenter';
  var raw = node.raw || {};
  var host = raw.host_id ? hostById[raw.host_id] : null;

  setText('inspector-name', node.label || node.id);
  setText('param-type', { host: 'Сервер', hostNode: 'Сервер', node: 'Контейнер', group: 'Сервер (группа)', datacenter: 'ЦОД (группа)' }[node.kind]);

  var badge = document.getElementById('inspector-status');
  if (badge) {
    badge.className = 'status-badge status-' + (node.status || 'unknown');
    badge.textContent = (node.status || 'unknown').toUpperCase();
  }

  // null -> «н/д» (правило контракта: нет данных - это не 0).
  setText('inspector-cpu', fmtPercent(isGroup ? node.group.cpu : raw.cpu));
  setText('inspector-ram', fmtPercent(isGroup ? node.group.ram : raw.ram));

  showBlock('params-host', node.kind === 'host' || node.kind === 'hostNode');
  showBlock('params-node', node.kind === 'node');

  if (node.kind === 'host' || node.kind === 'hostNode') {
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
  selectedNodeId = node.id;   // запоминаем: по этому id панель переоткроется после пересборки графа
  document.getElementById('inspector').classList.remove('hidden');   // .hidden есть в style.css
  // Панель отъедает у холста 260 px: без пересчёта правый край графа обрезается.
  // Вызываем после remove('hidden') - fitSize смотрит, видна ли панель.
  fitSize();
}

// closeInspector() - скрывает панель классом .hidden и возвращает холсту освободившуюся ширину.
function closeInspector() {
  selectedNodeId = null;   // панель закрыли - автообновление не должно открыть её снова
  document.getElementById('inspector').classList.add('hidden');
  fitSize();   // панель спрятана - граф снова занимает всю ширину
}

// fillAlerts(node) - тревоги по самому узлу, его серверу и (у группы) по всем узлам внутри.
// Одинаковые тексты схлопываем со счётчиком: «молчит больше 24 ч (3)» - у группы тревог часто десятки.
function fillAlerts(node) {
  var box = document.getElementById('inspector-alert');
  var ids = {};
  ids[node.id] = true;

  if (node.kind === 'node') ids[node.raw.host_id] = true;

  // Сервер скрыт фильтром: его тревоги (host_down) не показываем ни в одной карточке.
  if (!isChecked(FILTER_SHOW_HOSTS)) {
    fullData.hosts.forEach(function (h) { delete ids[h.id]; });
  }
  if (node.group) {
    node.group.items.forEach(function (n) { ids[n.id] = true; ids[n.host_id] = true; });
    node.group.hostIds.forEach(function (id) { ids[id] = true; });
  }

  // Порядок как в файле: Object.keys по числовым ключам отсортировал бы id и текст прыгал бы между кликами.
  var found = mapData.alerts.filter(function (a) { return ids[a.target_id] === true; });
  box.classList.toggle('hidden', found.length === 0);
  if (found.length) setText('inspector-alert-text', collapseAlerts(found));
}

// collapseAlerts(alerts) - один текст на одинаковые тревоги; счётчик в скобках, если их несколько.
function collapseAlerts(alerts) {
  var order = [], counts = {};
  alerts.forEach(function (a) {
    var text = a.message || a.type;
    if (counts[text] === undefined) { counts[text] = 0; order.push(text); }
    counts[text] += 1;
  });
  return order.map(function (text) {
    return counts[text] > 1 ? text + ' (' + counts[text] + ')' : text;
  }).join('; ');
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

// fmtLastActive(iso) - сколько часов узел молчит на момент создания файла (generated_at);
// пустое или битое время -> «—». Считаем от файла, а не от часов браузера: карту могут открыть на следующий день.
function fmtLastActive(iso) {
  var then = new Date(iso);
  if (isNaN(then.getTime())) return '—';
  var hours = Math.floor((nowOfFile() - then.getTime()) / 3600000);
  if (isNaN(hours)) return '—';
  return hours < 1 ? 'только что' : hours + ' ч назад';
}

// nowOfFile() - точка отсчёта для «сколько прошло»: время файла состояния, а если его нет - часы браузера.
function nowOfFile() {
  var made = new Date(fullData.generated_at);
  return isNaN(made.getTime()) ? Date.now() : made.getTime();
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
  // numDimensions сбрасывает силу charge, поэтому физику настраиваем заново - уже после него.
  setupForces();
  // Материалы цвета передаём заново: библиотека рисует объекты старыми и подсветку поиска не обновляет.
  graph.nodeColor(nodeColor).linkColor(linkColor);
  document.getElementById('btn-mode-2d').classList.toggle('active', dimension === 2);
  document.getElementById('btn-mode-3d').classList.toggle('active', dimension === 3);
}

document.getElementById('btn-mode-2d').addEventListener('click', function () { setMode(2); });
document.getElementById('btn-mode-3d').addEventListener('click', function () { setMode(3); });

graph.numDimensions(3);   // стартовый режим 3D (в index.html у кнопки 3D уже .active)
setupForces();            // и после стартовой размерности - она сбросила бы charge

// При изменении окна холст тоже должен подрасти/поджаться.
window.addEventListener('resize', fitSize);
fitSize();

// Наружу - для отладки и проверки из консоли браузера.
// setTheme('dark'|'light') - смена темы графа; background-color в index.html продолжает работать.
graph.setTheme = setTheme;
graph.getTheme = getTheme;
window.graphInstance = graph;
window.findHits = findHits;
window.applySearch = applySearch;
window.openInspectorById = function (id) {
  var node = graph.graphData().nodes.find(function (n) { return n.id === id; });
  if (node) openInspector(node);
  return !!node;
};

// Раскрытие из консоли и тестов: graph.onNodeClick(node) - один клик, graph.toggleExpand(node) - раскрыть.
graph.toggleExpand = toggleExpand;
graph.expandState = function () {
  return { datacenters: Object.keys(expandedDc), hosts: Object.keys(expandedHost), collapsed: Object.keys(collapsedHost) };
};
// refreshMounted(value) - сказать графу, что карта нарисована (true) или забыта (false).
// Нужно тестам: заглушка библиотеки при сбросе теряет узлы, а флаг «нарисовано» их бы не пересобрал.
graph.refreshMounted = function (value) { mountedView = value === true; return mountedView; };
// resetExpandState() - забыть всё раскрытое и свёрнутое: тестам нужна чистая доска между кейсами.
graph.resetExpandState = function () { expandedDc = {}; expandedHost = {}; collapsedHost = {}; };
// pendingClick() - ждёт ли клик решения «клик или двойной клик»; тестам нужен ответ на этот вопрос.
graph.pendingClick = function () { return pendingNode ? pendingNode.id : null; };
// flushClick() - дощёлкать одиночный клик сразу, не выжидая 250 мс: это делает браузерный таймер.
graph.flushClick = function () {
  var node = pendingNode;
  clearTimeout(clickTimer);
  clickTimer = null;
  pendingNode = null;
  if (node) openInspector(node);
};
window.toggleExpandById = function (id) {
  var node = graph.graphData().nodes.find(function (n) { return n.id === id; });
  if (!node) return false;
  toggleExpand(node);
  return true;
};
