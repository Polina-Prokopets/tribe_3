from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware

# Приложение FastAPI — это и есть наш сервер.
app = FastAPI(title="Monitoring backend", version="0.1.0")

# CORS: разрешаем браузеру читать ответы API со страницы на другом адресе.
# Зачем: журнал аварий на дашборде открывается с file:// или с порта Vite —
# без этих заголовков браузер блокирует ответ, хотя сервер отвечает 200.
# Правка согласована с владельцем зоны (Ананьева), запись в ЖУРНАЛ 08.12.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)

# Статический валидный пример файла состояния (КОНТРАКТ.md v0.3).
# Позже заменим на чтение файла/данные генератора Тимофея.
STATE_EXAMPLE = {
    "schema_version": 1,
    "generated_at": "2026-11-29T12:00:30",
    "source": "mocks",
    "thresholds": {"dead_hours": 24, "traffic_warn": 10000000, "traffic_crit": 50000000, "cpu_hot": 90},
    "hosts": [
        {"id": "server-1", "datacenter": "dc-1", "status": "active", "cpu": 38, "ram": 55},
        {"id": "server-2", "datacenter": "dc-1", "status": "dead", "cpu": None, "ram": None},
    ],
    "nodes": [
        {
            "id": "web-1", "name": "web-1", "host_id": "server-1", "vm_id": "vm-11",
            "service_group": "web", "cpu": 42, "ram": 61, "status": "active",
            "last_active_at": "2026-11-29T12:00:00",
        },
        {
            "id": "cache-1", "name": "cache-1", "host_id": "server-2", "vm_id": "vm-21",
            "service_group": "db", "cpu": None, "ram": None, "status": "dead",
            "last_active_at": "2026-11-28T10:15:00",
        },
    ],
    "edges": [
        {"source": "web-1", "target": "cache-1", "traffic": 24000000},
    ],
    "alerts": [
        {
            "target_type": "node", "target_id": "cache-1", "type": "node_dead",
            "created_at": "2026-11-29T10:20:00", "message": "молчит больше 24 ч",
        },
    ],
}


@app.post("/api/metrics")
async def receive_metrics(request: Request) -> dict:
    """Принимает любой JSON, печатает его в консоль сервера и подтверждает приём."""
    data = await request.json()  # читаем тело запроса как JSON (любой структуры)
    print(data)                  # печатаем в консоль сервера
    return {"status": "ok"}


@app.get("/api/state")
async def get_state() -> dict:
    """Возвращает статический валидный пример файла состояния по КОНТРАКТ.md v0.3."""
    return STATE_EXAMPLE
