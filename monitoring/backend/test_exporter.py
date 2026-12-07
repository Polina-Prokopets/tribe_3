"""Тесты выгрузки state.json: атомарная запись и сборка по контракту.

База для этих тестов не нужна: build_state — чистая функция, а запись в файл
идёт во временную папку pytest (tmp_path).
"""

import json
import sys
import threading
import time
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

from exporter import exporter_loop, write_state_atomic
from state import build_state, empty_state, format_time

# Подключаем официальную проверку контракта из monitoring/tests/,
# чтобы не писать вторую копию правил, а проверять тем же валидатором, что и карта.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests"))
from contract_check import check_state  # noqa: E402

THRESHOLDS = {"dead_hours": 24, "traffic_warn": 10000000, "traffic_crit": 50000000}


def make_state(generated_at="2026-12-07T10:00:00"):
    """Небольшой валидный файл состояния для тестов: 2 сервера, 2 узла, 1 связь, 1 тревога."""
    return build_state(
        THRESHOLDS,
        hosts=[
            ("server-1", "dc-1", "active", 38, 55),
            ("server-2", "dc-1", "dead", None, None),
        ],
        nodes=[
            ("web-1", "web-1", "server-1", "vm-11", "web", 42, 61, "active",
             datetime(2026, 12, 7, 9, 59, 30)),
            ("web-2", "web-2", "server-2", "vm-21", "web", None, None, "dead", None),
        ],
        edges=[("web-1", "web-2", 24000000)],
        alerts=[("node", "web-2", "node_dead", datetime(2026, 12, 6, 9, 0, 0), "молчит больше 24 ч")],
        generated_at=generated_at,
    )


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
