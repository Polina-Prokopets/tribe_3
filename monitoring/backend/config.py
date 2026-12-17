"""config.py — читает настройки бэкенда из переменных окружения (и monitoring/.env).

Пороги (dead_hours, cpu_load, traffic_warn, traffic_crit), частота выгрузки файла
состояния, интервал сборщика (INTERVAL_SEC — по нему считается разрыв отрезка высокой
загрузки cpu_load), путь state.json и подключение к базе берутся из единого monitoring/.env —
того же файла, что читает сборщик (monitoring/collector/agent.py). Так пороги и
частоту меняют переменными окружения для деплоя, а не на веб-странице (ответ
ментора на контрольной точке 11.12).

Порядок чтения — как у сборщика: переменные окружения -> monitoring/.env ->
значения по умолчанию. Без .env и без переменных бэкенд стартует на умолчаниях,
а не падает на старте. Имена переменных — из monitoring/.env.example, их же
пробрасывает контейнеру api файл docker-compose.yml.
"""

import os
from pathlib import Path

# Папка этого файла = monitoring/backend/. Относительный путь state_path считается
# от неё, поэтому путь не зависит от того, откуда запущен сервер.
HERE = os.path.dirname(os.path.abspath(__file__))

# Единый файл настроек на весь стенд: monitoring/.env (рядом с docker-compose.yml).
# Сборщик читает тот же файл, поэтому у стенда один источник настроек.
ENV_PATH = Path(__file__).resolve().parent.parent / ".env"

# python-dotenv необязателен: без него бэкенд читает обычные переменные окружения.
# В Docker .env приходит как окружение (compose его подставляет), поэтому dotenv
# нужен только при запуске локально из папки monitoring/.
try:
    from dotenv import load_dotenv
except ImportError:
    load_dotenv = None


def _get_str(name, default):
    """Читает строку из окружения; пустое значение считается «не задано»."""
    raw = os.getenv(name)
    if raw is None:
        return default
    value = raw.strip()
    return value if value else default


def _get_int(name, default):
    """Читает целое из окружения; не число — умолчание с предупреждением."""
    raw = os.getenv(name)
    if raw is None:
        return default
    try:
        return int(raw.strip())
    except ValueError:
        print(f"[warn] {name}={raw!r} не число — беру {default}")
        return default


def _get_positive_number(name, default):
    """Читает положительное число из окружения (секунды выгрузки); иначе умолчание."""
    raw = os.getenv(name)
    if raw is None:
        return default
    try:
        value = float(raw.strip())
    except ValueError:
        value = 0
    if value > 0:
        return value
    print(f"[warn] {name}={raw!r} некорректен — беру {default}")
    return default


def _get_int_in_range(name, default, minimum=None, maximum=None):
    """Читает целое из окружения с проверкой диапазона; вне диапазона — умолчание.

    Пороги попадают в файл состояния, и карта проверяет их по КОНТРАКТ.md
    (contract_check): dead_hours > 0, cpu_load в (0, 100], трафик >= 0. Значение
    вне диапазона молча дало бы файл, который карта отклонит, — лучше откатиться
    на умолчание с предупреждением, чем выпустить заведомо битый state.json.
    """
    value = _get_int(name, default)
    if minimum is not None and value < minimum:
        print(f"[warn] {name}={value} меньше {minimum} — беру {default}")
        return default
    if maximum is not None and value > maximum:
        print(f"[warn] {name}={value} больше {maximum} — беру {default}")
        return default
    return value


def load_config() -> dict:
    """Собирает словарь настроек из переменных окружения и monitoring/.env.

    Чего в окружении нет — то остаётся значением по умолчанию, чтобы бэкенд
    стартовал без .env. Пороги собираются в отдельный словарь thresholds: он
    целиком попадает в файл состояния (поле thresholds по КОНТРАКТ.md).
    """
    if load_dotenv is not None:
        # .env нет — load_dotenv молча ничего не делает, это нормальный режим.
        load_dotenv(ENV_PATH)

    thresholds = {
        "dead_hours": _get_int_in_range("DEAD_HOURS", 24, minimum=1),
        "cpu_load": _get_int_in_range("CPU_LOAD", 90, minimum=1, maximum=100),
        "traffic_warn": _get_int_in_range("TRAFFIC_WARN", 10000000, minimum=0),
        "traffic_crit": _get_int_in_range("TRAFFIC_CRIT", 50000000, minimum=0),
    }

    # Границы покраски связей идут по возрастанию: при warn > crit ступень
    # «средняя нагрузка» недостижима (всё выше warn сразу crit). Перевёрнутый
    # порядок — ошибка настройки, берём умолчания с предупреждением.
    if thresholds["traffic_warn"] > thresholds["traffic_crit"]:
        print(
            f"[warn] TRAFFIC_WARN={thresholds['traffic_warn']} больше "
            f"TRAFFIC_CRIT={thresholds['traffic_crit']} — беру умолчания "
            "10000000 и 50000000"
        )
        thresholds["traffic_warn"] = 10000000
        thresholds["traffic_crit"] = 50000000

    return {
        # Как часто (в секундах) бэкенд пересобирает state.json из базы.
        "interval_sec": _get_positive_number("EXPORT_INTERVAL_SEC", 5),
        # Как часто (в секундах) сборщик шлёт замер (INTERVAL_SEC, тот же .env).
        # Нужна логике тревог: по этому интервалу видно разрыв в замерах cpu_load.
        "collector_interval_sec": _get_positive_number("INTERVAL_SEC", 5),
        # Куда писать файл состояния. Относительный путь считается от backend/.
        "state_path": _get_str("STATE_PATH", "../../web-map/state.json"),
        # Подключение к PostgreSQL. Локально база на localhost, в Docker — сервис db.
        "db_host": _get_str("DB_HOST", "localhost"),
        "db_port": _get_int("DB_PORT", 5432),
        "db_name": _get_str("DB_NAME", "monitoring"),
        "db_user": _get_str("DB_USER", "monitoring"),
        "thresholds": thresholds,
    }


# Сколько секунд ждать ответа базы, прежде чем посчитать её недоступной. Это
# внутренняя механика подключения, а не настройка стенда — в .env не выносим.
DB_CONNECT_TIMEOUT = 3


class Settings:
    """Настройки бэкенда, прочитанные из переменных окружения."""

    def __init__(self):
        config = load_config()

        # Частота выгрузки state.json, секунды.
        self.interval_sec = config["interval_sec"]

        # Интервал опроса сборщика, секунды: нужен правилу разрыва отрезка высокой загрузки.
        self.collector_interval_sec = config["collector_interval_sec"]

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
        self.db_connect_timeout = DB_CONNECT_TIMEOUT

        # Пороги, которые попадают в сам файл состояния (поле thresholds).
        self.thresholds = config["thresholds"]
