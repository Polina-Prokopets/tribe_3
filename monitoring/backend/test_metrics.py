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
             "last_active_at": "2026-12-09T12:00:00",
             "cpu": 12.4, "ram": 30.6},
            {"name": "cache-1", "status": "exited", "last_active_at": None},
        ],
    }
    measurement = db.parse_measurement(data)

    assert measurement["host_id"] == "real-1"
    assert measurement["cpu"] == 38          # float округлён до целого
    assert measurement["ram"] == 55
    assert measurement["collected_at"] == datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
    assert [c["name"] for c in measurement["containers"]] == ["web-1", "cache-1"]
    # cpu/ram контейнера — необязательные: есть — число, нет — null (не 0).
    assert measurement["containers"][0]["cpu"] == 12
    assert measurement["containers"][0]["ram"] == 31
    assert measurement["containers"][1]["cpu"] is None
    assert measurement["containers"][1]["ram"] is None
    assert measurement["containers"][0]["last_active_at"] == datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
    assert measurement["containers"][1]["last_active_at"] is None  # null, а не 0


def test_parse_measurement_container_cpu_ram_rules():
    """cpu/ram контейнера: 0-100 или null, иначе 400 — те же правила, что у сервера."""
    base = {
        "host_id": "real-1",
        "collected_at": "2026-12-09T12:00:00",
        "containers": [{"name": "web-1"}],
    }
    # значение вне 0-100 — ошибка клиента
    with pytest.raises(ValueError):
        db.parse_measurement({**base, "containers": [{"name": "web-1", "cpu": 120}]})
    with pytest.raises(ValueError):
        db.parse_measurement({**base, "containers": [{"name": "web-1", "ram": -5}]})
    # null проходит как null (нет данных), а не как 0
    parsed = db.parse_measurement({**base, "containers": [{"name": "web-1", "cpu": None}]})
    assert parsed["containers"][0]["cpu"] is None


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


def test_parse_measurement_rejects_non_finite_percent():
    """Infinity/NaN (их пропускает json.loads) — ошибка клиента, а не 500 сервера."""
    base = {"host_id": "real-1", "collected_at": "2026-12-09T12:00:00"}
    for value in (float("inf"), float("-inf"), float("nan")):
        with pytest.raises(ValueError):
            db.parse_measurement({**base, "cpu": value})
        with pytest.raises(ValueError):
            db.parse_measurement({**base, "containers": [{"name": "web-1", "cpu": value}]})


def test_hot_targets_only_above_threshold():
    """История замеров нужна только целям выше порога CPU; равный порогу — не выше."""
    moment = datetime(2026, 12, 9, 12, 0, 0)
    hosts = [
        ("hot-host", "dc-1", "active", 97, 10, moment),
        ("equal-host", "dc-1", "active", 90, 10, moment),
        ("none-host", "dc-1", "unknown", None, None, moment),
    ]
    nodes = [
        ("hot-node", "hot-node", "equal-host", None, None, 91, 10, "active", moment),
        ("cold-node", "cold-node", "equal-host", None, None, 50, 10, "active", moment),
        ("none-node", "none-node", "equal-host", None, None, None, None, "unknown", None),
    ]
    assert db.hot_targets(hosts, nodes, 90) == [("host", "hot-host"), ("node", "hot-node")]


def test_cleanup_measurements_runs_once_per_interval(monkeypatch):
    """Чистка старых замеров: раз в час, удаляет строки старше dead_hours + 1 ч."""
    calls = []

    class FakeCursor:
        def execute(self, sql, params=None):
            calls.append((sql, params))

    monkeypatch.setattr(db, "_last_cleanup_at", None)
    moments = iter([1000.0, 1060.0, 1000.0 + db.CLEANUP_INTERVAL_SEC])
    monkeypatch.setattr(db.time, "monotonic", lambda: next(moments))

    db._maybe_cleanup_measurements(FakeCursor(), 24)
    db._maybe_cleanup_measurements(FakeCursor(), 24)   # через минуту — пропуск
    db._maybe_cleanup_measurements(FakeCursor(), 24)   # через час — снова чистим

    assert len(calls) == 2
    assert "delete from measurements" in calls[0][0]
    assert calls[0][1] == (25,)


def test_fetch_state_reads_history_only_for_hot_targets(monkeypatch):
    """fetch_state читает measurements только по целям выше порога CPU (hot_targets).

    Фальшивое подключение отдаёт заранее заданные строки и запоминает SQL:
    история запрашивается ровно для hot-host и hot-node, холодные цели — нет,
    а created_at тревог cpu_load берётся из их истории. Живая база для
    проверки не нужна (в CI тот же путь дополнительно проверяют live-тесты).
    """
    from types import SimpleNamespace

    now = datetime(2026, 12, 9, 12, 0, 0)
    # Строки timestamptz из psycopg приходят aware, поэтому и в заглушке они с зоной.
    aware_now = now.replace(tzinfo=timezone.utc)
    fresh = aware_now - timedelta(seconds=5)

    class FakeCursor:
        def __init__(self, results):
            self.results = list(results)
            self.current = []
            self.executed = []

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def execute(self, sql, params=None):
            self.executed.append((sql, params))
            self.current = self.results.pop(0)

        def fetchall(self):
            return self.current

        def fetchone(self):
            return self.current[0] if self.current else None

    cursor = FakeCursor([
        # hosts: id, datacenter, cpu, ram, updated_at
        [("hot-host", "dc-1", 97, 10, fresh), ("cold-host", "dc-1", 10, 10, fresh)],
        # nodes: id, name, host_id, vm_id, service_group, cpu, ram, last_active_at
        [("hot-node", "hot-node", "cold-host", None, None, 95, 10, fresh)],
        # edges
        [],
        # select now() at time zone 'utc'
        [(now,)],
        # история hot-host: (cpu, measured_at) от старых к новым
        [(40, aware_now - timedelta(seconds=20)), (95, aware_now - timedelta(seconds=15)),
         (97, aware_now - timedelta(seconds=5))],
        # история hot-node
        [(50, aware_now - timedelta(seconds=20)), (91, aware_now - timedelta(seconds=10)),
         (95, aware_now - timedelta(seconds=5))],
    ])

    class FakeConnection:
        def cursor(self):
            return cursor

        def close(self):
            pass

    monkeypatch.setattr(db, "connect", lambda settings: FakeConnection())
    settings = SimpleNamespace(
        thresholds={"dead_hours": 24, "cpu_load": 90,
                    "traffic_warn": 10000000, "traffic_crit": 50000000},
        collector_interval_sec=5,
    )

    state = db.fetch_state(settings)

    measurement_queries = [
        params for sql, params in cursor.executed if "from measurements" in sql
    ]
    assert measurement_queries == [
        ("host", "hot-host", 24),
        ("node", "hot-node", 24),
    ]
    alerts = {(a["target_id"], a["type"]): a for a in state["alerts"]}
    assert alerts[("hot-host", "cpu_load")]["created_at"] == "2026-12-09T11:59:45"
    assert alerts[("hot-node", "cpu_load")]["created_at"] == "2026-12-09T11:59:50"
    assert ("cold-host", "cpu_load") not in alerts
    assert {(h["id"], h["status"]) for h in state["hosts"]} == {
        ("hot-host", "active"), ("cold-host", "active"),
    }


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
    """Замер раскладывается: host + узлы (с cpu/ram) + строки в measurements."""
    measurement = db.parse_measurement({
        "host_id": "test-metrics-host",
        "collected_at": "2026-12-09T12:00:00",
        "cpu": 38.2,
        "ram": 55.1,
        "containers": [
            {"name": "test-web", "status": "running",
             "last_active_at": "2026-12-09T12:00:00",
             "cpu": 12.4, "ram": 30.6},
            # контейнер без cpu: замера в measurements не пишем (нечего копить)
            {"name": "test-cache", "status": "exited", "last_active_at": None},
        ],
    })
    with live_db.cursor() as cursor:
        cursor.execute("delete from hosts where id = 'test-metrics-host'")
        cursor.execute(
            "delete from measurements where target_id in ('test-metrics-host', 'test-web', 'test-cache')"
        )
    live_db.commit()

    db.save_measurement(backend_settings, measurement)

    with live_db.cursor() as cursor:
        cursor.execute(
            "select cpu, ram, status from hosts where id = 'test-metrics-host'"
        )
        host = cursor.fetchone()
        cursor.execute(
            "select name, host_id, cpu, ram, last_active_at from nodes where id = 'test-web'"
        )
        node = cursor.fetchone()
        cursor.execute(
            "select name, cpu, ram from nodes where id = 'test-cache'"
        )
        node_no_cpu = cursor.fetchone()
        cursor.execute(
            "select target_type, cpu, ram, measured_at from measurements "
            "where target_id = 'test-metrics-host'"
        )
        measured = cursor.fetchone()
        cursor.execute(
            "select target_type, target_id, cpu, ram from measurements "
            "where target_id = 'test-web'"
        )
        node_measured = cursor.fetchone()
        cursor.execute(
            "select count(*) from measurements where target_id = 'test-cache'"
        )
        no_cpu_count = cursor.fetchone()[0]
        # уборка
        cursor.execute("delete from hosts where id = 'test-metrics-host'")
        cursor.execute(
            "delete from measurements where target_id in ('test-metrics-host', 'test-web', 'test-cache')"
        )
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

    # узел: id = name, привязан к хосту, cpu/ram из замера, last_active_at из замера
    assert node[0] == "test-web"
    assert node[1] == "test-metrics-host"
    assert node[2] == 12
    assert node[3] == 31
    assert node[4] == datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)

    # контейнер без cpu: узловые cpu/ram остаются null (нет данных), а не 0
    assert node_no_cpu[1] is None
    assert node_no_cpu[2] is None

    # строки замера контейнера: есть у контейнера с cpu (target_type='node',
    # target_id=name), нет у контейнера без cpu
    assert node_measured[0] == "node"
    assert node_measured[1] == "test-web"
    assert node_measured[2] == 12
    assert node_measured[3] == 31
    assert no_cpu_count == 0


def test_save_measurement_clock_and_node_memory(live_db, backend_settings):
    """Сервер и его узлы живут по одним часам (collected_at), null не стирает память узла."""
    host = "test-clock-host"
    node = "test-clock-node"
    with live_db.cursor() as cursor:
        cursor.execute("delete from hosts where id = %s", (host,))
        cursor.execute("delete from nodes where id = %s", (node,))
        cursor.execute("delete from measurements where target_id in (%s, %s)", (host, node))
    live_db.commit()

    first = db.parse_measurement({
        "host_id": host,
        "collected_at": "2026-12-09T12:00:00",
        "cpu": 10, "ram": 20,
        "containers": [
            {"name": node, "status": "running", "cpu": 5, "ram": 6,
             "last_active_at": "2026-12-09T12:00:00"},
        ],
    })
    db.save_measurement(backend_settings, first)

    # Второй замер: контейнер остановлен, и агент его живым ещё не видел (null).
    second = db.parse_measurement({
        "host_id": host,
        "collected_at": "2026-12-09T12:00:05",
        "cpu": 11, "ram": 21,
        "containers": [
            {"name": node, "status": "exited", "cpu": None, "ram": None,
             "last_active_at": None},
        ],
    })
    db.save_measurement(backend_settings, second)

    try:
        with live_db.cursor() as cursor:
            cursor.execute("select updated_at from hosts where id = %s", (host,))
            host_updated = cursor.fetchone()[0]
            cursor.execute("select last_active_at, cpu from nodes where id = %s", (node,))
            node_row = cursor.fetchone()
        # hosts.updated_at — из замера (collected_at), а не часы базы.
        assert host_updated == datetime(2026, 12, 9, 12, 0, 5, tzinfo=timezone.utc)
        # null в новом замере не стёр известное last_active_at узла, cpu стал null.
        assert node_row[0] == datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
        assert node_row[1] is None
    finally:
        with live_db.cursor() as cursor:
            cursor.execute("delete from hosts where id = %s", (host,))
            cursor.execute("delete from nodes where id = %s", (node,))
            cursor.execute("delete from measurements where target_id in (%s, %s)", (host, node))
        live_db.commit()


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


def test_cpu_load_created_at_from_history_live(live_db, backend_settings):
    """cpu_load: время начала отрезка высокой загрузки выводится из measurements.

    Проверяется на живой базе (в CI она есть): сервер с высокой загрузкой, в истории —
    снижение нагрузки 20 с назад, затем три замера с высокой загрузкой с шагом 5 с. created_at —
    время первого замера с высокой загрузкой (≈ 15 с назад), и две выгрузки подряд дают одно
    время. Затем снижение нагрузки и новый рост — created_at становится новым.
    """
    test_host = "test-load-host"
    with live_db.cursor() as cursor:
        cursor.execute("delete from hosts where id = %s", (test_host,))
        cursor.execute("delete from measurements where target_id = %s", (test_host,))
        # Сервер сейчас с высокой загрузкой (cpu 97). История: нагрузка упала 20 с назад (cpu 40),
        # затем три замера с высокой загрузкой с шагом 5 с (цикл 5 с — без разрывов).
        cursor.execute(
            "insert into hosts (id, datacenter, status, cpu, ram, updated_at) "
            "values (%s, null, 'active', 97, 55, now())",
            (test_host,),
        )
        cursor.execute(
            "insert into measurements (target_type, target_id, cpu, ram, measured_at) values "
            "('host', %s, 40, 50, now() - interval '20 seconds'), "
            "('host', %s, 95, 55, now() - interval '15 seconds'), "
            "('host', %s, 96, 55, now() - interval '10 seconds'), "
            "('host', %s, 97, 55, now() - interval '5 seconds')",
            (test_host, test_host, test_host, test_host),
        )
    live_db.commit()

    def load_created(state):
        return [
            a["created_at"]
            for a in state["alerts"]
            if a["type"] == "cpu_load" and a["target_id"] == test_host
        ]

    def age_seconds(iso):
        return (datetime.now(timezone.utc)
                - datetime.fromisoformat(iso).replace(tzinfo=timezone.utc)).total_seconds()

    try:
        state1 = db.fetch_state(backend_settings)
        state2 = db.fetch_state(backend_settings)
        c1 = load_created(state1)
        assert len(c1) == 1
        assert load_created(state2) == c1              # две выгрузки — одно время
        assert c1[0] != state1["generated_at"]        # из истории, не из времени сборки
        assert 8 <= age_seconds(c1[0]) <= 30          # первый замер с высокой загрузкой (≈ 15 с назад)

        # «Нагрузка упала -> снова выросла»: снижение нагрузки 2 с назад, новая высокая загрузка сейчас.
        with live_db.cursor() as cursor:
            cursor.execute(
                "insert into measurements (target_type, target_id, cpu, ram, measured_at) values "
                "('host', %s, 20, 50, now() - interval '2 seconds'), "
                "('host', %s, 98, 55, now())",
                (test_host, test_host),
            )
            cursor.execute("update hosts set cpu = 98 where id = %s", (test_host,))
        live_db.commit()

        state3 = db.fetch_state(backend_settings)
        c3 = load_created(state3)
        assert len(c3) == 1
        assert c3[0] != c1[0]                         # новый отрезок — новое время
        assert age_seconds(c3[0]) <= 15               # загрузка только что выросла
    finally:
        with live_db.cursor() as cursor:
            cursor.execute("delete from hosts where id = %s", (test_host,))
            cursor.execute("delete from measurements where target_id = %s", (test_host,))
        live_db.commit()


def test_fetch_state_measurements_window_live(live_db, backend_settings):
    """fetch_state читает measurements окном dead_hours: строки старше окна не читаются.

    Сервер с высокой загрузкой, но единственный замер в истории — 30 ч назад (вне окна 24 ч).
    Если бы окна не было, cpu_load взял бы created_at 30 ч назад; с окном истории
    нет, и created_at откатывается на generated_at.
    """
    test_host = "test-window-host"
    with live_db.cursor() as cursor:
        cursor.execute("delete from hosts where id = %s", (test_host,))
        cursor.execute("delete from measurements where target_id = %s", (test_host,))
        cursor.execute(
            "insert into hosts (id, datacenter, status, cpu, ram, updated_at) "
            "values (%s, null, 'active', 97, 55, now())",
            (test_host,),
        )
        cursor.execute(
            "insert into measurements (target_type, target_id, cpu, ram, measured_at) values "
            "('host', %s, 95, 55, now() - interval '30 hours')",
            (test_host,),
        )
    live_db.commit()

    try:
        state = db.fetch_state(backend_settings)
        created = [
            a["created_at"]
            for a in state["alerts"]
            if a["type"] == "cpu_load" and a["target_id"] == test_host
        ]
        # Истории в окне нет (замер 30 ч назад отсечён) — время сборки, не 30 ч назад.
        assert created == [state["generated_at"]]
    finally:
        with live_db.cursor() as cursor:
            cursor.execute("delete from hosts where id = %s", (test_host,))
            cursor.execute("delete from measurements where target_id = %s", (test_host,))
        live_db.commit()


def test_cpu_load_node_created_at_from_history_live(live_db, backend_settings):
    """cpu_load по контейнеру: created_at из measurements (target_type='node').

    Контейнер с cpu выше порога и историей замеров: created_at — первый замер с высокой загрузкой
    замер отрезка, и он не меняется от выгрузки к выгрузке. Раньше замеры
    контейнеров не писались, и время бралось бы из generated_at.
    """
    host = "test-node-load-host"
    node = "test-node-load"
    with live_db.cursor() as cursor:
        cursor.execute("delete from hosts where id = %s", (host,))
        cursor.execute("delete from measurements where target_id in (%s, %s)", (host, node))
        # Сервер холодный (cpu 20) — cpu_load даёт только контейнер, а не хост.
        cursor.execute(
            "insert into hosts (id, datacenter, status, cpu, ram, updated_at) "
            "values (%s, null, 'active', 20, 55, now())",
            (host,),
        )
        cursor.execute(
            "insert into nodes (id, name, host_id, status, cpu, ram, last_active_at) "
            "values (%s, %s, %s, 'active', 97, 55, now())",
            (node, node, host),
        )
        # История замеров контейнера: нагрузка упала 20 с назад, затем замеры с высокой загрузкой с шагом 5 с.
        cursor.execute(
            "insert into measurements (target_type, target_id, cpu, ram, measured_at) values "
            "('node', %s, 40, 50, now() - interval '20 seconds'), "
            "('node', %s, 95, 55, now() - interval '15 seconds'), "
            "('node', %s, 96, 55, now() - interval '10 seconds'), "
            "('node', %s, 97, 55, now() - interval '5 seconds')",
            (node, node, node, node),
        )
    live_db.commit()

    def load_created(state):
        return [
            a["created_at"]
            for a in state["alerts"]
            if a["type"] == "cpu_load" and a["target_id"] == node
        ]

    try:
        state1 = db.fetch_state(backend_settings)
        state2 = db.fetch_state(backend_settings)
        c1 = load_created(state1)
        assert len(c1) == 1
        assert load_created(state2) == c1              # стабильно от выгрузки к выгрузке
        assert c1[0] != state1["generated_at"]        # из истории, не из времени сборки
    finally:
        with live_db.cursor() as cursor:
            cursor.execute("delete from hosts where id = %s", (host,))
            cursor.execute("delete from measurements where target_id in (%s, %s)", (host, node))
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
