"""events.py - журнал событий: что произошло, а не что болит сейчас.

Хранится в памяти процесса: экспортер на каждой выгрузке сравнивает свежий
список тревог с предыдущим и записывает событие только на переходе -
тревога появилась (raised) или исчезла (cleared). Пока тревога жива,
новых событий нет: иначе лента пухла бы по 240 записей в час.

Файл добавлен в зону backend по разрешению тимлида (12.12), запись в ЖУРНАЛ.md.
"""

import threading
from datetime import datetime, timezone

# Сколько последних событий отдаём и храним. Больше не нужно: лента для экрана.
EVENT_LIMIT = 500

# Поля тревоги, по которым понимаем, что это «та же самая» тревога.
# Ключ дедупликации: пока (target_type, target_id, type) не меняется - тревога жива.
KEY_FIELDS = ("target_type", "target_id", "type")


def alert_key(alert):
    """Ключ тревоги для дедупликации: о ком и о чём, без времени."""
    return tuple(alert.get(field) for field in KEY_FIELDS)


def utc_now():
    """Момент перехода в формате контракта: UTC, без долей секунды и без смещения."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")


class EventLog:
    """Лента событий в памяти процесса, безопасная для фонового потока и API."""

    def __init__(self, limit=EVENT_LIMIT):
        self.limit = limit
        self.events = []          # новые в конце, при выдаче переворачиваем
        self.active = {}          # ключ тревоги -> сама тревога; что видели живым
        self.lock = threading.Lock()

    def observe(self, alerts):
        """Сравнить свежий список тревог с предыдущим и записать переходы.

        Возвращает список новых событий этого цикла (для тестов и логов).
        """
        now = utc_now()
        current = {alert_key(a): a for a in alerts}
        fresh = []

        with self.lock:
            # Снятые: только те, что этот процесс видел живыми. Иначе на старте
            # все текущие тревоги дали бы ложную пачку «снята».
            for key, alert in list(self.active.items()):
                if key not in current:
                    fresh.append(self._event(alert, "cleared", now))
                    del self.active[key]

            # Новые: переход из «нет» в «есть». Живую тревогу тоже обновляем:
            # у host cpu_load текст с текущим % меняется от выгрузки к выгрузке, и
            # событие «снята» должно нести последний текст, а не первый.
            for key, alert in current.items():
                if key not in self.active:
                    fresh.append(self._event(alert, "raised", now))
                self.active[key] = alert

            self.events.extend(fresh)
            # Держим только последние limit событий, чтобы память не росла.
            if len(self.events) > self.limit:
                self.events = self.events[-self.limit:]

        return fresh

    def _event(self, alert, kind, at):
        """Собирает событие в формате ленты (набор полей — как в карточке)."""
        target_type, target_id, alert_type = alert_key(alert)
        return {
            # id стабилен и уникален: kind в ключе, чтобы «снята» и «поднята»
            # одной тревоги в одну секунду не слились в один id (React-key).
            "id": f"{target_type}:{target_id}:{alert_type}:{kind}:{at}",
            "at": at,
            "kind": kind,                       # raised | cleared
            "type": alert_type,                 # host_down | node_dead | cpu_load
            "target_type": target_type,         # host | node
            "target_id": target_id,
            "message": alert.get("message") or "",
        }

    def snapshot(self):
        """Ответ для GET /api/events: новые сверху, не больше limit."""
        with self.lock:
            events = list(reversed(self.events))
        return {"generated_at": utc_now(), "events": events}


# Один экземпляр на процесс: пишет экспортер, читает API.
EVENT_LOG = EventLog()
