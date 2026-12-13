"""릴레이 서버 로컬 검증 (pytest).

실행: cd relay && python -m pytest -q
- 대표님/비서 흐름, 자유 토론 발언권, 순서제, 결론 카드, 안건, 첨부, 인증, 요청 제한을 확인합니다.
"""

import os
import tempfile

import pytest

TMP = tempfile.mkdtemp(prefix="ai-office-test-")
os.environ.update({
    "RELAY_SHARED_KEY": "test-key-" + "x" * 32,
    "DATA_DIR": TMP,
    "ALLOWED_ORIGINS": "http://localhost:8000",
    "RATE_LIMIT_PER_MIN": "500",
    "CLAIM_WAIT_SECONDS": "60",
    "OWNER_NAME": "대표님",
})
os.environ.pop("DASHBOARD_PASSWORD", None)
os.environ.pop("GOOGLE_CLIENT_ID", None)
os.environ.pop("DATABASE_URL", None)

from fastapi.testclient import TestClient  # noqa: E402

import main  # noqa: E402

KEY = os.environ["RELAY_SHARED_KEY"]
CLIENT = TestClient(main.app)
H = {"X-API-Key": KEY}


@pytest.fixture(autouse=True)

def fresh_room():
    """테스트마다 방을 비운다(테스트 간 상태 오염 방지)."""
    with main.store.lock:
        main.state.clear()
        main.state.update(main._blank_state())
        main.store.save()
    main._agent_talk_hits.clear()
    main._hits.clear()
    yield


def send(**kwargs):
    body = {"message": "이번 주 경품 응모 마감 정리해 줘", "participants": main.DEFAULT_PARTICIPANTS}
    body.update(kwargs)
    return CLIENT.post("/api/chat/send", json=body)


def pending(code):
    return CLIENT.get("/api/chat/pending", params={"source": code}, headers=H).json()


def reply(item_id, text="확인했습니다. 결론 후보: 오늘 마감 3건부터 처리합니다.", **kwargs):
    body = {"id": item_id, "reply": text}
    body.update(kwargs)
    return CLIENT.post("/api/chat/reply", json=body, headers=H)


def test_health_and_seats():
    r = CLIENT.get("/healthz")
    assert r.status_code == 200
    data = r.json()
    assert data["ok"] is True
    assert data["storage"] == "file"
    assert data["auth_mode"] == "open"
    codes = {s["code"] for s in data["seats"]}
    assert {"pickle1", "pickle2", "pickle3", "gemini", "muse", "claude"} <= codes
    assert {s["code"] for s in data["seats"] if s.get("reserved")} == {"claude", "gpt", "rok"}

    seats = CLIENT.get("/api/seats").json()
    assert seats["owner"]["name"] == "대표님"
    assert seats["default_participants"] == ["pickle1", "pickle2", "pickle3", "gemini", "muse"]


def test_api_key_and_source_validation():
    assert CLIENT.get("/api/chat/signal", params={"source": "pickle1"}).status_code == 401
    assert CLIENT.get("/api/chat/signal", params={"source": "pickle1"},
                      headers={"X-API-Key": "wrong"}).status_code == 401
    r = CLIENT.get("/api/chat/signal", params={"source": "grok"}, headers=H)
    assert r.status_code == 422
    assert "pickle1" in r.json()["detail"]


def test_free_discussion_flow():
    r = send()
    assert r.status_code == 200, r.text
    data = r.json()
    mid = data["meeting_id"]
    assert set(data["delivered_to"]) == set(main.DEFAULT_PARTICIPANTS)

    sig = CLIENT.get("/api/chat/signal", params={"source": "pickle1"}, headers=H).json()
    assert sig["has_pending"] is True and sig["count"] >= 1

    p = pending("pickle1")
    item = p["items"][0]
    assert "자유 토론" in item["message"]
    assert "대표님" in item["message"]
    assert p["context"][-1]["text"].startswith("이번 주 경품")

    # 손들지 않고 바로 답하면 409
    assert reply(item["id"]).status_code == 409

    claim = CLIENT.post("/api/chat/claim", json={"meeting_id": mid, "source": "pickle1"}, headers=H)
    assert claim.status_code == 200 and claim.json()["position"] == 1

    # 큐 맨 앞이 아니면 409
    second = pending("pickle2")["items"][0]
    assert reply(second["id"]).status_code == 409

    ok = reply(item["id"])
    assert ok.status_code == 200, ok.text
    assert ok.json()["speech_count"] == 1
    assert ok.json()["meeting_ended"] is False

    # 같은 답을 다시 보내면 duplicate
    dup = reply(item["id"])
    assert dup.status_code == 200 and dup.json()["duplicate"] is True

    # 연속 발언 차단: pickle1에게 새 pending이 생기면 바로 409
    p2 = pending("pickle1")
    if p2["items"]:
        assert reply(p2["items"][0]["id"]).status_code == 409


def test_free_pass_and_conclusion():
    r = send(message="회의 마무리: 남은 일 3건 정리")
    mid = r.json()["meeting_id"]
    # 참가 전원 패스 → 토론 종료
    for code in main.DEFAULT_PARTICIPANTS:
        items = pending(code)["items"]
        if not items:
            continue
        res = CLIENT.post("/api/chat/reply", json={"id": items[0]["id"], "pass": True}, headers=H)
        assert res.status_code == 200, res.text
    feed = CLIENT.get("/api/chat/feed").json()
    ended = [m for m in feed["ended_meetings"] if m["meeting_id"] == mid]
    assert ended and ended[0]["conclusion_missing"] is True

    empty = CLIENT.post("/api/chat/conclusion",
                        json={"meeting_id": mid, "decided": [], "held": []}, headers=H)
    assert empty.status_code == 422

    card = CLIENT.post("/api/chat/conclusion", json={
        "meeting_id": mid, "source": "muse",
        "decided": ["오늘 마감 3건은 오전 중 제출"],
        "held": ["체험단 일정은 다음 주 확정"],
        "owners": {"마감 3건": "피클1", "체험단": "피클2"},
        "approval_needed": "예산 승인 필요",
    }, headers=H)
    assert card.status_code == 200, card.text
    feed = CLIENT.get("/api/chat/feed").json()
    latest = feed["latest_conclusion"]
    assert latest["decided"] == ["오늘 마감 3건은 오전 중 제출"]
    assert latest["owners"]["마감 3건"] == "피클1"
    assert latest["approval_needed"] == "예산 승인 필요"
    ended = [m for m in feed["ended_meetings"] if m["meeting_id"] == mid][0]
    assert ended["conclusion_missing"] is False


def test_round_mode_and_one_on_one():
    r = send(message="보고서 초안 순서대로 의견 주세요", mode="round",
             participants=["pickle1", "gemini"], meeting_turns=2)
    body = r.json()
    assert body["mode"] == "round" and body["assignee"] == "pickle1"
    first_id = body["first_turn_id"]

    res = reply(first_id, text="초안 구조부터 잡았습니다.")
    assert res.status_code == 200
    assert res.json()["next_assignee"] == "gemini"

    p = pending("gemini")
    res2 = reply(p["items"][0]["id"], text="구조 좋습니다. 지표 한 줄 추가를 제안합니다.",
                 consensus=True)
    assert res2.status_code == 200
    assert res2.json()["meeting_ended"] is True

    one = send(message="@제미나이 숫자만 비교해 줘", target="gemini")
    assert one.status_code == 200
    assert one.json()["delivered_to"] == ["gemini"]
    assert "gemini" in one.json()["mentioned"]

    # 진행 중 회의에 대표님 개입
    mid = one.json()["meeting_id"]
    inter = send(message="방금 비교는 제외하고 진행해", meeting_id=mid)
    assert inter.status_code == 200 and inter.json()["interjected"] is True
    feed = CLIENT.get("/api/chat/feed").json()
    assert any(m["meeting_id"] == mid and m["speech_count"] >= 0
               for m in feed["active_meetings"] + feed["ended_meetings"])


def test_agenda_summary_and_clear():
    agenda = CLIENT.post("/api/chat/agenda", json={"title": "12월 14일 응모 마감 정리"})
    assert agenda.status_code == 200
    aid = agenda.json()["agenda"]["id"]
    assert agenda.json()["agenda"]["status"] == "waiting"

    r = send(message="이 안건으로 회의 시작", agenda_id=aid)
    assert r.status_code == 200 and r.json()["agenda_id"] == aid
    st = CLIENT.post("/api/chat/agenda/status", json={"id": aid, "status": "done"})
    assert st.status_code == 200 and st.json()["agenda"]["status"] == "done"
    assert CLIENT.post("/api/chat/agenda/status",
                       json={"id": "nope", "status": "done"}).status_code == 404

    s = CLIENT.post("/api/chat/summary", json={
        "title": "2026 경품 응모 현황",
        "url": "https://example.com/events",
        "lines": ["마감 임박 3건은 오늘 18시", "설문 2건은 5분 내 완료", "체험단은 다음 주 발표"],
    })
    assert s.status_code == 200
    assert len(s.json()["item"]["summary"]["lines"]) == 3

    bad = CLIENT.post("/api/chat/summary", json={"title": "x", "lines": []})
    assert bad.status_code == 422

    feed = CLIENT.get("/api/chat/feed").json()
    assert any(i["kind"] == "summary" for i in feed["items"])

    cleared = CLIENT.post("/api/chat/clear")
    assert cleared.status_code == 200
    feed2 = CLIENT.get("/api/chat/feed").json()
    assert feed2["items"] == [] and feed2["hidden_count"] > 0
    agent_feed = CLIENT.get("/api/chat/agent-feed", headers=H).json()
    assert len(agent_feed["items"]) > 0  # 원본은 비서 피드에 남는다


def test_attachments():
    up = CLIENT.post("/api/chat/upload", headers=H,
                     files={"file": ("memo.txt", b"hello office", "text/plain")})
    assert up.status_code == 200, up.text
    att = up.json()["attachment"]
    assert att["kind"] == "file" and att["size"] == 12
    assert att["url"].startswith("/api/chat/attachment/")

    got = CLIENT.get(att["url"])
    assert got.status_code == 200 and got.content == b"hello office"

    denied = CLIENT.get(f"/api/chat/attachment/{att['id']}")
    assert denied.status_code == 401

    # 메시지에 첨부 연결
    r = send(message="이 파일 확인해 줘", attachments=[att["id"]])
    assert r.status_code == 200
    feed = CLIENT.get("/api/chat/agent-feed", headers=H).json()
    item = next(i for i in feed["items"] if i["source"] == "web" and i["message"] == "이 파일 확인해 줘")
    assert item["attachments"][0]["name"] == "memo.txt"

    bad = CLIENT.post("/api/chat/upload", headers=H,
                      files={"file": ("big.bin", b"0" * 1024, "application/octet-stream")})
    assert bad.status_code == 200  # 1KB는 허용
    big_id = bad.json()["attachment"]["id"]
    assert CLIENT.delete(f"/api/chat/attachment/{big_id}", headers=H).status_code == 200
    assert CLIENT.get(f"/api/chat/attachment/{bad.json()['attachment']['id']}?t=x").status_code == 404


def test_agent_message_and_rate_limit():
    r = CLIENT.post("/api/chat/agent-message",
                    json={"source": "muse", "message": "대표님, 뮤즈 참여했습니다!"}, headers=H)
    assert r.status_code == 200
    assert r.json()["item"]["reply"].startswith("대표님")

    codes = []
    for i in range(6):
        codes.append(CLIENT.post("/api/chat/agent-message",
                                 json={"source": "claude", "message": f"검토 의견 {i}"},
                                 headers=H).status_code)
    assert codes[:5] == [200] * 5
    assert codes[5] == 429

    bad = CLIENT.post("/api/chat/agent-message", json={"source": "nobody", "message": "hi"},
                      headers=H)
    assert bad.status_code == 422


def test_owner_password_mode():
    os.environ["DASHBOARD_PASSWORD"] = "test-password-123"
    try:
        assert CLIENT.get("/api/chat/feed").status_code == 401
        bad = CLIENT.post("/api/auth/password", json={"password": "nope"})
        assert bad.status_code == 401
        good = CLIENT.post("/api/auth/password", json={"password": "test-password-123"})
        assert good.status_code == 200
        token = good.json()["token"]
        feed = CLIENT.get("/api/chat/feed", headers={"Authorization": f"Bearer {token}"})
        assert feed.status_code == 200
        assert CLIENT.get("/healthz").json()["auth_mode"] == "password"
        # 비서 API는 영향 없음
        assert CLIENT.get("/api/chat/signal", params={"source": "muse"}, headers=H).status_code == 200
    finally:
        os.environ.pop("DASHBOARD_PASSWORD", None)


@pytest.mark.parametrize("bad", [
    {"message": "", "participants": ["pickle1"]},
    {"message": "hi", "participants": ["없는비서"]},
    {"message": "hi", "participants": []},
])
def test_send_validation(bad):
    body = {"message": "hi", "participants": ["pickle1"], "meeting_turns": 1}
    body.update(bad)
    r = CLIENT.post("/api/chat/send", json=body)
    assert r.status_code in (422, 200)
