// Запуск: node web-map/test-data-filters.js
// Проверяет настоящий data-filters.js на заглушках браузера, без npm и сборки.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Фиксированная зона делает проверку UTC → местное время одинаковой на Mac и в CI.
process.env.TZ = "Australia/Sydney";

const MOCKS_DIR = path.join(__dirname, "mocks");
const DATA_FILTERS_PATH = path.join(__dirname, "data-filters.js");
const DATA_FILTERS_SOURCE = fs.readFileSync(DATA_FILTERS_PATH, "utf8");
const tests = [];

// Создаёт небольшой DOM-элемент, который хранит состояние и обработчики событий.
class FakeElement {
    constructor(id) {
        this.id = id;
        this.type = id === "json-file-input" ? "file" : "";
        this.checked = false;
        this.files = [];
        this.dataset = {};
        this.style = {};
        this.attributes = {};
        this.children = [];
        this.handlers = {};
        this.parentNode = null;
        this.tabIndex = -1;
        this.className = "";
        this._textContent = "";
        this._value = "";
        this.classList = new FakeClassList();
    }

    get textContent() {
        return this._textContent + this.children.map((child) => child.textContent).join("");
    }

    set textContent(value) {
        this._textContent = String(value);
        this.children = [];
    }

    get value() {
        return this._value;
    }

    set value(value) {
        this._value = String(value);
        if (this.type === "file" && this._value === "") {
            this.files = [];
        }
    }

    addEventListener(name, handler) {
        this.handlers[name] ||= [];
        this.handlers[name].push(handler);
    }

    dispatch(name, event = {}) {
        const pageEvent = {
            type: name,
            target: this,
            key: "",
            preventDefault() {},
            ...event
        };
        return (this.handlers[name] || []).map((handler) => handler(pageEvent));
    }

    append(...children) {
        children.forEach((child) => {
            child.parentNode = this;
            this.children.push(child);
        });
    }

    appendChild(child) {
        this.append(child);
        return child;
    }

    replaceChildren(...children) {
        this.children = [];
        this._textContent = "";
        this.append(...children);
    }

    removeChild(child) {
        this.children = this.children.filter((item) => item !== child);
        child.parentNode = null;
    }

    remove() {
        this.parentNode?.removeChild(this);
    }

    contains(candidate) {
        return this === candidate || this.children.some((child) => child.contains(candidate));
    }

    closest(selector) {
        if (selector === '[data-alert-target="true"]' && this.dataset.alertTarget === "true") {
            return this;
        }
        return null;
    }

    querySelector(selector) {
        if (selector === "[data-alert-info]") {
            return this.children.find((child) => child.dataset.alertInfo === "true") || null;
        }
        return null;
    }

    setAttribute(name, value) {
        this.attributes[name] = String(value);
    }
}

// Поддерживает только операции с классами, которые использует data-filters.js.
class FakeClassList {
    constructor() {
        this.names = new Set();
    }

    add(name) {
        this.names.add(name);
    }

    remove(name) {
        this.names.delete(name);
    }

    contains(name) {
        return this.names.has(name);
    }

    toggle(name, force) {
        const shouldAdd = force === undefined ? !this.contains(name) : Boolean(force);
        if (shouldAdd) {
            this.add(name);
        } else {
            this.remove(name);
        }
        return shouldAdd;
    }
}

// Превращает объект из VM в обычный объект Node для надёжного сравнения.
function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

// Читает настоящий JSON-мок карты; файл теста не дублирует данные фикстур.
function readMock(name) {
    return fs.readFileSync(path.join(MOCKS_DIR, name), "utf8");
}

// Создаёт имитацию выбранного пользователем файла.
class FakeFile {
    constructor(contents, name) {
        this.contents = contents;
        this.name = name;
    }

    async text() {
        return this.contents;
    }
}

// Готовит страницу в чистом состоянии и запускает в ней настоящий data-filters.js.
function createPage({ protocol = "file:", fetchResponses = [] } = {}) {
    const elements = new Map();
    const graphCalls = [];
    const fetchCalls = [];
    const intervals = [];
    const consoleErrors = [];
    const searchQueries = [];
    const inspectorTargets = [];
    const graphNodes = [];
    const camera = { x: 0, y: 0, z: 600, lookAt: { x: 0, y: 0, z: 0 } };

    const getElement = (id) => {
        if (!elements.has(id)) {
            const element = new FakeElement(id);
            // Начальные галочки совпадают с index.html: серверы и контейнеры видны.
            if (id === "filter-show-hosts" || id === "filter-show-nodes") {
                element.checked = true;
            }
            if (["error-banner", "alerts-panel", "inspector"].includes(id)) {
                element.classList.add("hidden");
            }
            elements.set(id, element);
        }
        return elements.get(id);
    };

    const document = {
        readyState: "complete",
        body: new FakeElement("body"),
        getElementById: getElement,
        createElement: (tag) => new FakeElement(tag),
        addEventListener() {}
    };

    const graphInstance = {
        graphData: () => ({ nodes: graphNodes }),
        cameraPosition(position) {
            if (position) {
                Object.assign(camera, position);
            }
            return camera;
        },
        zoomToFit() {}
    };

    const window = {
        location: { protocol },
        graphInstance,
        updateGraph(data) {
            graphCalls.push(plain(data));
            graphNodes.splice(
                0,
                graphNodes.length,
                ...data.hosts.map((host) => ({
                    id: host.id,
                    kind: "host",
                    x: 10,
                    y: 20,
                    z: 30
                })),
                ...data.nodes.map((node) => ({
                    id: node.id,
                    kind: "node",
                    x: 10,
                    y: 20,
                    z: 30
                }))
            );
        },
        findHits(query) {
            return graphNodes
                .filter((node) => node.id === query)
                .map((node) => node.id);
        },
        applySearch(query) {
            searchQueries.push(query);
        },
        openInspectorById(id) {
            inspectorTargets.push(id);
            getElement("inspector").classList.remove("hidden");
            getElement("inspector").textContent = id;
            getElement("inspector-name").textContent = id;
            return true;
        },
        setInterval(callback, delay) {
            intervals.push({ callback, delay });
            return intervals.length;
        },
        clearInterval() {},
        setTimeout() {
            return 1;
        },
        clearTimeout() {}
    };

    const fetch = async (url, options) => {
        fetchCalls.push({ url, options });
        const next = fetchResponses.shift();
        if (next instanceof Error) {
            throw next;
        }
        if (!next) {
            throw new Error("Тест не настроил ответ fetch.");
        }
        return next;
    };

    const context = {
        document,
        window,
        fetch,
        MutationObserver: class {
            observe() {}
        },
        console: {
            error: (...args) => consoleErrors.push(args.map(String).join(" ")),
            warn() {},
            info() {}
        }
    };

    vm.runInNewContext(DATA_FILTERS_SOURCE, context, { filename: DATA_FILTERS_PATH });

    return {
        elements,
        getElement,
        graphCalls,
        fetchCalls,
        intervals,
        consoleErrors,
        searchQueries,
        inspectorTargets
    };
}

// Передаёт файл через тот же change-обработчик, который запускает поле выбора JSON.
async function upload(page, file) {
    const input = page.getElement("json-file-input");
    input.files = [file];
    input.value = `C:\\fakepath\\${file.name}`;
    input.dispatch("change");
    await new Promise((resolve) => setImmediate(resolve));
}

// Создаёт ответ fetch с управляемым статусом и содержимым.
function response(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async text() {
            return body;
        }
    };
}

// Добавляет независимый сценарий; ошибка одного сценария не прерывает остальные.
function test(name, run) {
    tests.push({ name, run });
}

test("1. Принимает корректные JSON-моки", async () => {
    for (const name of ["normal.json", "all_filters.json", "unknown_nodes.json", "no_edges.json"]) {
        const page = createPage();
        const data = JSON.parse(readMock(name));
        await upload(page, new FakeFile(JSON.stringify(data), name));
        assert.equal(page.graphCalls.length, 1, `${name}: данные должны передаться графу`);
        assert.equal(page.getElement("error-banner").classList.contains("hidden"), true);
        assert.equal(
            page.getElement("alerts-count").textContent,
            String(data.alerts.length),
            `${name}: счётчик должен совпадать с мок-файлом`
        );
    }
});

test("2. Показывает отдельное сообщение для пустого файла", async () => {
    const page = createPage();
    await upload(page, new FakeFile(readMock("empty.json"), "empty.json"));
    assert.equal(page.getElement("error-message").textContent, "Файл JSON пустой");
    assert.equal(page.graphCalls.length, 0);
});

test("3. Показывает отдельное сообщение для повреждённого JSON", async () => {
    const page = createPage();
    await upload(page, new FakeFile(readMock("invalid.json"), "invalid.json"));
    assert.equal(
        page.getElement("error-message").textContent,
        "Файл JSON повреждён или содержит синтаксическую ошибку"
    );
    assert.equal(page.graphCalls.length, 0);
});

test("4. Отклоняет неверную схему и показывает новое общее сообщение", async () => {
    const page = createPage();
    await upload(page, new FakeFile(readMock("invalid_schema.json"), "invalid_schema.json"));
    assert.equal(
        page.getElement("error-message").textContent,
        "Файл не соответствует принятой структуре JSON-файла"
    );
    assert.match(page.consoleErrors.join("\n"), /nodes\[0\]\.status/);
    assert.doesNotMatch(page.getElement("error-message").textContent, /nodes|status|контракт v0\.3/);
});

test("5. Отклоняет traffic: null и пишет точную причину в консоль", async () => {
    const page = createPage();
    const data = JSON.parse(readMock("all_filters.json"));
    data.edges[0].traffic = null;
    await upload(page, new FakeFile(JSON.stringify(data), "traffic-null.json"));
    assert.equal(page.getElement("error-message").textContent, "Файл не соответствует принятой структуре JSON-файла");
    assert.match(page.consoleErrors.join("\n"), /edges\[0\]\.traffic/);
    assert.match(page.consoleErrors.join("\n"), /целым неотрицательным числом/);
    assert.equal(page.graphCalls.length, 0);
});

test("6. При ошибке оставляет прежний граф, время и тревоги", async () => {
    const page = createPage();
    await upload(page, new FakeFile(readMock("all_filters.json"), "all_filters.json"));
    const previousCalls = page.graphCalls.length;
    const previousTime = page.getElement("last-updated").textContent;
    const previousAlerts = page.getElement("alerts-count").textContent;

    for (const [name, text] of [
        ["empty.json", readMock("empty.json")],
        ["invalid.json", readMock("invalid.json")],
        ["invalid_schema.json", readMock("invalid_schema.json")]
    ]) {
        await upload(page, new FakeFile(text, name));
        assert.equal(page.graphCalls.length, previousCalls, `${name}: граф не должен обновляться`);
        assert.equal(page.getElement("last-updated").textContent, previousTime, `${name}: время не меняется`);
        assert.equal(page.getElement("alerts-count").textContent, previousAlerts, `${name}: тревоги не меняются`);
    }
});

test("7. Фильтр контейнеров скрывает узлы, но сохраняет серверы", async () => {
    const page = createPage();
    await upload(page, new FakeFile(readMock("all_filters.json"), "all_filters.json"));
    const filter = page.getElement("filter-show-nodes");
    filter.checked = false;
    filter.dispatch("change");
    const shown = page.graphCalls.at(-1);
    assert.equal(shown.hosts.length, 6);
    assert.equal(shown.nodes.length, 0);
    assert.equal(shown.edges.length, 0);
});

test("8. Фильтр мёртвых исключает active и unknown", async () => {
    const page = createPage();
    await upload(page, new FakeFile(readMock("all_filters.json"), "all_filters.json"));
    const filter = page.getElement("filter-only-dead");
    filter.checked = true;
    filter.dispatch("change");
    const shown = page.graphCalls.at(-1);
    assert.deepEqual(shown.hosts.map((host) => host.id), ["server-c1"]);
    assert.deepEqual(shown.nodes.map((node) => node.id).sort(), ["dead-c1", "dead-c2"]);
    assert.equal(shown.nodes.some((node) => node.status === "unknown"), false);

    const unknownPage = createPage();
    await upload(unknownPage, new FakeFile(readMock("unknown_nodes.json"), "unknown_nodes.json"));
    assert.equal(unknownPage.graphCalls[0].nodes[0].status, "unknown");
    unknownPage.getElement("filter-only-dead").checked = true;
    unknownPage.getElement("filter-only-dead").dispatch("change");
    assert.equal(unknownPage.graphCalls.at(-1).nodes.length, 0);
});

test("9. Фильтр неактивных связей убирает только traffic: 0", async () => {
    const page = createPage();
    await upload(page, new FakeFile(readMock("all_filters.json"), "all_filters.json"));
    const filter = page.getElement("filter-hide-inactive-edges");
    filter.checked = true;
    filter.dispatch("change");
    const shown = page.graphCalls.at(-1);
    assert.equal(shown.edges.length, 11);
    assert.equal(shown.edges.every((edge) => edge.traffic > 0), true);
});

test("10. Фильтры dead и traffic вместе оставляют только живую связь между мёртвыми узлами", async () => {
    const page = createPage();
    const data = JSON.parse(readMock("all_filters.json"));
    data.edges.push(
        { source: "dead-c1", target: "dead-c2", traffic: 5 },
        { source: "dead-c1", target: "dead-c2", traffic: 0 }
    );
    await upload(page, new FakeFile(JSON.stringify(data), "combined-filters.json"));

    page.getElement("filter-only-dead").checked = true;
    page.getElement("filter-only-dead").dispatch("change");
    page.getElement("filter-hide-inactive-edges").checked = true;
    page.getElement("filter-hide-inactive-edges").dispatch("change");

    const shown = page.graphCalls.at(-1);
    assert.deepEqual(shown.nodes.map((node) => node.id).sort(), ["dead-c1", "dead-c2"]);
    assert.deepEqual(plain(shown.edges), [
        { source: "dead-c1", target: "dead-c2", traffic: 5 }
    ]);
});

test("11. Фильтрация не портит исходное состояние и данные возвращаются после сброса", async () => {
    const page = createPage();
    const original = JSON.parse(readMock("all_filters.json"));
    await upload(page, new FakeFile(JSON.stringify(original), "all_filters.json"));

    const showNodes = page.getElement("filter-show-nodes");
    const onlyDead = page.getElement("filter-only-dead");
    const hideInactive = page.getElement("filter-hide-inactive-edges");
    showNodes.checked = false;
    showNodes.dispatch("change");
    onlyDead.checked = true;
    onlyDead.dispatch("change");
    hideInactive.checked = true;
    hideInactive.dispatch("change");
    showNodes.checked = true;
    showNodes.dispatch("change");
    onlyDead.checked = false;
    onlyDead.dispatch("change");
    hideInactive.checked = false;
    hideInactive.dispatch("change");

    const restored = page.graphCalls.at(-1);
    assert.deepEqual(restored.hosts, original.hosts);
    assert.deepEqual(restored.nodes, original.nodes);
    assert.deepEqual(restored.edges, original.edges);
});

test("12. Фильтры графа не урезают список тревог", async () => {
    const page = createPage();
    const data = JSON.parse(readMock("all_filters.json"));
    await upload(page, new FakeFile(JSON.stringify(data), "all_filters.json"));
    const before = page.getElement("alerts-list").children.map((item) => item.textContent);

    for (const id of ["filter-show-nodes", "filter-only-dead", "filter-hide-inactive-edges"]) {
        const filter = page.getElement(id);
        filter.checked = true;
        filter.dispatch("change");
    }

    const after = page.getElement("alerts-list").children.map((item) => item.textContent);
    assert.equal(page.getElement("alerts-count").textContent, String(data.alerts.length));
    assert.deepEqual(after, before);
});

test("13. Повторно обрабатывает тот же файл после успеха и после ошибки", async () => {
    const page = createPage();
    const goodFile = new FakeFile(readMock("normal.json"), "normal.json");
    await upload(page, goodFile);
    await upload(page, goodFile);
    assert.equal(page.graphCalls.length, 2);
    assert.equal(page.getElement("json-file-input").value, "");
    assert.equal(page.getElement("json-file-input").files.length, 0);

    const badFile = new FakeFile(readMock("invalid_schema.json"), "invalid_schema.json");
    await upload(page, badFile);
    await upload(page, badFile);
    assert.equal(page.getElement("error-message").textContent, "Файл не соответствует принятой структуре JSON-файла");
    assert.equal(page.getElement("json-file-input").value, "");
    assert.equal(page.getElement("json-file-input").files.length, 0);
});

test("14. file:// не запускает fetch, ручной выбор работает; HTTP обновляется и сохраняет данные при ошибке", async () => {
    const filePage = createPage({ protocol: "file:" });
    assert.equal(filePage.fetchCalls.length, 0);
    assert.equal(filePage.intervals.length, 0);
    await upload(filePage, new FakeFile(readMock("normal.json"), "normal.json"));
    assert.equal(filePage.graphCalls.length, 1);
    assert.equal(filePage.getElement("error-banner").classList.contains("hidden"), true);

    const firstStateText = readMock("all_filters.json");
    const recoveredStateText = readMock("normal.json");
    const httpPage = createPage({
        protocol: "http:",
        fetchResponses: [
            response(200, firstStateText),
            response(503, '{"detail":"недоступно"}'),
            response(200, recoveredStateText)
        ]
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(httpPage.fetchCalls.length, 1);
    assert.equal(httpPage.graphCalls.length, 1);
    assert.equal(httpPage.intervals.length, 1);
    assert.equal(httpPage.intervals[0].delay, 10000);
    const firstState = JSON.parse(firstStateText);
    assert.equal(httpPage.getElement("alerts-count").textContent, String(firstState.alerts.length));
    assert.equal(httpPage.graphCalls[0].nodes.length, firstState.nodes.length);

    const previousTime = httpPage.getElement("last-updated").textContent;
    const previousAlerts = httpPage.getElement("alerts-list").children.map((item) => item.textContent);
    await httpPage.intervals[0].callback();
    assert.equal(httpPage.fetchCalls.length, 2);
    assert.equal(httpPage.graphCalls.length, 1);
    assert.equal(httpPage.getElement("last-updated").textContent, previousTime);
    assert.equal(httpPage.getElement("alerts-count").textContent, String(firstState.alerts.length));
    assert.deepEqual(
        httpPage.getElement("alerts-list").children.map((item) => item.textContent),
        previousAlerts
    );
    assert.equal(httpPage.getElement("error-message").textContent, "Не удалось загрузить файл состояния");

    await httpPage.intervals[0].callback();
    assert.equal(httpPage.fetchCalls.length, 3);
    assert.equal(httpPage.graphCalls.length, 2, "повторный HTTP 200 обновляет граф");
    assert.equal(
        httpPage.getElement("last-updated").textContent,
        new Date(`${JSON.parse(recoveredStateText).generated_at}Z`).toLocaleString("ru-RU")
    );
    assert.equal(httpPage.getElement("alerts-count").textContent, "0");
    assert.equal(httpPage.getElement("error-banner").classList.contains("hidden"), true);

    await upload(httpPage, new FakeFile(firstStateText, "manual-over-http.json"));
    assert.equal(httpPage.fetchCalls.length, 3, "ручной файл не должен запускать дополнительный fetch");
    assert.equal(httpPage.graphCalls.length, 3, "ручная загрузка работает и по HTTP");
    assert.equal(httpPage.getElement("error-banner").classList.contains("hidden"), true);
});

test("15. generated_at из UTC показывается в фиксированном местном часовом поясе", async () => {
    const page = createPage();
    const data = JSON.parse(readMock("all_filters.json"));
    await upload(page, new FakeFile(JSON.stringify(data), "all_filters.json"));
    const expected = new Date(`${data.generated_at}Z`).toLocaleString("ru-RU");
    const withoutUtc = new Date(data.generated_at).toLocaleString("ru-RU");
    assert.notEqual(expected, withoutUtc, "фикстура должна отличаться при ошибочной локальной трактовке UTC");
    assert.equal(page.getElement("last-updated").textContent, expected);
});

test("16. Клик по тревоге находит цель, закрывает панель и открывает инспектор", async () => {
    const page = createPage();
    await upload(page, new FakeFile(readMock("all_filters.json"), "all_filters.json"));
    page.getElement("btn-alerts").dispatch("click");
    const alertsPanel = page.getElement("alerts-panel");
    assert.equal(alertsPanel.classList.contains("hidden"), false);

    const target = page.getElement("alerts-list").children.find(
        (item) => item.dataset.targetId === "api-a1"
    );
    assert.ok(target, "в списке должна быть тревога api-a1");
    page.getElement("alerts-list").dispatch("click", { target });

    assert.deepEqual(page.inspectorTargets, ["api-a1"]);
    assert.deepEqual(page.searchQueries, ["api-a1"]);
    assert.equal(page.getElement("inspector").classList.contains("hidden"), false);
    assert.equal(alertsPanel.classList.contains("hidden"), true);
});

test("17. Отклоняет файл без thresholds.cpu_load (контракт v0.5)", async () => {
    const page = createPage();
    const data = JSON.parse(readMock("all_filters.json"));
    delete data.thresholds.cpu_load;
    await upload(page, new FakeFile(JSON.stringify(data), "no-cpu-load.json"));
    assert.equal(
        page.getElement("error-message").textContent,
        "Файл не соответствует принятой структуре JSON-файла"
    );
    assert.match(page.consoleErrors.join("\n"), /thresholds\.cpu_load/);
    assert.equal(page.graphCalls.length, 0);
});

test("18. Битый ручной файл снимает выбор — автообновление снова читает state.json", async () => {
    const page = createPage({
        protocol: "http:",
        fetchResponses: [
            response(200, readMock("normal.json")),
            response(200, readMock("all_filters.json"))
        ]
    });
    await new Promise((resolve) => setImmediate(resolve));
    const graphsBefore = page.graphCalls.length;

    await upload(page, new FakeFile(readMock("invalid_schema.json"), "invalid_schema.json"));
    assert.equal(
        page.getElement("error-message").textContent,
        "Файл не соответствует принятой структуре JSON-файла"
    );
    assert.equal(page.graphCalls.length, graphsBefore, "битый файл не обновляет граф");

    await page.intervals[0].callback();
    assert.equal(page.fetchCalls.length, 2, "автообновление продолжает ходить за state.json");
    assert.equal(page.graphCalls.length, graphsBefore + 1, "следующий state.json снова применяется");
    assert.equal(page.getElement("error-banner").classList.contains("hidden"), true);
});

test("19. Отклоняет перевёрнутые пороги трафика (warn больше crit)", async () => {
    const page = createPage();
    const data = JSON.parse(readMock("all_filters.json"));
    data.thresholds.traffic_warn = 60000000;
    data.thresholds.traffic_crit = 50000000;
    await upload(page, new FakeFile(JSON.stringify(data), "inverted-traffic.json"));
    assert.equal(
        page.getElement("error-message").textContent,
        "Файл не соответствует принятой структуре JSON-файла"
    );
    assert.match(page.consoleErrors.join("\n"), /thresholds\.traffic_warn/);
    assert.equal(page.graphCalls.length, 0);
});

// Запускает все независимые сценарии и возвращает ненулевой код при любом провале.
async function runTests() {
    let passed = 0;
    let failed = 0;

    for (const item of tests) {
        try {
            await item.run();
            passed += 1;
            console.log(`✓ ${item.name}`);
        } catch (error) {
            failed += 1;
            console.error(`✗ ${item.name}: ${error.stack || error.message}`);
        }
    }

    console.log(`Итого: пройдено ${passed}, провалено ${failed}`);
    if (failed > 0) {
        process.exitCode = 1;
    }
}

runTests().catch((error) => {
    console.error(`✗ Ошибка запуска тестов: ${error.stack || error.message}`);
    process.exitCode = 1;
});
