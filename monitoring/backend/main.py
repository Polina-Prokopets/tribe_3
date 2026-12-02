from datetime import datetime, timezone

from fastapi import FastAPI, Request

# Приложение FastAPI — это и есть наш сервер.
app = FastAPI(title="Monitoring backend", version="0.1.0")


@app.post("/api/metrics")
async def receive_metrics(request: Request) -> dict:
    """Принимает любой JSON, печатает его в консоль сервера и подтверждает приём."""
    data = await request.json()  # читаем тело запроса как JSON (любой структуры)
    print(data)                  # печатаем в консоль сервера
    return {"status": "ok"}


@app.get("/api/state")
async def get_state() -> dict:
    """Заглушка: возвращает пример файла состояния для проверки ручки."""
    return {
        "cpu_load": 42,
        "status": "active",
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
