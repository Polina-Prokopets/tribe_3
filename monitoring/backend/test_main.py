from fastapi.testclient import TestClient

from main import app

client = TestClient(app)

# Допустимые статусы узла/сервера по КОНТРАКТ.md.
ALLOWED_STATUSES = {"active", "dead", "unknown"}


def validate_state(data: dict) -> list[str]:
    """Проверяет файл состояния по правилам КОНТРАКТ.md v0.4.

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
    for field in ("dead_hours", "cpu_hot", "traffic_warn", "traffic_crit"):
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
