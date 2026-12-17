"""state.py — собирает словарь файла состояния из строк базы.

Это чистая логика без обращений к базе и диску: сюда передают уже готовые
списки строк, отсюда получают словарь по формату КОНТРАКТ.md v0.3. Поэтому
её легко тестировать отдельно от базы.
"""

from datetime import datetime, timedelta, timezone

# Версия формата файла (КОНТРАКТ.md, поле schema_version).
SCHEMA_VERSION = 1

# Бэкенд пишет файл по реальным данным из базы — поэтому source = "real".
SOURCE = "real"


def format_time(value):
    """Превращает дату из базы в строку YYYY-MM-DDTHH:MM:SS (в UTC).

    Контракт разрешает ровно такой вид времени — без дробной части и без
    смещения часового пояса, иначе карта посчитает файл битым. Время с зоной
    (timestamptz из psycopg) сначала приводим к UTC: иначе strftime выдал бы
    время в поясе сессии базы, и на базе в +10 метки уехали бы на 10 часов.
    """
    if value is None:
        # «Нет данных» — это null, а не пустая строка (правило контракта).
        return None
    if isinstance(value, str):
        # Уже готовая строка (например, в тесте) — отдаём как есть.
        return value
    if value.tzinfo is not None:
        # Время с зоной — приводим к UTC, чтобы strftime дал UTC, а не пояс базы.
        value = value.astimezone(timezone.utc)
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


def derive_status(last_active_at, now, dead_hours):
    """Выводит статус узла/сервера из времени последнего ответа и порога.

    Правило КОНТРАКТ.md: «мёртвый = молчит дольше порога» — едино для реальных
    агентов и моков. Docker-статус и колонка status в БД для этого не берутся,
    иначе замолчавший узел навсегда останется «active», хотя тревога node_dead
    уже горит (карточка «Вывод статусов на бэкенде»).

    last_active_at — datetime последнего ответа или None (замера ещё не было);
    now — время, от которого меряем молчание (обычно generated_at из базы);
    dead_hours — порог из thresholds. Возвращает 'active' / 'dead' / 'unknown'.
    """
    if last_active_at is None:
        # Замера не было — «нет данных», это null-состояние, а не «умер».
        return "unknown"
    silence_hours = (now - last_active_at).total_seconds() / 3600
    if silence_hours > dead_hours:
        return "dead"
    return "active"


# Длина одного цикла замера в секундах по умолчанию — совпадает с интервалом
# сборщика (INTERVAL_SEC, по умолчанию 5 с). Реальный интервал стенда приходит
# из настроек: fetch_state передаёт settings.interval_sec, и тогда пауза между
# замерами сравнивается с настоящим интервалом, а не с этими 5 секундами.
# Нужен правилу разрыва отрезка высокой загрузки: пауза между соседними замерами больше
# GAP_CYCLES таких циклов означает, что сборщик замолчал и вернулся, — отрезок
# начинается заново.
MEASUREMENT_CYCLE_SEC = 5

# Сколько циклов подряд без разрыва держат отрезок высокой загрузки CPU (см. ниже).
GAP_CYCLES = 2


def high_load_segment_start(history, cpu_load, cycle_sec):
    """Начало текущего отрезка высокой загрузки CPU по истории замеров.

    history — список кортежей (measured_at, cpu) одной цели, по возрастанию
    времени; measured_at — наивный UTC datetime, cpu — int или None («нет
    данных»). Возвращает measured_at первого замера текущего отрезка или None,
    если истории нет либо последний замер в ней не выше порога.

    Правило (карточка «Время аварии из данных, а не из часов сборки»): отрезок
    начинается с первого замера после последнего замера с cpu <= cpu_load; если
    такого замера в истории нет — с самого раннего доступного. Отсюда две
    оговорки: время начала берётся из доступной истории, и если история
    подрезана, это самый ранний оставшийся замер — то есть время может оказаться
    ПОЗЖЕ реального (авария выглядит моложе, чем есть). Пауза в замерах больше
    GAP_CYCLES * cycle_sec секунд считается разрывом отрезка высокой загрузки — после
    возвращения сборщика время новое.
    """
    if not history:
        return None
    # Отрезок есть, только если самый свежий замер выше порога. Вызываем, когда цель
    # сейчас выше порога, но проверка делает функцию самодостаточной.
    if history[-1][1] is None or history[-1][1] <= cpu_load:
        return None

    gap_limit = timedelta(seconds=GAP_CYCLES * cycle_sec)
    # По умолчанию отрезок — из одного самого свежего замера.
    start = history[-1][0]
    # Идём от свежего замера к старым и расширяем отрезок назад, пока замеры
    # выше порога и между ними нет разрыва дольше двух циклов.
    for i in range(len(history) - 1, 0, -1):
        prev_at, prev_cpu = history[i - 1]
        cur_at, _cur_cpu = history[i]
        # Снижение нагрузки (cpu не выше порога или «нет данных») либо разрыв больше
        # двух циклов — всё, что раньше, уже другой, прошлый отрезок.
        if prev_cpu is None or prev_cpu <= cpu_load or (cur_at - prev_at) > gap_limit:
            break
        start = prev_at
    return start


def compute_alerts(hosts, nodes, measurements, thresholds, generated_at, cycle_sec=MEASUREMENT_CYCLE_SEC):
    """Считает готовые тревоги (alerts) из данных и порогов thresholds.

    Работает на тех же строках, что читает db.py (порядок колонок задают
    SELECT-запросы там же). Строка hosts — из 6 полей: (id, datacenter, status,
    cpu, ram, updated_at); nodes — из 9: (id, name, host_id, vm_id, service_group,
    cpu, ram, status, last_active_at). measurements — словарь {(target_type,
    target_id): [(measured_at, cpu), ...]} по возрастанию времени; нужен, чтобы
    вывести created_at у cpu_load из истории, а не из времени сборки. generated_at
    — datetime, от которого меряем молчание узлов. Возвращает список кортежей
    (target_type, target_id, type, created_at, message) — ровно тот вид, что
    build_state кладёт в alerts.

    Логика аварий по КОНТРАКТ.md («пороги и логику аварий считает бэкенд»):
    host_down — сервер со статусом dead; node_dead — узел молчит дольше
    thresholds.dead_hours; cpu_load — загрузка CPU выше thresholds.cpu_load
    (и у серверов в hosts, и у узлов в nodes).
    Число в тексте подставляется из thresholds, поэтому «24» нигде не зашито:
    поменяли порог в .env — поменялись и логика, и текст тревоги.
    """
    alerts = []
    dead_hours = thresholds.get("dead_hours", 24)
    cpu_load = thresholds.get("cpu_load", 90)

    def load_start(target_type, target_id):
        """created_at для cpu_load: начало отрезка высокой загрузки из истории замеров.

        Истории по цели нет (замеры ещё не копились) — откатываемся на
        generated_at. Это временное состояние: как только замеры накопятся,
        время станет выводиться из данных и перестанет прыгать.
        """
        start = high_load_segment_start(
            measurements.get((target_type, target_id), []), cpu_load, cycle_sec
        )
        return start if start is not None else generated_at

    # host_down: сервер упал (status == "dead"); cpu_load: загрузка CPU сервера выше порога.
    for row in hosts:
        host_id, _datacenter, status, cpu, _ram, updated_at = row
        if status == "dead":
            # Тревога «возникла», когда сервер промолчал dead_hours после
            # последнего ответа (updated_at) — то же правило, что у node_dead
            # через last_active_at. Поэтому время стабильно от выгрузки к выгрузке.
            alerts.append(
                ("host", host_id, "host_down",
                 updated_at + timedelta(hours=dead_hours), "сервер не отвечает")
            )
        elif cpu is not None and cpu > cpu_load:
            # CPU реальных серверов приходит в hosts: сборщик снимает его на уровне
            # сервера, а контейнеры (nodes) приходят с cpu=null. Поэтому cpu_load
            # смотрим и здесь — иначе на реальных данных тревога не сработает.
            alerts.append(
                ("host", host_id, "cpu_load", load_start("host", host_id),
                 f"загрузка CPU {cpu}% выше {cpu_load}%")
            )

    # node_dead и cpu_load: смотрим каждый узел.
    for row in nodes:
        node_id, _name, _host_id, _vm_id, _service_group, cpu, _ram, _status, last_active = row

        # node_dead: молчит дольше порога. last_active None — молчание не измерить.
        node_is_dead = False
        if last_active is not None:
            silence_hours = (generated_at - last_active).total_seconds() / 3600
            if silence_hours > dead_hours:
                node_is_dead = True
                # Тревога «возникла», когда молчание перешагнуло порог: это
                # время стабильно от цикла к циклу, журнал событий не прыгает.
                alerts.append(
                    (
                        "node",
                        node_id,
                        "node_dead",
                        last_active + timedelta(hours=dead_hours),
                        f"молчит больше {dead_hours} ч",
                    )
                )

        # cpu_load: загрузка CPU выше порога (None — замера нет, это не тревога).
        # Молчащему узлу высокую загрузку не приписываем: cpu у него — последняя цифра из
        # базы, а не живой замер; у мёртвого сервера та же логика (elif выше).
        if not node_is_dead and cpu is not None and cpu > cpu_load:
            alerts.append(
                ("node", node_id, "cpu_load", load_start("node", node_id),
                 f"загрузка CPU выше {cpu_load}%")
            )

    return alerts


def empty_state(thresholds):
    """Валидный файл состояния без данных — на случай, когда база ещё пуста.

    Карта должна всегда получать правильный JSON, поэтому вместо «файла нет»
    отдаём пустой, но корректный по контракту: пустые списки hosts/nodes.
    Время — UTC без смещения (карточка «Единый часовой пояс»): datetime.now()
    давал локальное время (UTC+10), и карта, читая метку как UTC, видела файл
    «из будущего» на 10 часов.
    """
    generated_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    return build_state(thresholds, [], [], [], [], generated_at)
