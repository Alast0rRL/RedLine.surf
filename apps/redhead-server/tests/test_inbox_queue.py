"""Очередь inbox: выборка, курсор, отпечаток состояния и ack."""
from redhead.inbox.queue import (ack, attachment_path, change_state, list_pending,
                                 tg_messages_of)

RECEIVED = "2026-01-01T00:00:00+00:00"


async def add_message(db, mid, note, status="pending", chat_id=1):
    await db.execute(
        "INSERT INTO inbox_messages(id, chat_id, first_tg_message_id, kind, received_at, "
        "note_name, markdown, status) VALUES (?, ?, ?, 'text', ?, ?, ?, ?)",
        (mid, chat_id, mid, RECEIVED, note, f"# {note}", status),
    )


async def add_attachment(db, aid, inbox_id, position, local_path, status="ok"):
    await db.execute(
        "INSERT INTO inbox_attachments(id, inbox_id, position, kind, subfolder, file_name, "
        "size_bytes, sha256, local_path, status) VALUES (?, ?, ?, 'document', 'documents', ?, "
        "10, 'abc', ?, ?)",
        (aid, inbox_id, position, f"file-{aid}.pdf", local_path, status),
    )


async def test_list_pending_order_attachments_cursor_and_limit(db):
    await add_message(db, 3, "третья")
    await add_message(db, 1, "первая")
    await add_message(db, 2, "доставленная", status="delivered")
    await add_message(db, 4, "четвёртая")
    await add_message(db, 5, "пятая")
    await add_attachment(db, 11, 1, 2, "inbox/documents/second.pdf")
    await add_attachment(db, 12, 1, 1, "inbox/documents/first.pdf")
    await db.commit()

    items = await list_pending(db, 10)
    assert [i["id"] for i in items] == [1, 3, 4, 5]
    assert [i["note_name"] for i in items] == ["первая", "третья", "четвёртая", "пятая"]
    assert [(a["id"], a["subfolder"], a["size"], a["sha256"], a["status"])
            for a in items[0]["attachments"]] == [
        (12, "documents", 10, "abc", "ok"),
        (11, "documents", 10, "abc", "ok"),
    ]
    assert items[1]["attachments"] == []

    assert [i["id"] for i in await list_pending(db, 2)] == [1, 3]
    assert [i["id"] for i in await list_pending(db, 2, after_id=3)] == [4, 5]
    assert await list_pending(db, 10, after_id=5) == []


async def test_change_state_tracks_pending_and_dirty_dates(db):
    assert await change_state(db) == "0:0::0"
    await add_message(db, 7, "заметка")
    assert await change_state(db) == "7:1::0"

    await db.execute(
        "INSERT INTO daily_notes_dirty(date, status, version, changed_at) "
        "VALUES ('2026-01-02', 'dirty', 1, '2026-01-02T03:00:00+00:00')"
    )
    await db.commit()
    assert await change_state(db) == "7:1:2026-01-02T03:00:00+00:00:1"

    acked, missing = await ack(db, [7])
    assert (acked, missing) == ([7], [])
    assert await change_state(db) == "0:0:2026-01-02T03:00:00+00:00:1"

    await db.execute("UPDATE daily_notes_dirty SET status = 'synced' WHERE date = '2026-01-02'")
    await db.commit()
    assert await change_state(db) == "0:0::0"


async def test_tg_messages_of_groups_album_parts_by_chat(db):
    await add_message(db, 1, "альбом")
    await add_message(db, 2, "другая", chat_id=2)
    for mid, chat_id, inbox_id in [(10, 100, 1), (12, 200, 1), (11, 100, 1), (20, 100, 2)]:
        await db.execute(
            "INSERT INTO tg_updates(id, chat_id, tg_message_id, raw_json, received_at, inbox_id) "
            "VALUES (?, ?, ?, '{}', ?, ?)",
            (mid, chat_id, mid, RECEIVED, inbox_id),
        )
    await db.commit()

    assert await tg_messages_of(db, [1]) == {100: [10, 11], 200: [12]}
    assert await tg_messages_of(db, [1, 2]) == {100: [10, 11, 20], 200: [12]}
    assert await tg_messages_of(db, []) == {}


async def test_attachment_path_only_for_downloaded_files(db):
    await add_message(db, 1, "заметка")
    await add_attachment(db, 11, 1, 1, "inbox/documents/ok.pdf")
    await add_attachment(db, 12, 1, 2, None, status="too_large")
    await db.commit()

    assert await attachment_path(db, 11) == "inbox/documents/ok.pdf"
    assert await attachment_path(db, 12) is None
    assert await attachment_path(db, 999) is None


async def test_ack_reports_acked_and_unknown_ids(db):
    await add_message(db, 1, "первая")
    await add_message(db, 2, "уже доставлена", status="delivered")
    await add_message(db, 3, "в работе", status="processing")
    await db.commit()

    acked, missing = await ack(db, [3, 1, 999, 2, 1])
    assert acked == [1, 2, 1]
    assert missing == [3, 999]

    cur = await db.execute("SELECT status, delivered_at FROM inbox_messages WHERE id = 1")
    status, delivered_at = await cur.fetchone()
    assert status == "delivered"
    assert delivered_at is not None

    assert await ack(db, [1]) == ([1], [])
