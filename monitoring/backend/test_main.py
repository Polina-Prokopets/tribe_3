from fastapi.testclient import TestClient

import json

import main
from main import app

client = TestClient(app)

# Допустимые статусы узла/сервера по КОНТРАКТ.md.
ALLOWED_STATUSES = {"active", "dead", "unknown"}


def validate_state(data: dict) -> list[str]:
    """Проверяет файл состояния по правилам КОНТРАКТ.md v0.5.

    Возвращает список ошибок (пустой список = файл валиден).
    """
    errors = []

    for field in (
        "schema_version", "generated_at", "source", "thresholds",
        "hosts", "nodes", "edges", "alerts",
    ):
        if field not in data:
            errors.append(f"нет поля '{field}'")

    if data.get("schema_version") != 1:
        errors.append("schema_version должен быть равен 1")

    if data.get("source") not in ("mocks", "real"):
        errors.append("source должен быть 'mocks' или 'real'")

    thresholds = data.get("thresholds", {})
    for field in ("dead_hours", "cpu_load", "traffic_warn", "traffic_crit"):
        if field not in thresholds:
            errors.append(f"в thresholds нет '{field}'")

    for host in data.get("hosts", []):
        if host.get("status") not in ALLOWED_STATUSES:
            errors.append(f"у хоста {host.get('id')} недопустимый status: {host.get('status')}")

    for node in data.get("nodes", []):
        if node.get("status") not in ALLOWED_STATUSES:
            errors.append(f"у узла {node.get('id')} недопустимый status: {node.get('status')}")

    return errors


def test_post_metrics_missing_host_id_returns_400():
    """Замер без host_id — ошибка клиента: 400, а не молчаливый пропуск."""
    response = client.post("/api/metrics", json={"cpu": 38})
    assert response.status_code == 400
    assert "host_id" in response.json()["detail"]


def test_post_metrics_bad_json_returns_400():
    """Битое тело запроса — 400, сервер не падает."""
    response = client.post(
        "/api/metrics", content=b"{not json", headers={"content-type": "application/json"}
    )
    assert response.status_code == 400


def test_post_metrics_infinity_and_bad_utf8_return_400():
    """Экзотически битое тело (Infinity в JSON, не UTF-8) — тот же 400, а не 500.

    json.loads пропускает NaN/Infinity как float (round(inf) давал OverflowError),
    а тело не в UTF-8 роняло request.json() UnicodeDecodeError — оба случая
    должны быть ошибкой клиента, а не «внутренней ошибкой сервера».
    """
    infinity = client.post(
        "/api/metrics",
        content=b'{"host_id": "real-1", "collected_at": "2026-12-09T12:00:00", "cpu": Infinity}',
        headers={"content-type": "application/json"},
    )
    assert infinity.status_code == 400
    assert "cpu" in infinity.json()["detail"]

    bad_utf8 = client.post(
        "/api/metrics",
        content=b'\xff\xfe{"host_id": "real-1"}',
        headers={"content-type": "application/json"},
    )
    assert bad_utf8.status_code == 400


def test_post_metrics_out_of_range_percent_returns_400():
    """cpu вне 0-100 — ошибка клиента 400, а не 503 от CHECK в базе."""
    response = client.post("/api/metrics", json={"host_id": "real-1", "cpu": 120})
    assert response.status_code == 400


def test_post_metrics_writes_measurement_to_db(live_db):
    """Полный замер от агента записывается: 200, в measurements есть строка."""
    payload = {
        "source": "real",
        "host_id": "test-api-host",
        "collected_at": "2026-12-09T12:00:00",
        "cpu": 38.2,
        "ram": 55.1,
        "ram_used_gb": 4.2,
        "ram_total_gb": 16.0,
        "containers": [
            {"name": "test-api-web", "status": "running",
             "last_active_at": "2026-12-09T12:00:00"},
        ],
    }
    with live_db.cursor() as cursor:
        cursor.execute("delete from hosts where id = 'test-api-host'")
        cursor.execute("delete from measurements where target_id = 'test-api-host'")
    live_db.commit()

    response = client.post("/api/metrics", json=payload)

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}
    with live_db.cursor() as cursor:
        cursor.execute(
            "select count(*) from measurements where target_id = 'test-api-host'"
        )
        count = cursor.fetchone()[0]
        cursor.execute("delete from hosts where id = 'test-api-host'")
        cursor.execute("delete from measurements where target_id = 'test-api-host'")
    live_db.commit()
    assert count == 1


def test_get_state_passes_contract():
    response = client.get("/api/state")
    assert response.status_code == 200
    errors = validate_state(response.json())
    assert errors == []


# --- API истории замеров сервера (карточка «API истории замеров сервера») ---
# Первые четыре теста — без базы: подменяем fetch_host_metrics, чтобы проверить
# форму ответа эндпоинта (разбор ответа, пустая история, null, 503). Последний —
# через live_db: реальные строки measurements читаются и отдаются по порядку.


def test_get_host_metrics_returns_format_with_null(monkeypatch):
    """Формат ответа по карточке: host_id + points, null в cpu остаётся null."""
    monkeypatch.setattr(
        "main.fetch_host_metrics",
        lambda settings, host_id, limit=60: [
            {"measured_at": "2026-12-13T10:00:00", "cpu": 38, "ram": 55},
            {"measured_at": "2026-12-13T10:00:05", "cpu": None, "ram": 56},
        ],
    )
    response = client.get("/api/hosts/server-1/metrics")
    assert response.status_code == 200
    assert response.json() == {
        "host_id": "server-1",
        "points": [
            {"measured_at": "2026-12-13T10:00:00", "cpu": 38, "ram": 55},
            {"measured_at": "2026-12-13T10:00:05", "cpu": None, "ram": 56},
        ],
    }


def test_get_host_metrics_empty_history_returns_empty_points(monkeypatch):
    """Замеров нет — 200 с points: [] (это не ошибка, а пустой график)."""
    monkeypatch.setattr("main.fetch_host_metrics", lambda *args, **kwargs: [])
    response = client.get("/api/hosts/nobody/metrics")
    assert response.status_code == 200
    assert response.json() == {"host_id": "nobody", "points": []}


def test_get_host_metrics_db_unavailable_returns_503(monkeypatch):
    """База недоступна — 503 с понятным detail, а не пустой список."""
    def boom(*args, **kwargs):
        raise RuntimeError("нет соединения с базой")

    monkeypatch.setattr("main.fetch_host_metrics", boom)
    response = client.get("/api/hosts/server-1/metrics")
    assert response.status_code == 503
    assert "detail" in response.json()


def test_get_host_metrics_rejects_bad_limit():
    """limit вне 1-2000 — ошибка клиента 400 (проверяется до обращения к базе)."""
    response = client.get("/api/hosts/server-1/metrics", params={"limit": 0})
    assert response.status_code == 400


def test_get_host_metrics_limit_ceiling_is_2000(monkeypatch):
    """Потолок ответа — 2000 точек (~4,5 ч при цикле 8 с): 2000 можно, 2001 — 400.

    Раньше потолок был 500 точек (~67 минут), и часовой график «Нагрузки»
    упирался в него: вкладка просила больше, а API молча отдавал только 500.
    """
    monkeypatch.setattr("main.fetch_host_metrics", lambda settings, host_id, limit=60: [])
    ok = client.get("/api/hosts/server-1/metrics", params={"limit": 2000})
    too_many = client.get("/api/hosts/server-1/metrics", params={"limit": 2001})
    assert ok.status_code == 200
    assert too_many.status_code == 400


def test_get_host_metrics_reads_real_history(live_db):
    """Реальная история: точки из measurements от старых к новым, null сохранён.

    Записываем три замера напрямую в таблицу (вторая точка без cpu), читаем
    через эндпоинт: точки должны прийти в хронологическом порядке, а null не
    должен превратиться в 0. Отдельно проверяем, что limit=2 отдаёт только
    последние две точки.
    """
    test_host = "test-metrics-api-host"
    with live_db.cursor() as cursor:
        cursor.execute("delete from measurements where target_id = %s", (test_host,))
        cursor.execute(
            "insert into measurements (target_type, target_id, cpu, ram, measured_at) values "
            "('host', %s, 38, 55, '2026-12-13T10:00:00+00'), "
            "('host', %s, null, 56, '2026-12-13T10:00:05+00'), "
            "('host', %s, 40, 60, '2026-12-13T10:00:10+00')",
            (test_host, test_host, test_host),
        )
    live_db.commit()

    response = client.get(f"/api/hosts/{test_host}/metrics")
    limited = client.get(f"/api/hosts/{test_host}/metrics", params={"limit": 2})

    with live_db.cursor() as cursor:
        cursor.execute("delete from measurements where target_id = %s", (test_host,))
    live_db.commit()

    assert response.status_code == 200
    body = response.json()
    assert body["host_id"] == test_host
    assert [p["measured_at"] for p in body["points"]] == [
        "2026-12-13T10:00:00",
        "2026-12-13T10:00:05",
        "2026-12-13T10:00:10",
    ]
    assert body["points"][0] == {"measured_at": "2026-12-13T10:00:00", "cpu": 38, "ram": 55}
    assert body["points"][1] == {"measured_at": "2026-12-13T10:00:05", "cpu": None, "ram": 56}
    assert body["points"][2] == {"measured_at": "2026-12-13T10:00:10", "cpu": 40, "ram": 60}

    # limit=2 — только две самые свежие точки, по-прежнему от старых к новым.
    assert [p["measured_at"] for p in limited.json()["points"]] == [
        "2026-12-13T10:00:05",
        "2026-12-13T10:00:10",
    ]


# --- Честный 503 при недоступной базе (карточка «API: честный 503») ---
# Три сценария по решению 09.12 (РЕШЕНИЯ.md). TestClient без with не запускает
# lifespan, поэтому фонового экспортера в этих тестах нет — выставляем
# latest_state / db_unavailable руками через monkeypatch.


def test_get_state_living_empty_db_returns_valid_empty(monkeypatch):
    """Живая пустая база: 200 и валидный пустой файл, а не 503."""
    monkeypatch.setattr(main, "latest_state", None)
    monkeypatch.setattr(main, "db_unavailable", False)
    response = client.get("/api/state")
    assert response.status_code == 200
    assert validate_state(response.json()) == []


def test_get_state_db_down_with_snapshot_returns_snapshot(monkeypatch):
    """Недоступная база со снапшотом: 200 и последний снапшот, а не пустой файл."""
    snapshot = {
        "schema_version": 1,
        "generated_at": "2026-12-13T10:00:00",
        "source": "real",
        "thresholds": {"dead_hours": 24, "cpu_load": 90,
                       "traffic_warn": 10000000, "traffic_crit": 50000000},
        "hosts": [{"id": "server-1", "datacenter": "dc-1", "status": "active",
                   "cpu": 38, "ram": 55}],
        "nodes": [],
        "edges": [],
        "alerts": [],
    }
    monkeypatch.setattr(main, "latest_state", snapshot)
    monkeypatch.setattr(main, "db_unavailable", True)
    response = client.get("/api/state")
    assert response.status_code == 200
    assert response.json() == snapshot


def test_get_state_db_down_snapshot_is_marked_stale(monkeypatch):
    """Снапшот при недоступной базе отдаётся с заголовком X-State-Stale: 1.

    По заголовку дашборд показывает пометку «Данные устарели», а не выдаёт
    последний сохранённый снапшот за свежие данные (расхождение 3).
    """
    snapshot = {
        "schema_version": 1,
        "generated_at": "2026-12-13T10:00:00",
        "source": "real",
        "thresholds": {"dead_hours": 24, "cpu_load": 90,
                       "traffic_warn": 10000000, "traffic_crit": 50000000},
        "hosts": [], "nodes": [], "edges": [], "alerts": [],
    }
    monkeypatch.setattr(main, "latest_state", snapshot)
    monkeypatch.setattr(main, "db_unavailable", True)
    response = client.get("/api/state")
    assert response.status_code == 200
    assert response.headers.get("x-state-stale") == "1"


def test_get_state_db_alive_snapshot_has_no_stale_header(monkeypatch):
    """База жива — тот же снапшот отдаётся без пометки устаревания."""
    snapshot = {
        "schema_version": 1,
        "generated_at": "2026-12-13T10:00:00",
        "source": "real",
        "thresholds": {"dead_hours": 24, "cpu_load": 90,
                       "traffic_warn": 10000000, "traffic_crit": 50000000},
        "hosts": [], "nodes": [], "edges": [], "alerts": [],
    }
    monkeypatch.setattr(main, "latest_state", snapshot)
    monkeypatch.setattr(main, "db_unavailable", False)
    response = client.get("/api/state")
    assert response.status_code == 200
    assert "x-state-stale" not in response.headers


def test_state_stale_header_is_exposed_to_browser_cors(monkeypatch):
    """Браузер на другом адресе должен читать X-State-Stale: CORS expose_headers."""
    monkeypatch.setattr(main, "latest_state", {
        "schema_version": 1, "generated_at": "2026-12-13T10:00:00", "source": "real",
        "thresholds": {"dead_hours": 24, "cpu_load": 90,
                       "traffic_warn": 10000000, "traffic_crit": 50000000},
        "hosts": [], "nodes": [], "edges": [], "alerts": [],
    })
    monkeypatch.setattr(main, "db_unavailable", True)
    response = client.get("/api/state", headers={"Origin": "http://localhost:5173"})
    assert response.headers.get("access-control-allow-origin") == "*"
    assert "X-State-Stale" in response.headers.get("access-control-expose-headers", "")


def test_get_state_db_down_no_snapshot_returns_503(monkeypatch):
    """Недоступная база без снапшота: 503 с понятным телом."""
    monkeypatch.setattr(main, "latest_state", None)
    monkeypatch.setattr(main, "db_unavailable", True)
    response = client.get("/api/state")
    assert response.status_code == 503
    assert response.json() == {"detail": "база недоступна"}


def test_remember_state_and_failure_toggle_flag(monkeypatch):
    """Экспортер запоминает факт: remember_failure поднимает флаг, remember_state снимает."""
    monkeypatch.setattr(main, "latest_state", None)
    monkeypatch.setattr(main, "db_unavailable", False)
    main.remember_failure()
    assert main.db_unavailable is True
    main.remember_state({"schema_version": 1})
    assert main.db_unavailable is False
    assert main.latest_state == {"schema_version": 1}


def test_load_last_state_rejects_wrong_shape(monkeypatch, tmp_path):
    """Валидный JSON неверной формы не попадает в latest_state."""
    path = tmp_path / "state.json"
    path.write_text("[]", encoding="utf-8")  # валидный JSON, но не объект состояния
    monkeypatch.setattr(main.settings, "state_path", str(path))
    monkeypatch.setattr(main, "latest_state", "старое значение")
    main.load_last_state()
    assert main.latest_state is None


def test_load_last_state_accepts_valid_state(monkeypatch, tmp_path):
    """Корректный файл состояния загружается в память при старте."""
    path = tmp_path / "state.json"
    state = {
        "schema_version": 1,
        "generated_at": "2026-12-16T10:00:00",
        "source": "real",
        "thresholds": {"dead_hours": 24, "cpu_load": 90,
                       "traffic_warn": 10000000, "traffic_crit": 50000000},
        "hosts": [], "nodes": [], "edges": [], "alerts": [],
    }
    path.write_text(json.dumps(state), encoding="utf-8")
    monkeypatch.setattr(main.settings, "state_path", str(path))
    main.load_last_state()
    assert main.latest_state == state


def test_load_last_state_rejects_mock_and_old_schema(monkeypatch, tmp_path):
    """Оставшийся на диске мок или файл старого формата не выдают себя за снапшот.

    Иначе бэкенд при старте отдавал бы его с кодом 200 как «последний снапшот»
    даже при недоступной базе: дашборд показывал бы чужие данные как живые.
    """
    base = {
        "schema_version": 1,
        "generated_at": "2026-12-16T10:00:00",
        "source": "real",
        "thresholds": {"dead_hours": 24, "cpu_load": 90,
                       "traffic_warn": 10000000, "traffic_crit": 50000000},
        "hosts": [], "nodes": [], "edges": [], "alerts": [],
    }
    mock_state = dict(base, source="mocks")
    old_schema = dict(base, thresholds={
        "dead_hours": 24, "cpu_hot": 90,
        "traffic_warn": 10000000, "traffic_crit": 50000000,
    })
    for name, content in (("mock.json", mock_state), ("old-schema.json", old_schema)):
        path = tmp_path / name
        path.write_text(json.dumps(content), encoding="utf-8")
        monkeypatch.setattr(main.settings, "state_path", str(path))
        monkeypatch.setattr(main, "latest_state", "старое значение")
        main.load_last_state()
        assert main.latest_state is None, name
