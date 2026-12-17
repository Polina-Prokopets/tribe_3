"""Общие фикстуры тестов бэкенда: живое подключение к базе (если стенд поднят)."""

import os
from types import SimpleNamespace

import pytest

try:
    import psycopg
except ImportError:
    psycopg = None

# Те же настройки, что у стенда (docker-compose.yml) и у бэкенда по умолчанию:
# localhost:5432, база/пользователь monitoring, без пароля (trust).
CONNECT = {
    "host": os.getenv("POSTGRES_HOST", "localhost"),
    "port": int(os.getenv("POSTGRES_PORT", "5432")),
    "dbname": os.getenv("POSTGRES_DB", "monitoring"),
    "user": os.getenv("POSTGRES_USER", "monitoring"),
    "connect_timeout": 3,
}

THRESHOLDS = {
    "dead_hours": 24,
    "cpu_load": 90,
    "traffic_warn": 10000000,
    "traffic_crit": 50000000,
}


@pytest.fixture
def live_db():
    """Подключение к базе стенда. Нет базы или драйвера — тест пропускается.

    В CI база поднимается рядом (сервис-контейнер Postgres), поэтому тесты
    записи гоняются по-настоящему; локально без стенда — пропускаются с понятной
    причиной, а не падают.
    """
    if psycopg is None:
        pytest.skip("psycopg не установлен")
    try:
        connection = psycopg.connect(**CONNECT)
    except Exception as error:
        pytest.skip(f"база недоступна: {error}")
    yield connection
    connection.close()


@pytest.fixture
def backend_settings():
    """Настройки бэкенда под тот же стенд, что и live_db (для save/fetch в тестах)."""
    return SimpleNamespace(
        db_host=CONNECT["host"],
        db_port=CONNECT["port"],
        db_name=CONNECT["dbname"],
        db_user=CONNECT["user"],
        db_connect_timeout=CONNECT["connect_timeout"],
        thresholds=THRESHOLDS,
        # Интервал опроса сборщика: его читает fetch_state для правила разрыва
        # отрезка высокой загрузки cpu_load (у настоящего Settings — из INTERVAL_SEC).
        collector_interval_sec=5,
    )
