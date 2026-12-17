"""Проверка файла состояния по КОНТРАКТ.md v0.3.

Модуль только читает и проверяет: ничего не пишет и не падает на плохом файле.
Результат - список понятных ошибок на русском, его печатают тесты и человек.
"""

import json
import re
from datetime import datetime

STATUSES = {"active", "dead", "unknown"}
SOURCES = {"mocks", "real"}
ALERT_TYPES = {"host_down", "node_dead", "cpu_load"}
TARGET_TYPES = {"host", "node"}


def is_number(value):
    """Верно, если значение - число (bool отбрасываем: True формально тоже число)."""
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def is_percent(value):
    """Процент: число от 0 до 100 либо None - "нет данных" по контракту."""
    return value is None or (is_number(value) and 0 <= value <= 100)


# Контракт разрешает ровно один формат времени: YYYY-MM-DDTHH:MM:SS.
# Обычный datetime.fromisoformat мягче - он принимает и дату без времени, и сдвиг +03:00,
# поэтому формат сначала проверяем буквой шаблона.
TIME_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$")


def is_time(value):
    """Строго YYYY-MM-DDTHH:MM:SS либо None, если данных нет."""
    if value is None:
        return True
    if not isinstance(value, str) or not TIME_PATTERN.match(value):
        return False
    try:
        # Шаблон пропускает и "2026-13-45T99:99:99", поэтому дату проверяем ещё раз.
        datetime.strptime(value, "%Y-%m-%dT%H:%M:%S")
    except ValueError:
        return False
    return True


def load_state(path):
    """Читает файл состояния. Возвращает (данные, ошибки): при сбое данных нет, ошибка есть."""
    try:
        with open(path, encoding="utf-8") as file:
            return json.load(file), []
    except FileNotFoundError:
        return None, [f"файл не найден: {path}"]
    except UnicodeDecodeError:
        return None, ["файл не в UTF-8"]
    except json.JSONDecodeError as error:
        return None, [f"битый JSON: {error.msg} (строка {error.lineno})"]


def check_state(data):
    """Проверяет файл состояния целиком и возвращает список ошибок (пустой - всё хорошо)."""
    if not isinstance(data, dict):
        return ["файл целиком должен быть объектом JSON {...}"]

    errors = []
    if data.get("schema_version") != 1:
        errors.append("schema_version: ожидается 1")
    if data.get("generated_at") is None or not is_time(data.get("generated_at")):
        errors.append("generated_at: ожидается ISO-время, например 2026-11-29T12:00:30")
    if data.get("source") not in SOURCES:
        errors.append("source: ожидается «mocks» или «real»")

    errors += check_thresholds(data.get("thresholds"))
    errors += check_hosts(data.get("hosts"))
    errors += check_nodes(data.get("nodes"), data.get("hosts"))
    errors += check_edges(data.get("edges"), data.get("nodes"))
    errors += check_alerts(data.get("alerts"), data.get("hosts"), data.get("nodes"))
    return errors


def ids_of(items, errors, label):
    """Собирает id из списка объектов и заодно ругается на пустые и повторяющиеся."""
    ids = set()
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            errors.append(f"{label}[{index}]: ожидается объект {{...}}")
            continue
        item_id = item.get("id")
        if not isinstance(item_id, str) or not item_id:
            errors.append(f"{label}[{index}].id: нужна непустая строка")
            continue
        if item_id in ids:
            errors.append(f"{label}[{index}].id: id {item_id!r} повторяется")
        ids.add(item_id)
    return ids


def check_thresholds(thresholds):
    """Пороги живут в самом файле: dead_hours, границы трафика и порог CPU."""
    if not isinstance(thresholds, dict):
        return ["thresholds: нужен объект с dead_hours, traffic_warn, traffic_crit, cpu_load"]
    errors = []
    dead_hours = thresholds.get("dead_hours")
    if not is_number(dead_hours) or dead_hours <= 0:
        errors.append("thresholds.dead_hours: ожидается число больше 0")
    for key in ("traffic_warn", "traffic_crit"):
        value = thresholds.get(key)
        if not is_number(value) or value < 0:
            errors.append(f"thresholds.{key}: ожидается неотрицательное число (байт/сек)")
    # Границы идут по возрастанию: при warn > crit ступень «средняя» недостижима,
    # всё выше warn уже crit, и покраска связей врёт.
    warn = thresholds.get("traffic_warn")
    crit = thresholds.get("traffic_crit")
    if is_number(warn) and is_number(crit) and warn > crit:
        errors.append("thresholds.traffic_warn: не может быть больше traffic_crit")
    # cpu_load - процент загрузки, выше которого загрузка узла считается превысившей порог.
    # Верхняя граница 100 проверяется намеренно: порог 150% недостижим, и тревога
    # cpu_load не сработала бы никогда - файл выглядел бы правильным, но молчал.
    cpu_load = thresholds.get("cpu_load")
    if not is_number(cpu_load) or cpu_load <= 0 or cpu_load > 100:
        errors.append("thresholds.cpu_load: ожидается число больше 0 и не больше 100 (процент CPU)")
    return errors


def check_hosts(hosts):
    """hosts: уникальные id, статус из трёх, cpu/ram - проценты или None."""
    if not isinstance(hosts, list):
        return ["hosts: нужен список серверов"]
    errors = []
    ids_of(hosts, errors, "hosts")
    for index, host in enumerate(hosts):
        if not isinstance(host, dict):
            continue
        where = f"hosts[{index}]"
        datacenter = host.get("datacenter")
        if datacenter is not None and not isinstance(datacenter, str):
            errors.append(f"{where}.datacenter: строка или null")
        if host.get("status") not in STATUSES:
            errors.append(f"{where}.status: ожидается active, dead или unknown")
        for field in ("cpu", "ram"):
            if not is_percent(host.get(field)):
                errors.append(f"{where}.{field}: процент 0-100 или null")
    return errors


def check_nodes(nodes, hosts):
    """nodes: уникальные id, host_id существует, статус и метрики по контракту."""
    if not isinstance(nodes, list):
        return ["nodes: нужен список контейнеров"]
    errors = []
    node_ids = ids_of(nodes, errors, "nodes")
    host_ids = {h.get("id") for h in hosts if isinstance(h, dict)} if isinstance(hosts, list) else set()
    for index, node in enumerate(nodes):
        if not isinstance(node, dict):
            continue
        where = f"nodes[{index}]"
        if not isinstance(node.get("name"), str) or not node.get("name"):
            errors.append(f"{where}.name: нужна непустая строка")
        if node.get("host_id") not in host_ids:
            errors.append(f"{where}.host_id: нет такого сервера в hosts")
        if node.get("status") not in STATUSES:
            errors.append(f"{where}.status: ожидается active, dead или unknown")
        if not isinstance(node.get("id"), str) or not node.get("id"):
            errors.append(f"{where}.id: нужна непустая строка")
        for field in ("cpu", "ram"):
            if not is_percent(node.get(field)):
                errors.append(f"{where}.{field}: процент 0-100 или null")
        for field in ("vm_id", "service_group"):
            if node.get(field) is not None and not isinstance(node.get(field), str):
                errors.append(f"{where}.{field}: строка или null")
        if not is_time(node.get("last_active_at")):
            errors.append(f"{where}.last_active_at: ISO-время или null")
    return errors


def check_edges(edges, nodes):
    """edges необязательны: если есть - ссылки на существующие узлы, трафик в байт/сек."""
    if edges is None:
        return []
    if not isinstance(edges, list):
        return ["edges: нужен список связей или его отсутствие"]
    node_ids = {n.get("id") for n in nodes if isinstance(n, dict)} if isinstance(nodes, list) else set()
    errors = []
    for index, edge in enumerate(edges):
        if not isinstance(edge, dict):
            errors.append(f"edges[{index}]: ожидается объект {{...}}")
            continue
        where = f"edges[{index}]"
        for field in ("source", "target"):
            if edge.get(field) not in node_ids:
                errors.append(f"{where}.{field}: нет такого узла в nodes")
        traffic = edge.get("traffic")
        if not is_number(traffic) or traffic < 0:
            errors.append(f"{where}.traffic: целое число байт/сек, не меньше 0")
    return errors


def check_alerts(alerts, hosts, nodes):
    """alerts необязательны: тревога о сервере или узле, который есть в файле."""
    if alerts is None:
        return []
    if not isinstance(alerts, list):
        return ["alerts: нужен список тревог или его отсутствие"]
    host_ids = {h.get("id") for h in hosts if isinstance(h, dict)} if isinstance(hosts, list) else set()
    node_ids = {n.get("id") for n in nodes if isinstance(n, dict)} if isinstance(nodes, list) else set()
    errors = []
    for index, alert in enumerate(alerts):
        if not isinstance(alert, dict):
            errors.append(f"alerts[{index}]: ожидается объект {{...}}")
            continue
        where = f"alerts[{index}]"
        target_type = alert.get("target_type")
        if target_type not in TARGET_TYPES:
            errors.append(f"{where}.target_type: ожидается «host» или «node»")
        else:
            known = host_ids if target_type == "host" else node_ids
            if alert.get("target_id") not in known:
                errors.append(f"{where}.target_id: нет такого {target_type} в файле")
        if alert.get("type") not in ALERT_TYPES:
            errors.append(f"{where}.type: ожидается host_down, node_dead или cpu_load")
        if alert.get("created_at") is None or not is_time(alert.get("created_at")):
            errors.append(f"{where}.created_at: ISO-время обязательно")
        if not isinstance(alert.get("message"), str) or not alert.get("message"):
            errors.append(f"{where}.message: нужна непустая строка")
    return errors
