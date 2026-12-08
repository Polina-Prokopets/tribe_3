"""test_agent.py — минимальный тест сборщика v3 (правило AGENTS.md: CI обязателен).

Проверяем главное правило карточки «Сборщик v3: честный last_active_at»:
  - живой контейнер получает текущее время на каждом замере;
  - остановленный — сохраняет последнее время, даже если прошло много циклов;
  - контейнер без истории и без данных — null, а не 0;
  - битый или отсутствующий last_seen.json не роняет программу.

Docker и сеть тесту не нужны — docker ps подменяется заглушкой.

Запуск: python -m pytest monitoring/collector -q
"""

import json
from datetime import datetime

import agent

# Два времени для проверки: «раньше» и «позже». Формат — как в КОНТРАКТ.md.
T1 = "2026-12-08T10:00:00"
T2 = "2026-12-08T10:00:05"


def make_container(name: str, running: bool) -> dict:
    """Собирает контейнер в том виде, в каком его отдаёт get_docker_containers."""
    return {
        "name": name,
        "status": "Up 5 minutes" if running else "Exited (0) 1 minute ago",
        "running": running,
    }


def test_live_container_time_updates():
    """Живой контейнер: время обновляется на каждом замере."""
    containers = [make_container("web-1", running=True)]
    last_seen = {"web-1": T1}

    updated = agent.update_last_seen(containers, last_seen, T2)

    assert updated["web-1"] == T2


def test_stopped_container_time_freezes():
    """Остановленный контейнер: время замирает на последнем успешном замере."""
    containers = [make_container("web-1", running=False)]
    last_seen = {"web-1": T1}

    # Несколько циклов подряд — время не должно сдвинуться.
    for _ in range(3):
        last_seen = agent.update_last_seen(containers, last_seen, T2)

    assert last_seen["web-1"] == T1


def test_unknown_container_is_null_not_zero():
    """Контейнер без истории: пишем null, а не 0 и не пустую строку."""
    containers = [make_container("db-1", running=False)]

    updated = agent.update_last_seen(containers, {}, T2)

    assert updated["db-1"] is None


def test_stale_containers_kept():
    """Записи о контейнерах, которых сейчас не видно, не теряются."""
    containers = [make_container("web-1", running=True)]

    updated = agent.update_last_seen(containers, {"old-1": T1}, T2)

    assert updated["old-1"] == T1
    assert updated["web-1"] == T2


def test_build_metrics_payload_shape(tmp_path, monkeypatch):
    """build_metrics отдаёт поля КОНТРАКТА и не выносит наружу служебный running."""
    monkeypatch.setattr(agent, "get_docker_containers", lambda: [
        make_container("web-1", running=True),
        make_container("cache-1", running=False),
    ])

    metrics, last_seen = agent.build_metrics(
        last_seen={},
        now=datetime(2026, 12, 8, 10, 0, 5),
    )

    assert metrics["source"] == "real"
    assert metrics["collected_at"] == T2

    by_name = {c["name"]: c for c in metrics["containers"]}
    assert by_name["web-1"]["last_active_at"] == T2
    assert by_name["cache-1"]["last_active_at"] is None
    assert "running" not in by_name["web-1"]
    assert last_seen["web-1"] == T2


def test_broken_memory_file_does_not_crash(tmp_path, monkeypatch):
    """Битый last_seen.json: load_last_seen возвращает пустой словарь, а не падает."""
    broken = tmp_path / "last_seen.json"
    broken.write_text("{это не json", encoding="utf-8")
    monkeypatch.setattr(agent, "LAST_SEEN_PATH", broken)

    assert agent.load_last_seen() == {}


def test_missing_memory_file_does_not_crash(tmp_path, monkeypatch):
    """Нет файла памяти (первый запуск): пустой словарь без ошибки."""
    monkeypatch.setattr(agent, "LAST_SEEN_PATH", tmp_path / "нет_файла.json")

    assert agent.load_last_seen() == {}


def test_save_and_load_roundtrip(tmp_path, monkeypatch):
    """Память сохраняется на диск и читается обратно — время переживает перезапуск."""
    path = tmp_path / "last_seen.json"
    monkeypatch.setattr(agent, "LAST_SEEN_PATH", path)

    agent.save_last_seen({"web-1": T1, "cache-1": None})

    with open(path, encoding="utf-8") as f:
        saved = json.load(f)
    assert saved == {"web-1": T1, "cache-1": None}
    assert agent.load_last_seen() == {"web-1": T1, "cache-1": None}


def test_non_dict_memory_file_does_not_crash(tmp_path, monkeypatch):
    """В файле памяти лежит не словарь (например, список) — начинаем с пустой памяти."""
    weird = tmp_path / "last_seen.json"
    weird.write_text("[1, 2, 3]", encoding="utf-8")
    monkeypatch.setattr(agent, "LAST_SEEN_PATH", weird)

    assert agent.load_last_seen() == {}
