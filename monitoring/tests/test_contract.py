"""Тесты минимальной проверки файла состояния по КОНТРАКТ.md v0.3.

Эти тесты гоняет CI на каждый пуш. Они не требуют базы и докера:
проверяют только сам файл состояния и его поля.
"""

import copy
import json
from pathlib import Path

import pytest

import contract_check

FIXTURES = Path(__file__).parent / "fixtures"


@pytest.fixture
def valid_state():
    """Готовый правильный файл состояния из фикстур - база для тестов ниже."""
    data, errors = contract_check.load_state(FIXTURES / "state_ok.json")
    assert errors == [], errors
    return data


def test_valid_file_has_no_errors(valid_state):
    """Правильный файл проходит проверку без единой ошибки."""
    assert contract_check.check_state(valid_state) == []


def test_dead_node_with_nulls_and_unknown_status_are_ok(valid_state):
    """null вместо метрик и статус unknown допустимы: "нет данных" - не ошибка."""
    statuses = {node["id"]: node["status"] for node in valid_state["nodes"]}
    assert statuses == {"web-1": "active", "cache-1": "dead", "auth-1": "unknown"}
    assert contract_check.check_state(valid_state) == []


def test_broken_json_is_reported_without_crash():
    """Битый JSON даёт понятную ошибку, а не падение программы."""
    data, errors = contract_check.load_state(FIXTURES / "state_broken.json")
    assert data is None
    assert errors and "битый JSON" in errors[0]


def test_empty_file_is_reported_without_crash():
    """Пустой файл - тоже ошибка, но программа жива."""
    data, errors = contract_check.load_state(FIXTURES / "state_empty.json")
    assert data is None
    assert errors


def test_missing_file_is_reported_without_crash():
    """Несуществующий файл не роняет проверку."""
    data, errors = contract_check.load_state(FIXTURES / "нет_такого_файла.json")
    assert data is None
    assert "не найден" in errors[0]


def test_not_an_object_is_reported():
    """Файл-список вместо объекта {...} отсекается понятной ошибкой."""
    assert contract_check.check_state([]) == ["файл целиком должен быть объектом JSON {...}"]


def test_unknown_status_is_error(valid_state):
    """Статус вне active/dead/unknown - ошибка (карта не знает, как такое рисовать)."""
    broken = copy.deepcopy(valid_state)
    broken["nodes"][0]["status"] = "up"
    errors = contract_check.check_state(broken)
    assert any("nodes[0].status" in error for error in errors)


def test_cpu_over_hundred_is_error(valid_state):
    """CPU - процент, 150 вместо 15 - ошибка, иначе график врёт."""
    broken = copy.deepcopy(valid_state)
    broken["hosts"][0]["cpu"] = 150
    errors = contract_check.check_state(broken)
    assert any("hosts[0].cpu" in error for error in errors)


def test_node_without_known_host_is_error(valid_state):
    """Узел обязан ссылаться на сервер, который есть в hosts."""
    broken = copy.deepcopy(valid_state)
    broken["nodes"][0]["host_id"] = "server-404"
    errors = contract_check.check_state(broken)
    assert any("host_id" in error for error in errors)


def test_edge_to_unknown_node_is_error(valid_state):
    """Связь на несуществующий узел - ошибка."""
    broken = copy.deepcopy(valid_state)
    broken["edges"][0]["target"] = "no-such-node"
    errors = contract_check.check_state(broken)
    assert any("edges[0].target" in error for error in errors)


def test_alert_about_unknown_node_is_error(valid_state):
    """Тревога о узле, которого нет в файле, - ошибка: карта не найдёт цель."""
    broken = copy.deepcopy(valid_state)
    broken["alerts"][0]["target_id"] = "cache-404"
    errors = contract_check.check_state(broken)
    assert any("target_id" in error for error in errors)


def test_missing_dead_hours_is_error(valid_state):
    """Порог мёртвого узла живёт в файле: без него карта не сможет посчитать "молчит N ч"."""
    broken = copy.deepcopy(valid_state)
    del broken["thresholds"]["dead_hours"]
    errors = contract_check.check_state(broken)
    assert any("dead_hours" in error for error in errors)


def test_missing_cpu_load_is_error(valid_state):
    """Порог высокой загрузки обязателен по КОНТРАКТ v0.5: без него бэкенд не знает, когда тревожить."""
    broken = copy.deepcopy(valid_state)
    del broken["thresholds"]["cpu_load"]
    errors = contract_check.check_state(broken)
    assert any("cpu_load" in error for error in errors)


def test_cpu_load_above_hundred_is_error(valid_state):
    """Порог выше 100% недостижим: тревога cpu_load не сработала бы никогда."""
    broken = copy.deepcopy(valid_state)
    broken["thresholds"]["cpu_load"] = 150
    errors = contract_check.check_state(broken)
    assert any("cpu_load" in error for error in errors)


def test_inverted_traffic_thresholds_are_error(valid_state):
    """traffic_warn больше traffic_crit: ступень «средняя» недостижима — ошибка."""
    broken = copy.deepcopy(valid_state)
    broken["thresholds"]["traffic_warn"] = 60000000
    broken["thresholds"]["traffic_crit"] = 50000000
    errors = contract_check.check_state(broken)
    assert any("traffic_warn" in error for error in errors)


def test_wrong_schema_version_is_error(valid_state):
    """Другая версия формата - понятная ошибка, а не тихая путаница."""
    broken = copy.deepcopy(valid_state)
    broken["schema_version"] = 2
    errors = contract_check.check_state(broken)
    assert any("schema_version" in error for error in errors)


def test_duplicated_node_id_is_error(valid_state):
    """Повтор id узла ломает связи: ищем именно это."""
    broken = copy.deepcopy(valid_state)
    broken["nodes"].append(copy.deepcopy(broken["nodes"][0]))
    errors = contract_check.check_state(broken)
    assert any("повторяется" in error for error in errors)


def test_edges_and_alerts_are_optional(valid_state):
    """Без edges и alerts файл валиден: у реальных агентов связей может не быть."""
    without = copy.deepcopy(valid_state)
    del without["edges"]
    del without["alerts"]
    assert contract_check.check_state(without) == []


def test_iso_time_format_is_checked(valid_state):
    """Время не по ISO 8601 отсекается: иначе карта не посчитает "молчит N часов"."""
    broken = copy.deepcopy(valid_state)
    broken["nodes"][0]["last_active_at"] = "29.11.2026 12:00"
    errors = contract_check.check_state(broken)
    assert any("last_active_at" in error for error in errors)

@pytest.mark.parametrize("bad_time", [
    "2026-11-29",                  # дата без времени
    "2026-11-29T12:00:30+03:00",   # сдвиг часового пояса
    "2026-11-29T12:00:30Z",        # UTC-метка времени
    "2026-11-29T12:00:30.123",     # доли секунды
    "2026-11-29 12:00:30",         # пробел вместо буквы T
    "2026-13-45T12:00:30",         # месяц 13 и день 45 не существуют
])
def test_time_outside_format_is_error(valid_state, bad_time):
    """Разрешён ровно YYYY-MM-DDTHH:MM:SS: всё остальное ломает счёт "молчит N часов"."""
    broken = copy.deepcopy(valid_state)
    broken["nodes"][0]["last_active_at"] = bad_time
    errors = contract_check.check_state(broken)
    assert any("last_active_at" in error for error in errors), errors


def test_time_in_contract_format_is_ok():
    """Ровно формат контракта проходит, а None по-прежнему значит "данных нет"."""
    assert contract_check.is_time("2026-11-29T12:00:30") is True
    assert contract_check.is_time(None) is True
