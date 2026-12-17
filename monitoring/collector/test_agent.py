"""test_agent.py — минимальный тест сборщика v4 (правило AGENTS.md: CI обязателен).

Проверяем главное правило карточки «Сборщик v3: честный last_active_at»:
  - живой контейнер получает текущее время на каждом замере;
  - остановленный — сохраняет последнее время, даже если прошло много циклов;
  - контейнер без истории и без данных — null, а не 0;
  - битый или отсутствующий last_seen.json не роняет программу.

Docker и сеть тесту не нужны — docker ps подменяется заглушкой.

Запуск: python -m pytest monitoring/collector -q
"""

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

import agent

# Два времени для проверки: «раньше» и «позже». Формат — как в КОНТРАКТ.md.
# Замер отправляет время в UTC, поэтому сравниваем с UTC-версией времени замера.
T1 = "2026-12-08T10:00:00"
T2 = "2026-12-08T10:00:05"


def as_utc(naive_time: datetime) -> str:
    """Наивное местное время -> строка UTC в формате контракта (как делает build_metrics)."""
    return naive_time.astimezone().astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")


# Ноут на UTC+10: проверяем, что в замер уходит UTC, а не местное время.
MSK_PLUS_10 = timezone(timedelta(hours=10))


def make_container(name: str, running: bool) -> dict:
    """Собирает контейнер в том виде, в каком его отдаёт get_docker_containers."""
    return {
        "name": name,
        "status": "running" if running else "exited",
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


def test_removed_container_disappears():
    """Контейнер удалён из docker (docker rm): его запись исчезает из памяти."""
    containers = [make_container("web-1", running=True)]

    # В памяти есть web-1 и старый cache-1, которого docker больше не показывает.
    updated = agent.update_last_seen(containers, {"web-1": T1, "cache-1": T1}, T2)

    assert updated == {"web-1": T2}
    assert "cache-1" not in updated


def test_removed_container_gone_from_saved_memory(tmp_path, monkeypatch):
    """То же, но проверяем файл на диске, а не только словарь в памяти."""
    path = tmp_path / "last_seen.json"
    monkeypatch.setattr(agent, "LAST_SEEN_PATH", path)
    # docker вернул только web-1: npm-1 удалили через docker rm.
    monkeypatch.setattr(agent, "get_docker_containers", lambda: [make_container("web-1", running=True)])

    _, last_seen = agent.build_metrics({"web-1": T1, "npm-1": T1}, datetime(2026, 12, 8, 10, 0), "real-1")
    agent.save_last_seen(last_seen)

    with open(path, encoding="utf-8") as f:
        saved = json.load(f)
    assert saved == {"web-1": as_utc(datetime(2026, 12, 8, 10, 0))}
    assert "npm-1" not in saved


def test_memory_kept_when_docker_ps_fails():
    """docker ps упал (Docker выключен): память не стирается — мы не знаем, что с контейнерами."""
    memory = {"web-1": T1, "cache-1": T1}

    updated = agent.update_last_seen(None, memory, T2)

    assert updated == memory


def test_no_containers_at_all_clears_memory():
    """Docker ответил успешно, но контейнеров нет вовсе: это честный пустой список — чистим."""
    assert agent.update_last_seen([], {"web-1": T1}, T2) == {}


def test_docker_missing_returns_none(monkeypatch):
    """Docker не установлен (FileNotFoundError) — get_docker_containers отдаёт None, а не []."""
    def raise_not_found(*a, **k):
        raise FileNotFoundError("docker")

    monkeypatch.setattr(agent.subprocess, "run", raise_not_found)

    assert agent.get_docker_containers() is None


def test_docker_error_returncode_returns_none(monkeypatch):
    """docker ps ответил ненулевым кодом — None («не смогли узнать»), а не пустой список."""
    class FakeRun:
        returncode = 1
        stdout = ""
        stderr = "error during connect: Docker Desktop is not running"

    monkeypatch.setattr(agent.subprocess, "run", lambda *a, **k: FakeRun())

    assert agent.get_docker_containers() is None


def test_docker_timeout_returns_none(monkeypatch):
    """docker ps не ответил за 10 сек — тоже None, память остаётся целой."""
    def raise_timeout(*a, **k):
        raise agent.subprocess.TimeoutExpired(cmd="docker ps", timeout=10)

    monkeypatch.setattr(agent.subprocess, "run", raise_timeout)

    assert agent.get_docker_containers() is None


def test_docker_empty_output_is_empty_list(monkeypatch):
    """docker ответил успешно и пусто — это [], и он не равен None."""
    class FakeRun:
        returncode = 0
        stdout = ""
        stderr = ""

    monkeypatch.setattr(agent.subprocess, "run", lambda *a, **k: FakeRun())

    result = agent.get_docker_containers()
    assert result == []
    assert result is not None


def test_build_metrics_with_docker_down_keeps_memory(monkeypatch):
    """Полный замер при выключенном Docker: контейнеров 0, память сохранена, замер не падает."""
    monkeypatch.setattr(agent, "get_docker_containers", lambda: None)
    memory = {"web-1": T1}

    metrics, last_seen = agent.build_metrics(memory, datetime(2026, 12, 8, 10, 0, 5), "real-1")

    assert metrics["containers"] == []
    assert metrics["host_id"] == "real-1"
    assert last_seen == memory


def test_build_metrics_docker_down_skips_docker_stats(monkeypatch):
    """Docker не ответил на docker ps — docker stats не зовём: контейнеров нет, cpu/ram неоткуда взять."""
    stats_calls = []

    def fake_stats():
        stats_calls.append(1)
        return {}

    monkeypatch.setattr(agent, "get_docker_containers", lambda: None)
    monkeypatch.setattr(agent, "get_docker_stats", fake_stats)

    metrics, _ = agent.build_metrics({}, datetime(2026, 12, 8, 10, 0, 5), "real-1")

    assert metrics["containers"] == []
    assert stats_calls == []


def test_build_metrics_payload_shape(tmp_path, monkeypatch):
    """build_metrics отдаёт поля КОНТРАКТА и не выносит наружу служебный running."""
    monkeypatch.setattr(agent, "get_docker_containers", lambda: [
        make_container("web-1", running=True),
        make_container("cache-1", running=False),
    ])

    metrics, last_seen = agent.build_metrics(
        last_seen={},
        now=datetime(2026, 12, 8, 10, 0, 5),
        host_id="real-1",
    )

    expected = as_utc(datetime(2026, 12, 8, 10, 0, 5))
    assert metrics["source"] == "real"
    assert metrics["collected_at"] == expected

    by_name = {c["name"]: c for c in metrics["containers"]}
    assert by_name["web-1"]["last_active_at"] == expected
    assert by_name["cache-1"]["last_active_at"] is None
    assert "running" not in by_name["web-1"]
    assert last_seen["web-1"] == expected


def test_build_metrics_has_host_id(monkeypatch):
    """host_id из конфига попадает в замер: без него бэкенд вернёт 400."""
    monkeypatch.setattr(agent, "get_docker_containers", lambda: [])

    metrics, _ = agent.build_metrics(
        last_seen={},
        now=datetime(2026, 12, 8, 10, 0, 5),
        host_id="real-2",
    )

    assert metrics["host_id"] == "real-2"


def test_payload_matches_contract_fields(monkeypatch):
    """Набор полей совпадает с примером раздела «Вход: POST /api/metrics»."""
    monkeypatch.setattr(agent, "get_docker_containers", lambda: [
        make_container("web-1", running=True),
    ])

    metrics, _ = agent.build_metrics(
        last_seen={},
        now=datetime(2026, 12, 8, 10, 0, 5),
        host_id="real-1",
    )

    # Верхний уровень: ровно поля контракта, ничего лишнего.
    assert set(metrics) == {
        "source", "host_id", "collected_at", "cpu", "ram",
        "ram_used_gb", "ram_total_gb", "containers",
    }
    # Контейнер: name / status / cpu / ram / last_active_at (cpu и ram — с 14.12).
    assert set(metrics["containers"][0]) == {
        "name", "status", "cpu", "ram", "last_active_at",
    }


def test_times_are_utc(monkeypatch):
    """Время в замере — UTC, а не местное: ноут на UTC+10 не должен сдвигать время."""
    monkeypatch.setattr(agent, "get_docker_containers", lambda: [
        make_container("web-1", running=True),
    ])
    # 10:00:05 на ноуте в UTC+10 = 00:00:05 UTC в тот же день.
    local_now = datetime(2026, 12, 8, 10, 0, 5, tzinfo=MSK_PLUS_10)

    metrics, last_seen = agent.build_metrics(
        last_seen={},
        now=local_now,
        host_id="real-1",
    )

    assert metrics["collected_at"] == "2026-12-08T00:00:05"
    assert metrics["containers"][0]["last_active_at"] == "2026-12-08T00:00:05"
    assert last_seen["web-1"] == "2026-12-08T00:00:05"
    # В строке нет смещения — правило контракта: смещение не указываем.
    assert "+" not in metrics["collected_at"]


def test_container_status_is_docker_state(monkeypatch):
    """status контейнера — машинное состояние docker (running/exited), как в контракте."""
    class FakeRun:
        returncode = 0
        stderr = ""
        # docker ps -a: имя, текст статуса, машинное состояние
        stdout = (
            "web-1\tUp 2 minutes\trunning\n"
            "cache-1\tExited (0) 1 minute ago\texited\n"
        )

    monkeypatch.setattr(agent.subprocess, "run", lambda *a, **k: FakeRun())

    containers = agent.get_docker_containers()

    assert containers is not None
    assert containers[0]["status"] == "running"
    assert containers[0]["running"] is True
    assert containers[1]["status"] == "exited"
    assert containers[1]["running"] is False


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


# --- Настройки: читаются из переменных окружения (карточка «Пороги и частота через ENV») ---


@pytest.fixture
def clean_env(monkeypatch, tmp_path):
    """Убирает влияние настоящего monitoring/.env и переменных окружения машины."""
    # Подменяем путь к .env на несуществующий: тест не должен зависеть от ноутбука.
    monkeypatch.setattr(agent, "ENV_PATH", tmp_path / "нет-такого-.env")
    for name in ("HOST_ID", "API_URL", "INTERVAL_SEC"):
        monkeypatch.delenv(name, raising=False)


def test_config_reads_env(clean_env, monkeypatch):
    """host_id, interval_sec и api_url берутся из переменных окружения."""
    monkeypatch.setenv("HOST_ID", "real-2")
    monkeypatch.setenv("INTERVAL_SEC", "3")
    monkeypatch.setenv("API_URL", "http://x")

    config = agent.load_config()

    assert config["host_id"] == "real-2"
    assert config["interval_sec"] == 3
    assert config["api_url"] == "http://x"


def test_config_default_host_id(clean_env):
    """HOST_ID не задан — подставляется умолчание (имя машины), агент не падает."""
    assert agent.load_config()["host_id"] == agent.DEFAULT_CONFIG["host_id"]


def test_config_rejects_empty_host_id(clean_env, monkeypatch):
    """Пустой HOST_ID ломает замер (бэкенд ответит 400) — берём умолчание."""
    monkeypatch.setenv("HOST_ID", "   ")

    assert agent.load_config()["host_id"] == agent.DEFAULT_CONFIG["host_id"]


def test_env_example_has_host_id():
    """В репозитории лежит образец настроек, и host_id в нём задан."""
    example = Path(agent.__file__).parent.parent / ".env.example"

    assert "HOST_ID=" in example.read_text(encoding="utf-8")


def test_empty_env_uses_defaults(clean_env):
    """Ни .env, ни переменных окружения — все значения по умолчанию."""
    assert agent.load_config() == agent.DEFAULT_CONFIG


def test_broken_interval_does_not_crash(clean_env, monkeypatch):
    """Мусор в INTERVAL_SEC: интервал по умолчанию, остальные настройки целы."""
    monkeypatch.setenv("INTERVAL_SEC", "пять")
    monkeypatch.setenv("HOST_ID", "real-2")
    monkeypatch.setenv("API_URL", "http://x")

    config = agent.load_config()

    assert config["interval_sec"] == agent.DEFAULT_CONFIG["interval_sec"]
    assert config["host_id"] == "real-2"


def test_negative_interval_does_not_crash(clean_env, monkeypatch):
    """Отрицательный интервал отбрасываем: time.sleep(-5) упал бы."""
    monkeypatch.setenv("INTERVAL_SEC", "-5")

    assert agent.load_config()["interval_sec"] == agent.DEFAULT_CONFIG["interval_sec"]


def test_missing_env_file_does_not_crash(clean_env):
    """Файла .env нет вовсе: настройки из окружения или умолчаний, без исключения."""
    assert agent.load_config() == agent.DEFAULT_CONFIG


def test_metrics_contain_host_id(monkeypatch):
    """Замер несёт host_id: без него бэкенд отвечает 400 (проверено на стенде)."""
    monkeypatch.setattr(agent, "get_docker_containers", lambda: [])

    metrics, _ = agent.build_metrics(
        last_seen={}, now=datetime(2026, 12, 12, 10, 0, 0), host_id="real-2"
    )

    assert metrics["host_id"] == "real-2"


# --- Сборщик v4: cpu/ram контейнеров из docker stats --no-stream ---

def make_stats(cpu: str, ram: str) -> str:
    """Одна строка вывода docker stats в том виде, в каком её отдаёт docker."""
    return f"web-1\t{cpu}\t{ram}\n"


class FakeStatsRun:
    """Подмена результата subprocess.run для docker stats."""

    def __init__(self, stdout="", returncode=0, stderr=""):
        self.stdout = stdout
        self.returncode = returncode
        self.stderr = stderr


def test_parse_percent_reads_number():
    """«12.34%» -> 12.34: знак % убираем, дробную часть не округляем — решает container_cpu_share."""
    assert agent.parse_percent("12.34%") == 12.34
    assert agent.parse_percent("0.00%") == 0.0


def test_parse_percent_allows_above_100():
    """CPUPerc у docker — процент от одного ядра, поэтому 200.00% — нормальное значение."""
    assert agent.parse_percent("200.00%") == 200.0


def test_parse_percent_garbage_is_none():
    """Не число (прочерк, текст) или отрицательное — «нет данных» = None, а не 0."""
    assert agent.parse_percent("--") is None
    assert agent.parse_percent("") is None
    assert agent.parse_percent("abc%") is None
    assert agent.parse_percent("-5.0%") is None


def test_container_cpu_share_divides_by_cores():
    """CPUPerc docker — процент от ядра: делим на число ядер, получаем долю всего CPU сервера."""
    assert agent.container_cpu_share(200.0, 8) == 25
    assert agent.container_cpu_share(50.0, 4) == 13  # 12.5 округляется до 13, а не отбрасывается
    assert agent.container_cpu_share(0.0, 8) == 0  # настоящий ноль остаётся нулём


def test_container_cpu_share_keeps_small_load_visible():
    """Доля процента — это живой контейнер: 0.15% одного ядра на 12 ядрах даёт 1, а не 0."""
    assert agent.container_cpu_share(0.15, 12) == 1
    assert agent.container_cpu_share(0.01, 32) == 1
    assert agent.container_cpu_share(6.0, 12) == 1  # 0.5 -> 1, округление половины вверх
    assert agent.container_cpu_share(100.52, 12) == 8  # одно ядро из 12


def test_percent_to_int_rounds_and_protects_from_zero():
    """percent_to_int: округление до ближайшего, положительное меньше 1% -> 1, None -> None."""
    assert agent.percent_to_int(None) is None
    assert agent.percent_to_int(0.0) == 0
    assert agent.percent_to_int(0.61) == 1
    assert agent.percent_to_int(0.4) == 1
    assert agent.percent_to_int(12.4) == 12
    assert agent.percent_to_int(12.5) == 13
    assert agent.percent_to_int(99.9) == 100
    assert agent.percent_to_int(150.0) == 100  # выше 100 режем по контракту
    assert agent.percent_to_int(-5.0) == 0


def test_container_cpu_share_clamps_to_100():
    """Контейнер занял все ядра (200% на 1 ядре, 400% на 4) — доля сервера 100, не больше."""
    assert agent.container_cpu_share(200.0, 1) == 100
    assert agent.container_cpu_share(400.0, 4) == 100


def test_container_cpu_share_none_without_data():
    """Нет процента или неизвестно число ядер — None («нет данных»), а не 0."""
    assert agent.container_cpu_share(None, 8) is None
    assert agent.container_cpu_share(50.0, None) is None
    assert agent.container_cpu_share(50.0, 0) is None


def test_docker_stats_parses_lines(monkeypatch):
    """Вывод docker stats -> имя: cpu (доля CPU сервера) и ram (процент памяти) целыми."""
    monkeypatch.setattr(agent.psutil, "cpu_count", lambda logical=True: 4)
    out = "web-1\t200.00%\t34.56%\ncache-1\t0.00%\t1.20%\n"
    monkeypatch.setattr(agent.subprocess, "run", lambda *a, **k: FakeStatsRun(stdout=out))

    stats = agent.get_docker_stats()

    # 200.00% на 4 ядрах = 50% всего CPU сервера; память 34.56% -> 35 (округление,
    # а не отбрасывание). У cache-1 нагрузки нет (0 остаётся нулём), память 1.20% -> 1.
    assert stats == {
        "web-1": {"cpu": 50, "ram": 35},
        "cache-1": {"cpu": 0, "ram": 1},
    }


def test_docker_stats_small_ram_is_not_zero(monkeypatch):
    """Память контейнера 0.61% от 16 ГБ — это ~100 МБ: на экране должно быть 1, а не 0."""
    monkeypatch.setattr(agent.psutil, "cpu_count", lambda logical=True: 12)
    out = "monitoring-api\t0.15%\t0.61%\nmonitoring-db\t0.00%\t0.34%\n"
    monkeypatch.setattr(agent.subprocess, "run", lambda *a, **k: FakeStatsRun(stdout=out))

    stats = agent.get_docker_stats()

    assert stats == {
        "monitoring-api": {"cpu": 1, "ram": 1},
        "monitoring-db": {"cpu": 0, "ram": 1},  # CPU ровно 0.00% — остаётся 0, память 0.34% — 1
    }


def test_docker_stats_uses_no_stream_one_call(monkeypatch):
    """docker stats вызывается ОДИН раз за цикл и именно с --no-stream."""
    calls = []

    def fake_run(cmd, *a, **k):
        calls.append(cmd)
        return FakeStatsRun(stdout="web-1\t1.0%\t2.0%\n")

    monkeypatch.setattr(agent.subprocess, "run", fake_run)

    agent.get_docker_stats()

    assert len(calls) == 1
    assert calls[0][:3] == ["docker", "stats", "--no-stream"]
    assert "{{.Name}}\t{{.CPUPerc}}\t{{.MemPerc}}" in calls[0]


def test_docker_stats_error_returns_none(monkeypatch):
    """docker stats вернул ошибку — None (всем контейнерам цикла будут null)."""
    monkeypatch.setattr(
        agent.subprocess, "run",
        lambda *a, **k: FakeStatsRun(returncode=1, stderr="Cannot connect to the Docker daemon"),
    )

    assert agent.get_docker_stats() is None


def test_docker_stats_timeout_returns_none(monkeypatch):
    """docker stats не ответил за 10 сек — None, агент не падает."""
    def raise_timeout(*a, **k):
        raise agent.subprocess.TimeoutExpired(cmd="docker stats", timeout=10)

    monkeypatch.setattr(agent.subprocess, "run", raise_timeout)

    assert agent.get_docker_stats() is None


def test_docker_stats_missing_binary_returns_none(monkeypatch):
    """docker не установлен (FileNotFoundError) — None, а не падение."""
    def raise_not_found(*a, **k):
        raise FileNotFoundError("docker")

    monkeypatch.setattr(agent.subprocess, "run", raise_not_found)

    assert agent.get_docker_stats() is None


def test_docker_stats_empty_output_is_empty_dict(monkeypatch):
    """docker stats ответил успешно и пусто — {} (контейнеров нет), а не None."""
    monkeypatch.setattr(agent.subprocess, "run", lambda *a, **k: FakeStatsRun(stdout=""))

    assert agent.get_docker_stats() == {}


def test_build_metrics_stopped_container_has_null_cpu_ram(monkeypatch):
    """Остановленного контейнера нет в docker stats — у него cpu и ram null."""
    monkeypatch.setattr(agent, "get_docker_containers", lambda: [
        make_container("web-1", running=True),
        make_container("cache-1", running=False),
    ])
    # docker stats показывает только живой web-1.
    monkeypatch.setattr(agent, "get_docker_stats", lambda: {"web-1": {"cpu": 12, "ram": 34}})

    metrics, _ = agent.build_metrics({}, datetime(2026, 12, 8, 10, 0, 5), "real-1")

    by_name = {c["name"]: c for c in metrics["containers"]}
    assert by_name["web-1"]["cpu"] == 12
    assert by_name["web-1"]["ram"] == 34
    assert by_name["cache-1"]["cpu"] is None
    assert by_name["cache-1"]["ram"] is None


def test_build_metrics_docker_stats_error_sets_nulls(monkeypatch):
    """docker stats упал — агент не падает, у ВСЕХ контейнеров цикла cpu/ram = null."""
    monkeypatch.setattr(agent, "get_docker_containers", lambda: [
        make_container("web-1", running=True),
        make_container("db-1", running=True),
    ])
    monkeypatch.setattr(agent, "get_docker_stats", lambda: None)

    metrics, last_seen = agent.build_metrics({}, datetime(2026, 12, 8, 10, 0, 5), "real-1")

    assert len(metrics["containers"]) == 2
    for c in metrics["containers"]:
        assert c["cpu"] is None
        assert c["ram"] is None
    # Остальные поля замера и память при этом посчитаны как обычно.
    assert metrics["host_id"] == "real-1"
    assert last_seen["web-1"] is not None


def test_build_metrics_calls_docker_stats_once_per_cycle(monkeypatch):
    """На один замер docker stats вызывается ровно ОДИН раз, сколько бы ни было контейнеров."""
    stats_calls = []

    def fake_stats():
        stats_calls.append(1)
        return {}

    monkeypatch.setattr(agent, "get_docker_containers", lambda: [
        make_container("web-1", running=True),
        make_container("db-1", running=True),
        make_container("cache-1", running=False),
    ])
    monkeypatch.setattr(agent, "get_docker_stats", fake_stats)

    agent.build_metrics({}, datetime(2026, 12, 8, 10, 0, 5), "real-1")

    assert len(stats_calls) == 1

# --- Отправка замера: неожиданная ошибка не роняет агент ---

def test_send_metrics_unexpected_error_returns_false(monkeypatch, capsys):
    """Обрыв/сброс соединения ровно в момент POST: [error], False, агент живёт."""
    def boom(*args, **kwargs):
        raise ConnectionResetError("соединение сброшено во время POST")

    monkeypatch.setattr(agent.urllib.request, "urlopen", boom)

    result = agent.send_metrics("http://127.0.0.1:8000/api/metrics", {"host_id": "real-1"})

    assert result is False
    assert "[error]" in capsys.readouterr().out
