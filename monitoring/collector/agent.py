"""agent.py — сборщик v3.

Раз в interval_sec секунд (из config.json):
  - собирает CPU (%), память (%, занято/всего в ГБ) и список docker-контейнеров;
  - считает, когда каждый контейнер последний раз реально работал (last_active_at);
  - отправляет замер методом POST на api_url (config.json) с полем host_id.

Формат замера — раздел «Вход: POST /api/metrics» КОНТРАКТ.md v0.4.
Время в замере — UTC, без смещения в строке.

Время последней активности агент помнит сам, в файле last_seen.json рядом с собой:
живой контейнер обновляет время на каждом цикле, остановленный — замирает
на последнем успешном замере. Память переживает перезапуск агента.
Контейнер, удалённый из Docker (docker rm), из памяти вычищается. Но только
по успешному ответу docker: если docker недоступен, память не трогаем —
иначе одна выключенная Docker стёрла бы всю историю времени молчания.

Сеть или API недоступны — печатаем ошибку и продолжаем цикл, не падаем.

Запуск: python agent.py
Остановка: Ctrl+C
"""

import json
import subprocess
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import psutil

# config.json лежит рядом с этим файлом — путь не зависит от того, откуда запустили скрипт.
CONFIG_PATH = Path(__file__).parent / "config.json"

# Файл-память: имя контейнера -> время последнего успешного замера (ISO).
# Лежит в репозитории, но в .gitignore: это данные конкретного ноута, а не код.
LAST_SEEN_PATH = Path(__file__).parent / "last_seen.json"

# Время в формате контракта: без дробной части, как требует КОНТРАКТ.md.
TIME_FORMAT = "%Y-%m-%dT%H:%M:%S"

# Значения по умолчанию: подстрахуем, если в конфиге нет нужного поля.
DEFAULT_CONFIG = {
    "interval_sec": 5,
    "api_url": "http://127.0.0.1:8000/api/metrics",
    # Имя сервера для бэкенда (КОНТРАКТ.md, раздел «Вход: POST /api/metrics»):
    # на демо — real-1, real-2, чтобы живые машины было видно среди моков.
    "host_id": "real-1",
}

# Сколько секунд ждём ответа от API, прежде чем считать попытку неудачной.
REQUEST_TIMEOUT_SEC = 5


def load_config() -> dict:
    """Читает config.json и возвращает interval_sec, api_url и host_id.

    Файла нет, он пустой, битый или в нём не объект — берём значения по умолчанию,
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
    except OSError as e:
        # Файл есть, но прочитать его нельзя (нет прав, файл занят другой программой).
        print(f"[warn] {CONFIG_PATH.name} не читается ({e}) — беру значения по умолчанию")
        return dict(DEFAULT_CONFIG)

    # Пустой файл парсится как null, а в JSON может оказаться и список, и число.
    # .get() на таких данных упадёт, поэтому сначала проверяем, что это объект.
    if not isinstance(raw, dict):
        print(f"[warn] {CONFIG_PATH.name} — не объект {{...}} — беру значения по умолчанию")
        return dict(DEFAULT_CONFIG)

    config = dict(DEFAULT_CONFIG)
    config["interval_sec"] = raw.get("interval_sec", DEFAULT_CONFIG["interval_sec"])
    config["api_url"] = raw.get("api_url", DEFAULT_CONFIG["api_url"])
    config["host_id"] = raw.get("host_id", DEFAULT_CONFIG["host_id"])

    # interval_sec должен быть положительным числом, иначе цикл прокрутится впустую
    # или time.sleep упадёт с ошибкой.
    if not isinstance(config["interval_sec"], (int, float)) or config["interval_sec"] <= 0:
        print(f"[warn] interval_sec={config['interval_sec']!r} некорректен — беру 5")
        config["interval_sec"] = DEFAULT_CONFIG["interval_sec"]

    # host_id — обязательное поле замера: без неё бэкенд ответит 400.
    # Пустая строка или не строка — подставляем имя по умолчанию.
    if not isinstance(config["host_id"], str) or not config["host_id"].strip():
        print(f"[warn] host_id={config['host_id']!r} некорректен — беру {DEFAULT_CONFIG['host_id']}")
        config["host_id"] = DEFAULT_CONFIG["host_id"]
    config["host_id"] = config["host_id"].strip()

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


def get_docker_containers() -> list[dict] | None:
    """Возвращает список Docker-контейнеров с именем, статусом и признаком «работает ли».

    Берём ВСЕ контейнеры (docker ps -a), а не только запущенные: только так
    видно остановленный контейнер (Exited) и можно заметить, что он замолчал.
    running=True — контейнер жив прямо сейчас, running=False — остановлен.

    Возвращает None, если docker не удалось опросить (не установлен, выключен,
    ответил ошибкой). Пустой список — это честный ответ «контейнеров нет»,
    и путать его с «не смогли узнать» нельзя: по этой разнице решается,
    можно ли чистить память last_seen.json.
    """
    try:
        # .State даёт машинное значение (running/exited/created), .Status — текст для человека.
        # \t (таб) используем как разделитель, чтобы потом легко разбить строку.
        result = subprocess.run(
            ["docker", "ps", "-a", "--format", "{{.Names}}\t{{.Status}}\t{{.State}}"],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except FileNotFoundError:
        print("  [warn] docker не найден в PATH — контейнеры пропущены")
        return None
    except subprocess.TimeoutExpired:
        print("  [warn] docker ps не ответил за 10 сек — пропущено")
        return None
    except OSError as e:
        # docker есть, но запустить его не удалось (нет прав, сломан путь) —
        # тот же случай «не смогли узнать», а не «контейнеров нет».
        print(f"  [warn] docker ps не запустился ({e}) — пропущено")
        return None

    if result.returncode != 0:
        err = (result.stderr or "").strip()
        print(f"  [warn] docker ps вернул ошибку: {err}")
        return None

    containers = []
    for line in result.stdout.splitlines():
        if not line.strip():
            continue
        # Разделяем строку по табу: имя, статус текстом, состояние машинное
        parts = line.split("\t")
        name = parts[0].strip()
        state = parts[2].strip() if len(parts) > 2 else ""
        running = state == "running"
        # В замер идёт машинное состояние («running»/«exited»), а не текст вида
        # «Up 2 minutes»: по КОНТРАКТ.md статус в примере — именно state.
        containers.append({"name": name, "status": state or "unknown", "running": running})
    return containers


def load_last_seen() -> dict:
    """Читает last_seen.json: имя контейнера -> время последнего успешного замера.

    Файла нет (первый запуск) или он битый — возвращаем пустой словарь.
    Так агент стартует, а не падает: просто время начнёт копиться с этого цикла.
    """
    try:
        with open(LAST_SEEN_PATH, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    except json.JSONDecodeError as e:
        print(f"  [warn] {LAST_SEEN_PATH.name} битый JSON ({e}) — начинаю память с нуля")
        return {}

    # В json может оказаться что угодно (например, список) — работаем только со словарём.
    if not isinstance(data, dict):
        print(f"  [warn] {LAST_SEEN_PATH.name} не словарь — начинаю память с нуля")
        return {}
    return data


def save_last_seen(last_seen: dict) -> None:
    """Сохраняет память в last_seen.json.

    Пишем во временный файл и переименовываем — правило контракта об атомарной записи:
    при сбое посреди записи старый файл останется целым.
    """
    tmp_path = LAST_SEEN_PATH.with_suffix(".json.tmp")
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(last_seen, f, ensure_ascii=False, indent=2, sort_keys=True)
    tmp_path.replace(LAST_SEEN_PATH)


def update_last_seen(containers: list[dict] | None, last_seen: dict, now_iso: str) -> dict:
    """Обновляет память по результату docker ps -a и возвращает новую версию.

    Работающий контейнер получает текущее время. Остановленный сохраняет старое
    время — оно и значит «молчит с такой-то минуты»; нет записи — None (нет данных).

    containers=None значит «docker не ответил»: в этом случае память возвращается
    без изменений. Стирать её нельзя — мы не знаем, правда ли контейнеров нет,
    и вся история времени молчания пропала бы от одной выключенной Docker.
    """
    if containers is None:
        return dict(last_seen)

    # Удалённый контейнер (docker rm) не попадает ни в docker ps -a, ни в новый список.
    # Если его запись оставить, после сброса базы он всплывёт dead-призраком с прошлым
    # временем молчания. Поэтому память собираем заново — только по тому, что docker вернул:
    # живым — текущее время, остановленным — прежнее (или None, если истории не было).
    updated = {}
    for container in containers:
        name = container["name"]
        if container["running"]:
            updated[name] = now_iso
        else:
            # Контейнер остановлен, а мы его раньше не видели — точного времени последнего
            # ответа у нас нет. None честнее выдуманной цифры (правило: «нет данных» = null).
            updated[name] = last_seen.get(name)
    return updated


def build_metrics(last_seen: dict, now: datetime, host_id: str) -> tuple[dict, dict]:
    """Собирает один замер в одно сообщение для POST /api/metrics.

    Формат — строго по разделу «Вход: POST /api/metrics» КОНТРАКТ.md v0.4:
    host_id из config.json, время в ISO-формате без дробной части и в UTC,
    у контейнеров — name / status (docker state) / last_active_at.
    ram_used_gb и ram_total_gb — информационные поля, контракт их разрешает.
    """
    # Время пишем в UTC: правило контракта для всех меток (collected_at, last_active_at).
    # Локальное время ноутбука в файле недопустимо — бэкенд сравнивает с now() базы.
    # Время без зоны (без tzinfo) считаем местным на ноуте: так вызывающий код
    # не обязан знать про часовые пояса — просто передаёт datetime.now().
    if now.tzinfo is None:
        now = now.astimezone()
    now_iso = now.astimezone(timezone.utc).strftime(TIME_FORMAT)
    containers = get_docker_containers()
    last_seen = update_last_seen(containers, last_seen, now_iso)

    # В каждом контейнере отдаём только то, что нужно бэкенду:
    # running — служебный признак, он не про КОНТРАКТ, поэтому наружу не идёт.
    # containers=None (docker недоступен) — отправляем пустой список: о контейнерах
    # в этом замере мы не знаем ничего, а память при этом цела.
    public_containers = [
        {
            "name": c["name"],
            "status": c["status"],
            "last_active_at": last_seen.get(c["name"]),
        }
        for c in (containers or [])
    ]

    mem = get_memory_info()
    return {
        "source": "real",
        "host_id": host_id,
        "collected_at": now_iso,
        "cpu": get_cpu_percent(),
        "ram": mem["percent"],
        "ram_used_gb": mem["used_gb"],
        "ram_total_gb": mem["total_gb"],
        "containers": public_containers,
    }, last_seen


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
    """Главный цикл: собрать замер, сохранить память, отправить, подождать интервал."""
    config = load_config()
    interval = config["interval_sec"]
    api_url = config["api_url"]
    host_id = config["host_id"]

    print(f"agent v3 стартовал: host_id={host_id}, interval={interval} сек, api={api_url}. Ctrl+C — стоп.")
    # Память читаем один раз на старте: дальше держим её в цикле и сохраняем на диск после каждого замера.
    last_seen = load_last_seen()
    # Прогрев psutil: первый вызов cpu_percent всегда возвращает 0.0,
    # поэтому делаем его до начала цикла, чтобы в первом же замере были реальные цифры.
    psutil.cpu_percent(interval=None)

    try:
        while True:
            now = datetime.now()
            print(f"\n=== {now.strftime('%H:%M:%S')} ===")
            metrics, last_seen = build_metrics(last_seen, now, host_id)
            save_last_seen(last_seen)

            print(f"  CPU {metrics['cpu']:.1f} %, RAM {metrics['ram']:.1f} % "
                  f"({metrics['ram_used_gb']} / {metrics['ram_total_gb']} GB), "
                  f"контейнеров: {len(metrics['containers'])}")
            for c in metrics["containers"]:
                # Видно, у кого время обновилось, а у кого замерло после остановки.
                print(f"    {c['name']}: {c['status']} | last_active_at={c['last_active_at']}")

            send_metrics(api_url, metrics)
            time.sleep(interval)
    except KeyboardInterrupt:
        print("\nОстановлено пользователем.")


if __name__ == "__main__":
    main()
