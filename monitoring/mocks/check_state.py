"""Проверка моков на логику, а не только на формат.

Формат и ссылки проверяет monitoring/tests/contract_check.py - он ловит битые поля.
Здесь проверяется смысл данных: соответствует ли статус времени молчания,
созданы ли тревоги после порога, совпадает ли число в тексте тревоги с thresholds.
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
    except json.JSONDecodeError as error:
        return None, f"битый JSON: {error.msg} (строка {error.lineno})"


def parse_time(value):
    """Время из файла в datetime. Не читается - None, дальше проверка сама скажет об этом."""
    if not isinstance(value, str):
        return None
    try:
        return datetime.strptime(value, ISO)
    except ValueError:
        return None


def first_number(text):
    """Первое целое число из текста тревоги - чтобы сверить его с порогом."""
    if not isinstance(text, str):
        return None
    found = re.search(r"\d+", text)
    return int(found.group()) if found else None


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
        number = first_number(alert.get("message"))
        if number is None:
            problems.append(f"{target}: в тексте тревоги нет числа порога")
        elif number != dead_hours:
            problems.append(
                f"{target}: в тексте тревоги «{alert.get('message')}», "
                f"а в thresholds.dead_hours {dead_hours}"
            )

    # Мёртвый узел без тревоги - то же нарушение смысла: узел умер, а тревоги нет.
    for node in nodes:
        if node.get("status") == "dead" and node.get("id") not in alerted:
            problems.append(f"{node.get('id')}: dead, но тревоги node_dead нет")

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

    dead_hours = (state.get("thresholds") or {}).get("dead_hours")
    # Без порога сравнивать не с чем: формат ругается отдельно, здесь просто не гадаем.
    if not isinstance(dead_hours, (int, float)) or isinstance(dead_hours, bool):
        return ["thresholds.dead_hours: нет числа - проверять логику не с чем"]

    generated = parse_time(state.get("generated_at"))
    if generated is None:
        return ["generated_at: время не читается - считать молчание не от чего"]

    hosts = state.get("hosts") or []
    nodes = state.get("nodes") or []
    alerts = state.get("alerts") or []

    problems = []
    problems += check_dead_silence(nodes, dead_hours, generated)
    problems += check_active_time(nodes)
    problems += check_node_alerts(nodes, alerts, dead_hours, generated)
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
