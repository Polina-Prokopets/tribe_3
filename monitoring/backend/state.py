"""state.py — собирает словарь файла состояния из строк базы.

Это чистая логика без обращений к базе и диску: сюда передают уже готовые
списки строк, отсюда получают словарь по формату КОНТРАКТ.md v0.3. Поэтому
её легко тестировать отдельно от базы.
"""

from datetime import datetime

# Версия формата файла (КОНТРАКТ.md, поле schema_version).
SCHEMA_VERSION = 1

# Бэкенд пишет файл по реальным данным из базы — поэтому source = "real".
SOURCE = "real"


def format_time(value):
    """Превращает дату из базы в строку YYYY-MM-DDTHH:MM:SS.

    Контракт разрешает ровно такой вид времени — без дробной части и без
    смещения часового пояса, иначе карта посчитает файл битым.
    """
    if value is None:
        # «Нет данных» — это null, а не пустая строка (правило контракта).
        return None
    if isinstance(value, str):
        # Уже готовая строка (например, в тесте) — отдаём как есть.
        return value
    # datetime из базы (psycopg) — форматируем строго по шаблону контракта.
    return value.strftime("%Y-%m-%dT%H:%M:%S")


def build_state(thresholds, hosts, nodes, edges, alerts, generated_at):
    """Собирает словарь файла состояния по формату КОНТРАКТ.md v0.3.

    Аргументы — списки строк из базы (каждый элемент — кортеж), thresholds —
    словарь, generated_at — строка времени. Возвращает dict для записи в JSON.
    Порядок колонок задают SELECT-запросы в db.py, здесь он повторяется по индексам.
    """
    return {
        "schema_version": SCHEMA_VERSION,
        "generated_at": generated_at,
        "source": SOURCE,
        "thresholds": thresholds,
        "hosts": [
            {
                "id": row[0],
                "datacenter": row[1],
                "status": row[2],
                "cpu": row[3],
                "ram": row[4],
            }
            for row in hosts
        ],
        "nodes": [
            {
                "id": row[0],
                "name": row[1],
                "host_id": row[2],
                "vm_id": row[3],
                "service_group": row[4],
                "cpu": row[5],
                "ram": row[6],
                "status": row[7],
                "last_active_at": format_time(row[8]),
            }
            for row in nodes
        ],
        "edges": [
            {"source": row[0], "target": row[1], "traffic": row[2]}
            for row in edges
        ],
        "alerts": [
            {
                "target_type": row[0],
                "target_id": row[1],
                "type": row[2],
                "created_at": format_time(row[3]),
                "message": row[4],
            }
            for row in alerts
        ],
    }


def empty_state(thresholds):
    """Валидный файл состояния без данных — на случай, когда база ещё пуста.

    Карта должна всегда получать правильный JSON, поэтому вместо «файла нет»
    отдаём пустой, но корректный по контракту: пустые списки hosts/nodes.
    """
    generated_at = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    return build_state(thresholds, [], [], [], [], generated_at)
