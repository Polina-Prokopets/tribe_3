"""Тесты настроек сборщика через ENV (карточка «Пороги и частота опроса через ENV»).

Проверяем правило карточки: настройки читаются из переменных окружения (и из
monitoring/.env, если он есть), а без них сборщик стартует на умолчаниях.
База, Docker и сеть тесту не нужны.
"""

import sys
from datetime import datetime
from pathlib import Path

import pytest

# agent.py лежит в collector/: подкладываем папку в путь, чтобы импорт работал в CI.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "collector"))

import agent  # noqa: E402  (импорт после правки sys.path)


@pytest.fixture(autouse=True)
def no_dotenv_file(monkeypatch, tmp_path):
    """Тесты не должны зависеть от настоящего monitoring/.env на машине."""
    monkeypatch.setattr(agent, "ENV_PATH", tmp_path / "нет-такого-.env")
    for name in ("HOST_ID", "API_URL", "INTERVAL_SEC"):
        monkeypatch.delenv(name, raising=False)


def test_values_come_from_environment(monkeypatch):
    """Переменные окружения перебивают умолчания - их и задают при деплое."""
    monkeypatch.setenv("HOST_ID", "real-7")
    monkeypatch.setenv("API_URL", "http://10.0.0.5:8000/api/metrics")
    monkeypatch.setenv("INTERVAL_SEC", "7")

    config = agent.load_config()

    assert config["host_id"] == "real-7"
    assert config["api_url"] == "http://10.0.0.5:8000/api/metrics"
    assert config["interval_sec"] == 7


def test_defaults_without_environment():
    """Без .env и переменных окружения сборщик всё равно стартует."""
    config = agent.load_config()

    assert config["interval_sec"] == agent.DEFAULT_CONFIG["interval_sec"]
    assert config["api_url"] == agent.DEFAULT_CONFIG["api_url"]
    assert config["host_id"]


def test_bad_interval_falls_back_to_default(monkeypatch):
    """Некорректная частота не роняет агент: берём умолчание и предупреждаем."""
    monkeypatch.setenv("INTERVAL_SEC", "пять")

    config = agent.load_config()

    assert config["interval_sec"] == agent.DEFAULT_CONFIG["interval_sec"]


def test_negative_interval_falls_back_to_default(monkeypatch):
    """Отрицательный интервал тоже отбрасываем: time.sleep(-5) упал бы."""
    monkeypatch.setenv("INTERVAL_SEC", "-5")

    assert agent.load_config()["interval_sec"] == agent.DEFAULT_CONFIG["interval_sec"]


def test_blank_host_id_falls_back(monkeypatch):
    """Пустой HOST_ID - то же, что отсутствующий: берём имя машины."""
    monkeypatch.setenv("HOST_ID", "   ")

    assert agent.load_config()["host_id"] == agent.DEFAULT_CONFIG["host_id"]


def test_metrics_contain_host_id(monkeypatch):
    """Замер несёт host_id: без него бэкенд отвечает 400 (проверено на стенде)."""
    monkeypatch.setattr(agent, "get_docker_containers", lambda: [])

    metrics, _ = agent.build_metrics(last_seen={}, now=datetime(2026, 12, 12, 10, 0, 0), host_id="real-7")

    assert metrics["host_id"] == "real-7"


def test_metrics_host_id_defaults_when_not_passed(monkeypatch):
    """Старый вызов без host_id не падает и не оставляет поле пустым."""
    monkeypatch.setattr(agent, "get_docker_containers", lambda: [])

    metrics, _ = agent.build_metrics(last_seen={}, now=datetime(2026, 12, 12, 10, 0, 0))

    assert metrics["host_id"] == agent.DEFAULT_CONFIG["host_id"]
