"""config.py — читает настройки из config.ini.

Все числа и пути берутся из одного файла, чтобы менять поведение (частоту
выгрузки, куда писать файл, как подключиться к базе) без правки кода.
"""

import configparser
import os

# Папка этого файла = monitoring/backend/. Относительные пути из конфига
# считаем от неё, чтобы программа не зависела от того, откуда её запустили.
HERE = os.path.dirname(os.path.abspath(__file__))


class Settings:
    """Настройки бэкенда, прочитанные из config.ini."""

    def __init__(self, config_path=None):
        # Если путь не передали (например, в тесте), берём config.ini рядом.
        if config_path is None:
            config_path = os.path.join(HERE, "config.ini")

        parser = configparser.ConfigParser()
        parser.read(config_path, encoding="utf-8")

        # Частота выгрузки state.json, секунды.
        self.interval_sec = parser.getint("state", "interval_sec", fallback=5)

        # Куда писать файл. Относительный путь — от папки backend/.
        self.state_path = parser.get("state", "state_path", fallback="../state.json")
        if not os.path.isabs(self.state_path):
            self.state_path = os.path.join(HERE, self.state_path)
        self.state_path = os.path.normpath(self.state_path)

        # Подключение к базе. Пароля нет: учебный стенд на trust (docker-compose.yml).
        self.db_host = parser.get("database", "host", fallback="localhost")
        self.db_port = parser.getint("database", "port", fallback=5432)
        self.db_name = parser.get("database", "dbname", fallback="monitoring")
        self.db_user = parser.get("database", "user", fallback="monitoring")
        self.db_connect_timeout = parser.getint("database", "connect_timeout", fallback=3)

        # Пороги, которые попадают в сам файл состояния (поле thresholds).
        self.thresholds = {
            "dead_hours": parser.getint("thresholds", "dead_hours", fallback=24),
            "cpu_hot": parser.getint("thresholds", "cpu_hot", fallback=70),
            "traffic_warn": parser.getint("thresholds", "traffic_warn", fallback=10000000),
            "traffic_crit": parser.getint("thresholds", "traffic_crit", fallback=50000000),
        }
