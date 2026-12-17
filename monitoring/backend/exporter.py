"""exporter.py — атомарная запись state.json и фоновый цикл выгрузки.

Атомарность: пишем во временный файл в той же папке, потом одним движением
(os.replace) подменяем им настоящий. Читатель в любой момент видит либо старый,
либо новый файл целиком — никогда «половину данных».
"""

import json
import os
import tempfile
import time

from db import fetch_state
from events import EVENT_LOG


def write_state_atomic(state, path):
    """Записывает state.json атомарно: временный файл + переименование."""
    directory = os.path.dirname(os.path.abspath(path)) or "."
    # Папку создаём на всякий случай: вдруг в конфиге указан путь в несуществующую.
    os.makedirs(directory, exist_ok=True)

    # mkstemp создаёт временный файл в ТОЙ ЖЕ папке, что и сам state.json.
    # Это важно: os.replace атомарен только внутри одной файловой системы.
    fd, tmp_path = tempfile.mkstemp(prefix=".state-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            # ensure_ascii=False — кириллица в сообщениях тревог идёт как есть.
            json.dump(state, file, ensure_ascii=False, indent=2)
            file.write("\n")
            file.flush()
            # fsync гарантирует, что данные реально легли на диск до переименования.
            os.fsync(file.fileno())
        # mkstemp создаёт файл с правами 0600 (только владелец). Для state.json это
        # лишнее: на Linux-хосте файл, записанный контейнером от root, не прочитал бы
        # http.server карты обычного пользователя. Ставим 0644 явно (chmod не зависит
        # от umask; на Windows меняется только флаг «только чтение»).
        os.chmod(tmp_path, 0o644)
        # Атомарная замена: на Linux и Windows читатель не увидит промежуточный файл.
        _replace_with_retry(tmp_path, path)
    except BaseException:
        # Что-то пошло не так — убираем за собой временный файл.
        try:
            os.remove(tmp_path)
        except OSError:
            pass
        raise


def _replace_with_retry(tmp_path, path, attempts=3, delay=0.1):
    """Заменяет файл с повтором: Windows изредка не отдаёт файл под замену,
    если его прямо сейчас читает другой процесс (карта в цикле)."""
    for attempt in range(attempts):
        try:
            os.replace(tmp_path, path)
            return
        except OSError:
            if attempt == attempts - 1:
                raise
            time.sleep(delay)


def exporter_loop(settings, stop_event, on_success=None, fetch=None, on_failure=None):
    """Фоновый цикл: раз в interval_sec собирает состояние и пишет файл.

    stop_event — флажок остановки (сервер гасит его при выключении).
    on_success — функция, которую зовём после удачной записи, чтобы API мог
    отдавать свежее состояние из памяти. on_failure — только когда НЕ читается
    база: чтобы API запомнил «база недоступна» и отдал честный 503 (карточка
    «честный 503»). Сбой записи файла базой не считается — on_failure не зовём.
    fetch подменяется в тестах, чтобы проверить цикл без реальной базы.
    """
    if fetch is None:
        fetch = fetch_state

    while not stop_event.is_set():
        try:
            state = fetch(settings)                      # читаем базу
        except Exception as error:
            # База недоступна — API должен отдать честный 503, а не маскировать
            # аварию пустым файлом.
            print(f"[exporter] чтение базы не удалось: {error}")
            if on_failure is not None:
                on_failure()                             # запоминаем «база недоступна»
        else:
            try:
                write_state_atomic(state, settings.state_path)  # атомарно пишем файл
            except Exception as error:
                # Файл не записался (нет прав, кривой STATE_PATH) — база при этом
                # жива. «база недоступна» НЕ ставим: иначе API соврёт 503, а дело
                # в пути файла, а не в базе. Свежее состояние в память тоже не
                # кладём — файл на диске остался старым, карта и API разошлись бы.
                print(f"[exporter] запись state.json не удалась: {error}")
            else:
                # Журнал событий: сравниваем тревоги с прошлым циклом. Считаем только
                # после удачной записи файла, чтобы событие не появлялось, когда
                # выгрузка сорвалась и тревоги фактически не пересчитывались.
                # Сбой журнала или on_success не должен ронять цикл: файл уже
                # записан, база жива (on_failure не зовём), следующий цикл повторит.
                try:
                    EVENT_LOG.observe(state.get("alerts") or [])
                    if on_success is not None:
                        on_success(state)                # отдаём свежее состояние API
                except Exception as error:
                    print(f"[exporter] журнал событий/кэш не обновились: {error}")
        # Ждём interval_sec, но просыпаемся сразу при остановке (без полного сна).
        stop_event.wait(timeout=settings.interval_sec)
