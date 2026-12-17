"""agent.py — сборщик v4.

Раз в interval_sec секунд (переменная INTERVAL_SEC или monitoring/.env):
  - собирает CPU (%), память (%, занято/всего в ГБ) и список docker-контейнеров;
  - одним вызовом `docker stats --no-stream` берёт CPU/RAM каждого контейнера
    (CPU переводится в долю всего сервера: CPUPerc делится на число ядер);
  - считает, когда каждый контейнер последний раз реально работал (last_active_at);
  - отправляет замер методом POST на api_url (переменная API_URL: окружение или
    monitoring/.env) с полем host_id (переменная HOST_ID).

Формат замера — раздел «Вход: POST /api/metrics» КОНТРАКТ.md v0.5.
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

import os
import socket

import psutil

# Единый файл настроек на весь стенд: monitoring/.env (рядом с docker-compose.yml).
# Так сборщик и бэкенд читают один и тот же файл, а в Docker он приходит из окружения.
ENV_PATH = Path(__file__).resolve().parent.parent / ".env"

# python-dotenv необязателен: без него сборщик читает обычные переменные окружения.
try:
    from dotenv import load_dotenv
except ImportError:  # библиотека не установлена — работаем без .env
    load_dotenv = None

# Файл-память: имя контейнера -> время последнего успешного замера (ISO).
# Лежит в репозитории, но в .gitignore: это данные конкретного ноута, а не код.
LAST_SEEN_PATH = Path(__file__).parent / "last_seen.json"

# Время в формате контракта: без дробной части, как требует КОНТРАКТ.md.
TIME_FORMAT = "%Y-%m-%dT%H:%M:%S"

# Значения по умолчанию: без .env и без переменных окружения всё работает.
# host_id по умолчанию — имя машины: два агента на разных ноутбуках не перепутаются.
DEFAULT_CONFIG = {
    "interval_sec": 5,
    "api_url": "http://127.0.0.1:8000/api/metrics",
    "host_id": socket.gethostname(),
}

# Сколько секунд ждём ответа от API, прежде чем считать попытку неудачной.
REQUEST_TIMEOUT_SEC = 5


def load_config() -> dict:
    """Читает настройки из переменных окружения (и из monitoring/.env, если он есть).

    Порядок: переменные окружения -> .env -> значения по умолчанию. Файла нет,
    значение пустое или некорректное — берём умолчание, чтобы сборщик не падал.
    """
    if load_dotenv is not None:
        # .env нет — load_dotenv молча ничего не делает, это нормальный режим.
        load_dotenv(ENV_PATH)

    config = {
        "api_url": os.getenv("API_URL", DEFAULT_CONFIG["api_url"]).strip() or DEFAULT_CONFIG["api_url"],
        "host_id": (os.getenv("HOST_ID") or "").strip() or DEFAULT_CONFIG["host_id"],
        "interval_sec": DEFAULT_CONFIG["interval_sec"],
    }

    # interval_sec должен быть положительным числом, иначе time.sleep упадёт.
    raw_interval = os.getenv("INTERVAL_SEC")
    if raw_interval is not None:
        try:
            interval = float(raw_interval)
        except ValueError:
            interval = 0
        if interval > 0:
            config["interval_sec"] = interval
        else:
            print(f"[warn] INTERVAL_SEC={raw_interval!r} некорректен — беру {DEFAULT_CONFIG['interval_sec']}")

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


def parse_percent(raw: str) -> float | None:
    """Строка docker stats вида «12.34%» -> число процентов или None для мусора.

    Знак «%» убираем. Не число (прочерк, текст) или отрицательное значение —
    None: «нет данных» по КОНТРАКТ.md — это null, а не 0.
    Верхний предел здесь не проверяем: у CPUPerc он бывает больше 100, потому
    что docker считает процент от одного ядра, а не от всего сервера;
    в долю сервера его переводит container_cpu_share.
    """
    try:
        value = float(str(raw).strip().rstrip("%"))
    except ValueError:
        return None
    if value < 0:
        return None
    return value


def percent_to_int(value: float | None) -> int | None:
    """Дробный процент -> целое 0-100 без потери факта активности.

    Контракт (КОНТРАКТ.md, раздел «Формат замера») требует у контейнеров
    целое `cpu`/`ram` 0-100. Но `docker stats` отдаёт доли процента: память
    контейнера 0.61% от 16 ГБ и загрузка 0.15% одного ядра — норма, а не
    простой. Простое int() обрезало такие значения в 0, и на экране все
    контейнеры выглядели «нулевыми»: RAM почти всегда 0, CPU — при любой
    нагрузке меньше одного ядра из всех.

    Поэтому: округляем до ближайшего целого, а если значение больше нуля,
    но меньше половины процента — отдаём 1. Минимальная единица 1% — это
    «живой, но почти не грузит», ноль остаётся только у настоящего нуля
    (или у null, когда данных нет). Ошибка вверх здесь дешевле, чем ложное
    «контейнер ничего не делает»: иначе `cpu_load` по узлу не сработает
    никогда, а на карте и в дашборде все узлы выглядят мёртвыми.

    None остаётся None — «нет данных» не превращается в 0.
    """
    if value is None:
        return None
    clamped = max(0.0, min(100.0, value))
    rounded = int(clamped + 0.5)  # округление половины вверх, без банковского round()
    if rounded == 0 and clamped > 0:
        rounded = 1
    return rounded


def container_cpu_share(cpu_percent: float | None, cores: int | None) -> int | None:
    """CPUPerc из docker stats (процент от ОДНОГО ядра) -> доля CPU сервера.

    Docker считает 100% = одно ядро, поэтому контейнер на двух ядрах показывает
    ~200%. Делим на число ядер сервера и ограничиваем 0-100: тогда «cpu: 12» у
    контейнера и у сервера (psutil.cpu_percent) значат одно и то же — 12% от
    всего CPU сервера, и cpu_load сравнивает их на одной шкале.
    Нет числа или неизвестно число ядер — None («нет данных»).
    """
    if cpu_percent is None or not cores or cores <= 0:
        return None
    # Дробную долю не отбрасываем: 0.15% одного ядра на 12 ядрах — это живой
    # контейнер, а не ноль. Округление и минимум 1% — в percent_to_int.
    return percent_to_int(cpu_percent / cores)


def get_docker_stats() -> dict[str, dict] | None:
    """Один вызов `docker stats --no-stream` на весь цикл: имя -> {cpu, ram}.

    Даёт живые проценты CPU и памяти каждого работающего контейнера. Вызывается
    РАЗ за замер, а не по контейнеру: docker stats --no-stream ждёт около секунды,
    и вызов на каждый контейнер растянул бы цикл на минуты.
    CPU в результате — уже доля всего CPU сервера (0-100), а не CPUPerc docker:
    CPUPerc делится на число ядер, см. container_cpu_share.

    Значения cpu и ram отдаются целыми 0-100 по контракту: дробный процент
    округляется до ближайшего, а положительное значение меньше 1% — до 1
    (см. percent_to_int), чтобы живой контейнер не выглядел нулевым.

    Возвращает None, если docker не ответил (не установлен, ошибка, таймаут):
    тогда всем контейнерам цикла ставим cpu/ram = null, агент продолжает работу.
    """
    try:
        # .CPUPerc и .MemPerc docker печатает с процентом: «12.34%», «0.00%».
        result = subprocess.run(
            ["docker", "stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemPerc}}"],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except FileNotFoundError:
        print("  [warn] docker не найден в PATH — docker stats пропущен, cpu/ram будут null")
        return None
    except subprocess.TimeoutExpired:
        print("  [warn] docker stats не ответил за 10 сек — cpu/ram контейнеров будут null")
        return None
    except OSError as e:
        print(f"  [warn] docker stats не запустился ({e}) — cpu/ram контейнеров будут null")
        return None

    if result.returncode != 0:
        err = (result.stderr or "").strip()
        print(f"  [warn] docker stats вернул ошибку: {err}")
        return None

    stats = {}
    # Число ядер нужно, чтобы перевести CPUPerc (процент одного ядра) в долю
    # всего CPU сервера. Если psutil не смог его узнать — пробуем os.cpu_count().
    cores = psutil.cpu_count(logical=True) or os.cpu_count()
    for line in result.stdout.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        if len(parts) < 3:
            # Строка не в формате «имя\tcpu\tram» — пропускаем, не падаем.
            continue
        name = parts[0].strip()
        cpu = container_cpu_share(parse_percent(parts[1]), cores)
        ram = parse_percent(parts[2])
        # MemPerc docker уже даёт в процентах от всей памяти сервера — делить не надо.
        stats[name] = {"cpu": cpu, "ram": percent_to_int(ram)}
    return stats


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


def build_metrics(last_seen: dict, now: datetime, host_id: str | None = None) -> tuple[dict, dict]:
    """Собирает один замер в одно сообщение для POST /api/metrics.

    Формат — строго по разделу «Вход: POST /api/metrics» КОНТРАКТ.md v0.5:
    host_id из переменной HOST_ID (по умолчанию — имя машины), время в ISO-формате
    без дробной части и в UTC,
    у контейнеров — name / status (docker state) / cpu / ram / last_active_at.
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

    # CPU/RAM контейнеров — ОДИН вызов docker stats на весь цикл, не по контейнеру.
    # None значит, что docker stats не ответил: тогда у всех контейнеров цикла null
    # (правило КОНТРАКТ.md: «нет данных» — это null, а не 0). Живым это не мешает:
    # остальные поля замера и last_active_at считаются как обычно.
    # Docker уже не ответил на docker ps (containers is None) — второй раз ждать
    # таймаут stats незачем: контейнеров в замере нет, cpu/ram неоткуда взять.
    stats = (get_docker_stats() or {}) if containers is not None else {}

    # В каждом контейнере отдаём только то, что нужно бэкенду:
    # running — служебный признак, он не про КОНТРАКТ, поэтому наружу не идёт.
    # containers=None (docker недоступен) — отправляем пустой список: о контейнерах
    # в этом замере мы не знаем ничего, а память при этом цела.
    public_containers = []
    for c in (containers or []):
        # Остановленного контейнера нет в выводе docker stats — .get вернёт {},
        # и cpu/ram уйдут как None (null в JSON), как требует контракт.
        s = stats.get(c["name"], {})
        public_containers.append({
            "name": c["name"],
            "status": c["status"],
            "cpu": s.get("cpu"),
            "ram": s.get("ram"),
            "last_active_at": last_seen.get(c["name"]),
        })

    mem = get_memory_info()
    return {
        "source": "real",
        # host_id говорит бэкенду, с какого сервера замер: без него он отвечает 400.
        "host_id": host_id if host_id is not None else DEFAULT_CONFIG["host_id"],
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
    except Exception as e:
        # Страховка на всё неожиданное (обрыв соединения ровно в момент POST,
        # сброс сокета и т.п.): агент не должен падать из-за одной неудачной отправки.
        # Печатаем [error] и идём дальше — следующий цикл попробует снова.
        print(f"  [error] не удалось отправить замер: {type(e).__name__}: {e}")
        return False

    print(f"  [ok] отправлено, ответ API: {answer}")
    return True


def main() -> None:
    """Главный цикл: собрать замер, сохранить память, отправить, подождать интервал."""
    config = load_config()
    interval = config["interval_sec"]
    api_url = config["api_url"]
    host_id = config["host_id"]
    print(f"agent v4 стартовал: host_id={host_id}, interval={interval} сек, api={api_url}. Ctrl+C — стоп.")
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
                # Видно, у кого время обновилось, а у кого замерло после остановки,
                # и сколько CPU/RAM занимает контейнер (null — данных нет).
                print(f"    {c['name']}: {c['status']} | cpu={c['cpu']} ram={c['ram']} "
                      f"| last_active_at={c['last_active_at']}")

            send_metrics(api_url, metrics)
            time.sleep(interval)
    except KeyboardInterrupt:
        print("\nОстановлено пользователем.")


if __name__ == "__main__":
    main()
