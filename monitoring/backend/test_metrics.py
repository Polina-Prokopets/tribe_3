"""Тесты приёма метрик: разбор замера, вывод статусов, запись в базу.

Первые два блока — чистая логика, база не нужна и гоняются всегда (в CI тоже).
Третий блок — запись в базу: гоняется только когда база доступна (фикстура
live_db пропускает тест без стенда).
"""

from datetime import datetime, timedelta, timezone

import pytest

import db
from state import derive_status


# --- Разбор замера (чистая логика) ---

def test_parse_measurement_full():
    """Полный замер по КОНТРАКТ.md разбирается в числа и datetime."""
    data = {
        "source": "real",
        "host_id": "real-1",
        "collected_at": "2026-12-09T12:00:00",
        "cpu": 38.2,
        "ram": 55.1,
        "ram_used_gb": 4.2,
        "ram_total_gb": 16.0,
        "containers": [
            {"name": "web-1", "status": "running",
             "last_active_at": "2026-12-09T12:00:00"},
            {"name": "cache-1", "status": "exited", "last_active_at": None},
        ],
    }
    measurement = db.parse_measurement(data)

    assert measurement["host_id"] == "real-1"
    assert measurement["cpu"] == 38          # float округлён до целого
    assert measurement["ram"] == 55
    assert measurement["collected_at"] == datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
    assert [c["name"] for c in measurement["containers"]] == ["web-1", "cache-1"]
    assert measurement["containers"][0]["last_active_at"] == datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
    assert measurement["containers"][1]["last_active_at"] is None  # null, а не 0


def test_parse_measurement_collected_at_offset_converts_to_utc():
    """collected_at со смещением +10:00 приводится к UTC (02:00, а не 12:00).

    Контракт: все метки — UTC. Строку с явным смещением бэкенд должен перевести
    в UTC, а не хранить как есть — иначе на базе с поясом замер уедет.
    """
    data = {"host_id": "real-1", "collected_at": "2026-12-09T12:00:00+10:00", "cpu": 10}
    measurement = db.parse_measurement(data)
    assert measurement["collected_at"] == datetime(2026, 12, 9, 2, 0, 0, tzinfo=timezone.utc)


def test_parse_measurement_requires_host_id():
    """host_id — обязательное поле замера: без него 400, а не тихий пропуск."""
    with pytest.raises(ValueError):
        db.parse_measurement({"cpu": 38})


def test_parse_measurement_rejects_out_of_range_percent():
    """cpu/ram вне 0-100 — ошибка клиента, а не CHECK-нарушение в базе."""
    base = {"host_id": "real-1", "collected_at": "2026-12-09T12:00:00"}
    with pytest.raises(ValueError):
        db.parse_measurement({**base, "cpu": 120})
    with pytest.raises(ValueError):
        db.parse_measurement({**base, "ram": -5})


def test_parse_measurement_rejects_bad_time():
    with pytest.raises(ValueError):
        db.parse_measurement({"host_id": "real-1", "collected_at": "не-время"})


def test_parse_measurement_rejects_non_dict():
    with pytest.raises(ValueError):
        db.parse_measurement([1, 2, 3])


# --- Вывод статуса (чистая логика, карточка «Вывод статусов на бэкенде») ---

def test_derive_status_active_dead_unknown():
    """25 ч назад при пороге 24 -> dead, 23 ч -> active, нет замера -> unknown."""
    now = datetime(2026, 12, 9, 12, 0, 0)
    assert derive_status(now - timedelta(hours=25), now, 24) == "dead"
    assert derive_status(now - timedelta(hours=23), now, 24) == "active"
    assert derive_status(None, now, 24) == "unknown"


def test_derive_status_respects_changed_threshold():
    """Узел с 2 ч молчания: при dead_hours=24 active, при 1 — dead."""
    now = datetime(2026, 12, 9, 12, 0, 0)
    last_active = now - timedelta(hours=2)
    assert derive_status(last_active, now, 24) == "active"
    assert derive_status(last_active, now, 1) == "dead"


# --- Запись в базу (нужна живая база, в CI она есть) ---

def test_save_measurement_writes_rows(live_db, backend_settings):
    """Замер раскладывается: host + узлы + одна строка в measurements."""
    measurement = db.parse_measurement({
        "host_id": "test-metrics-host",
        "collected_at": "2026-12-09T12:00:00",
        "cpu": 38.2,
        "ram": 55.1,
        "containers": [
            {"name": "test-web", "status": "running",
             "last_active_at": "2026-12-09T12:00:00"},
        ],
    })
    with live_db.cursor() as cursor:
        cursor.execute("delete from hosts where id = 'test-metrics-host'")
        cursor.execute("delete from measurements where target_id = 'test-metrics-host'")
    live_db.commit()

    db.save_measurement(backend_settings, measurement)

    with live_db.cursor() as cursor:
        cursor.execute(
            "select cpu, ram, status from hosts where id = 'test-metrics-host'"
        )
        host = cursor.fetchone()
        cursor.execute(
            "select name, host_id, last_active_at from nodes where id = 'test-web'"
        )
        node = cursor.fetchone()
        cursor.execute(
            "select target_type, cpu, ram, measured_at from measurements "
            "where target_id = 'test-metrics-host'"
        )
        measured = cursor.fetchone()
        # уборка
        cursor.execute("delete from hosts where id = 'test-metrics-host'")
        cursor.execute("delete from measurements where target_id = 'test-metrics-host'")
    live_db.commit()

    # одна строка на замер хоста, cpu округлён, measured_at = collected_at
    assert measured[0] == "host"
    assert measured[1] == 38
    assert measured[2] == 55
    assert measured[3] == datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)

    # хост: cpu/ram записаны, статус 'active' (пришёл замер — жив)
    assert host[0] == 38
    assert host[1] == 55
    assert host[2] == "active"

    # узел: id = name, привязан к хосту, last_active_at из замера
    assert node[0] == "test-web"
    assert node[1] == "test-metrics-host"
    assert node[2] == datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)


def test_fetch_state_derives_status_not_from_column(live_db, backend_settings):
    """Статус выводится из last_active_at/updated_at, а не из колонки status.

    В колонках везде 'active', но сервер с updated_at 2020 года и узел с
    last_active_at 2020 года должны выйти dead (молчат дольше dead_hours=24),
    свежие — active, узел без замера (last_active_at null) — unknown.
    """
    with live_db.cursor() as cursor:
        cursor.execute("delete from hosts where id in ('test-old-host', 'test-fresh-host')")
        cursor.execute(
            "insert into hosts (id, datacenter, status, cpu, ram, updated_at) "
            "values ('test-old-host', null, 'active', 10, 20, '2020-01-01T00:00:00')"
        )
        cursor.execute(
            "insert into hosts (id, datacenter, status, cpu, ram, updated_at) "
            "values ('test-fresh-host', null, 'active', 10, 20, now())"
        )
        cursor.execute(
            "insert into nodes (id, name, host_id, status, last_active_at) "
            "values ('test-old-node', 'test-old-node', 'test-old-host', 'active', "
            "'2020-01-01T00:00:00')"
        )
        cursor.execute(
            "insert into nodes (id, name, host_id, status, last_active_at) "
            "values ('test-fresh-node', 'test-fresh-node', 'test-old-host', 'active', now())"
        )
        cursor.execute(
            "insert into nodes (id, name, host_id, status, last_active_at) "
            "values ('test-never-node', 'test-never-node', 'test-old-host', 'active', null)"
        )
    live_db.commit()

    state = db.fetch_state(backend_settings)
    hosts = {h["id"]: h["status"] for h in state["hosts"]}
    nodes = {n["id"]: n["status"] for n in state["nodes"]}

    assert hosts["test-old-host"] == "dead"
    assert hosts["test-fresh-host"] == "active"
    assert nodes["test-old-node"] == "dead"
    assert nodes["test-fresh-node"] == "active"
    assert nodes["test-never-node"] == "unknown"

    # Критерий карточки «Вывод статусов»: статус в собранном состоянии не может
    # разойтись с тревогой. У dead-узла есть node_dead, у active/unknown — нет
    # (иначе была бы картина «зелёный узел с красной тревогой»). То же для серверов
    # и host_down: и статус, и тревога считаются по одному правилу derive_status.
    alert_types = {}
    for alert in state["alerts"]:
        key = (alert["target_type"], alert["target_id"])
        alert_types.setdefault(key, set()).add(alert["type"])

    assert "node_dead" in alert_types.get(("node", "test-old-node"), set())
    assert "node_dead" not in alert_types.get(("node", "test-fresh-node"), set())
    assert "node_dead" not in alert_types.get(("node", "test-never-node"), set())
    assert "host_down" in alert_types.get(("host", "test-old-host"), set())
    assert "host_down" not in alert_types.get(("host", "test-fresh-host"), set())

    with live_db.cursor() as cursor:
        cursor.execute("delete from hosts where id in ('test-old-host', 'test-fresh-host')")
    live_db.commit()


def test_cpu_hot_created_at_from_history_live(live_db, backend_settings):
    """cpu_hot: время начала горячего отрезка выводится из measurements.

    Проверяется на живой базе (в CI она есть): сервер горячий с 10:05 после
    остывания в 10:00 — created_at = 10:05, и две выгрузки подряд дают одно
    время. Затем добавляем остывание и новый перегрев — created_at становится
    новым (10:25), а не тянется со старого отрезка.
    """
    test_host = "test-hot-host"
    with live_db.cursor() as cursor:
        cursor.execute("delete from hosts where id = %s", (test_host,))
        cursor.execute("delete from measurements where target_id = %s", (test_host,))
        # Сервер сейчас горячий (cpu 97). История: остыл в 10:00 (cpu 40), затем
        # три горячих замера с шагом 5 с (цикл 5 с — без разрывов).
        cursor.execute(
            "insert into hosts (id, datacenter, status, cpu, ram, updated_at) "
            "values (%s, null, 'active', 97, 55, now())",
            (test_host,),
        )
        cursor.execute(
            "insert into measurements (target_type, target_id, cpu, ram, measured_at) values "
            "('host', %s, 40, 50, '2026-12-13T10:00:00+00'), "
            "('host', %s, 95, 55, '2026-12-13T10:00:05+00'), "
            "('host', %s, 96, 55, '2026-12-13T10:00:10+00'), "
            "('host', %s, 97, 55, '2026-12-13T10:00:15+00')",
            (test_host, test_host, test_host, test_host),
        )
    live_db.commit()

    def hot_created(state):
        return [
            a["created_at"]
            for a in state["alerts"]
            if a["type"] == "cpu_hot" and a["target_id"] == test_host
        ]

    try:
        state1 = db.fetch_state(backend_settings)
        state2 = db.fetch_state(backend_settings)
        assert hot_created(state1) == ["2026-12-13T10:00:05"]  # первый горячий замер
        assert hot_created(state2) == hot_created(state1)      # две выгрузки — одно время

        # «Остыл -> снова перегрелся»: остывание в 10:00:20, новый перегрев 10:00:25.
        with live_db.cursor() as cursor:
            cursor.execute(
                "insert into measurements (target_type, target_id, cpu, ram, measured_at) values "
                "('host', %s, 20, 50, '2026-12-13T10:00:20+00'), "
                "('host', %s, 98, 55, '2026-12-13T10:00:25+00')",
                (test_host, test_host),
            )
            cursor.execute("update hosts set cpu = 98 where id = %s", (test_host,))
        live_db.commit()

        state3 = db.fetch_state(backend_settings)
        assert hot_created(state3) == ["2026-12-13T10:00:25"]  # новый отрезок
    finally:
        with live_db.cursor() as cursor:
            cursor.execute("delete from hosts where id = %s", (test_host,))
            cursor.execute("delete from measurements where target_id = %s", (test_host,))
        live_db.commit()


def test_utc_boundary_no_ten_hour_shift(live_db, backend_settings):
    """Замер 25 ч назад → dead и node_dead, 23 ч → active, без сдвига на 10 ч.

    Карточка «Единый часовой пояс (UTC)»: локальное время агента (UTC+10) давало
    сдвиг, и порог 24 ч срабатывал на ~34 ч. Здесь last_active_at/updated_at берём
    прямо с часов базы (now() - interval) — чистый UTC: 25 ч > 24 ч → dead,
    23 ч < 24 ч → active. Любой сдвиг на 10 ч перевернул бы эти границы.
    """
    with live_db.cursor() as cursor:
        cursor.execute("delete from hosts where id in ('test-utc-old-host', 'test-utc-fresh-host')")
        cursor.execute(
            "insert into hosts (id, datacenter, status, cpu, ram, updated_at) values "
            "('test-utc-old-host', null, 'active', 10, 20, now() - interval '25 hours'), "
            "('test-utc-fresh-host', null, 'active', 10, 20, now() - interval '23 hours')"
        )
        cursor.execute(
            "insert into nodes (id, name, host_id, status, last_active_at) values "
            "('test-utc-old-node', 'test-utc-old-node', 'test-utc-old-host', 'active', "
            " now() - interval '25 hours'), "
            "('test-utc-fresh-node', 'test-utc-fresh-node', 'test-utc-fresh-host', 'active', "
            " now() - interval '23 hours')"
        )
    live_db.commit()

    state = db.fetch_state(backend_settings)
    hosts = {h["id"]: h["status"] for h in state["hosts"]}
    nodes = {n["id"]: n["status"] for n in state["nodes"]}
    alert_types = {}
    for alert in state["alerts"]:
        alert_types.setdefault((alert["target_type"], alert["target_id"]), set()).add(alert["type"])

    assert hosts["test-utc-old-host"] == "dead"
    assert hosts["test-utc-fresh-host"] == "active"
    assert nodes["test-utc-old-node"] == "dead"
    assert nodes["test-utc-fresh-node"] == "active"
    assert "node_dead" in alert_types[("node", "test-utc-old-node")]
    assert ("node", "test-utc-fresh-node") not in alert_types
    assert "host_down" in alert_types[("host", "test-utc-old-host")]

    with live_db.cursor() as cursor:
        cursor.execute("delete from hosts where id in ('test-utc-old-host', 'test-utc-fresh-host')")
    live_db.commit()


def test_utc_roundtrip_regardless_of_session_timezone(live_db, backend_settings):
    """Замер без зоны хранится и отдаётся в UTC даже при поясе сессии базы +10.

    Карточка «Единый часовой пояс»: если наивное время из _parse_time записать в
    timestamptz без явной зоны, Postgres примет его в поясе сессии. На базе с
    поясом +10 замер «12:00» уехал бы на 10 часов (стал 02:00 UTC). Ставим базе
    фиксированный сдвиг +10 на время теста и проверяем, что измерение легло ровно
    в 12:00 UTC, а generated_at в собранном состоянии — по-прежнему UTC.
    """
    dbname = backend_settings.db_name
    with live_db.cursor() as cursor:
        # Фиксированный сдвиг +10 (без имени зоны) — не зависит от tzdata в образе.
        cursor.execute(f"alter database {dbname} set timezone to '+10:00'")
    live_db.commit()

    try:
        measurement = db.parse_measurement({
            "host_id": "test-tz-host",
            "collected_at": "2026-12-09T12:00:00",
            "cpu": 38.2,
            "ram": 55.1,
            "containers": [
                {"name": "test-tz-node", "status": "running",
                 "last_active_at": "2026-12-09T12:00:00"},
            ],
        })
        with live_db.cursor() as cursor:
            cursor.execute("delete from hosts where id = 'test-tz-host'")
            cursor.execute("delete from measurements where target_id = 'test-tz-host'")
        live_db.commit()

        # save_measurement и fetch_state открывают свои соединения — они подхватят
        # новый пояс базы, заданный выше.
        db.save_measurement(backend_settings, measurement)

        with live_db.cursor() as cursor:
            cursor.execute(
                "select measured_at from measurements where target_id = 'test-tz-host'"
            )
            measured_at = cursor.fetchone()[0]

        # measured_at (timestamptz) — ровно 12:00 UTC, а не 02:00 (сдвиг на 10 ч).
        assert measured_at.astimezone(timezone.utc) == datetime(
            2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc
        )

        # generated_at в собранном состоянии — UTC, а не пояс базы +10.
        state = db.fetch_state(backend_settings)
        generated = datetime.fromisoformat(state["generated_at"]).replace(tzinfo=timezone.utc)
        now_utc = datetime.now(timezone.utc)
        assert abs((now_utc - generated).total_seconds()) < 300  # < 5 минут
    finally:
        with live_db.cursor() as cursor:
            cursor.execute(f"alter database {dbname} reset timezone")
            cursor.execute("delete from hosts where id = 'test-tz-host'")
            cursor.execute("delete from measurements where target_id = 'test-tz-host'")
        live_db.commit()
