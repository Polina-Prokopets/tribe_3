"""Сквозная проверка пути данных одной командой - по шагам, а не «упало».

Цепочка: агент -> база -> web-map/state.json -> API. Скрипт проверяет её по шагам
и печатает, какое звено порвано, а не общее «ошибка». На демо это ответ на вопрос
«что именно сломалось».

Запуск: python3 pipeline_check.py
        python3 pipeline_check.py --api http://127.0.0.1:8000 --skip-send
Зависимости: только стандартная библиотека (urllib, socket, json).
"""

import argparse
import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

# Папка этого файла (monitoring/mocks) и корень репозитория - чтобы пути не зависели от cwd.
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))

# Чужие модули из этой же папки: своя же проверка смысла файла состояния.
sys.path.insert(0, HERE)
import check_state  # noqa: E402  (импорт после правки sys.path - так надо)

# Настройки стенда: тот же monitoring/.env (и те же переменные окружения), что у бэкенда,
# чтобы проверять реальную цепочку, а не выдуманные адреса.
ENV_FILE = os.path.join(REPO, "monitoring", ".env")
BACKEND_DIR = os.path.join(REPO, "monitoring", "backend")

# Имя тестового хоста: по нему видно, что замер реально дошёл до файла.
TEST_HOST = "smoke-check"

ISO = "%Y-%m-%dT%H:%M:%S"


def read_env_file(path):
    """Читает KEY=VALUE из monitoring/.env. Файла нет - пустой словарь, не ошибка."""
    values = {}
    try:
        with open(path, encoding="utf-8") as file:
            for line in file:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                values[key.strip()] = value.strip()
    except OSError:
        pass
    return values


def read_settings():
    """Настройки стенда как у бэкенда: переменная окружения -> monitoring/.env -> умолчание."""
    env = read_env_file(ENV_FILE)

    def setting(name, default):
        """Одно значение: сначала окружение, потом .env, потом умолчание (как у бэкенда)."""
        value = os.environ.get(name) or env.get(name)
        return value.strip() if isinstance(value, str) and value.strip() else default

    try:
        port = int(setting("DB_PORT", "5432"))
        interval = float(setting("EXPORT_INTERVAL_SEC", "5"))
    except ValueError:
        port, interval = 5432, 5.0

    # Путь к файлу состояния бэкенд считает от своей папки, а не от cwd - повторяем это.
    state_path = setting("STATE_PATH", "../../web-map/state.json")
    if not os.path.isabs(state_path):
        state_path = os.path.join(BACKEND_DIR, state_path)
    return {
        "db_host": setting("DB_HOST", "localhost"),
        "db_port": port,
        "interval_sec": interval,
        "state_path": os.path.normpath(state_path),
    }


def tcp_alive(host, port, timeout=3):
    """Отвечает ли порт. (False, причина) - когда не отвечает, без падения скрипта."""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True, None
    except OSError as error:
        return False, str(error)


def http_json(url, payload=None, timeout=10):
    """Запрос к API. Возвращает (код, данные, ошибка): код 0 - сеть не ответила."""
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, json.loads(response.read().decode("utf-8")), None
    except urllib.error.HTTPError as error:
        # Сервер ответил, но кодом ошибки: тело часто объясняет причину (503 и т.п.).
        try:
            body = json.loads(error.read().decode("utf-8"))
        except (ValueError, OSError):
            body = None
        return error.code, body, f"HTTP {error.code}"
    except (urllib.error.URLError, OSError, ValueError) as error:
        return 0, None, str(error)


def read_state_file(path):
    """Читает файл состояния. Нет файла или битый JSON - (None, причина), без падения."""
    try:
        with open(path, encoding="utf-8") as file:
            return json.load(file), None
    except FileNotFoundError:
        return None, f"файла нет: {path}"
    except (OSError, json.JSONDecodeError) as error:
        return None, str(error)


def make_measurement(now):
    """Тестовый замер по разделу «Вход: POST /api/metrics» КОНТРАКТ.md."""
    return {
        "source": "real",
        "host_id": TEST_HOST,
        "collected_at": now.strftime(ISO),
        "cpu": 38.2,
        "ram": 55.1,
        "ram_used_gb": 4.2,
        "ram_total_gb": 16.0,
        "containers": [
            # Живой контейнер: время свежее -> бэкенд выведет статус active.
            {"name": "smoke-active", "status": "running", "last_active_at": now.strftime(ISO)},
            # Без замера: null -> статус unknown, тревоги быть не должно.
            {"name": "smoke-unknown", "status": "running", "last_active_at": None},
        ],
    }


def wait_for_fresh_state(path, old_generated_at, timeout, expect_host=True):
    """Ждёт, пока экспортёр обновит файл и в нём появится тестовый хост.

    Экспортёр пишет раз в interval_sec, поэтому ждём с запасом, но не бесконечно.
    """
    deadline = time.time() + timeout
    last_problem = "файл не обновился"
    while time.time() < deadline:
        state, error = read_state_file(path)
        if error:
            last_problem = error
        elif state is not None and state.get("generated_at") != old_generated_at:
            hosts = [host.get("id") for host in state.get("hosts") or []]
            # Тестовый хост ищем только если замер отправляли: иначе файл просто должен обновляться.
            if not expect_host or TEST_HOST in hosts:
                return state, None
            last_problem = f"файл обновился, но хоста {TEST_HOST} в нём нет"
        else:
            last_problem = f"generated_at всё ещё {old_generated_at}"
        time.sleep(1)
    return None, last_problem


def report(number, name, ok, detail):
    """Одна строка отчёта: шаг, что проверяли и результат человеческими словами."""
    mark = "ок" if ok is True else ("не проверено" if ok is None else "порвано")
    print(f"{number}. {name}: {mark} — {detail}")
    return ok is not False


def main():
    """Пять шагов цепочки, по строке на шаг, в конце - итог и код возврата."""
    parser = argparse.ArgumentParser(description="Сквозная проверка пути данных мониторинга")
    parser.add_argument("--api", default="http://127.0.0.1:8000", help="адрес бэкенда")
    parser.add_argument("--skip-send", action="store_true", help="не отправлять тестовый замер")
    parser.add_argument("--timeout", type=float, default=None,
                        help="сколько ждать обновления state.json, по умолчанию 3 интервала + 5 с")
    args = parser.parse_args()

    config = read_settings()
    wait_timeout = args.timeout or config["interval_sec"] * 3 + 5
    state_path = config["state_path"]

    print(f"файл состояния: {state_path}")
    print(f"бэкенд: {args.api}, база: {config['db_host']}:{config['db_port']}")
    print("-" * 60)

    # Шаг 1: база отвечает. Без неё замер не запишется, дальше проверять нечего.
    db_ok, db_error = tcp_alive(config["db_host"], config["db_port"])
    alive = report(1, f"база {config['db_host']}:{config['db_port']}", db_ok,
                   "порт отвечает" if db_ok else f"нет соединения ({db_error})")
    if not db_ok:
        for number, name in ((2, "замер POST /api/metrics"), (3, "web-map/state.json"),
                             (4, "файл по контракту и логике"), (5, "GET /api/state")):
            report(number, name, None, "нужна база: без неё замер не запишется и файл не обновится")
        print("-" * 60)
        print("итог: путь данных порван на шаге 1 (база). "
              "Запустите стенд: cd monitoring && docker compose up -d")
        return 1

    # Шаг 2: замер дошёл и записался. 200 значит, что бэкенд записал его в базу.
    now = datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0)
    old_state, _ = read_state_file(state_path)
    old_generated_at = (old_state or {}).get("generated_at")
    step2_reason = "замер не записался"
    if args.skip_send:
        report(2, "замер POST /api/metrics", None, "пропущен: --skip-send")
        alive = True
    else:
        code, body, error = http_json(f"{args.api}/api/metrics", make_measurement(now))
        if code == 200:
            report(2, "замер POST /api/metrics", True, "записан в базу")
        else:
            # Разные поломки — разные слова: сеть, база, формат замера.
            if code == 0:
                step2_reason = f"бэкенд не отвечает на {args.api} ({error})"
            elif code == 503:
                step2_reason = "бэкенд жив, но база не приняла запись (503)"
            elif code == 400:
                step2_reason = f"бэкенд отверг замер как битый (400): {body or error}"
            else:
                step2_reason = str(error)
            report(2, "замер POST /api/metrics", False, step2_reason)
            alive = False

    if not alive:
        for number, name in ((3, "web-map/state.json"), (4, "файл по контракту и логике"),
                             (5, "GET /api/state")):
            report(number, name, None, "замер не записан: без него файл не обновится")
        print("-" * 60)
        print(f"итог: путь данных порван на шаге 2 — {step2_reason}")
        return 1

    # Шаг 3: файл на диске обновился и в нём есть тестовый хост.
    fresh_state, problem = wait_for_fresh_state(
        state_path, old_generated_at, wait_timeout, expect_host=not args.skip_send)
    if fresh_state is None:
        detail = problem
    elif args.skip_send:
        detail = "обновлён экспортёром (замер не отправляли)"
    else:
        detail = f"обновлён, хост {TEST_HOST} в файле"
    report(3, "web-map/state.json", fresh_state is not None, detail)
    if fresh_state is None:
        for number, name in ((4, "файл по контракту и логике"), (5, "GET /api/state")):
            report(number, name, None, "файл не обновился: проверять нечего")
        print("-" * 60)
        print("итог: путь данных порван на шаге 3 (экспортёр не пишет файл)")
        return 1

    # Шаг 4: файл валиден по контракту и логичен - той же проверкой, что у моков.
    problems = check_state.check_state(fresh_state)
    if problems:
        report(4, "файл по контракту и логике", False,
               f"нарушений {len(problems)}: " + "; ".join(problems[:3]))
    else:
        report(4, "файл по контракту и логике", True, "нарушений нет")

    # Шаг 5: API отвечает живым состоянием, а не пустым файлом.
    code, api_state, error = http_json(f"{args.api}/api/state")
    if code == 200 and isinstance(api_state, dict):
        hosts = api_state.get("hosts") or []
        nodes = api_state.get("nodes") or []
        detail = f"schema_version {api_state.get('schema_version')}, серверов {len(hosts)}, узлов {len(nodes)}"
        # Ответ должен быть по контракту; тестовый хост ищем только если замер отправляли.
        looks_like_state = api_state.get("schema_version") == 1 and isinstance(hosts, list)
        if args.skip_send:
            step5_ok = report(5, "GET /api/state", looks_like_state, detail + " (замер не отправляли)")
        else:
            has_test_host = any(host.get("id") == TEST_HOST for host in hosts)
            if not has_test_host:
                detail += f"; тестового хоста {TEST_HOST} в ответе нет (API отдаёт пустой файл?)"
            step5_ok = report(5, "GET /api/state", looks_like_state and has_test_host, detail)
    else:
        step5_ok = report(5, "GET /api/state", False, f"{error}")

    # Итог и код возврата считаем по шагам 4 и 5 вместе: иначе при 503 от API
    # строка шага 5 говорила «порвано», а скрипт отвечал «жив» и кодом 0.
    print("-" * 60)
    if problems:
        print("итог: файл состояния не прошёл проверки")
    elif not step5_ok:
        print("итог: путь данных порван на шаге 5 (API не отдаёт свежее состояние)")
    else:
        print("итог: путь данных жив")
    return 0 if not problems and step5_ok else 1


if __name__ == "__main__":
    sys.exit(main())
