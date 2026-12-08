// Загружает JSON для карты, проверяет его по контракту v0.3
// и передаёт графу, когда функция отрисовки уже доступна.
(() => {
    const AUTO_REFRESH_INTERVAL_MS = 10000;
    const STATE_FILE_URL = "state.json";
    const VALID_STATUSES = ["active", "dead", "unknown"];
    const VALID_ALERT_TYPES = ["host_down", "node_dead", "cpu_hot"];

    const elements = {
        refreshButton: document.getElementById("btn-refresh"),
        uploadButton: document.getElementById("btn-upload-json"),
        fileInput: document.getElementById("json-file-input"),
        lastUpdated: document.getElementById("last-updated"),
        errorBanner: document.getElementById("error-banner"),
        errorMessage: document.getElementById("error-message"),
        closeErrorButton: document.getElementById("btn-close-error"),
        alertsButton: document.getElementById("btn-alerts"),
        alertsPanel: document.getElementById("alerts-panel"),
        closeAlertsButton: document.getElementById("btn-close-alerts"),
        alertsCount: document.getElementById("alerts-count"),
        alertsList: document.getElementById("alerts-list"),
        showNodesFilter: document.getElementById("filter-show-nodes"),
        onlyDeadFilter: document.getElementById("filter-only-dead"),
        hideInactiveEdgesFilter: document.getElementById("filter-hide-inactive-edges")
    };

    let selectedFile = null;
    let requestNumber = 0;
    let urlRequestIsRunning = false;
    let lastValidState = null;

    function showError(message) {
        if (elements.errorMessage) {
            elements.errorMessage.textContent = message;
        }

        elements.errorBanner?.classList.remove("hidden");
    }

    function makeLoadError(code, originalError) {
        const error = new Error(originalError?.message || code);
        error.code = code;
        error.originalError = originalError;
        return error;
    }

    function showLoadError(error, fallbackCode) {
        const messages = {
            empty: "Файл JSON пустой",
            syntax: "Файл JSON повреждён или содержит синтаксическую ошибку",
            schema: "Структура файла не соответствует контракту v0.3",
            fetch: "Не удалось загрузить файл состояния",
            file: "Не удалось прочитать файл JSON"
        };
        const code = error?.code || fallbackCode;
        const technicalDetails = error?.originalError || error;

        // Пользователю показываем короткое сообщение, подробности остаются для разработчика.
        console.error("Подробности ошибки загрузки JSON:", technicalDetails);
        showError(messages[code] || messages.file);
    }

    function hideError() {
        elements.errorBanner?.classList.add("hidden");
    }

    function isIsoDateTime(value) {
        if (typeof value !== "string") {
            return false;
        }

        const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(value);
        if (!parts) {
            return false;
        }

        const year = Number(parts[1]);
        const month = Number(parts[2]);
        const day = Number(parts[3]);
        const hour = Number(parts[4]);
        const minute = Number(parts[5]);
        const second = Number(parts[6]);
        const isLeapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
        const daysInMonth = [
            31, isLeapYear ? 29 : 28, 31, 30, 31, 30,
            31, 31, 30, 31, 30, 31
        ];

        return month >= 1
            && month <= 12
            && day >= 1
            && day <= daysInMonth[month - 1]
            && hour <= 23
            && minute <= 59
            && second <= 59;
    }

    function requireValue(condition, path, expected) {
        if (!condition) {
            throw new Error(`Поле "${path}" должно быть ${expected}.`);
        }
    }

    function requireString(value, path) {
        requireValue(typeof value === "string" && value.length > 0, path, "непустой строкой");
    }

    function requireNullableString(value, path) {
        requireValue(value === null || typeof value === "string", path, "строкой или null");
    }

    function requireMetric(value, path) {
        requireValue(
            value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100),
            path,
            "числом от 0 до 100 или null"
        );
    }

    function requireStatus(value, path) {
        requireValue(VALID_STATUSES.includes(value), path, "статусом active, dead или unknown");
    }

    function requireArray(value, path) {
        requireValue(Array.isArray(value), path, "массивом");
    }

    function validateState(data) {
        requireValue(
            data !== null && typeof data === "object" && !Array.isArray(data),
            "корень JSON",
            "объектом"
        );

        requireValue(data.schema_version === 1, "schema_version", "равным 1");
        requireValue(isIsoDateTime(data.generated_at), "generated_at", "датой YYYY-MM-DDTHH:MM:SS");
        requireValue(data.source === "mocks" || data.source === "real", "source", "значением mocks или real");
        requireValue(
            data.thresholds !== null && typeof data.thresholds === "object" && !Array.isArray(data.thresholds),
            "thresholds",
            "объектом"
        );
        requireValue(
            typeof data.thresholds.dead_hours === "number"
                && Number.isFinite(data.thresholds.dead_hours)
                && data.thresholds.dead_hours >= 0,
            "thresholds.dead_hours",
            "неотрицательным числом"
        );
        requireValue(
            typeof data.thresholds.traffic_warn === "number"
                && Number.isFinite(data.thresholds.traffic_warn)
                && data.thresholds.traffic_warn >= 0,
            "thresholds.traffic_warn",
            "неотрицательным числом"
        );
        requireValue(
            typeof data.thresholds.traffic_crit === "number"
                && Number.isFinite(data.thresholds.traffic_crit)
                && data.thresholds.traffic_crit >= 0,
            "thresholds.traffic_crit",
            "неотрицательным числом"
        );

        requireArray(data.hosts, "hosts");
        data.hosts.forEach((host, index) => {
            const path = `hosts[${index}]`;
            requireValue(host !== null && typeof host === "object" && !Array.isArray(host), path, "объектом");
            requireString(host.id, `${path}.id`);
            requireNullableString(host.datacenter, `${path}.datacenter`);
            requireStatus(host.status, `${path}.status`);
            requireMetric(host.cpu, `${path}.cpu`);
            requireMetric(host.ram, `${path}.ram`);
        });

        requireArray(data.nodes, "nodes");
        data.nodes.forEach((node, index) => {
            const path = `nodes[${index}]`;
            requireValue(node !== null && typeof node === "object" && !Array.isArray(node), path, "объектом");
            requireString(node.id, `${path}.id`);
            requireString(node.name, `${path}.name`);
            requireString(node.host_id, `${path}.host_id`);
            requireNullableString(node.vm_id, `${path}.vm_id`);
            requireNullableString(node.service_group, `${path}.service_group`);
            requireMetric(node.cpu, `${path}.cpu`);
            requireMetric(node.ram, `${path}.ram`);
            requireStatus(node.status, `${path}.status`);
            requireValue(
                node.last_active_at === null || isIsoDateTime(node.last_active_at),
                `${path}.last_active_at`,
                "датой YYYY-MM-DDTHH:MM:SS или null"
            );
        });

        // Контракт разрешает не передавать edges вообще или передавать пустой массив.
        if (data.edges !== undefined) {
            requireArray(data.edges, "edges");
            data.edges.forEach((edge, index) => {
                const path = `edges[${index}]`;
                requireValue(edge !== null && typeof edge === "object" && !Array.isArray(edge), path, "объектом");
                requireString(edge.source, `${path}.source`);
                requireString(edge.target, `${path}.target`);
                requireValue(
                    Number.isInteger(edge.traffic) && edge.traffic >= 0,
                    `${path}.traffic`,
                    "целым неотрицательным числом"
                );
            });
        }

        requireArray(data.alerts, "alerts");
        data.alerts.forEach((alert, index) => {
            const path = `alerts[${index}]`;
            requireValue(alert !== null && typeof alert === "object" && !Array.isArray(alert), path, "объектом");
            requireValue(
                alert.target_type === "host" || alert.target_type === "node",
                `${path}.target_type`,
                "значением host или node"
            );
            requireString(alert.target_id, `${path}.target_id`);
            requireValue(VALID_ALERT_TYPES.includes(alert.type), `${path}.type`, "известным типом тревоги");
            requireValue(isIsoDateTime(alert.created_at), `${path}.created_at`, "датой YYYY-MM-DDTHH:MM:SS");
            requireString(alert.message, `${path}.message`);
        });
    }

    function updateLastUpdated(generatedAt) {
        if (!elements.lastUpdated) {
            return;
        }

        // Контракт хранит время генерации без часового пояса; показываем его локально.
        elements.lastUpdated.textContent = new Date(generatedAt).toLocaleString("ru-RU");
    }

    function sendDataToGraph(data) {
        if (typeof window.updateGraph !== "function") {
            // Например, граф ещё не подключён. Следующая загрузка повторит попытку.
            console.info("JSON загружен; window.updateGraph пока недоступна.");
            return;
        }

        try {
            window.updateGraph(data);
        } catch (error) {
            console.error("JSON проверен, но граф не смог обновиться:", error);
            showError("Данные загружены, но граф не смог их отобразить.");
        }
    }

    function applyState(data) {
        lastValidState = data;
        updateLastUpdated(data.generated_at);
        hideError();
        updateAlerts(data.alerts);
        renderFilteredState();
    }

    // Собирает отображаемые данные из полного состояния, не изменяя исходный JSON.
    function renderFilteredState() {
        if (!lastValidState) {
            return;
        }

        const onlyDead = Boolean(elements.onlyDeadFilter?.checked);
        const showNodes = !elements.showNodesFilter || elements.showNodesFilter.checked;
        const hideInactiveEdges = Boolean(elements.hideInactiveEdgesFilter?.checked);
        const hosts = lastValidState.hosts.filter((host) => !onlyDead || host.status === "dead");
        const nodes = showNodes
            ? lastValidState.nodes.filter((node) => !onlyDead || node.status === "dead")
            : [];
        const visibleIds = new Set([
            ...hosts.map((host) => host.id),
            ...nodes.map((node) => node.id)
        ]);
        const sourceEdges = lastValidState.edges || [];
        const edges = sourceEdges.filter((edge) => {
            const endpointsAreVisible = visibleIds.has(edge.source) && visibleIds.has(edge.target);
            const isNotInactive = !hideInactiveEdges || edge.traffic !== 0;
            return endpointsAreVisible && isNotInactive;
        });

        sendDataToGraph({ ...lastValidState, hosts, nodes, edges });
    }

    // Показывает готовые тревоги из проверенного состояния и обновляет их счётчик.
    function updateAlerts(alerts) {
        if (elements.alertsCount) {
            elements.alertsCount.textContent = String(alerts.length);
        }

        if (!elements.alertsList) {
            return;
        }

        elements.alertsList.replaceChildren();

        if (alerts.length === 0) {
            const emptyMessage = document.createElement("li");
            emptyMessage.className = "alerts-empty";
            emptyMessage.textContent = "Нет активных тревог";
            elements.alertsList.append(emptyMessage);
            return;
        }

        alerts.forEach((alert) => {
            const alertItem = document.createElement("li");
            alertItem.textContent = alert.message;
            elements.alertsList.append(alertItem);
        });
    }

    function parseAndValidateText(text) {
        if (typeof text === "string" && text.trim() === "") {
            throw makeLoadError("empty", new Error("Получен файл с пустым содержимым."));
        }

        let data;
        try {
            data = JSON.parse(text);
        } catch (error) {
            throw makeLoadError("syntax", error);
        }

        try {
            validateState(data);
        } catch (error) {
            throw makeLoadError("schema", error);
        }

        return data;
    }

    async function readAndApplyText(text, requestId) {
        const data = parseAndValidateText(text);

        // Более поздний выбор файла отменяет результат старой сетевой загрузки.
        if (requestId !== requestNumber) {
            return;
        }

        applyState(data);
    }

    async function loadFromUrl() {
        if (urlRequestIsRunning || selectedFile) {
            return;
        }

        urlRequestIsRunning = true;
        const requestId = ++requestNumber;

        try {
            const response = await fetch(STATE_FILE_URL, { cache: "no-store" });
            if (!response.ok) {
                throw makeLoadError("fetch", new Error(`HTTP ${response.status} для ${STATE_FILE_URL}.`));
            }

            await readAndApplyText(await response.text(), requestId);
        } catch (error) {
            if (requestId === requestNumber) {
                showLoadError(error, "fetch");
            }
        } finally {
            urlRequestIsRunning = false;
        }
    }

    async function loadFromSelectedFile(file) {
        const requestId = ++requestNumber;

        try {
            await readAndApplyText(await file.text(), requestId);
        } catch (error) {
            if (requestId === requestNumber) {
                showLoadError(error, "file");
            }
        }
    }

    function connectInterface() {
        updateAlerts([]);

        elements.refreshButton?.addEventListener("click", () => {
            if (selectedFile) {
                loadFromSelectedFile(selectedFile);
            } else {
                loadFromUrl();
            }
        });

        elements.uploadButton?.addEventListener("click", () => {
            elements.fileInput?.click();
        });

        elements.fileInput?.addEventListener("change", (event) => {
            const file = event.target.files?.[0];
            if (!file) {
                return;
            }

            selectedFile = file;
            loadFromSelectedFile(file);
        });

        elements.closeErrorButton?.addEventListener("click", hideError);

        elements.alertsButton?.addEventListener("click", () => {
            elements.alertsPanel?.classList.toggle("hidden");
        });

        elements.closeAlertsButton?.addEventListener("click", () => {
            elements.alertsPanel?.classList.add("hidden");
        });

        [
            elements.showNodesFilter,
            elements.onlyDeadFilter,
            elements.hideInactiveEdgesFilter
        ].forEach((filter) => {
            filter?.addEventListener("change", renderFilteredState);
        });

        // Автоматически перечитываем state.json; выбранный вручную файл
        // обновляется по кнопке, так как браузер не следит за его изменениями на диске.
        window.setInterval(loadFromUrl, AUTO_REFRESH_INTERVAL_MS);
        loadFromUrl();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", connectInterface, { once: true });
    } else {
        connectInterface();
    }
})();
