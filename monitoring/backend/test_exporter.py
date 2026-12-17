"""Тесты выгрузки state.json: атомарная запись и сборка по контракту.

База для этих тестов не нужна: build_state — чистая функция, а запись в файл
идёт во временную папку pytest (tmp_path).
"""

import json
import os
import stat
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

from exporter import exporter_loop, write_state_atomic
from state import build_state, compute_alerts, empty_state, format_time

# Подключаем официальную проверку контракта из monitoring/tests/,
# чтобы не писать вторую копию правил, а проверять тем же валидатором, что и карта.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests"))
from contract_check import check_state  # noqa: E402

THRESHOLDS = {"dead_hours": 24, "cpu_load": 90, "traffic_warn": 10000000, "traffic_crit": 50000000}


def make_state(generated_at="2026-12-07T10:00:00"):
    """Небольшой валидный файл состояния: 2 сервера, 2 узла, 1 связь.

    Тревоги не пишем вручную, а считаем compute_alerts — так тест заодно
    проверяет логику аварий и подстановку чисел в текст.
    """
    hosts = [
        ("server-1", "dc-1", "active", 38, 55,
         datetime(2026, 12, 7, 9, 59, 30)),
        # server-2 мёртв: последний ответ 6 декабря, дольше порога dead_hours=24.
        ("server-2", "dc-1", "dead", None, None,
         datetime(2026, 12, 6, 10, 0, 0)),
    ]
    nodes = [
        ("web-1", "web-1", "server-1", "vm-11", "web", 42, 61, "active",
         datetime(2026, 12, 7, 9, 59, 30)),
        # web-2 мёртв: молчит с 5 декабря — дольше порога dead_hours=24.
        ("web-2", "web-2", "server-2", "vm-21", "web", None, None, "dead",
         datetime(2026, 12, 5, 10, 0, 0)),
    ]
    edges = [("web-1", "web-2", 24000000)]
    generated_dt = datetime.strptime(generated_at, "%Y-%m-%dT%H:%M:%S")
    alerts = compute_alerts(hosts, nodes, {}, THRESHOLDS, generated_dt)
    return build_state(THRESHOLDS, hosts, nodes, edges, alerts, generated_at)


def test_build_state_passes_contract_check():
    """Собранный из строк базы словарь проходит официальную проверку контракта."""
    assert check_state(make_state()) == []


def test_empty_state_is_valid():
    """Пустой файл (база ещё пуста) — тоже валидный по контракту."""
    assert check_state(empty_state(THRESHOLDS)) == []


def test_format_time_strict():
    """Время форматируется строго как YYYY-MM-DDTHH:MM:SS, а «нет данных» — это None."""
    assert format_time(datetime(2026, 12, 7, 9, 59, 30)) == "2026-12-07T09:59:30"
    assert format_time(None) is None


def test_format_time_aware_converts_to_utc():
    """Время с зоной приводится к UTC перед форматированием.

    timestamptz из psycopg приходит aware в поясе сессии базы; без приведения к
    UTC strftime выдал бы локальное время базы (+10 вместо UTC), и метка в файле
    состояния уехала бы на 10 часов.
    """
    aware = datetime(2026, 12, 7, 22, 0, 0, tzinfo=timezone(timedelta(hours=10)))
    assert format_time(aware) == "2026-12-07T12:00:00"


def test_compute_alerts_node_dead_uses_dead_hours():
    """dead_hours=24: узел, молчащий 30 ч, даёт node_dead с числом 24 в тексте."""
    hosts = [("server-1", "dc-1", "active", 38, 55, datetime(2026, 12, 7, 9, 0, 0))]
    nodes = [
        ("web-1", "web-1", "server-1", "vm-11", "web", 42, 61, "active",
         datetime(2026, 12, 6, 10, 0, 0)),
    ]
    generated = datetime(2026, 12, 7, 16, 0, 0)  # 30 ч после last_active
    alerts = compute_alerts(hosts, nodes, {}, {"dead_hours": 24, "cpu_load": 90}, generated)
    assert [a[2] for a in alerts] == ["node_dead"]
    assert alerts[0][4] == "молчит больше 24 ч"


def test_compute_alerts_respects_changed_dead_hours():
    """Узел с 2 ч молчания: при dead_hours=24 тревоги нет, при 1 — есть.

    Это и есть «без правок кода»: меняем только порог — меняется решение.
    """
    hosts = [("server-1", "dc-1", "active", 38, 55, datetime(2026, 12, 7, 9, 0, 0))]
    nodes = [
        ("web-1", "web-1", "server-1", "vm-11", "web", 42, 61, "active",
         datetime(2026, 12, 7, 14, 0, 0)),
    ]
    generated = datetime(2026, 12, 7, 16, 0, 0)  # 2 ч молчания
    with_24 = compute_alerts(hosts, nodes, {}, {"dead_hours": 24, "cpu_load": 90}, generated)
    with_1 = compute_alerts(hosts, nodes, {}, {"dead_hours": 1, "cpu_load": 90}, generated)
    assert [a[2] for a in with_24] == []            # 2 ч < 24 ч — тревоги нет
    assert [a[2] for a in with_1] == ["node_dead"]  # 2 ч > 1 ч — есть
    assert with_1[0][4] == "молчит больше 1 ч"      # число в тексте — из порога


def test_compute_alerts_host_down():
    """Сервер со статусом dead даёт host_down, живой сервер — нет."""
    hosts = [
        ("server-1", "dc-1", "active", 38, 55, datetime(2026, 12, 7, 9, 0, 0)),
        ("server-2", "dc-1", "dead", None, None, datetime(2026, 12, 6, 10, 0, 0)),
    ]
    alerts = compute_alerts(hosts, [], {}, {"dead_hours": 24, "cpu_load": 90},
                            datetime(2026, 12, 7, 16, 0, 0))
    down = [a for a in alerts if a[2] == "host_down"]
    assert len(down) == 1
    assert down[0][0] == "host"
    assert down[0][1] == "server-2"


def test_compute_alerts_cpu_load():
    """Узел с CPU выше порога даёт cpu_load, число порога — в тексте."""
    hosts = [("server-1", "dc-1", "active", 38, 55, datetime(2026, 12, 7, 9, 0, 0))]
    nodes = [
        ("api-1", "api-1", "server-1", "vm-12", "web", 94, 70, "active",
         datetime(2026, 12, 7, 15, 0, 0)),
    ]
    alerts = compute_alerts(hosts, nodes, {}, {"dead_hours": 24, "cpu_load": 90},
                            datetime(2026, 12, 7, 16, 0, 0))
    load = [a for a in alerts if a[2] == "cpu_load"]
    assert len(load) == 1
    assert load[0][1] == "api-1"
    assert load[0][4] == "загрузка CPU выше 90%"


def test_compute_alerts_cpu_load_on_host():
    """Высокая загрузка CPU сервера (hosts) даёт cpu_load с target_type=host.

    Регрессия: cpu_load считали только у nodes (контейнеров), а сборщик снимает
    CPU на уровне сервера — контейнеры приходят с cpu=null, и тревога не
    срабатывала бы на реальных данных. Число в тексте — фактический CPU.
    """
    hosts = [("server-1", "dc-1", "active", 95, 55, datetime(2026, 12, 7, 15, 0, 0))]
    alerts = compute_alerts(hosts, [], {}, {"dead_hours": 24, "cpu_load": 90},
                            datetime(2026, 12, 7, 16, 0, 0))
    load = [a for a in alerts if a[2] == "cpu_load"]
    assert len(load) == 1
    assert load[0][0] == "host"
    assert load[0][1] == "server-1"
    assert load[0][4] == "загрузка CPU 95% выше 90%"


def test_compute_alerts_no_cpu_load_on_host_below_threshold():
    """CPU сервера ниже порога — cpu_load не появляется."""
    hosts = [("server-1", "dc-1", "active", 89, 55, datetime(2026, 12, 7, 15, 0, 0))]
    alerts = compute_alerts(hosts, [], {}, {"dead_hours": 24, "cpu_load": 90},
                            datetime(2026, 12, 7, 16, 0, 0))
    assert [a[2] for a in alerts] == []


def test_compute_alerts_dead_host_gets_no_cpu_load():
    """Мёртвый сервер с высоким CPU даёт только host_down, а не cpu_load."""
    hosts = [("server-1", "dc-1", "dead", 95, 55, datetime(2026, 12, 6, 10, 0, 0))]
    alerts = compute_alerts(hosts, [], {}, {"dead_hours": 24, "cpu_load": 90},
                            datetime(2026, 12, 7, 16, 0, 0))
    assert [a[2] for a in alerts] == ["host_down"]


def test_compute_alerts_dead_node_gets_no_cpu_load():
    """Молчащий узел с высоким CPU в базе даёт только node_dead, а не cpu_load.

    cpu у молчащего узла — последняя цифра из базы, а не живой замер; без этой
    проверки на каждой выгрузке появлялась бы свежая тревога о высокой загрузке с
    created_at = generated_at (история старше суток в окно не попадает).
    """
    now = datetime(2026, 12, 7, 16, 0, 0)
    nodes = [
        ("api-1", "api-1", "server-1", "vm-12", "web", 95, 70, "dead",
         now - timedelta(hours=30)),
    ]
    alerts = compute_alerts([], nodes, {}, {"dead_hours": 24, "cpu_load": 90}, now)

    assert [a[2] for a in alerts] == ["node_dead"]


def test_compute_alerts_dead_node_with_history_still_no_cpu_load():
    """И даже если замеры с высокой загрузкой узла лежат в истории — cpu_load у него не появляется."""
    now = datetime(2026, 12, 7, 16, 0, 0)
    nodes = [
        ("api-1", "api-1", "server-1", "vm-12", "web", 95, 70, "dead",
         now - timedelta(hours=30)),
    ]
    measurements = {("node", "api-1"): [(now - timedelta(seconds=10), 95)]}

    alerts = compute_alerts([], nodes, measurements, {"dead_hours": 24, "cpu_load": 90}, now)

    assert [a[2] for a in alerts] == ["node_dead"]


def test_host_down_created_at_is_updated_at_plus_dead_hours():
    """host_down: created_at = updated_at + dead_hours, и две выгрузки подряд дают одно время.

    Раньше сюда клался generated_at (время сборки файла), поэтому тревога
    «молодела» каждые 15 секунд. Теперь время выводится из updated_at — то же
    правило, что у node_dead через last_active_at, — и не зависит от момента
    выгрузки: две выгрузки подряд с разным generated_at дают одно created_at.
    """
    hosts = [("server-1", "dc-1", "dead", None, None, datetime(2026, 12, 6, 10, 0, 0))]
    first = compute_alerts(hosts, [], {}, {"dead_hours": 24, "cpu_load": 90},
                           datetime(2026, 12, 7, 16, 0, 0))
    second = compute_alerts(hosts, [], {}, {"dead_hours": 24, "cpu_load": 90},
                            datetime(2026, 12, 7, 16, 0, 5))
    down_first = [a for a in first if a[2] == "host_down"][0]
    down_second = [a for a in second if a[2] == "host_down"][0]
    assert down_first[3] == datetime(2026, 12, 7, 10, 0, 0)  # 6.12 10:00 + 24 ч
    assert down_second[3] == down_first[3]


def test_cpu_load_created_at_from_high_load_segment():
    """cpu_load: created_at — первый замер с высокой загрузкой после последнего снижения нагрузки.

    История: 40 (холодно) в 10:00, затем 95/96/97 с шагом 5 с (цикл 5 с, без
    разрывов). Начало отрезка — 10:00:05, и оно не зависит от generated_at:
    две выгрузки подряд дают одно и то же время.
    """
    measurements = {
        ("host", "server-1"): [
            (datetime(2026, 12, 7, 10, 0, 0), 40),
            (datetime(2026, 12, 7, 10, 0, 5), 95),
            (datetime(2026, 12, 7, 10, 0, 10), 96),
            (datetime(2026, 12, 7, 10, 0, 15), 97),
        ],
    }
    hosts = [("server-1", "dc-1", "active", 97, 55, datetime(2026, 12, 7, 10, 0, 15))]
    first = compute_alerts(hosts, [], measurements, {"dead_hours": 24, "cpu_load": 90},
                           datetime(2026, 12, 7, 10, 0, 30))
    second = compute_alerts(hosts, [], measurements, {"dead_hours": 24, "cpu_load": 90},
                            datetime(2026, 12, 7, 10, 0, 35))
    load_first = [a for a in first if a[2] == "cpu_load"][0]
    load_second = [a for a in second if a[2] == "cpu_load"][0]
    assert load_first[3] == datetime(2026, 12, 7, 10, 0, 5)  # первый замер с высокой загрузкой после 10:00
    assert load_second[3] == load_first[3]


def test_cpu_load_created_at_restarts_after_cooldown():
    """«Нагрузка упала -> снова выросла»: время начала отрезка становится новым.

    Сервер был с высокой загрузкой с 10:00:05, в 10:00:15 нагрузка упала (cpu 20), в 10:00:20 снова
    загрузка выросла. Новый отрезок начинается с 10:00:20, а не тянется с 10:00:05.
    """
    measurements = {
        ("host", "server-1"): [
            (datetime(2026, 12, 7, 10, 0, 5), 95),
            (datetime(2026, 12, 7, 10, 0, 10), 96),
            (datetime(2026, 12, 7, 10, 0, 15), 20),   # нагрузка упала
            (datetime(2026, 12, 7, 10, 0, 20), 98),   # снова выше порога
            (datetime(2026, 12, 7, 10, 0, 25), 99),
        ],
    }
    hosts = [("server-1", "dc-1", "active", 99, 55, datetime(2026, 12, 7, 10, 0, 25))]
    alerts = compute_alerts(hosts, [], measurements, {"dead_hours": 24, "cpu_load": 90},
                            datetime(2026, 12, 7, 10, 1, 0))
    load = [a for a in alerts if a[2] == "cpu_load"][0]
    assert load[3] == datetime(2026, 12, 7, 10, 0, 20)


def test_cpu_load_gap_longer_than_two_cycles_breaks_segment():
    """Дыра во времени дольше двух циклов рвёт отрезок — время начала новое.

    Сервер был с высокой загрузкой с 10:00, потом сборщик замолчал на 55 с (больше двух
    циклов по 5 с) и вернулся в 10:01:00 снова с высокой загрузкой. Отрезок начинается с
    10:01:00, а не тянется с 10:00:00.
    """
    measurements = {
        ("host", "server-1"): [
            (datetime(2026, 12, 7, 10, 0, 0), 95),
            (datetime(2026, 12, 7, 10, 0, 5), 96),
            # сборщик молчал с 10:00:05 до 10:01:00 (55 с — больше двух циклов)
            (datetime(2026, 12, 7, 10, 1, 0), 97),
            (datetime(2026, 12, 7, 10, 1, 5), 98),
        ],
    }
    hosts = [("server-1", "dc-1", "active", 98, 55, datetime(2026, 12, 7, 10, 1, 5))]
    alerts = compute_alerts(hosts, [], measurements, {"dead_hours": 24, "cpu_load": 90},
                            datetime(2026, 12, 7, 10, 1, 30))
    load = [a for a in alerts if a[2] == "cpu_load"][0]
    assert load[3] == datetime(2026, 12, 7, 10, 1, 0)


def test_cpu_load_truncated_history_uses_earliest_available():
    """История без снижения нагрузки (подрезана): начало — самый ранний доступный замер.

    Оговорка из карточки: если история подрезана и замера с cpu <= порога в ней
    нет, берём самый ранний оставшийся замер — время может оказаться ПОЗЖЕ
    реального (авария выглядит моложе, чем есть).
    """
    measurements = {
        ("host", "server-1"): [
            (datetime(2026, 12, 7, 10, 0, 0), 95),
            (datetime(2026, 12, 7, 10, 0, 5), 96),
            (datetime(2026, 12, 7, 10, 0, 10), 97),
        ],
    }
    hosts = [("server-1", "dc-1", "active", 97, 55, datetime(2026, 12, 7, 10, 0, 10))]
    alerts = compute_alerts(hosts, [], measurements, {"dead_hours": 24, "cpu_load": 90},
                            datetime(2026, 12, 7, 10, 0, 30))
    load = [a for a in alerts if a[2] == "cpu_load"][0]
    assert load[3] == datetime(2026, 12, 7, 10, 0, 0)  # самый ранний доступный


def test_cpu_load_without_history_falls_back_to_generated_at():
    """Замеров в истории нет — created_at откатывается на generated_at.

    Это временное состояние: как только замеры накопятся, время станет
    выводиться из данных. Пока истории нет, лучшее, что можем, — время сборки.
    """
    hosts = [("server-1", "dc-1", "active", 95, 55, datetime(2026, 12, 7, 10, 0, 0))]
    alerts = compute_alerts(hosts, [], {}, {"dead_hours": 24, "cpu_load": 90},
                            datetime(2026, 12, 7, 10, 0, 30))
    load = [a for a in alerts if a[2] == "cpu_load"][0]
    assert load[3] == datetime(2026, 12, 7, 10, 0, 30)  # generated_at


def test_cpu_load_node_created_at_from_history():
    """cpu_load по контейнеру: created_at из истории замеров (target_type='node').

    Контейнер с высокой загрузкой, и в measurements есть строки его замера (target_type='node',
    target_id=name): created_at — первый замер отрезка с высокой загрузкой, и он не меняется
    от выгрузки к выгрузке — как у сервера. Раньше замеры контейнеров не писались,
    и время бралось бы из generated_at.
    """
    measurements = {
        ("node", "api-1"): [
            (datetime(2026, 12, 7, 10, 0, 0), 40),
            (datetime(2026, 12, 7, 10, 0, 5), 95),
            (datetime(2026, 12, 7, 10, 0, 10), 96),
        ],
    }
    hosts = [("server-1", "dc-1", "active", 20, 55, datetime(2026, 12, 7, 10, 0, 10))]
    nodes = [
        ("api-1", "api-1", "server-1", "vm-12", "web", 96, 70, "active",
         datetime(2026, 12, 7, 10, 0, 10)),
    ]
    first = compute_alerts(hosts, nodes, measurements, {"dead_hours": 24, "cpu_load": 90},
                           datetime(2026, 12, 7, 10, 0, 30))
    second = compute_alerts(hosts, nodes, measurements, {"dead_hours": 24, "cpu_load": 90},
                            datetime(2026, 12, 7, 10, 0, 35))
    load_first = [a for a in first if a[2] == "cpu_load" and a[1] == "api-1"][0]
    load_second = [a for a in second if a[2] == "cpu_load" and a[1] == "api-1"][0]
    assert load_first[3] == datetime(2026, 12, 7, 10, 0, 5)  # первый замер с высокой загрузкой после 10:00
    assert load_second[3] == load_first[3]                    # две выгрузки — одно время


def test_cpu_load_created_at_uses_collector_interval():
    """Пауза между замерами сравнивается с интервалом сборщика (cycle_sec).

    INTERVAL_SEC=30: замеры раз в 30 секунд — это нормальный ход, а не разрыв,
    поэтому время тревоги остаётся началом отрезка высокой загрузки. С умолчанием 5 с
    та же история выглядела бы разрывом и created_at «молодел» бы каждый цикл.
    """
    base = datetime(2026, 12, 7, 10, 0, 0)
    measurements = {
        ("host", "server-1"): [
            (base, 95),
            (base + timedelta(seconds=30), 95),
            (base + timedelta(seconds=60), 95),
        ],
    }
    hosts = [("server-1", "dc-1", "active", 95, 55, base + timedelta(seconds=60))]
    thresholds = {"dead_hours": 24, "cpu_load": 90}
    generated = base + timedelta(seconds=90)

    by_default = compute_alerts(hosts, [], measurements, thresholds, generated)
    by_interval = compute_alerts(hosts, [], measurements, thresholds, generated, cycle_sec=30)

    assert [a[3] for a in by_default if a[2] == "cpu_load"] == [base + timedelta(seconds=60)]
    assert [a[3] for a in by_interval if a[2] == "cpu_load"] == [base]


def test_write_state_atomic_roundtrip(tmp_path):
    """После записи файл читается как JSON и совпадает с тем, что писали."""
    path = str(tmp_path / "state.json")
    state = make_state()
    write_state_atomic(state, path)
    assert json.loads(Path(path).read_text(encoding="utf-8")) == state


def test_write_state_atomic_leaves_no_temp_files(tmp_path):
    """После записи в папке только сам state.json, без временных файлов."""
    write_state_atomic(make_state(), str(tmp_path / "state.json"))
    names = [p.name for p in tmp_path.iterdir()]
    assert names == ["state.json"]


def test_write_state_atomic_overwrites_old_file(tmp_path):
    """Повторная запись заменяет старый файл, а не дописывает поверх."""
    path = str(tmp_path / "state.json")
    write_state_atomic(make_state(generated_at="2026-12-07T10:00:00"), path)
    write_state_atomic(make_state(generated_at="2026-12-07T10:00:05"), path)
    loaded = json.loads(Path(path).read_text(encoding="utf-8"))
    assert loaded["generated_at"] == "2026-12-07T10:00:05"


def test_write_state_atomic_file_is_readable_by_others(tmp_path):
    """state.json читаем не только владельцем: 0600 от mkstemp не остаётся.

    На Linux-хосте файл, записанный контейнером от root, с правами 0600 не
    прочитал бы http.server карты обычного пользователя. На Windows chmod не
    мешает (меняется только флаг «только чтение»), поэтому проверка — для POSIX.
    """
    path = tmp_path / "state.json"
    write_state_atomic(make_state(), str(path))
    if os.name == "posix":
        assert stat.S_IMODE(path.stat().st_mode) == 0o644
    assert json.loads(path.read_text(encoding="utf-8"))["schema_version"] == 1


def test_exporter_loop_writes_on_schedule(tmp_path):
    """Цикл сам пишет файл раз в interval_sec, без базы (fetch подменён)."""
    path = tmp_path / "state.json"
    settings = SimpleNamespace(interval_sec=0.05, state_path=str(path), thresholds=THRESHOLDS)
    stop = threading.Event()
    written = []

    def fake_fetch(_settings):
        return make_state()

    thread = threading.Thread(
        target=exporter_loop, args=(settings, stop, written.append, fake_fetch), daemon=True
    )
    thread.start()
    time.sleep(0.3)  # хватает на несколько циклов записи
    stop.set()
    thread.join(timeout=1)

    assert path.exists()
    assert check_state(json.loads(path.read_text(encoding="utf-8"))) == []
    assert len(written) >= 1


def test_reader_never_sees_broken_json(tmp_path):
    """Карта, читающая файл в цикле, ни разу не получает битый JSON.

    Один поток всё время пишет файл (с переименованием), другой всё время его
    читает. Если запись атомарна, читатель не поймает JSONDecodeError ни разу.
    """
    path = tmp_path / "state.json"
    write_state_atomic(make_state(), str(path))  # начальный файл
    stop = threading.Event()
    broken_reads = []

    def reader():
        while not stop.is_set():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                assert data["schema_version"] == 1
            except (FileNotFoundError, OSError):
                pass  # файла нет или он занят подменой — это не «битый JSON»
            except (json.JSONDecodeError, AssertionError) as error:
                broken_reads.append(error)

    def writer():
        counter = 0
        while not stop.is_set():
            counter += 1
            try:
                state = make_state(generated_at=f"2026-12-07T10:00:{counter % 60:02d}")
                write_state_atomic(state, str(path))
            except OSError:
                pass  # Windows изредка не отдаёт файл под замену — пропускаем цикл

    threads = [threading.Thread(target=reader), threading.Thread(target=writer)]
    for thread in threads:
        thread.start()
    time.sleep(1.0)
    stop.set()
    for thread in threads:
        thread.join(timeout=2)

    assert broken_reads == []


def test_exporter_loop_signals_failure(tmp_path):
    """Неудачная выгрузка зовёт on_failure (запоминаем «база недоступна») и не падает.

    Это механизм карточки «честный 503»: цикл не просто печатает ошибку, а даёт
    API узнать, что база упала, чтобы отдать 503 вместо пустого файла.
    """
    failures = []
    settings = SimpleNamespace(
        interval_sec=0.05, state_path=str(tmp_path / "state.json"), thresholds=THRESHOLDS
    )
    stop = threading.Event()

    def boom(_settings):
        raise RuntimeError("база недоступна")

    def on_failure():
        failures.append(True)

    thread = threading.Thread(
        target=exporter_loop,
        args=(settings, stop, None, boom),
        kwargs={"on_failure": on_failure},
        daemon=True,
    )
    thread.start()
    time.sleep(0.15)  # хватает на несколько неудачных циклов
    stop.set()
    thread.join(timeout=1)

    assert len(failures) >= 1  # факт недоступности запомнен хотя бы раз


def test_exporter_loop_write_failure_is_not_db_unavailable(tmp_path, monkeypatch):
    """Запись файла упала — «база недоступна» не ставится: база-то читалась.

    Различаем две беды: не читается база (тогда on_failure, честный 503) и не
    пишется файл (тогда база жива, 503 про «недоступна» врал бы). Регрессия на
    кривой STATE_PATH: цикл вечно печатал «выгрузка не удалась», а дашборд
    показывал «API недоступен», хотя дело было в пути файла, а не в базе.
    """
    failures = []
    successes = []
    settings = SimpleNamespace(
        interval_sec=0.05, state_path=str(tmp_path / "state.json"), thresholds=THRESHOLDS
    )
    stop = threading.Event()

    def fake_fetch(_settings):
        return make_state()

    def boom_write(_state, _path):
        raise PermissionError("нет прав на папку")

    monkeypatch.setattr("exporter.write_state_atomic", boom_write)

    thread = threading.Thread(
        target=exporter_loop,
        args=(settings, stop, successes.append, fake_fetch),
        kwargs={"on_failure": lambda: failures.append(True)},
        daemon=True,
    )
    thread.start()
    time.sleep(0.15)  # несколько циклов: база читается, файл не пишется
    stop.set()
    thread.join(timeout=1)

    assert failures == []   # «база недоступна» не ставилась
    assert successes == []  # свежее состояние в память не клали (файл остался старым)


def test_exporter_loop_survives_event_log_error(tmp_path, monkeypatch):
    """Сбой журнала событий не роняет цикл: файл пишется, база не «недоступна».

    После разведения сбоя базы и сбоя записи файла EVENT_LOG.observe и on_success
    остались без страховки — исключение из них убивало поток экспортёра насовсем.
    """
    calls = []
    failures = []
    settings = SimpleNamespace(
        interval_sec=0.05, state_path=str(tmp_path / "state.json"), thresholds=THRESHOLDS
    )
    stop = threading.Event()

    def fake_fetch(_settings):
        calls.append(True)
        return make_state()

    def boom_observe(_alerts):
        raise RuntimeError("сбой журнала событий")

    monkeypatch.setattr("exporter.EVENT_LOG.observe", boom_observe)

    thread = threading.Thread(
        target=exporter_loop,
        args=(settings, stop, None, fake_fetch),
        kwargs={"on_failure": lambda: failures.append(True)},
        daemon=True,
    )
    thread.start()
    time.sleep(0.2)  # несколько циклов: журнал падает, запись файла идёт
    alive = thread.is_alive()
    stop.set()
    thread.join(timeout=1)

    assert alive            # поток не умер после первого сбоя журнала
    assert len(calls) >= 2  # цикл продолжает читать базу
    assert failures == []   # «база недоступна» не ставилась
    state = json.loads((tmp_path / "state.json").read_text(encoding="utf-8"))
    assert state["hosts"]  # файл состояния записан как обычно


def test_empty_state_uses_utc():
    """empty_state отдаёт UTC: метка совпадает с реальным UTC, а не сдвинута на 10 ч.

    Регрессия на карточку «Единый часовой пояс (UTC)»: раньше datetime.now() брал
    локальное время (UTC+10), и карта, читая метку как UTC, видела файл «из
    будущего». Сверяем с настоящим UTC — расхождение в пределах минут, не часов.
    """
    state = empty_state(THRESHOLDS)
    generated = datetime.fromisoformat(state["generated_at"]).replace(tzinfo=timezone.utc)
    now_utc = datetime.now(timezone.utc)
    assert abs((now_utc - generated).total_seconds()) < 600  # < 10 минут
