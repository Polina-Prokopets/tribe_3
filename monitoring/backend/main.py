"""main.py — сервер FastAPI.

Принимает метрики от агентов (POST /api/metrics) и отдаёт состояние
(GET /api/state). Файл состояния пишет фоновый поток из exporter.py: он
крутится рядом с сервером и не мешает API отвечать.
"""

import json
import threading
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from config import Settings
from db import fetch_host_metrics, parse_measurement, save_measurement
from events import EVENT_LOG
from exporter import exporter_loop
from state import empty_state

settings = Settings()

# Последний успешно собранный снапшот (или загруженный с диска при старте).
# None — «удачного чтения базы ещё не было» (и снапшота на диске нет).
latest_state = None

# «База недоступна»: true, если последняя попытка выгрузки не удалась. Ставит
# фоновый экспортер (remember_state / remember_failure). Пока база ни разу не
# падала — false, и при пустом latest_state GET /api/state отдаёт пустой валидный
# файл (живая пустая база), а не маскирует аварию пустотой (решение 09.12).
db_unavailable = False

# Флажок остановки фонового потока: поднимаем при выключении сервера.
stop_event = threading.Event()


def load_last_state():
    """Если state.json уже лежит на диске с прошлого запуска, берём его в память.

    Так API сразу отвечает последним известным состоянием, а не пустым файлом.
    Файл мы пишем атомарно, поэтому он либо целый, либо (если его правили руками
    и сломали) его отбрасываем и отдаём пустой валидный.
    """
    global latest_state
    try:
        with open(settings.state_path, encoding="utf-8") as file:
            data = json.load(file)
    except (OSError, json.JSONDecodeError):
        latest_state = None
        return
    latest_state = data if _looks_like_state(data) else None


def _looks_like_state(data):
    """Минимальная проверка файла состояния перед тем, как отдать его API.

    Полную проверку по КОНТРАКТ.md (contract_check) в рантайм не тянем — это код
    тестов. Здесь проверяем форму и «свой» ли это файл: объект, schema_version 1,
    source = real (мок от генератора не должен выдаваться за живое состояние),
    списки hosts/nodes/edges/alerts и числовые пороги thresholds, включая cpu_load.
    Иначе в latest_state попадал бы оставшийся с прошлых опытов state.json —
    версии до v0.5 (без cpu_load) или мок — и API отдавал бы его с кодом 200
    как последний снапшот бэкенда, хотя база могла быть недоступна.
    """
    if not isinstance(data, dict):
        return False
    if data.get("schema_version") != 1 or data.get("source") != "real":
        return False
    if not all(
        isinstance(data.get(field), list)
        for field in ("hosts", "nodes", "edges", "alerts")
    ):
        return False
    thresholds = data.get("thresholds")
    if not isinstance(thresholds, dict):
        return False
    return all(
        isinstance(thresholds.get(key), (int, float))
        and not isinstance(thresholds.get(key), bool)
        for key in ("dead_hours", "cpu_load", "traffic_warn", "traffic_crit")
    )


def remember_state(state):
    """Кладёт свежее состояние в память и снимает флаг «база недоступна».

    Успешная выгрузка означает: база жива. Простое присваивание целого словаря —
    безопасно: читатель увидит либо старый словарь, либо новый, но никогда
    «словарь наполовину».
    """
    global latest_state, db_unavailable
    latest_state = state
    db_unavailable = False


def remember_failure():
    """Запоминает, что выгрузка не удалась: база недоступна.

    Снапшот не трогаем — пока база не оживёт, GET /api/state продолжит отдавать
    последний удачный, а при его отсутствии ответит 503 (решение 09.12).
    """
    global db_unavailable
    db_unavailable = True


@asynccontextmanager
async def lifespan(app):
    """Запускает фоновую выгрузку при старте и останавливает её при выключении."""
    load_last_state()

    # Отдельный поток: база и диск — медленные операции, они не должны
    # блокировать event loop, иначе API перестанет отвечать (требование карточки).
    thread = threading.Thread(
        target=exporter_loop,
        args=(settings, stop_event, remember_state),
        kwargs={"on_failure": remember_failure},
        daemon=True,
    )
    thread.start()

    yield

    # Просим поток закончить цикл и ждём, но не вечно (поток daemon, на выход не влияет).
    stop_event.set()
    thread.join(timeout=settings.interval_sec + 1)


app = FastAPI(title="Monitoring backend", version="0.2.0", lifespan=lifespan)

# CORS: разрешаем браузеру читать ответы API со страницы на другом адресе.
# Зачем: журнал аварий на дашборде открывается с file:// или с порта Vite —
# без этих заголовков браузер блокирует ответ, хотя сервер отвечает 200.
# Правка согласована с владельцем зоны (Ананьева), запись в ЖУРНАЛ 08.12.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
    # Чтобы браузер на другом адресе (file://, порт Vite) мог прочитать заголовок
    # пометки устаревших данных X-State-Stale: без expose_headers CORS его скрывает.
    expose_headers=["X-State-Stale"],
)


@app.post("/api/metrics")
async def receive_metrics(request: Request):
    """Принимает замер от агента и раскладывает его по таблицам базы.

    Разбор — по разделу «Вход: POST /api/metrics» КОНТРАКТ.md. Битый замер
    (нет host_id, кривое время) — 400 с понятным текстом: это ошибка клиента.
    База недоступна или замер не записался — 503: агент увидит ошибку и
    продолжит цикл, а не решит, что всё записалось. Успех — 200 ok.
    """
    try:
        data = await request.json()
    except (json.JSONDecodeError, UnicodeDecodeError):
        # Не UTF-8 тело Starlette тоже пробует разобрать как JSON и падает
        # UnicodeDecodeError — это такая же ошибка клиента, как битый JSON.
        return JSONResponse(status_code=400, content={"detail": "тело запроса не JSON"})

    try:
        measurement = parse_measurement(data)
    except ValueError as error:
        return JSONResponse(status_code=400, content={"detail": str(error)})

    try:
        # save_measurement — блокирующий ввод-вывод (сеть до базы, до 3 сек при
        # недоступности). Гоняем в отдельном потоке, чтобы не замораживать event
        # loop: пока этот запрос ждёт базу, GET /api/state должен отвечать.
        # Выгрузку в фоновый поток мы вынесли по той же причине.
        await run_in_threadpool(save_measurement, settings, measurement)
    except Exception as error:
        print(f"[metrics] замер от {measurement['host_id']} не записан: {error}")
        return JSONResponse(status_code=503, content={"detail": "база недоступна"})

    return {"status": "ok"}


@app.get("/api/state")
async def get_state(response: Response):
    """Отдаёт состояние по правилу из РЕШЕНИЯ.md 09.12 (честный 503).

    Есть снапшот (живая база или последний удачный при упавшей) — отдаём его с
    200. Снапшота нет и база недоступна — 503: мониторинг не должен маскировать
    собственную аварию пустым файлом. Пустой валидный файл — только когда база
    жива и данных в ней пока нет (чтение ещё ни разу не удалось).

    Если база недоступна, а отдаётся последний снапшот, ставим заголовок
    X-State-Stale: 1 — дашборд покажет пометку «Данные устарели», а не выдаст
    старое состояние за свежее (расхождение 3 из docs/ТЕСТИРОВАНИЕ.md). Это
    заголовок, а не поле JSON: формат файла состояния (КОНТРАКТ.md) не меняется.
    """
    if latest_state is not None:
        if db_unavailable:
            response.headers["X-State-Stale"] = "1"
        return latest_state
    if db_unavailable:
        return JSONResponse(status_code=503, content={"detail": "база недоступна"})
    return empty_state(settings.thresholds)


# Лимит точек для вкладки «Нагрузка» (карточка «API истории замеров сервера»).
# Потолок — 2000 точек: при реальном цикле сборщика ~8 с (sleep 5 + docker ps/stats)
# это ~4,5 часа истории. График на дашборде — оперативный инструмент на смену/демо,
# а не архив: вся история целиком лежит в таблице measurements и не теряется, но
# отдавать её всю (сутки ≈ 11 тыс. точек) в JSON каждые 15 с тяжело и браузеру,
# и сети. Выбор периода с прореживанием по корзинам — отдельная задача.
METRICS_DEFAULT_LIMIT = 60
METRICS_MAX_LIMIT = 2000


@app.get("/api/hosts/{host_id}/metrics")
async def get_host_metrics(host_id: str, limit: int = METRICS_DEFAULT_LIMIT):
    """Отдаёт историю замеров сервера для графика вкладки «Нагрузка».

    Внутренний API дашборда: карта его не читает, поэтому КОНТРАКТ.md не меняем.
    Формат зафиксирован в карточке: {host_id, points: [{measured_at, cpu, ram},
    ...]} — от старых точек к новым, до limit последних (по умолчанию 60,
    не больше METRICS_MAX_LIMIT = 2000). Время —
    строка UTC YYYY-MM-DDTHH:MM:SS (format_time), cpu/ram без замера — null.
    Замеров нет — 200 с пустым списком (это не ошибка, а пустой график). База
    недоступна — 503: дашборд покажет ошибку, а не пустой график.
    """
    if limit < 1 or limit > METRICS_MAX_LIMIT:
        return JSONResponse(
            status_code=400,
            content={"detail": f"limit должен быть от 1 до {METRICS_MAX_LIMIT}"},
        )

    try:
        # Чтение из базы — блокирующий ввод-вывод, как приём метрик: гоняем в
        # отдельном потоке, чтобы не замораживать event loop.
        points = await run_in_threadpool(fetch_host_metrics, settings, host_id, limit)
    except Exception as error:
        print(f"[metrics] история замеров {host_id} не прочитана: {error}")
        return JSONResponse(status_code=503, content={"detail": "база недоступна"})

    return {"host_id": host_id, "points": points}


@app.get("/api/events")
async def get_events() -> dict:
    """Лента событий: что произошло, а не что болит сейчас. Новые сверху.

    Живёт в памяти процесса: события появляются, когда экспортер видит переход
    тревоги (появилась -> raised, исчезла -> cleared). После перезапуска бэкенда
    лента начинается заново - в БД события не пишутся (ограничение карточки).
    """
    return EVENT_LOG.snapshot()
