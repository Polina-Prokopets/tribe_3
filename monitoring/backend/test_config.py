"""Тесты настроек бэкенда: чтение порогов и частоты из переменных окружения.

Карточка «Пороги и частота опроса через ENV»: пороги (dead_hours, cpu_load,
traffic_warn, traffic_crit), частота выгрузки (EXPORT_INTERVAL_SEC), путь файла
(STATE_PATH) и подключение к базе читаются из os.getenv поверх monitoring/.env.
Без .env и без переменных бэкенд стартует на умолчаниях, а не падает.
"""

import os

import pytest

import config

# Все переменные, которые читает config.load_config.
BACKEND_ENV_NAMES = (
    "DEAD_HOURS", "CPU_LOAD", "TRAFFIC_WARN", "TRAFFIC_CRIT",
    "EXPORT_INTERVAL_SEC", "INTERVAL_SEC", "STATE_PATH",
    "DB_HOST", "DB_PORT", "DB_NAME", "DB_USER",
)


@pytest.fixture
def clean_env(monkeypatch, tmp_path):
    """Убирает влияние настоящего monitoring/.env и переменных окружения машины."""
    # Подменяем путь к .env на несуществующий: тест не зависит от ноутбука.
    monkeypatch.setattr(config, "ENV_PATH", tmp_path / "нет-такого-.env")
    for name in BACKEND_ENV_NAMES:
        monkeypatch.delenv(name, raising=False)


def test_load_config_defaults(clean_env):
    """Ни .env, ни переменных окружения — пороги и частота по умолчанию."""
    cfg = config.load_config()

    assert cfg["thresholds"] == {
        "dead_hours": 24,
        "cpu_load": 90,
        "traffic_warn": 10000000,
        "traffic_crit": 50000000,
    }
    assert cfg["interval_sec"] == 5
    assert cfg["collector_interval_sec"] == 5
    assert cfg["state_path"] == "../../web-map/state.json"
    assert cfg["db_host"] == "localhost"
    assert cfg["db_port"] == 5432
    assert cfg["db_name"] == "monitoring"
    assert cfg["db_user"] == "monitoring"


def test_load_config_reads_thresholds_from_env(clean_env, monkeypatch):
    """Пороги и частота берутся из переменных окружения — без правки кода.

    Это и есть критерий карточки: смена DEAD_HOURS в .env меняет порог тревоги
    node_dead (сама логика по порогу проверяется в test_exporter.py).
    """
    monkeypatch.setenv("DEAD_HOURS", "1")
    monkeypatch.setenv("CPU_LOAD", "80")
    monkeypatch.setenv("TRAFFIC_WARN", "100")
    monkeypatch.setenv("TRAFFIC_CRIT", "200")
    monkeypatch.setenv("EXPORT_INTERVAL_SEC", "10")

    cfg = config.load_config()

    assert cfg["thresholds"]["dead_hours"] == 1
    assert cfg["thresholds"]["cpu_load"] == 80
    assert cfg["thresholds"]["traffic_warn"] == 100
    assert cfg["thresholds"]["traffic_crit"] == 200
    assert cfg["interval_sec"] == 10


def test_load_config_broken_values_fall_back(clean_env, monkeypatch):
    """Мусор в числах не роняет бэкенд: берётся умолчание, а не исключение."""
    monkeypatch.setenv("DEAD_HOURS", "двадцать")
    monkeypatch.setenv("EXPORT_INTERVAL_SEC", "ноль")
    monkeypatch.setenv("DB_PORT", "порт")

    cfg = config.load_config()

    assert cfg["thresholds"]["dead_hours"] == 24
    assert cfg["interval_sec"] == 5
    assert cfg["db_port"] == 5432


def test_load_config_threshold_out_of_range_falls_back(clean_env, monkeypatch):
    """Пороги вне диапазона КОНТРАКТ.md откатываются на умолчание с предупреждением.

    cpu_load=150, dead_hours=0 и отрицательный трафик дали бы файл состояния,
    который contract_check (карта) отклонит. Лучше вернуть умолчание, чем
    выпустить заведомо битый state.json из-за опечатки в .env.
    """
    monkeypatch.setenv("DEAD_HOURS", "0")
    monkeypatch.setenv("CPU_LOAD", "150")
    monkeypatch.setenv("TRAFFIC_WARN", "-5")

    cfg = config.load_config()

    assert cfg["thresholds"]["dead_hours"] == 24
    assert cfg["thresholds"]["cpu_load"] == 90
    assert cfg["thresholds"]["traffic_warn"] == 10000000


def test_load_config_threshold_boundary_values_kept(clean_env, monkeypatch):
    """Граничные значения диапазона проходят: dead_hours=1, cpu_load=100."""
    monkeypatch.setenv("DEAD_HOURS", "1")
    monkeypatch.setenv("CPU_LOAD", "100")

    cfg = config.load_config()

    assert cfg["thresholds"]["dead_hours"] == 1
    assert cfg["thresholds"]["cpu_load"] == 100


def test_load_config_inverted_traffic_thresholds_fall_back(clean_env, monkeypatch):
    """TRAFFIC_WARN больше TRAFFIC_CRIT — перевёрнутые границы, берём умолчания.

    При warn > crit ступень «средняя нагрузка» в trafficLevel недостижима:
    всё, что выше warn, сразу crit.
    """
    monkeypatch.setenv("TRAFFIC_WARN", "60000000")
    monkeypatch.setenv("TRAFFIC_CRIT", "50000000")

    cfg = config.load_config()

    assert cfg["thresholds"]["traffic_warn"] == 10000000
    assert cfg["thresholds"]["traffic_crit"] == 50000000


def test_load_config_reads_collector_interval(clean_env, monkeypatch):
    """INTERVAL_SEC сборщика читается отдельно от EXPORT_INTERVAL_SEC выгрузки."""
    monkeypatch.setenv("INTERVAL_SEC", "30")
    monkeypatch.setenv("EXPORT_INTERVAL_SEC", "10")

    cfg = config.load_config()

    assert cfg["collector_interval_sec"] == 30
    assert cfg["interval_sec"] == 10


def test_load_config_negative_interval_falls_back(clean_env, monkeypatch):
    """Отрицательный интервал выгрузки отбрасываем: stop_event.wait упал бы."""
    monkeypatch.setenv("EXPORT_INTERVAL_SEC", "-5")

    assert config.load_config()["interval_sec"] == 5


def test_load_config_reads_dotenv_file(monkeypatch, tmp_path):
    """Файл monitoring/.env реально читается: порог из файла попадает в настройки."""
    if config.load_dotenv is None:
        pytest.skip("python-dotenv не установлен")

    env_file = tmp_path / ".env"
    env_file.write_text("DEAD_HOURS=1\nCPU_LOAD=80\n", encoding="utf-8")
    monkeypatch.setattr(config, "ENV_PATH", env_file)
    # Убираем эти переменные из окружения, чтобы проверить именно чтение файла.
    monkeypatch.delenv("DEAD_HOURS", raising=False)
    monkeypatch.delenv("CPU_LOAD", raising=False)

    cfg = config.load_config()

    assert cfg["thresholds"]["dead_hours"] == 1
    assert cfg["thresholds"]["cpu_load"] == 80


def test_env_var_overrides_dotenv_file(monkeypatch, tmp_path):
    """Переменная окружения сильнее .env (как у сборщика): compose важнее файла."""
    if config.load_dotenv is None:
        pytest.skip("python-dotenv не установлен")

    env_file = tmp_path / ".env"
    env_file.write_text("DEAD_HOURS=1\n", encoding="utf-8")
    monkeypatch.setattr(config, "ENV_PATH", env_file)
    monkeypatch.setenv("DEAD_HOURS", "48")

    assert config.load_config()["thresholds"]["dead_hours"] == 48


def test_settings_state_path_from_env(clean_env, monkeypatch):
    """STATE_PATH из окружения подставляется как есть."""
    monkeypatch.setenv("STATE_PATH", "custom/state.json")

    settings = config.Settings()

    # На Windows normpath ставит обратные слэши — сравниваем через «/».
    assert settings.state_path.replace("\\", "/").endswith("/custom/state.json")
