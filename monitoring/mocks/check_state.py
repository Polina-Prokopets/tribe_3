"""Проверка моков на логику, а не только на формат.

Формат и ссылки проверяет monitoring/tests/contract_check.py - он ловит битые поля.
Здесь проверяется смысл данных: соответствует ли статус времени молчания,
созданы ли тревоги после порога, совпадает ли число в тексте тревоги (node_dead и cpu_load)
с thresholds.
Запуск: python3 check_state.py [файл]   (по умолчанию mock_state.json)
Печатает "ок" или список нарушений с id узлов; при нарушениях код возврата 1.
"""

import json
import re
import sys
from datetime import datetime

# Единственный формат времени, который принимает контракт.
ISO = "%Y-%m-%dT%H:%M:%S"

# По умолчанию проверяем маленький мок, который лежит рядом со скриптом.
DEFAULT_FILE = "mock_state.json"


def read_state(path):
    """Читает файл состояния. Битый или отсутствующий файл - сообщение, а не падение."""
    try:
        with open(path, encoding="utf-8") as file:
            return json.load(file), None
    except FileNotFoundError:
        return None, f"файл не найден: {path}"
    except UnicodeDecodeError:
        return None, f"файл не в UTF-8: {path}"
    except OSError as error:
        # Вместо файла передали папку, нет прав, битый путь - говорим словами, а не трейсбеком.
        return None, f"не читается: {path} ({error})"
    except json.JSONDecodeError as error:
        return None, f"битый JSON: {error.msg} (строка {error.lineno})"


def is_number(value):
    """Число, но не true/false: пороги по контракту - именно числа."""
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def parse_time(value):
    """Время из файла в datetime. Не читается - None, дальше проверка сама скажет об этом."""
    if not isinstance(value, str):
        return None
    try:
        return datetime.strptime(value, ISO)
    except ValueError:
        return None


def has_number(text, number):
    """Есть ли число в тексте отдельным числом: 90 найдётся в «порог 90%», но не в 901 и не в 94."""
    if not isinstance(text, str) or not is_number(number):
        return False
    pattern = rf"(?<!\d){re.escape(f'{number:g}')}(?!\d)"
    return re.search(pattern, text) is not None


def check_dead_silence(nodes, dead_hours, generated):
    """Мёртвым узел считается только тогда, когда молчит дольше dead_hours."""
    problems = []
    for node in nodes:
        if node.get("status") != "dead":
            continue
        last = parse_time(node.get("last_active_at"))
        if last is None:
            problems.append(f"{node.get('id')}: dead, но времени последнего ответа нет")
            continue
        silence = (generated - last).total_seconds() / 3600
        if silence <= dead_hours:
            problems.append(
                f"{node.get('id')}: dead при молчании {silence:.1f} ч, а порог {dead_hours} ч"
            )
    return problems


def check_active_time(nodes):
    """У живого узла время последнего ответа обязательно - иначе карта не покажет свежесть."""
    problems = []
    for node in nodes:
        if node.get("status") == "active" and node.get("last_active_at") is None:
            problems.append(f"{node.get('id')}: active без last_active_at")
    return problems


def check_node_alerts(nodes, alerts, dead_hours, generated):
    """Тревога node_dead: у каждого мёртвого узла, создана после порога и не в будущем."""
    problems = []
    nodes_by_id = {node.get("id"): node for node in nodes}
    node_dead_alerts = [alert for alert in alerts if alert.get("type") == "node_dead"]
    alerted = set()

    for alert in node_dead_alerts:
        target = alert.get("target_id")
        alerted.add(target)
        node = nodes_by_id.get(target)
        if node is None:
            problems.append(f"{target}: тревога node_dead об узле, которого нет в файле")
            continue
        if node.get("status") != "dead":
            problems.append(f"{target}: тревога node_dead, а узел {node.get('status')}")
            continue

        last = parse_time(node.get("last_active_at"))
        created = parse_time(alert.get("created_at"))
        if last is None or created is None:
            problems.append(f"{target}: не читается время последнего ответа или создания тревоги")
            continue

        # Тревога появляется только после порога: раньше - бэкенд кричит на живого.
        minutes_after = (created - last).total_seconds() / 60
        if minutes_after < 0:
            problems.append(
                f"{target}: тревога создана раньше последнего ответа узла "
                f"(за {-minutes_after:.0f} мин до него)"
            )
        elif minutes_after < dead_hours * 60:
            problems.append(
                f"{target}: тревога через {minutes_after:.0f} мин после последнего ответа, "
                f"а порог {dead_hours} ч ({dead_hours * 60:.0f} мин)"
            )
        if created > generated:
            problems.append(f"{target}: тревога создана позже generated_at")

        # В тексте тревоги должно стоять то же число, что в thresholds.
        # В тексте должно стоять то же число, что в thresholds: иначе надпись врёт.
        if not has_number(alert.get("message"), dead_hours):
            problems.append(
                f"{target}: в тексте тревоги «{alert.get('message')}», "
                f"а в thresholds.dead_hours {dead_hours}"
            )

    # Мёртвый узел без тревоги - то же нарушение смысла: узел умер, а тревоги нет.
    for node in nodes:
        if node.get("status") == "dead" and node.get("id") not in alerted:
            problems.append(f"{node.get('id')}: dead, но тревоги node_dead нет")

    return problems


def check_cpu_alerts(nodes, hosts, alerts, cpu_load, generated):
    """Тревога cpu_load: только по цели выше порога, число в тексте - из thresholds."""
    problems = []
    # Ищем цель и среди узлов, и среди серверов: в контракте cpu_load может быть о любом из них.
    # Ключ (target_type, id), чтобы узел и сервер с одинаковым id не перепутались.
    targets = {("node", item.get("id")): item for item in nodes}
    targets.update({("host", item.get("id")): item for item in hosts})
    alerted_nodes = set()
    alerted_hosts = set()

    for alert in alerts:
        if alert.get("type") != "cpu_load":
            continue
        target_id = alert.get("target_id")
        target_type = alert.get("target_type")
        if target_type == "host":
            alerted_hosts.add(target_id)
        else:
            alerted_nodes.add(target_id)
        target = targets.get((target_type, target_id))
        if target is None:
            problems.append(f"{target_id}: тревога cpu_load о цели, которой нет в файле")
            continue

        cpu = target.get("cpu")
        if cpu is None or cpu <= cpu_load:
            problems.append(f"{target_id}: тревога cpu_load при cpu={cpu}, а порог {cpu_load}%")

        created = parse_time(alert.get("created_at"))
        if created is None or created > generated:
            problems.append(f"{target_id}: у тревоги cpu_load нет времени или оно позже generated_at")

        # Как и у node_dead: число в тексте - из thresholds, а не выдуманное.
        # В сообщении печатаем id цели, а не весь объект узла - так читается.
        if not has_number(alert.get("message"), cpu_load):
            problems.append(
                f"{target_id}: в тексте тревоги «{alert.get('message')}», "
                f"а в thresholds.cpu_load {cpu_load}"
            )

    # Живой узел выше порога без тревоги - та же несогласованность, что dead без node_dead.
    for node in nodes:
        cpu = node.get("cpu")
        if (node.get("status") == "active" and is_number(cpu) and cpu > cpu_load
                and node.get("id") not in alerted_nodes):
            problems.append(
                f"{node.get('id')}: cpu {cpu}% выше порога {cpu_load}%, но тревоги cpu_load нет"
            )
    # То же для серверов: по правилу бэкенда горячий (не dead) сервер получает cpu_load.
    for host in hosts:
        cpu = host.get("cpu")
        if (host.get("status") != "dead" and is_number(cpu) and cpu > cpu_load
                and host.get("id") not in alerted_hosts):
            problems.append(
                f"{host.get('id')}: cpu {cpu}% выше порога {cpu_load}%, но тревоги cpu_load нет"
            )

    return problems


def check_host_alerts(hosts, alerts):
    """Тревога host_down - у каждого мёртвого сервера, и только у мёртвого."""
    problems = []
    down = {alert.get("target_id") for alert in alerts if alert.get("type") == "host_down"}
    for host in hosts:
        if host.get("status") == "dead" and host.get("id") not in down:
            problems.append(f"{host.get('id')}: сервер dead, но тревоги host_down нет")
        if host.get("status") != "dead" and host.get("id") in down:
            problems.append(f"{host.get('id')}: тревога host_down, а сервер {host.get('status')}")
    return problems


def check_dead_host_nodes(nodes, hosts):
    """На мёртвом сервере не бывает живых контейнеров - иначе карта врёт."""
    hosts_by_id = {host.get("id"): host for host in hosts}
    problems = []
    for node in nodes:
        host = hosts_by_id.get(node.get("host_id"))
        if host and host.get("status") == "dead" and node.get("status") == "active":
            problems.append(f"{node.get('id')}: active на мёртвом сервере {host.get('id')}")
    return problems


def check_state(state):
    """Все проверки смысла вместе. Пустой список - данные логичны."""
    if not isinstance(state, dict):
        return ["файл целиком должен быть объектом JSON {...}"]

    thresholds = state.get("thresholds") or {}
    dead_hours = thresholds.get("dead_hours")
    # Без порога сравнивать не с чем: формат ругается отдельно, здесь просто не гадаем.
    if not is_number(dead_hours):
        return ["thresholds.dead_hours: нет числа - проверять логику не с чем"]

    generated = parse_time(state.get("generated_at"))
    if generated is None:
        return ["generated_at: время не читается - считать молчание не от чего"]

    hosts = state.get("hosts") or []
    nodes = state.get("nodes") or []
    alerts = state.get("alerts") or []

    problems = []
    cpu_load = thresholds.get("cpu_load")
    if not is_number(cpu_load):
        # Контракт v0.5 требует cpu_load в thresholds: без него тревоги о высокой загрузке не проверить.
        problems.append("thresholds.cpu_load: нет числа - проверять тревоги cpu_load не с чем")

    problems += check_dead_silence(nodes, dead_hours, generated)
    problems += check_active_time(nodes)
    problems += check_node_alerts(nodes, alerts, dead_hours, generated)
    if is_number(cpu_load):
        problems += check_cpu_alerts(nodes, hosts, alerts, cpu_load, generated)
    problems += check_host_alerts(hosts, alerts)
    problems += check_dead_host_nodes(nodes, hosts)
    return problems


def main():
    """Файл из аргумента (по умолчанию mock_state.json), печать "ок" или нарушений."""
    path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_FILE

    state, error = read_state(path)
    if error:
        print(error)
        return 2

    problems = check_state(state)
    print(f"файл: {path}")
    if problems:
        print(f"нарушений: {len(problems)}")
        for problem in problems:
            print(f" - {problem}")
        return 1

    print("ок")
    return 0


if __name__ == "__main__":
    sys.exit(main())
