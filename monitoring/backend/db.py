"""db.py — берёт состояние системы из базы PostgreSQL.

Драйвер psycopg подключаем необязательно: если он не установлен, модуль
не падает при импорте, а fetch_state() поднимет понятную ошибку. Её перехватит
цикл выгрузки и продолжит работу — API при этом живёт.
"""

from state import build_state, format_time

try:
    import psycopg
except ImportError:
    # psycopg не установлен: сервер стартует и без него, выгрузка просто не работает.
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


def fetch_state(settings):
    """Читает из базы hosts/nodes/edges/alerts и собирает словарь состояния.

    Открывает своё подключение на каждый вызов и закрывает его в конце:
    выгрузка идёт раз в несколько секунд, держать соединение открытым незачем.
    """
    connection = connect(settings)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "select id, datacenter, status, cpu, ram from hosts order by id"
            )
            hosts = cursor.fetchall()

            cursor.execute(
                "select id, name, host_id, vm_id, service_group, "
                "cpu, ram, status, last_active_at "
                "from nodes order by id"
            )
            nodes = cursor.fetchall()

            cursor.execute("select source, target, traffic from edges")
            edges = cursor.fetchall()

            cursor.execute(
                "select target_type, target_id, type, created_at, message "
                "from alerts order by created_at"
            )
            alerts = cursor.fetchall()

            # generated_at берём из той же базы, что и остальные времена:
            # тогда все метки в файле посчитаны одними часами, и карта верно
            # считает «молчит N часов» (разница last_active_at и generated_at).
            cursor.execute("select now()")
            generated_at = format_time(cursor.fetchone()[0])
    finally:
        connection.close()

    return build_state(settings.thresholds, hosts, nodes, edges, alerts, generated_at)
