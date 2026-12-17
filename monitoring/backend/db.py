"""db.py — работа с базой PostgreSQL: приём замеров и чтение состояния.

Драйвер psycopg подключаем необязательно: если он не установлен, модуль
не падает при импорте, а функции поднимут понятную ошибку. Её перехватит
вызывающий код (ручка POST или цикл выгрузки) и продолжит работу — API живёт.
"""

import math
import time
from datetime import datetime, timezone

from state import build_state, compute_alerts, derive_status, format_time

# Как часто (в секундах) чистить таблицу measurements от строк старше окна
# dead_hours. Каждый принятый замер добавляет строку хоста и строки контейнеров;
# без чистки на 2-3 тыс. контейнеров это десятки миллионов строк в сутки.
CLEANUP_INTERVAL_SEC = 3600

# Когда в этом процессе последний раз чистили measurements (time.monotonic).
# None - ещё ни разу: первая чистка случится на первом же замере.
_last_cleanup_at = None

try:
    import psycopg
except ImportError:
    # psycopg не установлен: сервер стартует и без него, работа с базой недоступна.
    psycopg = None


def connect(settings):
    """Открывает подключение к базе по настройкам. Нет драйвера — понятная ошибка."""
    if psycopg is None:
        raise RuntimeError("psycopg не установлен — выгрузка из базы недоступна")
    return psycopg.connect(
        host=settings.db_host,
        port=settings.db_port,
        dbname=settings.db_name,
        user=settings.db_user,
        # Пароля нет: учебный стенд поднят с trust-авторизацией (docker-compose.yml).
        connect_timeout=settings.db_connect_timeout,
    )


def parse_measurement(data):
    """Разбирает замер POST /api/metrics по разделу «Вход» КОНТРАКТ.md.

    Возвращает словарь {host_id, cpu, ram, collected_at: datetime,
    containers: [{name, cpu, ram, last_active_at}]}. cpu/ram у контейнера —
    необязательные поля, читаются теми же правилами _parse_percent, что и у
    сервера: 0-100 или null. cpu контейнера — уже доля всего CPU сервера
    (сборщик делит docker-значение на число ядер), бэкенд хранит его как есть.
    Поля, которые в БД не пишутся (ram_used_gb / ram_total_gb, docker-статус
    контейнера), здесь отбрасываются: схема хранит проценты, а не гигабайты.

    Битое или чужое поле поднимает ValueError с понятным текстом: это ошибка
    клиента, main.py вернёт на неё 400, а не уронит сервер.
    """
    if not isinstance(data, dict):
        raise ValueError("замер должен быть объектом {...}")

    host_id = data.get("host_id")
    if not isinstance(host_id, str) or not host_id.strip():
        raise ValueError("в замере нет host_id (поле КОНТРАКТ.md)")
    host_id = host_id.strip()

    cpu = _parse_percent(data.get("cpu"), "cpu")
    ram = _parse_percent(data.get("ram"), "ram")

    collected_at = _parse_time(
        data.get("collected_at"), required=True, label="collected_at"
    )

    containers = []
    raw_containers = data.get("containers", [])
    if not isinstance(raw_containers, list):
        raise ValueError("containers: нужен список контейнеров")
    for item in raw_containers:
        if not isinstance(item, dict):
            raise ValueError("containers: контейнер должен быть объектом {...}")
        name = item.get("name")
        if not isinstance(name, str) or not name.strip():
            raise ValueError("containers: у контейнера нет name")
        name = name.strip()
        containers.append(
            {
                "name": name,
                "cpu": _parse_percent(item.get("cpu"), f"containers[{name}].cpu"),
                "ram": _parse_percent(item.get("ram"), f"containers[{name}].ram"),
                "last_active_at": _parse_time(
                    item.get("last_active_at"),
                    required=False,
                    label=f"containers[{name}].last_active_at",
                ),
            }
        )

    return {
        "host_id": host_id,
        "cpu": cpu,
        "ram": ram,
        "collected_at": collected_at,
        "containers": containers,
    }


def _parse_percent(value, label):
    """cpu/ram — проценты: округляем до целого и проверяем диапазон 0-100.

    None остаётся None («нет данных» = null). Значение вне 0-100 — ошибка клиента
    (400), а не CHECK-нарушение в Postgres: на cpu=120 честнее ответить «неверное
    значение», чем 503 «база недоступна» — база-то как раз жива.
    """
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label}: ожидается число 0-100 или null")
    # JSON-парсер Python пропускает NaN и Infinity как float. Без этой проверки
    # round(inf) падал OverflowError, round(nan) - ValueError с непонятным
    # текстом; для клиента это такая же ошибка 400, как и любое число вне 0-100.
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError(f"{label}: значение {value} вне диапазона 0-100")
    percent = int(round(value))
    if not 0 <= percent <= 100:
        raise ValueError(f"{label}: значение {value} вне диапазона 0-100")
    return percent


def _parse_time(value, required, label):
    """ISO-время -> aware datetime в UTC; null -> None (для обязательных — ошибка)."""
    if value is None:
        if required:
            raise ValueError(f"в замере нет {label}")
        return None
    if not isinstance(value, str):
        raise ValueError(f"{label}: ожидается строка ISO-времени")
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        raise ValueError(f"{label}: неверный формат времени ({value!r})") from None
    if parsed.tzinfo is None:
        # Строка без зоны — по контракту это UTC (РЕШЕНИЯ.md, «часовой пояс всех
        # меток — UTC»). Приписываем зону явно: иначе Postgres запишет наивное
        # время в поясе сессии базы, и на базе в +10 замер сдвинется на 10 часов.
        return parsed.replace(tzinfo=timezone.utc)
    # Строка со смещением (например, "+00:00") — приводим к UTC.
    return parsed.astimezone(timezone.utc)


def _as_utc_naive(dt):
    """timestamptz из psycopg (aware в поясе сессии) -> наивное время в UTC.

    База хранит мгновение независимо от пояса сессии, а psycopg отдаёт его aware
    в поясе сессии. generated_at приходит наивным UTC из `now() at time zone
    'utc'`, поэтому и остальные времена приводим к наивному UTC — иначе «naive
    минус aware» упадёт в derive_status.
    """
    if dt is None:
        return None
    return dt.astimezone(timezone.utc).replace(tzinfo=None)


def _maybe_cleanup_measurements(cursor, dead_hours):
    """Раз в CLEANUP_INTERVAL_SEC удаляет замеры старше окна dead_hours (+1 ч запаса).

    fetch_state читает историю только за dead_hours, строки старше на тревоги
    не влияют; без чистки таблица растёт бесконечно. Чистим не на каждом
    замере (он идёт каждые несколько секунд), а раз в час: время последней
    чистки держим в памяти процесса в time.monotonic, чтобы перевод часов не
    сбивал интервал.
    """
    global _last_cleanup_at
    now = time.monotonic()
    if _last_cleanup_at is not None and now - _last_cleanup_at < CLEANUP_INTERVAL_SEC:
        return
    cursor.execute(
        "delete from measurements where measured_at < now() - make_interval(hours => %s)",
        (dead_hours + 1,),
    )
    _last_cleanup_at = now


def save_measurement(settings, measurement):
    """Раскладывает разобранный замер по таблицам КОНТРАКТ.md.

    measurement — словарь из parse_measurement(). Одна транзакция на замер:
    либо записались host + все контейнеры + строки в measurements, либо ничего.
    Полузаписанный замер хуже потерянного: он оставил бы сервер «живым» без
    замеров или с половиной контейнеров.
    """
    dead_hours = settings.thresholds.get("dead_hours", 24)
    connection = connect(settings)
    try:
        with connection.cursor() as cursor:
            # Уборка старых замеров (раз в час) — до вставки нового: свежий замер
            # с давним collected_at (так бывает в тестах) не удаляется этой же
            # транзакцией.
            _maybe_cleanup_measurements(cursor, dead_hours)

            # host: upsert по id. Пришёл замер — сервер жив: status='active',
            # updated_at = collected_at (часы агента, как и у last_active_at
            # контейнеров ниже, и у measured_at). Раньше было now() базы: на
            # удалённом агенте с расхождением часов сервер и его контейнеры
            # становились dead в разные моменты. datacenter агент не шлёт — null.
            cursor.execute(
                """
                insert into hosts (id, datacenter, status, cpu, ram, updated_at)
                values (%s, null, 'active', %s, %s, %s)
                on conflict (id) do update set
                    cpu = excluded.cpu,
                    ram = excluded.ram,
                    status = 'active',
                    updated_at = excluded.updated_at
                """,
                (
                    measurement["host_id"],
                    measurement["cpu"],
                    measurement["ram"],
                    measurement["collected_at"],
                ),
            )

            # nodes: upsert по name, id = name. cpu/ram агент шлёт опционально:
            # нет данных — null (а не 0). vm_id/service_group — null (агент их не
            # собирает). status — заглушка 'active' под NOT NULL: настоящий статус
            # выводится в fetch_state из last_active_at.
            # last_active_at = coalesce(...): null в замере («остановленный
            # контейнер, живым его ещё не видели») не стирает уже известное время
            # последнего ответа узла, иначе узел ложно стал бы unknown.
            for container in measurement["containers"]:
                cursor.execute(
                    """
                    insert into nodes (id, name, host_id, vm_id, service_group,
                                       status, cpu, ram, last_active_at, updated_at)
                    values (%s, %s, %s, null, null, 'active', %s, %s, %s, now())
                    on conflict (id) do update set
                        host_id = excluded.host_id,
                        cpu = excluded.cpu,
                        ram = excluded.ram,
                        last_active_at = coalesce(excluded.last_active_at, nodes.last_active_at),
                        updated_at = now()
                    """,
                    (
                        container["name"],
                        container["name"],
                        measurement["host_id"],
                        container["cpu"],
                        container["ram"],
                        container["last_active_at"],
                    ),
                )

            # measurements: одна строка на замер хоста (target_type='host') и по
            # строке на каждый контейнер, у которого в замере есть cpu
            # (target_type='node', target_id=name). Строка замера контейнера нужна,
            # чтобы cpu_load по контейнеру выводил created_at из истории замеров,
            # а не из generated_at — иначе время «молодело» бы каждой выгрузкой.
            # measured_at = collected_at и у хоста, и у контейнера.
            cursor.execute(
                """
                insert into measurements (target_type, target_id, cpu, ram, measured_at)
                values ('host', %s, %s, %s, %s)
                """,
                (
                    measurement["host_id"],
                    measurement["cpu"],
                    measurement["ram"],
                    measurement["collected_at"],
                ),
            )
            for container in measurement["containers"]:
                if container["cpu"] is not None:
                    cursor.execute(
                        """
                        insert into measurements (target_type, target_id, cpu, ram, measured_at)
                        values ('node', %s, %s, %s, %s)
                        """,
                        (
                            container["name"],
                            container["cpu"],
                            container["ram"],
                            measurement["collected_at"],
                        ),
                    )
        connection.commit()
    finally:
        connection.close()


def fetch_host_metrics(settings, host_id, limit=60):
    """Читает последние замеры сервера для вкладки «Нагрузка» дашборда.

    Берёт до limit последних строк measurements по target_type='host' и
    target_id=host_id. SELECT с ORDER BY measured_at DESC + LIMIT выбирает самые
    свежие; список переворачиваем, потому что графику нужны точки от старых к
    новым (карточка «API истории замеров сервера»). Время — строка UTC через
    format_time (тот же вид YYYY-MM-DDTHH:MM:SS, что и в state.json), cpu/ram
    без замера остаются None — в JSON это null, «нет данных», а не 0.

    Подключение своё на каждый вызов, как у fetch_state: запросы к истории
    редкие, держать соединение открытым незачем.
    """
    connection = connect(settings)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                """
                select measured_at, cpu, ram
                from measurements
                where target_type = 'host' and target_id = %s
                order by measured_at desc
                limit %s
                """,
                (host_id, limit),
            )
            rows = cursor.fetchall()
    finally:
        connection.close()

    rows.reverse()  # DESC отдал свежие сверху; графику нужны от старых к новым.
    return [
        {"measured_at": format_time(row[0]), "cpu": row[1], "ram": row[2]}
        for row in rows
    ]


def hot_targets(hosts, nodes, cpu_load):
    """Цели выше порога CPU — только для них нужна история замеров.

    compute_alerts берёт начало отрезка высокой загрузки (created_at тревоги
    cpu_load) только у целей, которые прямо сейчас выше порога. Поэтому
    fetch_state читает measurements не для всех, а лишь для этих целей: запрос
    по одной цели идёт по индексу (target_type, target_id, measured_at), а не
    перечитывает все замеры всех целей за сутки каждые 5 секунд.
    hosts и nodes — кортежи уже выведенных строк (как в fetch_state): cpu у
    hosts на месте 3, у nodes на месте 5. Возвращает список (target_type, id).
    """
    targets = []
    for row in hosts:
        if row[3] is not None and row[3] > cpu_load:
            targets.append(("host", row[0]))
    for row in nodes:
        if row[5] is not None and row[5] > cpu_load:
            targets.append(("node", row[0]))
    return targets


def fetch_state(settings):
    """Читает из базы hosts/nodes/edges и собирает словарь состояния.

    Статусы не берём из колонки: там они устаревают (узел замолчал, а в колонке
    осталось 'active'). Выводим их здесь из времени последнего ответа и порога
    dead_hours — той же функцией derive_status, по которой compute_alerts решает,
    есть ли тревога node_dead. Поэтому «зелёный узел с красной тревогой» невозможен.
    Для серверов «время последнего ответа» — updated_at (обновляется при каждом
    принятом замере), для контейнеров — last_active_at.

    Открывает своё подключение на каждый вызов и закрывает его в конце:
    выгрузка идёт раз в несколько секунд, держать соединение открытым незачем.
    """
    # Пороги нужны и SQL-окну замера (ниже), и derive_status ниже по функции —
    # читаем один раз в начале.
    dead_hours = settings.thresholds.get("dead_hours", 24)
    cpu_load = settings.thresholds.get("cpu_load", 90)

    connection = connect(settings)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "select id, datacenter, cpu, ram, updated_at from hosts order by id"
            )
            raw_hosts = cursor.fetchall()

            cursor.execute(
                "select id, name, host_id, vm_id, service_group, "
                "cpu, ram, last_active_at "
                "from nodes order by id"
            )
            raw_nodes = cursor.fetchall()

            cursor.execute("select source, target, traffic from edges")
            edges = cursor.fetchall()

            # generated_at берём из той же базы, что и остальные времена — но
            # сразу в UTC (`at time zone 'utc'`), а не в поясе сессии: иначе на
            # базе в +10 метка уехала бы на 10 часов. Так карта верно считает
            # «молчит N часов» (разница last_active_at и generated_at).
            cursor.execute("select now() at time zone 'utc'")
            generated_dt = cursor.fetchone()[0]

            # Строки hosts/nodes в том же виде, что раньше читали из базы (со
            # статусом на своём месте), но статус выводим, а не читаем из колонки.
            # Времена из базы (timestamptz) приводим к наивному UTC — под пару к
            # generated_dt. Строка hosts из 6 полей: шестое — updated_at, из него
            # compute_alerts выводит created_at тревоги host_down (+ dead_hours).
            hosts = []
            for row in raw_hosts:
                updated = _as_utc_naive(row[4])
                hosts.append(
                    (row[0], row[1], derive_status(updated, generated_dt, dead_hours),
                     row[2], row[3], updated)
                )
            nodes = [
                (
                    row[0], row[1], row[2], row[3], row[4], row[5], row[6],
                    derive_status(_as_utc_naive(row[7]), generated_dt, dead_hours),
                    _as_utc_naive(row[7]),
                )
                for row in raw_nodes
            ]

            # История замеров нужна compute_alerts только целям выше порога CPU
            # (hot_targets): там из неё выводится created_at тревоги cpu_load.
            # Читаем по одной такой цели — индекс (target_type, target_id,
            # measured_at) отдаёт только её строки, окно то же: не старше
            # dead_hours. Раньше одним запросом читались ВСЕ замеры всех целей за
            # сутки каждые 5 с — с замерами контейнеров на 2-3 тыс. узлов это
            # десятки миллионов строк на каждый цикл выгрузки.
            measurements = {}
            for target_type, target_id in hot_targets(hosts, nodes, cpu_load):
                cursor.execute(
                    "select cpu, measured_at from measurements "
                    "where target_type = %s and target_id = %s "
                    "and measured_at >= now() - make_interval(hours => %s) "
                    "order by measured_at asc",
                    (target_type, target_id, dead_hours),
                )
                rows = cursor.fetchall()
                if rows:
                    measurements[(target_type, target_id)] = [
                        (_as_utc_naive(row[1]), row[0]) for row in rows
                    ]
    finally:
        connection.close()

    # Тревоги считаем здесь же, в момент выгрузки, из только что прочитанных
    # данных и тех же порогов thresholds, что попадут в файл. Поэтому числа в
    # тексте тревог не могут разойтись с порогами.
    # cycle_sec — настоящий интервал опроса сборщика (INTERVAL_SEC): по нему видно,
    # где сборщик замолчал и отрезок высокой загрузки начался заново. Без него compute_alerts
    # возьмёт умолчание 5 с, и на интервале 30 с каждый замер выглядел бы разрывом.
    alerts = compute_alerts(
        hosts, nodes, measurements, settings.thresholds, generated_dt,
        cycle_sec=settings.collector_interval_sec,
    )

    return build_state(
        settings.thresholds, hosts, nodes, edges, alerts, format_time(generated_dt)
    )
