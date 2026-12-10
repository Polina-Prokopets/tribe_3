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


def test_post_metrics_returns_ok():
    response = client.post("/api/metrics", json={"server": "web-1", "cpu": 38})
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_get_state_passes_contract():
    response = client.get("/api/state")
    assert response.status_code == 200
    errors = validate_state(response.json())
    assert errors == []
