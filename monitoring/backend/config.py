"""config.py — читает настройки из config.json.

Все числа и пути берутся из одного JSON-файла рядом с backend/, чтобы менять
поведение (частоту выгрузки, куда писать файл, как подключиться к базе, пороги)
без правки кода. Подход — как у сборщика (monitoring/collector/agent.py):
config.json лежит рядом с этим файлом, а при отсутствии или битом JSON берём
значения по умолчанию, чтобы бэкенд стартовал, а не падал на старте.
"""

import json
import os

# Папка этого файла = monitoring/backend/. config.json лежит рядом, поэтому
# путь не зависит от того, откуда запущен сервер.
HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "config.json")

# Значения по умолчанию: подстрахуем, если config.json нет или в нём ошибка.
# Комментарии здесь — часть объяснения на защите, потому что сам JSON
# комментариев не держит. Каждое поле ниже = поле в config.json.
DEFAULT_CONFIG = {
    # Как часто (в секундах) бэкенд пересобирает state.json из базы.
    # Это и есть «частота записи задаётся в конфиге» из карточки.
    "interval_sec": 5,
    # Куда писать файл состояния (его перечитывает карта). Относительный путь
    # считается от папки backend/, а не от рабочей папки, поэтому неважно,
    # откуда запущен сервер. ../.. = корень репозитория.
    "state_path": "../../web-map/state.json",
    # Подключение к PostgreSQL стенда. Значения совпадают с docker-compose.yml:
    # база monitoring, пользователь monitoring, пароля нет (учебный режим trust).
    "db_host": "localhost",
    "db_port": 5432,
    "db_name": "monitoring",
    "db_user": "monitoring",
    # Сколько секунд ждать ответа базы, прежде чем посчитать её недоступной.
    "db_connect_timeout": 3,
    # Пороги, которые бэкенд кладёт в сам файл состояния (поле thresholds).
    # Значения по КОНТРАКТу v0.4: карта и тестовые файлы читают их из файла,
    # а не из своего конфига — чтобы везде было одно и то же.
    "thresholds": {
        "dead_hours": 24,
        "cpu_hot": 90,
        "traffic_warn": 10000000,
        "traffic_crit": 50000000,
    },
}


def _defaults() -> dict:
    """Свежая копия умолчаний: thresholds — отдельный словарь, а не общий.

    Нужно, чтобы никто случайно не поменял DEFAULT_CONFIG, мутируя результат.
    """
    return {**DEFAULT_CONFIG, "thresholds": dict(DEFAULT_CONFIG["thresholds"])}


def load_config() -> dict:
    """Читает config.json и возвращает словарь настроек.

    Файла нет или в нём битый JSON — берём значения по умолчанию (как сборщик):
    бэкенд должен стартовать и отвечать, а не падать из-за конфига.
    """
    try:
        with open(CONFIG_PATH, encoding="utf-8") as file:
            raw = json.load(file)
    except FileNotFoundError:
        print(f"[warn] {CONFIG_PATH} не найден — беру значения по умолчанию")
        return _defaults()
    except json.JSONDecodeError as error:
        print(f"[warn] {CONFIG_PATH} битый JSON ({error}) — беру значения по умолчанию")
        return _defaults()

    if not isinstance(raw, dict):
        print(f"[warn] {CONFIG_PATH} не объект {{...}} — беру значения по умолчанию")
        return _defaults()

    # Значения из файла кладём поверх умолчаний: чего нет в файле — останется дефолт.
    # thresholds мержим отдельно, чтобы при неполном списке не потерять отдельные пороги.
    config = _defaults()
    for key in DEFAULT_CONFIG:
        if key in raw:
            config[key] = raw[key]
    if isinstance(raw.get("thresholds"), dict):
        config["thresholds"] = {**DEFAULT_CONFIG["thresholds"], **raw["thresholds"]}

    # interval_sec должен быть положительным числом, иначе цикл выгрузки
    # прокрутится впустую или stop_event.wait упадёт (та же проверка, что у сборщика).
    if not isinstance(config["interval_sec"], (int, float)) or config["interval_sec"] <= 0:
        print(f"[warn] interval_sec={config['interval_sec']!r} некорректен — беру "
              f"{DEFAULT_CONFIG['interval_sec']}")
        config["interval_sec"] = DEFAULT_CONFIG["interval_sec"]

    return config


class Settings:
    """Настройки бэкенда, прочитанные из config.json."""

    def __init__(self):
        config = load_config()

        # Частота выгрузки state.json, секунды.
        self.interval_sec = config["interval_sec"]

        # Куда писать файл. Относительный путь — от папки backend/.
        self.state_path = config["state_path"]
        if not os.path.isabs(self.state_path):
            self.state_path = os.path.join(HERE, self.state_path)
        self.state_path = os.path.normpath(self.state_path)

        # Подключение к базе. Пароля нет: учебный стенд на trust (docker-compose.yml).
        self.db_host = config["db_host"]
        self.db_port = config["db_port"]
        self.db_name = config["db_name"]
        self.db_user = config["db_user"]
        self.db_connect_timeout = config["db_connect_timeout"]

        # Пороги, которые попадают в сам файл состояния (поле thresholds).
        self.thresholds = config["thresholds"]
