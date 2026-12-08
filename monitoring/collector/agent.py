"""agent.py — сборщик v2.

Раз в interval_sec секунд (из config.json):
  - собирает CPU (%), память (%, занято/всего в ГБ) и список docker-контейнеров;
  - отправляет их методом POST на api_url (config.json);
  - печатает, что ушло на сервер и что он ответил.

Сеть или API недоступны — печатаем ошибку и продолжаем цикл, не падаем.

Запуск: python agent.py
Остановка: Ctrl+C
"""

import json
import subprocess
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

import psutil

# config.json лежит рядом с этим файлом — путь не зависит от того, откуда запустили скрипт.
CONFIG_PATH = Path(__file__).parent / "config.json"

# Значения по умолчанию: подстрахуем, если в конфиге нет нужного поля.
DEFAULT_CONFIG = {"interval_sec": 5, "api_url": "http://127.0.0.1:8000/api/metrics"}

# Сколько секунд ждём ответа от API, прежде чем считать попытку неудачной.
REQUEST_TIMEOUT_SEC = 5


def load_config() -> dict:
    """Читает config.json и возвращает interval_sec и api_url.

    Файла нет или в нём ошибка — берём значения по умолчанию,
    чтобы сборщик стартовал, а не падал на старте.
    """
    try:
        with open(CONFIG_PATH, encoding="utf-8") as f:
            raw = json.load(f)
    except FileNotFoundError:
        print(f"[warn] {CONFIG_PATH.name} не найден — беру значения по умолчанию")
        return dict(DEFAULT_CONFIG)
    except json.JSONDecodeError as e:
        print(f"[warn] {CONFIG_PATH.name} битый JSON ({e}) — беру значения по умолчанию")
        return dict(DEFAULT_CONFIG)

    config = dict(DEFAULT_CONFIG)
    config["interval_sec"] = raw.get("interval_sec", DEFAULT_CONFIG["interval_sec"])
    config["api_url"] = raw.get("api_url", DEFAULT_CONFIG["api_url"])

    # interval_sec должен быть положительным числом, иначе цикл прокрутится впустую
    # или time.sleep упадёт с ошибкой.
    if not isinstance(config["interval_sec"], (int, float)) or config["interval_sec"] <= 0:
        print(f"[warn] interval_sec={config['interval_sec']!r} некорректен — беру 5")
        config["interval_sec"] = DEFAULT_CONFIG["interval_sec"]

    return config


def get_cpu_percent() -> float:
    """Возвращает загрузку CPU в процентах."""
    # interval=None означает, что psutil считает разницу с прошлого вызова.
    # Первый вызов вернет 0.0, это нормально.
    return psutil.cpu_percent(interval=None)


def get_memory_info() -> dict:
    """Возвращает процент использования памяти и цифры в ГБ."""
    mem = psutil.virtual_memory()
    gb = 1024 ** 3
    return {
        "percent": mem.percent,
        "used_gb": round(mem.used / gb, 2),
        "total_gb": round(mem.total / gb, 2),
    }


def get_docker_containers() -> list[dict]:
    """Возвращает список запущенных Docker-контейнеров (имя и статус)."""
    try:
        # Запускаем команду docker ps через subprocess.
        # \t (таб) используем как разделитель, чтобы потом легко разбить строку.
        result = subprocess.run(
            ["docker", "ps", "--format", "{{.Names}}\t{{.Status}}"],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except FileNotFoundError:
        print("  [warn] docker не найден в PATH — контейнеры пропущены")
        return []
    except subprocess.TimeoutExpired:
        print("  [warn] docker ps не ответил за 10 сек — пропущено")
        return []

    if result.returncode != 0:
        err = (result.stderr or "").strip()
        print(f"  [warn] docker ps вернул ошибку: {err}")
        return []

    containers = []
    for line in result.stdout.splitlines():
        if not line.strip():
            continue
        # Разделяем строку по табу на имя и статус
        parts = line.split("\t", 1)
        name = parts[0].strip()
        status = parts[1].strip() if len(parts) > 1 else "?"
        containers.append({"name": name, "status": status})
    return containers


def build_metrics() -> dict:
    """Собирает один замер в одно сообщение для POST /api/metrics.

    Бэкенд (monitoring/backend/main.py) пока принимает JSON любой структуры,
    поэтому поля называем по КОНТРАКТу v0.3: cpu/ram в процентах и время
    в ISO-формате без дробной части (правило контракта: YYYY-MM-DDTHH:MM:SS).
    """
    mem = get_memory_info()
    return {
        "source": "real",
        "collected_at": datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),
        "cpu": get_cpu_percent(),
        "ram": mem["percent"],
        "ram_used_gb": mem["used_gb"],
        "ram_total_gb": mem["total_gb"],
        "containers": get_docker_containers(),
    }


def send_metrics(api_url: str, metrics: dict) -> bool:
    """Отправляет метрики POST-ом на api_url. Возвращает True при успехе.

    Любая ошибка печатается и возвращает False: сборщик продолжает работу.
    """
    body = json.dumps(metrics).encode("utf-8")
    request = urllib.request.Request(
        api_url,
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SEC) as response:
            answer = response.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        # Сервер ответил, но со статусом ошибки (404, 500...). Показываем текст ответа.
        detail = e.read().decode("utf-8", errors="replace")[:200]
        print(f"  [error] API ответил {e.code}: {detail}")
        return False
    except urllib.error.URLError as e:
        # Нет связи: бэкенд не запущен, адрес неверный, сеть отвалилась.
        print(f"  [error] API недоступен ({api_url}): {e.reason}")
        return False
    except TimeoutError:
        print(f"  [error] API не ответил за {REQUEST_TIMEOUT_SEC} сек")
        return False

    print(f"  [ok] отправлено, ответ API: {answer}")
    return True


def main() -> None:
    """Главный цикл: собрать замер, отправить, подождать интервал."""
    config = load_config()
    interval = config["interval_sec"]
    api_url = config["api_url"]

    print(f"agent v2 стартовал: interval={interval} сек, api={api_url}. Ctrl+C — стоп.")
    # Прогрев psutil: первый вызов cpu_percent всегда возвращает 0.0,
    # поэтому делаем его до начала цикла, чтобы в первом же замере были реальные цифры.
    psutil.cpu_percent(interval=None)

    try:
        while True:
            now = datetime.now().strftime("%H:%M:%S")
            print(f"\n=== {now} ===")
            metrics = build_metrics()
            print(f"  CPU {metrics['cpu']:.1f} %, RAM {metrics['ram']:.1f} % "
                  f"({metrics['ram_used_gb']} / {metrics['ram_total_gb']} GB), "
                  f"контейнеров: {len(metrics['containers'])}")
            send_metrics(api_url, metrics)
            time.sleep(interval)
    except KeyboardInterrupt:
        print("\nОстановлено пользователем.")


if __name__ == "__main__":
    main()
