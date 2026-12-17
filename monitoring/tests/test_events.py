"""Тесты журнала событий (GET /api/events).

Проверяем главное правило карточки: событие появляется только на переходе.
Живая тревога не должна писать новое событие каждые 5 секунд (иначе лента
пухнет по 240 записей в час), а на старте не должно быть ложной пачки «снята».
База и Docker тесту не нужны - это чистая логика в памяти.
"""

import sys
from pathlib import Path

import pytest

# events.py лежит в backend/: подкладываем папку в путь, чтобы импорт работал
# и в CI (pytest monitoring/tests), и локально.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from events import EventLog, alert_key  # noqa: E402  (импорт после правки sys.path)


def make_alert(target_id="api-1", alert_type="node_dead", target_type="node", message="молчит больше 24 ч"):
    """Тревога в том виде, в каком её отдаёт state.py (поле alerts в файле)."""
    return {
        "target_type": target_type,
        "target_id": target_id,
        "type": alert_type,
        "created_at": "2026-12-12T10:00:00",
        "message": message,
    }


def test_appeared_alert_creates_one_event():
    """Первое появление тревоги - ровно одно событие raised."""
    log = EventLog()
    fresh = log.observe([make_alert()])

    assert len(fresh) == 1
    assert fresh[0]["kind"] == "raised"
    assert fresh[0]["target_id"] == "api-1"
    assert fresh[0]["type"] == "node_dead"


def test_living_alert_does_not_create_new_events():
    """Пока тревога жива, повторные выгрузки не пишут событий (дедупликация)."""
    log = EventLog()
    log.observe([make_alert()])

    for _ in range(5):
        assert log.observe([make_alert()]) == []

    assert len(log.snapshot()["events"]) == 1


def test_no_false_cleared_on_start():
    """На старте процесс ничего живым не видел - пачки «снята» быть не должно."""
    log = EventLog()
    assert log.observe([]) == []
    assert log.snapshot()["events"] == []


def test_disappeared_alert_creates_cleared_event():
    """Тревога исчезла - одно событие cleared по тому же ключу."""
    log = EventLog()
    log.observe([make_alert()])
    fresh = log.observe([])

    assert len(fresh) == 1
    assert fresh[0]["kind"] == "cleared"
    assert fresh[0]["target_id"] == "api-1"


def test_different_alerts_are_separate_events():
    """Две разные тревоги - два события; снятие одной не трогает вторую."""
    log = EventLog()
    log.observe([make_alert("api-1"), make_alert("web-2")])

    fresh = log.observe([make_alert("web-2")])

    assert [event["kind"] for event in fresh] == ["cleared"]
    assert fresh[0]["target_id"] == "api-1"


def test_same_target_with_other_alert_type_is_other_event():
    """Ключ включает тип тревоги: cpu_load и node_dead на одном узле - разные события."""
    log = EventLog()
    log.observe([make_alert(alert_type="node_dead")])
    fresh = log.observe([make_alert(alert_type="node_dead"), make_alert(alert_type="cpu_load")])

    assert len(fresh) == 1
    assert fresh[0]["type"] == "cpu_load"


def test_snapshot_returns_newest_first():
    """В ответе новые события сверху: так их читает экран."""
    log = EventLog()
    log.observe([make_alert("api-1")])
    log.observe([make_alert("api-1"), make_alert("web-2")])

    events = log.snapshot()["events"]

    assert events[0]["target_id"] == "web-2"
    assert events[-1]["target_id"] == "api-1"


def test_limit_keeps_only_last_events():
    """Память не растёт бесконечно: храним только последние limit событий."""
    log = EventLog(limit=2)
    for index in range(5):
        log.observe([make_alert(f"node-{index}")])

    events = log.snapshot()["events"]

    assert len(events) == 2
    assert [event["target_id"] for event in events] == ["node-4", "node-3"]


def test_event_has_fields_of_card_format():
    """Поля события - ровно те, что зафиксированы в карточке (интерфейс для вкладки)."""
    log = EventLog()
    event = log.observe([make_alert()])[0]

    assert set(event) == {"id", "at", "kind", "type", "target_type", "target_id", "message"}
    # Время - строка контракта: без долей секунды, без смещения, UTC.
    assert len(event["at"]) == 19 and event["at"][4] == "-" and event["at"][10] == "T"


def test_alert_key_ignores_time_and_message():
    """Ключ не зависит от времени и текста: иначе та же тревога считалась бы новой."""
    first = make_alert()
    second = dict(first, created_at="2026-12-12T23:59:59", message="другой текст")

    assert alert_key(first) == alert_key(second)


def test_snapshot_has_generated_at():
    """Ответ API содержит generated_at - по нему экран показывает «когда обновлено»."""
    log = EventLog()
    assert set(log.snapshot()) == {"generated_at", "events"}


def test_event_id_differs_for_raised_and_cleared_in_same_second(monkeypatch):
    """Снята и поднята одна тревога в одну секунду - id разные (kind в ключе).

    Проверка правки id в events.py: без kind React-key у двух событий совпал бы.
    """
    import events as events_module

    monkeypatch.setattr(events_module, "utc_now", lambda: "2026-12-13T10:00:00")
    log = EventLog()
    raised = log.observe([make_alert()])[0]
    cleared = log.observe([])[0]

    assert raised["kind"] == "raised" and cleared["kind"] == "cleared"
    assert raised["id"] != cleared["id"]


def test_cleared_event_takes_latest_message_of_live_alert():
    """Текст живой тревоги обновился (cpu_load 91% -> 97%) — «снята» несёт свежий текст."""
    log = EventLog()
    log.observe([make_alert(alert_type="cpu_load", message="загрузка CPU 91% выше 90%")])
    log.observe([make_alert(alert_type="cpu_load", message="загрузка CPU 97% выше 90%")])
    fresh = log.observe([])

    assert len(fresh) == 1
    assert fresh[0]["kind"] == "cleared"
    assert fresh[0]["message"] == "загрузка CPU 97% выше 90%"
