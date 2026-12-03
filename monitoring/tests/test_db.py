"""Тесты базы: схема создалась сама, замер пишется и читается обратно.

Гоняются только когда поднят стенд (docker compose up -d).
Базы нет - тесты пропускаются, а не падают: CI без докера остаётся зелёным.
"""

import os

import pytest

psycopg = pytest.importorskip("psycopg")

CONNECT = {
    "host": os.getenv("POSTGRES_HOST", "localhost"),
    "port": int(os.getenv("POSTGRES_PORT", "5432")),
    "dbname": os.getenv("POSTGRES_DB", "monitoring"),
    "user": os.getenv("POSTGRES_USER", "monitoring"),
    # Пароля нет: стенд поднят с POSTGRES_HOST_AUTH_METHOD=trust (учебный режим).
    "connect_timeout": 3,
}


@pytest.fixture
def db():
    """Подключение к базе стенда. Нет базы - пропуск с понятной причиной."""
    try:
        connection = psycopg.connect(**CONNECT)
    except psycopg.OperationalError as error:
        pytest.skip(f"база недоступна, стенд не поднят: {error}")
    yield connection
    connection.close()


def test_schema_has_all_tables(db):
    """init-скрипт отработал сам: в базе есть все таблицы контракта."""
    with db.cursor() as cursor:
        cursor.execute("select table_name from information_schema.tables where table_schema = 'public'")
        tables = {row[0] for row in cursor.fetchall()}
    assert {"hosts", "nodes", "edges", "alerts", "measurements"} <= tables


def test_write_and_read_measurement(db):
    """Замер записывается и читается обратно - главное требование карточки стенда."""
    with db.cursor() as cursor:
        cursor.execute("delete from hosts where id = 'test-server-1'")
        cursor.execute(
            "insert into hosts (id, datacenter, status, cpu, ram) values ('test-server-1', 'dc-1', 'active', 10, 20)"
        )
        cursor.execute(
            "insert into measurements (target_type, target_id, cpu, ram) values ('host', 'test-server-1', 10, 20) returning id"
        )
        measurement_id = cursor.fetchone()[0]
        cursor.execute("select cpu, ram from measurements where id = %s", (measurement_id,))
        cpu, ram = cursor.fetchone()
        cursor.execute("delete from measurements where id = %s", (measurement_id,))
        cursor.execute("delete from hosts where id = 'test-server-1'")
    db.commit()
    assert (cpu, ram) == (10, 20)


def test_database_rejects_status_outside_contract(db):
    """Статус вне active/dead/unknown база не примет: контракт защищён на уровне схемы."""
    with db.cursor() as cursor, pytest.raises(psycopg.errors.CheckViolation):
        cursor.execute("insert into hosts (id, status) values ('test-bad-status', 'up')")
    db.rollback()
