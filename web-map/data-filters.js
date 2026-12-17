// Загружает JSON для карты, проверяет его по контракту v0.5
// и передаёт графу, когда функция отрисовки уже доступна.
(() => {
    const AUTO_REFRESH_INTERVAL_MS = 10000;
    const STATE_FILE_URL = "state.json";
    const VALID_STATUSES = ["active", "dead", "unknown"];
    const VALID_ALERT_TYPES = ["host_down", "node_dead", "cpu_load"];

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
        inspectorPanel: document.getElementById("inspector"),
        closeInspectorButton: document.getElementById("btn-close-inspector"),
        inspectorName: document.getElementById("inspector-name"),
        inspectorType: document.getElementById("param-type"),
        searchInput: document.getElementById("search-input"),
        showHostsFilter: document.getElementById("filter-show-hosts"),
        showNodesFilter: document.getElementById("filter-show-nodes"),
        onlyDeadFilter: document.getElementById("filter-only-dead"),
        hideInactiveEdgesFilter: document.getElementById("filter-hide-inactive-edges"),
        hideTrafficFilter: document.getElementById("filter-hide-traffic")
    };

    let selectedFile = null;
    let requestNumber = 0;
    let urlRequestIsRunning = false;
    let lastValidState = null;
    let alertNavigationPending = false;
    let alertInspectorSignature = "";
    let alertFilterSession = new Map();
    let inspectorWasVisible = false;
    let ignoreNextInspectorClose = false;
    let alertResetTimer = null;
    let alertResetSignature = "";

    // Собирает подпись открытого инспектора, чтобы отличить его от другой выбранной цели.
    function getInspectorSignature() {
        return [
            elements.inspectorPanel?.textContent || "",
            elements.inspectorName?.textContent || "",
            elements.inspectorType?.textContent || ""
        ].join("|");
    }

    // Отменяет отложенный сброс, если пользователь успел начать другое действие.
    function cancelScheduledAlertReset() {
        if (alertResetTimer !== null) {
            window.clearTimeout(alertResetTimer);
            alertResetTimer = null;
        }
        alertResetSignature = "";
    }

    // Запоминает пользовательское значение фильтра, если он меняет временное состояние.
    function rememberManualFilterChange(filterId, filter) {
        const saved = alertFilterSession.get(filterId);
        if (saved && filter) {
            saved.restoreValue = filter.checked;
        }
    }

    // Временно меняет фильтр, сохраняя первоначальное или последнее ручное значение.
    function temporarilySetAlertFilter(filterId, filter, value) {
        if (!filter) {
            return;
        }

        let saved = alertFilterSession.get(filterId);
        if (!saved) {
            saved = { filter, restoreValue: filter.checked };
            alertFilterSession.set(filterId, saved);
        }

        saved.filter.checked = value;
    }

    // Возвращает временные фильтры к сохранённым значениям и при необходимости обновляет граф.
    function restoreTemporaryAlertFilters(updateGraph) {
        let changed = false;
        alertFilterSession.forEach((saved) => {
            if (saved.filter.checked !== saved.restoreValue) {
                saved.filter.checked = saved.restoreValue;
                changed = true;
            }
        });

        alertFilterSession.clear();
        if (changed && updateGraph) {
            renderFilteredState();
        }
    }

    // Завершает тревожный режим при ручном выборе другого узла, не меняя фильтры и камеру.
    function finishAlertViewForManualSelection() {
        alertNavigationPending = false;
        alertInspectorSignature = "";
        alertFilterSession.clear();
        cancelScheduledAlertReset();

        if (typeof window.applySearch === "function") {
            window.applySearch("");
        }
    }

    // После штатного закрытия возвращает обычную подсветку и общий вид текущего графа.
    function resetAlertNavigationView() {
        if (elements.searchInput) {
            elements.searchInput.value = "";
        }
        if (typeof window.applySearch === "function") {
            window.applySearch("");
        }

        const graph = window.graphInstance;
        if (graph && typeof graph.zoomToFit === "function") {
            graph.zoomToFit(800);
        }
    }

    // После закрытия восстанавливает временные фильтры; полный сброс нужен только для тревоги.
    function handleInspectorClose() {
        const currentSignature = getInspectorSignature();
        const wasAlertTarget = alertNavigationPending
            && currentSignature === alertInspectorSignature;

        if (!wasAlertTarget) {
            alertNavigationPending = false;
            alertInspectorSignature = "";
            return;
        }

        const closingSignature = alertInspectorSignature;
        alertNavigationPending = false;
        alertInspectorSignature = "";

        // Ждём, пока graph.js скроет панель и пересчитает холст.
        alertResetSignature = closingSignature;
        alertResetTimer = window.setTimeout(() => {
            alertResetTimer = null;
            alertResetSignature = "";
            try {
                restoreTemporaryAlertFilters(true);
                if (wasAlertTarget) {
                    resetAlertNavigationView();
                }
            } catch (error) {
                console.warn("Не удалось восстановить вид карты после тревоги:", error);
            }
        }, 0);
    }

    // Следит за ручным выбором узла и закрытием инспектора, включая закрытие при перестройке графа.
    function watchInspectorSelection() {
        const inspectorFields = [elements.inspectorName, elements.inspectorType].filter(Boolean);
        if (typeof MutationObserver !== "function" || !elements.inspectorPanel) {
            return;
        }

        inspectorWasVisible = !elements.inspectorPanel.classList.contains("hidden");
        const observer = new MutationObserver(() => {
            const currentSignature = getInspectorSignature();
            if (alertNavigationPending && currentSignature !== alertInspectorSignature) {
                finishAlertViewForManualSelection();
            } else if (alertResetTimer !== null && currentSignature !== alertResetSignature) {
                cancelScheduledAlertReset();
            }

            const isVisible = !elements.inspectorPanel.classList.contains("hidden");
            if (isVisible) {
                inspectorWasVisible = true;
            } else if (inspectorWasVisible) {
                inspectorWasVisible = false;
                if (ignoreNextInspectorClose) {
                    ignoreNextInspectorClose = false;
                } else {
                    handleInspectorClose();
                }
            }
        });

        inspectorFields.forEach((field) => {
            observer.observe(field, { childList: true, characterData: true, subtree: true });
        });
        observer.observe(elements.inspectorPanel, {
            attributes: true,
            attributeFilter: ["class"]
        });
    }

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
            schema: "Файл не соответствует принятой структуре JSON-файла",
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
        // Границы трафика идут по возрастанию: при warn > crit ступень «средняя
        // нагрузка» недостижима — всё, что выше warn, сразу crit.
        requireValue(
            data.thresholds.traffic_warn <= data.thresholds.traffic_crit,
            "thresholds.traffic_warn",
            "не больше thresholds.traffic_crit"
        );
        // cpu_load добавлен в thresholds контрактом v0.5 — без него файл неполный.
        requireValue(
            typeof data.thresholds.cpu_load === "number"
                && Number.isFinite(data.thresholds.cpu_load)
                && data.thresholds.cpu_load >= 0,
            "thresholds.cpu_load",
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

    function updateLastUpdated(generatedAtUtc) {
        if (!elements.lastUpdated) {
            return;
        }

        // generated_at — время создания данных в UTC, а не момент их загрузки картой.
        elements.lastUpdated.textContent = new Date(`${generatedAtUtc}Z`).toLocaleString("ru-RU");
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
        alertNavigationPending = false;
        alertInspectorSignature = "";
        cancelScheduledAlertReset();
        restoreTemporaryAlertFilters(false);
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
            alertItem.dataset.alertTarget = "true";
            alertItem.dataset.targetType = alert.target_type;
            alertItem.dataset.targetId = alert.target_id;
            alertItem.setAttribute("role", "button");
            alertItem.tabIndex = 0;
            alertItem.setAttribute("aria-label", `Открыть: ${alert.message}`);
            alertItem.style.cursor = "pointer";
            elements.alertsList.append(alertItem);
        });
    }

    // Возвращает цель из последнего успешно загруженного состояния, а не из старого элемента списка.
    function findAlertTarget(targetType, targetId) {
        if (!lastValidState || typeof targetId !== "string") {
            return null;
        }

        const collection = targetType === "host"
            ? lastValidState.hosts
            : targetType === "node"
                ? lastValidState.nodes
                : [];

        return collection.find((item) => item.id === targetId) || null;
    }

    // Проверяет, готовы ли публичные функции графа для перехода к тревоге.
    function graphNavigationIsReady() {
        const graph = window.graphInstance;
        return typeof window.applySearch === "function"
            && typeof window.findHits === "function"
            && typeof window.openInspectorById === "function"
            && graph
            && typeof graph.graphData === "function"
            && typeof graph.cameraPosition === "function";
    }

    // Проверяет, представляет ли нарисованный узел точную цель или группу с этой целью.
    function graphNodeContainsTarget(graphNode, targetType, target) {
        if (!graphNode.group) {
            const expectedKind = targetType === "host" ? "host" : "node";
            return graphNode.id === target.id && graphNode.kind === expectedKind;
        }

        if (targetType === "host") {
            return Array.isArray(graphNode.group.hostIds)
                && graphNode.group.hostIds.includes(target.id);
        }

        return Array.isArray(graphNode.group.items)
            && graphNode.group.items.some((item) => item.id === target.id);
    }

    // Сверяет результаты поиска с точными данными и находит единственный отображаемый узел.
    function findExactGraphTarget(targetType, target) {
        const hitIds = window.findHits(target.id);
        if (!Array.isArray(hitIds)) {
            return { hitIds: [], matches: [] };
        }

        const graphNodes = window.graphInstance.graphData()?.nodes || [];
        const uniqueHitIds = [...new Set(hitIds)];
        const matches = graphNodes.filter((graphNode) => (
            uniqueHitIds.includes(graphNode.id)
            && graphNodeContainsTarget(graphNode, targetType, target)
        ));

        return { hitIds: uniqueHitIds, matches };
    }

    // Возвращает все включённые фильтры, которые сейчас скрывают цель.
    function findBlockingFilters(targetType, target) {
        const blockers = [];
        const showHosts = !elements.showHostsFilter || elements.showHostsFilter.checked;
        const showNodes = !elements.showNodesFilter || elements.showNodesFilter.checked;
        const onlyDead = Boolean(elements.onlyDeadFilter?.checked);

        if (targetType === "host" && !showHosts) {
            blockers.push({ id: "hosts", label: "Серверы" });
        }
        if (targetType === "node" && !showNodes) {
            blockers.push({ id: "nodes", label: "Контейнеры" });
        }
        if (onlyDead && target.status !== "dead") {
            blockers.push({ id: "only-dead", label: "Только мёртвые" });
        }

        return blockers;
    }

    // Показывает пояснение внутри списка уведомлений; такое сообщение не является тревогой.
    function showAlertsInfo(message, buttonLabel, onButtonClick) {
        if (!elements.alertsList) {
            return;
        }

        elements.alertsList.querySelector("[data-alert-info]")?.remove();

        const item = document.createElement("li");
        item.className = "alerts-empty";
        item.dataset.alertInfo = "true";
        item.setAttribute("role", "status");
        item.style.display = "flex";
        item.style.flexDirection = "column";
        item.style.alignItems = "center";
        item.style.textAlign = "center";

        const text = document.createElement("span");
        text.textContent = message;
        text.style.width = "100%";
        text.style.overflowWrap = "anywhere";
        item.append(text);

        if (buttonLabel && typeof onButtonClick === "function") {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "btn-primary";
            button.textContent = buttonLabel;
            button.style.alignSelf = "center";
            button.style.marginTop = "14px";
            button.addEventListener("click", onButtonClick);
            item.append(button);
        }

        elements.alertsList.append(item);
    }

    // Подготавливает доступный узел тревоги: Enter и пробел работают так же, как щелчок.
    function activateAlertFromEvent(event) {
        const alertItem = event.target.closest('[data-alert-target="true"]');
        if (!alertItem || !elements.alertsList.contains(alertItem)) {
            return;
        }

        if (event.type === "keydown") {
            if (event.key !== "Enter" && event.key !== " ") {
                return;
            }
            event.preventDefault();
        }

        openAlertTarget(alertItem.dataset.targetType, alertItem.dataset.targetId);
    }

    // Новый ввод поиска отменяет отложенный сброс от предыдущей тревожной навигации.
    function handleSearchInput() {
        alertNavigationPending = false;
        alertInspectorSignature = "";
        cancelScheduledAlertReset();
        restoreTemporaryAlertFilters(true);
    }

    // Подбирает поисковый запрос, который наводит applySearch только на уже проверенную цель.
    function findSafeSearchQuery(targetType, target, graphNode) {
        const fields = targetType === "host"
            ? [target.id, target.datacenter]
            : [target.id, target.name, target.host_id, target.service_group, target.vm_id];

        for (const field of fields) {
            if (typeof field !== "string" || field.trim() === "") {
                continue;
            }

            const hits = window.findHits(field);
            if (Array.isArray(hits) && hits.length === 1 && hits[0] === graphNode.id) {
                return field;
            }
        }

        return null;
    }

    // Проверяет, закончила ли физика графа размещать узел на холсте.
    function graphNodeHasPosition(graphNode) {
        return Number.isFinite(graphNode.x)
            && Number.isFinite(graphNode.y)
            && (graphNode.z === undefined || graphNode.z === null || Number.isFinite(graphNode.z));
    }

    // Если поиск неоднозначен, сохраняет направление текущей камеры и наводит её на точную цель.
    function moveCameraToExactTarget(graphNode) {
        if (!graphNodeHasPosition(graphNode)) {
            return false;
        }

        const graph = window.graphInstance;
        const targetZ = Number.isFinite(graphNode.z) ? graphNode.z : 0;
        const camera = graph.cameraPosition();
        const lookAt = camera && camera.lookAt;
        let dx = camera && lookAt ? camera.x - lookAt.x : 0;
        let dy = camera && lookAt ? camera.y - lookAt.y : 0;
        let dz = camera && lookAt ? camera.z - lookAt.z : 0;
        let distance = Math.sqrt(dx * dx + dy * dy + dz * dz);

        if (!Number.isFinite(distance) || distance < 100) {
            dx = 0;
            dy = 0;
            dz = 1;
            distance = 600;
        }

        const scale = distance / Math.sqrt(dx * dx + dy * dy + dz * dz);
        graph.cameraPosition({
            x: graphNode.x + dx * scale,
            y: graphNode.y + dy * scale,
            z: targetZ + dz * scale
        }, graphNode, 800);
        return true;
    }

    // Открывает только однозначно найденную цель или содержащую её группу.
    function navigateToAlertTarget(targetType, target, location) {
        const graphNode = location.matches[0];
        if (!graphNodeHasPosition(graphNode)) {
            showAlertsInfo("Карта ещё размещает узлы. Попробуйте перейти к тревоге ещё раз.");
            return false;
        }

        const safeQuery = location.hitIds.length === 1
            ? target.id
            : findSafeSearchQuery(targetType, target, graphNode);

        if (safeQuery && Number.isFinite(graphNode.z)) {
            window.applySearch(safeQuery);
        } else {
            // Неоднозначный поиск или 2D-узел без координаты z: не панорамируем к первому совпадению.
            window.applySearch("");
            if (!moveCameraToExactTarget(graphNode)) {
                showAlertsInfo("Не удалось переместить камеру к выбранному узлу.");
                return false;
            }
        }

        if (!window.openInspectorById(graphNode.id)) {
            showAlertsInfo("Не удалось однозначно определить положение узла на карте.");
            return false;
        }

        alertInspectorSignature = getInspectorSignature();
        cancelScheduledAlertReset();
        alertNavigationPending = true;
        elements.alertsPanel?.classList.add("hidden");
        elements.alertsList?.querySelector("[data-alert-info]")?.remove();
        return true;
    }

    // Повторно разрешает цель и состояние фильтров перед каждым переходом.
    function openAlertTarget(targetType, targetId, positionCheck = 0) {
        const target = findAlertTarget(targetType, targetId);
        if (!target) {
            showAlertsInfo("Узел не найден в текущих данных.");
            return;
        }
        if (!graphNavigationIsReady()) {
            showAlertsInfo("Переход к узлу сейчас недоступен.");
            return;
        }

        let location;
        try {
            location = findExactGraphTarget(targetType, target);
        } catch (error) {
            console.warn("Не удалось проверить положение цели тревоги:", error);
            showAlertsInfo("Переход к узлу сейчас недоступен.");
            return;
        }

        const blockers = findBlockingFilters(targetType, target);
        if (blockers.length > 0) {
            const objectName = targetType === "host" ? "Сервер" : "Контейнер";
            const filterNames = blockers.map((filter) => `«${filter.label}»`).join(", ");
            const filterWord = blockers.length > 1 ? "фильтрами" : "фильтром";
            showAlertsInfo(
                `${objectName} ${target.id} скрыт ${filterWord} ${filterNames}.`,
                "Показать узел",
                () => revealAlertTarget(targetType, targetId)
            );
            return;
        }

        if (location.matches.length !== 1) {
            showAlertsInfo("Не удалось однозначно определить положение узла на карте.");
            return;
        }

        if (!graphNodeHasPosition(location.matches[0])) {
            if (positionCheck < 20) {
                showAlertsInfo("Карта размещает узлы. Ищу положение выбранного узла…");
                window.setTimeout(
                    () => openAlertTarget(targetType, targetId, positionCheck + 1),
                    100
                );
            } else {
                showAlertsInfo("Карта не успела разместить узел. Попробуйте перейти к тревоге ещё раз.");
            }
            return;
        }

        try {
            navigateToAlertTarget(targetType, target, location);
        } catch (error) {
            console.warn("Не удалось перейти к цели тревоги:", error);
            showAlertsInfo("Переход к узлу сейчас недоступен.");
        }
    }

    // Снимает только обнаруженные блокирующие фильтры, затем повторно проверяет свежие данные.
    function revealAlertTarget(targetType, targetId) {
        const target = findAlertTarget(targetType, targetId);
        if (!target) {
            showAlertsInfo("Узел не найден в текущих данных.");
            return;
        }
        if (!graphNavigationIsReady()) {
            showAlertsInfo("Переход к узлу сейчас недоступен.");
            return;
        }

        let location;
        try {
            location = findExactGraphTarget(targetType, target);
        } catch (error) {
            console.warn("Не удалось повторно проверить цель тревоги:", error);
            showAlertsInfo("Переход к узлу сейчас недоступен.");
            return;
        }

        const blockers = findBlockingFilters(targetType, target);
        if (blockers.length === 0) {
            openAlertTarget(targetType, targetId);
            return;
        }

        blockers.forEach((filter) => {
            if (filter.id === "hosts" && elements.showHostsFilter) {
                temporarilySetAlertFilter(filter.id, elements.showHostsFilter, true);
            }
            if (filter.id === "nodes" && elements.showNodesFilter) {
                temporarilySetAlertFilter(filter.id, elements.showNodesFilter, true);
            }
            if (filter.id === "only-dead" && elements.onlyDeadFilter) {
                temporarilySetAlertFilter(filter.id, elements.onlyDeadFilter, false);
            }
        });

        // Перестройка графа сама закрывает инспектор; это не конец цепочки тревог.
        ignoreNextInspectorClose = Boolean(
            elements.inspectorPanel && !elements.inspectorPanel.classList.contains("hidden")
        );
        renderFilteredState();
        if (ignoreNextInspectorClose) {
            window.setTimeout(() => {
                ignoreNextInspectorClose = false;
            }, 0);
        }
        openAlertTarget(targetType, targetId);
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
            // Файл не прочитался или не прошёл проверку — снимаем ручной выбор:
            // иначе карта навсегда осталась бы на старых данных, а автообновление
            // по state.json молчало бы (loadFromUrl выходит при выбранном файле).
            if (selectedFile === file) {
                selectedFile = null;
            }
            if (requestId === requestNumber) {
                showLoadError(error, "file");
            }
        } finally {
            // Сбрасываем поле после обработки, чтобы тот же файл можно было выбрать снова.
            // Сверяем именно файл в поле, а не selectedFile: после ошибки выбор уже снят,
            // а поле всё равно надо очистить.
            if (elements.fileInput?.files?.[0] === file) {
                elements.fileInput.value = "";
            }
        }
    }

    function connectInterface() {
        updateAlerts([]);
        watchInspectorSelection();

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

        elements.alertsList?.addEventListener("click", activateAlertFromEvent);
        elements.alertsList?.addEventListener("keydown", activateAlertFromEvent);
        elements.closeInspectorButton?.addEventListener("click", handleInspectorClose);
        elements.searchInput?.addEventListener("input", handleSearchInput);

        [
            elements.showNodesFilter,
            elements.onlyDeadFilter,
            elements.hideInactiveEdgesFilter
        ].forEach((filter) => {
            filter?.addEventListener("change", renderFilteredState);
        });

        [
            ["hosts", elements.showHostsFilter],
            ["nodes", elements.showNodesFilter],
            ["only-dead", elements.onlyDeadFilter],
            ["inactive-edges", elements.hideInactiveEdgesFilter],
            ["traffic", elements.hideTrafficFilter]
        ].forEach(([filterId, filter]) => {
            filter?.addEventListener("change", () => {
                rememberManualFilterChange(filterId, filter);
            });
        });

        // Автозагрузка работает только по HTTP(S); ручная загрузка JSON остаётся доступна везде.
        if (window.location.protocol === "http:" || window.location.protocol === "https:") {
            // Ручной файл обновляется кнопкой, автозагрузка продолжает читать state.json по таймеру.
            window.setInterval(loadFromUrl, AUTO_REFRESH_INTERVAL_MS);
            loadFromUrl();
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", connectInterface, { once: true });
    } else {
        connectInterface();
    }
})();
