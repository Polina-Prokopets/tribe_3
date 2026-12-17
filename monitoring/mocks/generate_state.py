"""Генератор файла состояния на полный масштаб - по КОНТРАКТ.md v0.3.

Пишет state.json на 2-3 тыс. контейнеров и ~100 серверов, чтобы карта и дашборд
проверялись на объёме заказчика, не дожидаясь реальных агентов.
Только стандартная библиотека: json, random, time, argparse, datetime, os.
"""

import argparse
import json
import os
import random
import sys
import time
from datetime import datetime, timedelta, timezone

# Пороги из КОНТРАКТ.md живут в самом файле - карта и тесты берут их отсюда.
THRESHOLDS = {"dead_hours": 24, "traffic_warn": 10000000, "traffic_crit": 50000000, "cpu_load": 90}

SERVICE_GROUPS = ["web", "auth", "db", "cache", "queue", "api"]
DATACENTERS = ["dc-1", "dc-2", "dc-3"]

# Единственный формат времени, который принимает контракт.
ISO = "%Y-%m-%dT%H:%M:%S"


def to_iso(moment):
    """Время в формате контракта: без долей секунды и без часового пояса."""
    return moment.strftime(ISO)


def ago(now, hours=0, minutes=0, seconds=0):
    """Время "N назад" - так метки расставляются относительно момента генерации."""
    return to_iso(now - timedelta(hours=hours, minutes=minutes, seconds=seconds))


def make_hosts(rng, host_count, now, dead_hosts=None):
    """Серверы: живые, мёртвые и единицы без замера.

    dead_hosts=None - режим стресс-теста: статусы по весам 90/7/3 (как в созвоне 27.11).
    dead_hosts=N - ровно N мёртвых серверов, остальные живые: так делается демо-файл,
    где мёртвых видно поштучно, а не «море красного».
    """
    if dead_hosts is not None:
        dead_count = min(max(dead_hosts, 0), host_count)
        dead_indexes = set(rng.sample(range(host_count), dead_count))
        statuses = ["dead" if index in dead_indexes else "active" for index in range(host_count)]
    else:
        statuses = None

    hosts = []
    for number in range(1, host_count + 1):
        if statuses is None:
            # Статус выбираем здесь, до datacenter: порядок вызовов rng должен
            # совпадать с прежним генератором, иначе меняется дефолтный файл.
            status = rng.choices(["active", "dead", "unknown"], weights=[90, 7, 3])[0]
        else:
            status = statuses[number - 1]
        host = {
            "id": f"server-{number}",
            "datacenter": rng.choice(DATACENTERS + [None]),
            "status": status,
            "cpu": None,
            "ram": None,
        }
        # Замер есть только у живого сервера, у мёртвого и неизвестного - null.
        if status == "active":
            host["cpu"] = rng.randint(15, 85)
            host["ram"] = rng.randint(20, 90)
        hosts.append(host)
    return hosts


def make_nodes(rng, hosts, node_count, active_share, now):
    """Контейнеры по серверам: на мёртвом сервере живых узлов нет - иначе мок врёт."""
    nodes = []
    # Раскладываем контейнеры по серверам почти поровну, остаток - первым хостам.
    per_host = [node_count // len(hosts)] * len(hosts)
    for index in range(node_count % len(hosts)):
        per_host[index] += 1
    counter = {group: 0 for group in SERVICE_GROUPS}

    for host_number, host in enumerate(hosts, start=1):
        count = per_host[host_number - 1]
        for position in range(count):
            group = SERVICE_GROUPS[position % len(SERVICE_GROUPS)]
            counter[group] += 1
            node_id = f"{group}-{counter[group]}"

            if host["status"] == "dead":
                status = "dead"
            else:
                # --active задаёт долю живых, остаток делим 5:2 между dead и unknown
                # (при 0.30 получаются привычные 30/50/20).
                weights = [active_share, (1 - active_share) * 5 / 7, (1 - active_share) * 2 / 7]
                status = rng.choices(["active", "dead", "unknown"], weights=weights)[0]

            node = {
                "id": node_id,
                "name": node_id,
                "host_id": host["id"],
                # Две виртуалки на сервер - как в маленьком моке (vm-11, vm-12).
                "vm_id": f"vm-{host_number}{1 if position < count / 2 else 2}",
                "service_group": group,
                "cpu": None,
                "ram": None,
                "status": status,
                "last_active_at": None,
            }

            if status == "active":
                node["cpu"] = rng.randint(3, 97)
                node["ram"] = rng.randint(15, 95)
                node["last_active_at"] = ago(now, seconds=rng.randint(0, 120))
            elif status == "dead":
                # Молчание строго больше dead_hours, иначе тревога node_dead не обоснована.
                silence = THRESHOLDS["dead_hours"] + rng.uniform(1, 72)
                node["last_active_at"] = ago(now, hours=silence)
            # unknown: замера нет, поэтому last_active_at остаётся null по контракту.

            nodes.append(node)
    return nodes


def make_edges(rng, nodes):
    """Связи «кто с кем»: и внутри сервера, и между серверами.

    Раньше стрелки шли только внутри одного сервера - на карте каждый сервер
    рисовался отдельной «клеткой» без связей с остальными. Теперь:
    - ~55% узлов - стрелка к соседу по своему серверу;
    - ~25% узлов - стрелка на контейнер другого сервера;
    - каждый сервер дополнительно связан кольцом со следующим, чтобы на карте
      не оставалось серверов, оторванных от общего облака.
    """
    by_host = {}
    for node in nodes:
        by_host.setdefault(node["host_id"], []).append(node["id"])
    host_ids = list(by_host)

    edges = []
    pairs = set()

    def add(source, target):
        """Добавить стрелку, если это не петля и не повтор той же пары."""
        if source == target or (source, target) in pairs:
            return
        pairs.add((source, target))
        edges.append({
            "source": source,
            "target": target,
            # Трафик в байт/сек - как считает агент; карта переводит в МБ/с.
            "traffic": rng.randint(100_000, 60_000_000),
        })

    # Кольцо серверов: у каждого сервера есть хотя бы одна связь с другим -
    # иначе на карте снова получаются оторванные «клетки».
    if len(host_ids) > 1:
        for index, host_id in enumerate(host_ids):
            next_host = host_ids[(index + 1) % len(host_ids)]
            add(rng.choice(by_host[host_id]), rng.choice(by_host[next_host]))

    for node in nodes:
        roll = rng.random()
        same_host = [other for other in by_host[node["host_id"]] if other != node["id"]]
        if roll <= 0.55 and same_host:
            add(node["id"], rng.choice(same_host))
        elif roll <= 0.80:
            other_hosts = [host for host in host_ids if host != node["host_id"]]
            if other_hosts:
                add(node["id"], rng.choice(by_host[rng.choice(other_hosts)]))

    return edges


def make_alerts(rng, hosts, nodes, now):
    """Готовые тревоги: сервер упал, узел молчит дольше порога, узел с высокой загрузкой."""
    alerts = []
    dead_hours = THRESHOLDS["dead_hours"]
    cpu_load = THRESHOLDS["cpu_load"]

    for host in hosts:
        if host["status"] == "dead":
            alerts.append({
                "target_type": "host",
                "target_id": host["id"],
                "type": "host_down",
                "created_at": ago(now, hours=rng.randint(1, dead_hours)),
                "message": "сервер не отвечает",
            })

    for node in nodes:
        if node["status"] == "dead":
            # Тревога появляется, когда молчание перевалило порог: + до 5 минут.
            last_active = datetime.strptime(node["last_active_at"], ISO)
            created = last_active + timedelta(hours=dead_hours, minutes=rng.randint(0, 5))
            alerts.append({
                "target_type": "node",
                "target_id": node["id"],
                "type": "node_dead",
                "created_at": to_iso(created),
                "message": f"молчит больше {dead_hours} ч",
            })
        elif node["status"] == "active" and node["cpu"] > cpu_load:
            alerts.append({
                "target_type": "node",
                "target_id": node["id"],
                "type": "cpu_load",
                "created_at": ago(now, minutes=rng.randint(1, 90)),
                "message": f"CPU {node['cpu']}% выше порога {cpu_load}%",
            })

    return alerts


def build_state(rng, args, now):
    """Собирает файл целиком: шапка, серверы, узлы, связи, тревоги."""
    hosts = make_hosts(rng, args.hosts, now, args.dead_hosts)
    nodes = make_nodes(rng, hosts, args.nodes, args.active, now)
    return {
        "schema_version": 1,
        "generated_at": to_iso(now),
        "source": "mocks",
        "thresholds": THRESHOLDS,
        "hosts": hosts,
        "nodes": nodes,
        "edges": make_edges(rng, nodes),
        "alerts": make_alerts(rng, hosts, nodes, now),
    }


def write_state(path, state):
    """Атомарная запись по контракту: сначала временный файл, потом переименование."""
    # Папка вместо файла: говорим об этом прямо, иначе из os.replace прилетит PermissionError.
    if os.path.isdir(path):
        raise IsADirectoryError(f"{path} - это папка, а нужен путь к файлу")
    temp_path = path + ".tmp"
    with open(temp_path, "w", encoding="utf-8") as file:
        # Без лишних пробелов: файл на 3000 узлов и так большой.
        json.dump(state, file, ensure_ascii=False, separators=(",", ":"))
    os.replace(temp_path, path)


def main():
    """Разбор аргументов, генерация, короткий отчёт в консоль."""
    parser = argparse.ArgumentParser(description="Генератор state.json по КОНТРАКТ.md v0.5")
    parser.add_argument("--out", default="state.json", help="куда писать файл")
    parser.add_argument("--nodes", type=int, default=3000, help="сколько контейнеров")
    parser.add_argument("--hosts", type=int, default=100, help="сколько серверов")
    parser.add_argument("--active", type=float, default=0.30, help="доля активных узлов, 0-1")
    parser.add_argument("--dead-hosts", type=int, default=None,
                        help="ровно сколько серверов сделать мёртвыми (по умолчанию ~7%% случайно)")
    parser.add_argument("--seed", type=int, default=42, help="зерно случайности: одно зерно - один файл")
    parser.add_argument("--now", default=None, help="момент генерации в UTC, по умолчанию текущее время")
    args = parser.parse_args()

    # Контракт: все метки времени - UTC, поэтому берём время UTC, а пояс отбрасываем.
    now = datetime.strptime(args.now, ISO) if args.now else datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0)
    rng = random.Random(args.seed)

    started = time.perf_counter()
    state = build_state(rng, args, now)
    try:
        write_state(args.out, state)
    except OSError as error:
        print(f"не записалось: {error}")
        return 2
    spent = time.perf_counter() - started

    size_kb = os.path.getsize(args.out) / 1024
    counts = {status: 0 for status in ("active", "dead", "unknown")}
    for node in state["nodes"]:
        counts[node["status"]] += 1

    print(f"файл: {args.out}")
    print(f"серверов: {len(state['hosts'])}, узлов: {len(state['nodes'])} "
          f"(active {counts['active']}, dead {counts['dead']}, unknown {counts['unknown']})")
    print(f"связей: {len(state['edges'])}, тревог: {len(state['alerts'])}")
    print(f"размер: {size_kb:.0f} КБ, время генерации: {spent * 1000:.0f} мс")
    return 0


if __name__ == "__main__":
    sys.exit(main())
