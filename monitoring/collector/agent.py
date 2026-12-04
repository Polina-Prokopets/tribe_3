"""agent.py — сборщик v1.

Раз в 5 секунд печатает в консоль:
  - загрузку CPU (%)
  - использование памяти (%, и занято/всего в ГБ)
  - список запущенных Docker-контейнеров (имя + статус)

Запуск: python agent.py
Остановка: Ctrl+C
"""

import subprocess
import time
from datetime import datetime

import psutil

# Интервал опроса в секундах
INTERVAL_SEC = 5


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


def print_snapshot() -> None:
    """Собирает все метрики и печатает их в консоль."""
    now = datetime.now().strftime("%H:%M:%S")
    print(f"\n=== {now} ===")

    cpu = get_cpu_percent()
    mem = get_memory_info()
    print(f"CPU:    {cpu:5.1f} %")
    print(f"Memory: {mem['percent']:5.1f} %  "
          f"({mem['used_gb']} / {mem['total_gb']} GB)")

    containers = get_docker_containers()
    if containers:
        print(f"Docker: {len(containers)} запущено")
        for c in containers:
            print(f"  - {c['name']:<25} {c['status']}")
    else:
        print("Docker: 0 запущенных контейнеров")


def main() -> None:
    """Главный цикл программы."""
    print(f"agent v1 стартовал, интервал {INTERVAL_SEC} сек. Ctrl+C — стоп.")
    # Прогрев psutil: первый вызов cpu_percent всегда возвращает 0.0,
    # поэтому делаем его до начала цикла, чтобы в первом же выводе были реальные цифры.
    psutil.cpu_percent(interval=None)

    try:
        while True:
            print_snapshot()
            time.sleep(INTERVAL_SEC)
    except KeyboardInterrupt:
        print("\nОстановлено пользователем.")


if __name__ == "__main__":
    main()
