"""Тесты выгрузки state.json: атомарная запись и сборка по контракту.

База для этих тестов не нужна: build_state — чистая функция, а запись в файл
идёт во временную папку pytest (tmp_path).
"""

import json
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

THRESHOLDS = {"dead_hours": 24, "cpu_hot": 90, "traffic_warn": 10000000, "traffic_crit": 50000000}


def make_state(generated_at="2026-12-07T10:00:00"):
    """Небольшой валидный файл состояния: 2 сервера, 2 узла, 1 связь.

    Тревоги не пишем вручную, а считаем compute_alerts — так тест заодно
    проверяет логику аварий и подстановку чисел в текст.
    """
    hosts = [
        ("server-1", "dc-1", "active", 38, 55),
        ("server-2", "dc-1", "dead", None, None),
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
    alerts = compute_alerts(hosts, nodes, THRESHOLDS, generated_dt)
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
    hosts = [("server-1", "dc-1", "active", 38, 55)]
    nodes = [
        ("web-1", "web-1", "server-1", "vm-11", "web", 42, 61, "active",
         datetime(2026, 12, 6, 10, 0, 0)),
    ]
    generated = datetime(2026, 12, 7, 16, 0, 0)  # 30 ч после last_active
    alerts = compute_alerts(hosts, nodes, {"dead_hours": 24, "cpu_hot": 90}, generated)
    assert [a[2] for a in alerts] == ["node_dead"]
    assert alerts[0][4] == "молчит больше 24 ч"


def test_compute_alerts_respects_changed_dead_hours():
    """Узел с 2 ч молчания: при dead_hours=24 тревоги нет, при 1 — есть.

    Это и есть «без правок кода»: меняем только порог — меняется решение.
    """
    hosts = [("server-1", "dc-1", "active", 38, 55)]
    nodes = [
        ("web-1", "web-1", "server-1", "vm-11", "web", 42, 61, "active",
         datetime(2026, 12, 7, 14, 0, 0)),
    ]
    generated = datetime(2026, 12, 7, 16, 0, 0)  # 2 ч молчания
    with_24 = compute_alerts(hosts, nodes, {"dead_hours": 24, "cpu_hot": 90}, generated)
    with_1 = compute_alerts(hosts, nodes, {"dead_hours": 1, "cpu_hot": 90}, generated)
    assert [a[2] for a in with_24] == []            # 2 ч < 24 ч — тревоги нет
    assert [a[2] for a in with_1] == ["node_dead"]  # 2 ч > 1 ч — есть
    assert with_1[0][4] == "молчит больше 1 ч"      # число в тексте — из порога


def test_compute_alerts_host_down():
    """Сервер со статусом dead даёт host_down, живой сервер — нет."""
    hosts = [
        ("server-1", "dc-1", "active", 38, 55),
        ("server-2", "dc-1", "dead", None, None),
    ]
    alerts = compute_alerts(hosts, [], {"dead_hours": 24, "cpu_hot": 90},
                            datetime(2026, 12, 7, 16, 0, 0))
    down = [a for a in alerts if a[2] == "host_down"]
    assert len(down) == 1
    assert down[0][0] == "host"
    assert down[0][1] == "server-2"


def test_compute_alerts_cpu_hot():
    """Узел с CPU выше порога даёт cpu_hot, число порога — в тексте."""
    hosts = [("server-1", "dc-1", "active", 38, 55)]
    nodes = [
        ("api-1", "api-1", "server-1", "vm-12", "web", 94, 70, "active",
         datetime(2026, 12, 7, 15, 0, 0)),
    ]
    alerts = compute_alerts(hosts, nodes, {"dead_hours": 24, "cpu_hot": 90},
                            datetime(2026, 12, 7, 16, 0, 0))
    hot = [a for a in alerts if a[2] == "cpu_hot"]
    assert len(hot) == 1
    assert hot[0][1] == "api-1"
    assert hot[0][4] == "загрузка CPU выше 90%"


def test_compute_alerts_cpu_hot_on_host():
    """Горячий CPU сервера (hosts) даёт cpu_hot с target_type=host.

    Регрессия: cpu_hot считали только у nodes (контейнеров), а сборщик снимает
    CPU на уровне сервера — контейнеры приходят с cpu=null, и тревога не
    срабатывала бы на реальных данных. Число в тексте — фактический CPU.
    """
    hosts = [("server-1", "dc-1", "active", 95, 55)]
    alerts = compute_alerts(hosts, [], {"dead_hours": 24, "cpu_hot": 90},
                            datetime(2026, 12, 7, 16, 0, 0))
    hot = [a for a in alerts if a[2] == "cpu_hot"]
    assert len(hot) == 1
    assert hot[0][0] == "host"
    assert hot[0][1] == "server-1"
    assert hot[0][4] == "загрузка CPU 95% выше 90%"


def test_compute_alerts_no_cpu_hot_on_host_below_threshold():
    """CPU сервера ниже порога — cpu_hot не появляется."""
    hosts = [("server-1", "dc-1", "active", 89, 55)]
    alerts = compute_alerts(hosts, [], {"dead_hours": 24, "cpu_hot": 90},
                            datetime(2026, 12, 7, 16, 0, 0))
    assert [a[2] for a in alerts] == []


def test_compute_alerts_dead_host_gets_no_cpu_hot():
    """Мёртвый сервер с высоким CPU даёт только host_down, а не cpu_hot."""
    hosts = [("server-1", "dc-1", "dead", 95, 55)]
    alerts = compute_alerts(hosts, [], {"dead_hours": 24, "cpu_hot": 90},
                            datetime(2026, 12, 7, 16, 0, 0))
    assert [a[2] for a in alerts] == ["host_down"]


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
