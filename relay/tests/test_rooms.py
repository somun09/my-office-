"""셋톡형 초대 방 검증 (pytest).

실행: cd relay && python -m pytest -q
- 방 만들기·초대 링크 참여·참여자 토큰·메시지 주고받기
- AI 멤버: 키가 없으면 답하지 않고 ready=false, 웹훅 멤버는 실제로 답을 남긴다(httpx 모킹)
- 초대 없는 접근 차단
"""

import os
import tempfile

import pytest

if not os.environ.get("DATA_DIR"):
    os.environ.update({
        "RELAY_SHARED_KEY": "test-key-" + "x" * 32,
        "DATA_DIR": tempfile.mkdtemp(prefix="ai-office-rooms-"),
        "RATE_LIMIT_PER_MIN": "500",
        "OWNER_NAME": "대표님",
    })
    os.environ.pop("DASHBOARD_PASSWORD", None)
    os.environ.pop("GOOGLE_CLIENT_ID", None)
    os.environ.pop("DATABASE_URL", None)

from fastapi.testclient import TestClient  # noqa: E402

import main  # noqa: E402

CLIENT = TestClient(main.app)


@pytest.fixture(autouse=True)
def clean_state():
    with main.store.lock:
        main.state.clear()
        main.state.update(main._blank_state())
    os.environ["AI_SYNC"] = "1"
    yield
    os.environ.pop("AI_SYNC", None)


def make_room(name="대표님의 AI 비서실"):
    res = CLIENT.post("/api/rooms", json={"name": name})
    assert res.status_code == 200, res.text
    return res.json()


def join(room_id, invite, name):
    res = CLIENT.post(f"/api/rooms/{room_id}/join", json={"invite": invite, "name": name})
    assert res.status_code == 200, res.text
    return res.json()


def test_create_join_and_chat():
    made = make_room()
    room = made["room"]
    assert room["members"][0]["name"] == "대표님"

    guest = join(room["id"], made["invite_token"], "지인")
    assert guest["member"]["name"] == "지인"

    sent = CLIENT.post(
        f"/api/rooms/{room['id']}/send",
        params={"token": guest["token"]},
        json={"text": "안녕하세요, 초대받고 들어왔어요"},
    )
    assert sent.status_code == 200, sent.text
    assert sent.json()["msg"]["sender_name"] == "지인"

    owner_token = made["member_token"]
    feed = CLIENT.get(f"/api/rooms/{room['id']}/msgs", params={"token": owner_token})
    assert feed.status_code == 200, feed.text
    body = feed.json()
    names = [m["sender_name"] for m in body["msgs"]]
    assert "지인" in names
    assert "들어왔습니다" in " ".join(m["text"] for m in body["msgs"] if m["kind"] == "system")


def test_invite_required():
    made = make_room()
    room_id = made["room"]["id"]
    assert CLIENT.post(f"/api/rooms/{room_id}/join", json={"invite": "nope", "name": "몰래"}).status_code == 403
    assert CLIENT.get(f"/api/rooms/{room_id}/msgs").status_code == 401
    info = CLIENT.get(f"/api/rooms/{room_id}")
    assert info.status_code == 200
    assert info.json()["members"] == []


def test_ai_member_without_key_is_not_ready():
    made = make_room()
    room_id = made["room"]["id"]
    added = CLIENT.post(f"/api/rooms/{room_id}/members", json={
        "name": "제미나이", "provider": "gemini", "model": "gemini-2.0-flash",
    })
    assert added.status_code == 200, added.text
    member = added.json()["member"]
    assert member["ai"]["ready"] is False
    assert "api_key" not in member["ai"]

    sent = CLIENT.post(f"/api/rooms/{room_id}/send",
                       params={"token": made["member_token"]},
                       json={"text": "안녕"})
    assert sent.status_code == 200
    assert sent.json()["ai_replying"] == []
    feed = CLIENT.get(f"/api/rooms/{room_id}/msgs", params={"token": made["member_token"]}).json()
    assert all(m["sender_name"] != "제미나이" for m in feed["msgs"])


def test_webhook_ai_replies_for_real(monkeypatch):
    made = make_room()
    room_id = made["room"]["id"]
    added = CLIENT.post(f"/api/rooms/{room_id}/members", json={
        "name": "피클1", "provider": "webhook", "webhook": "https://example.test/hook",
    })
    assert added.json()["member"]["ai"]["ready"] is True

    calls = {}

    class FakeRes:
        headers = {"content-type": "application/json"}

        @staticmethod
        def raise_for_status():
            return None

        @staticmethod
        def json():
            return {"reply": "네, 확인했습니다. 내일 아침에 정리해서 올릴게요."}

    def fake_post(url, **kwargs):
        calls["url"] = url
        calls["body"] = kwargs.get("json")
        return FakeRes()

    monkeypatch.setattr(main.httpx, "post", fake_post)

    sent = CLIENT.post(f"/api/rooms/{room_id}/send",
                       params={"token": made["member_token"]},
                       json={"text": "내일 마감 건 정리해 줘"})
    assert sent.status_code == 200, sent.text
    assert sent.json()["ai_replying"], "AI 멤버가 응답 대기열에 들어가야 합니다"
    assert calls["url"] == "https://example.test/hook"
    assert "내일 마감 건 정리해 줘" in calls["body"]["message"]

    feed = CLIENT.get(f"/api/rooms/{room_id}/msgs", params={"token": made["member_token"]}).json()
    replies = [m for m in feed["msgs"] if m["sender_name"] == "피클1"]
    assert len(replies) == 1
    assert replies[0]["text"].startswith("네, 확인했습니다")


def test_ai_targeting_and_no_key_leak():
    made = make_room()
    room_id = made["room"]["id"]
    CLIENT.post(f"/api/rooms/{room_id}/members", json={
        "name": "클로드", "provider": "anthropic", "api_key": "sk-secret-value",
    })
    feed = CLIENT.get(f"/api/rooms/{room_id}/msgs", params={"token": made["member_token"]}).json()
    dumped = str(feed)
    assert "sk-secret-value" not in dumped
    claude = next(m for m in feed["room"]["members"] if m["name"] == "클로드")
    assert claude["ai"]["has_key"] is True
    assert claude["ai"]["ready"] is True


def test_leave_room():
    made = make_room()
    room_id = made["room"]["id"]
    guest = join(room_id, made["invite_token"], "손님")
    left = CLIENT.delete(f"/api/rooms/{room_id}/members/{guest['member']['id']}",
                         params={"token": guest["token"]})
    assert left.status_code == 200, left.text
    feed = CLIENT.get(f"/api/rooms/{room_id}/msgs", params={"token": made["member_token"]}).json()
    assert all(m["name"] != "손님" for m in feed["room"]["members"])
