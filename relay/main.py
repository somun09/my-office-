"""AI 비서실 릴레이 서버 (대표님 전용 · 개인 방).

대표님(웹 대시보드)과 AI 비서들이 한 방에서 대화하는 중계 서버입니다.

구성
- 대표석: 대표님
- 상시 비서: 피클1 · 피클2 · 피클3 · 제미나이 · 뮤즈
- 예비 비서: 클로드 (대표님이 켜면 합류)

회의 방식
- free(기본): 자유 토론. 지시가 참가 비서 전원에게 전달되고, 발언권은 claim(손들기)로
  조정합니다. 지목(@이름) 우선, 연속 발언 금지, 합의·상한·전원 패스로 종료.
- round: 순서제. 참가자 순서대로 한 명씩 발언합니다.

인증
- 비서 API: X-API-Key: RELAY_SHARED_KEY
- 대표님 대시보드: Google 로그인(ALLOWED_EMAILS) 또는 DASHBOARD_PASSWORD,
  둘 다 없으면 개인용 개방 모드(healthz.auth_mode=open). 개방 모드는 로컬 시험용이며
  공개 배포 때는 반드시 GOOGLE_CLIENT_ID나 DASHBOARD_PASSWORD를 설정하세요.

저장
- DATABASE_URL(Neon Postgres)이 있으면 단일 행 JSONB + attachments bytea로 영구 저장.
- 없으면 DATA_DIR 아래 JSON 파일 + 첨부 파일로 저장(재배포 시 사라질 수 있음).

비밀값은 전부 환경변수로만 받습니다. 코드·응답·로그에 키를 남기지 않습니다.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import threading
import time
import uuid
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal, Optional, Union

import httpx
from fastapi import Depends, FastAPI, File, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel, Field, model_validator

APP_NAME = "ai-office-relay"
APP_VERSION = "1.0.0"

# ---------------------------------------------------------------- 비서 명단
# 이름·역할은 여기서 관리합니다. web/config.js 의 SEATS 와 코드가 같아야 합니다.
# SEAT_LABELS(JSON)로 표시 이름을, SEAT_ALIASES(JSON)로 지목 별칭을 덧붙일 수 있습니다.
BASE_SEATS: dict[str, dict[str, Any]] = {
    "pickle1": {"name": "피클1", "role": "실행·검수", "aliases": ["피클"], "color": "#5fae4a"},
    "pickle2": {"name": "피클2", "role": "조사·자료", "aliases": [], "color": "#8fbf6a"},
    "pickle3": {"name": "피클3", "role": "기록·요약", "aliases": [], "color": "#c9d9a8"},
    "gemini": {"name": "제미나이", "role": "비교·요약", "aliases": [], "color": "#6c7cf0"},
    "muse": {"name": "뮤즈", "role": "화면·결론 카드", "aliases": [], "color": "#c89b6c"},
    "claude": {"name": "클로드", "role": "검토·비평", "aliases": [], "color": "#d97757", "reserved": True},
    "gpt": {"name": "챗지피티", "role": "초안·아이디어", "aliases": ["챗GPT", "chatgpt"], "color": "#10a37f", "reserved": True},
    "rok": {"name": "그록봇", "role": "기록·호출", "aliases": ["록비서", "grok"], "color": "#4b5563", "reserved": True},
}

DEFAULT_PARTICIPANTS = ["pickle1", "pickle2", "pickle3", "gemini", "muse"]
MAX_TURNS = 30
DEFAULT_TURNS = {"free": 12, "round": 8}
MAX_ITEMS = 2000
SESSION_TTL_SECONDS = 24 * 60 * 60
CONTEXT_LIMIT = 20
KST = timezone(timedelta(hours=9))

MB = 1024 * 1024
ATTACHMENT_LIMITS = {"image": 10 * MB, "video": 50 * MB, "file": 20 * MB}
ATTACHMENT_TOTAL_LIMIT = 400 * MB
MAX_ATTACHMENTS_PER_MESSAGE = 10


def env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def _json_env(name: str) -> dict:
    raw = env(name)
    if not raw:
        return {}
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return value if isinstance(value, dict) else {}


def seats() -> dict[str, dict[str, Any]]:
    """기본 명단 + 환경변수 이름/별칭 덮어쓰기."""
    labels = _json_env("SEAT_LABELS")
    extra_aliases = _json_env("SEAT_ALIASES")
    roster: dict[str, dict[str, Any]] = {}
    for code, base in BASE_SEATS.items():
        seat = dict(base)
        seat["code"] = code
        seat["name"] = str(labels.get(code) or seat["name"]).strip()[:20] or seat["name"]
        aliases = list(seat.get("aliases") or [])
        if isinstance(extra_aliases.get(code), list):
            aliases += [str(a) for a in extra_aliases[code]]
        seat["aliases"] = sorted({a.strip() for a in aliases if a and a.strip()})
        roster[code] = seat
    return roster


SEAT_CODES = tuple(BASE_SEATS.keys())


def seat_name(code: str) -> str:
    return seats()[code]["name"] if code in BASE_SEATS else code


def roster_public() -> list[dict[str, Any]]:
    return [
        {k: v for k, v in seat.items() if k in ("code", "name", "role", "color", "reserved")}
        for seat in seats().values()
    ]


def validate_source(source: str) -> str:
    if source not in BASE_SEATS:
        raise HTTPException(
            status_code=422,
            detail=f"알 수 없는 비서 이름입니다: {source!r}. 사용 가능: {', '.join(SEAT_CODES)}",
        )
    return source


def mention_regexes() -> dict[str, re.Pattern]:
    """비서별 지목 패턴. 코드·표시 이름·별칭을 @ 뒤에서 찾는다."""
    patterns: dict[str, re.Pattern] = {}
    for code, seat in seats().items():
        tokens = {code, seat["name"], *seat.get("aliases", [])}
        tokens = sorted((t for t in tokens if t), key=len, reverse=True)
        body = "|".join(re.escape(t) for t in tokens)
        patterns[code] = re.compile(rf"@({body})(?![\w가-힣])", re.IGNORECASE)
    return patterns


def find_mentions(text: str) -> list[str]:
    text = text or ""
    return [code for code, pat in mention_regexes().items() if pat.search(text)]


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def kst_day() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d")


# ---------------------------------------------------------------- 저장소
def _blank_state() -> dict:
    return {
        "items": [],
        "meetings": {},
        "agendas": [],
        "attachments": {},
        "next_seq": 1,
        "cleared_before_seq": 0,
        "cleared_at": None,
        # 셋톡형 초대 방: 방마다 참여자·메시지를 따로 가진다.
        "rooms": {},
        "room_msgs": {},
    }


def _ensure_state(state: dict) -> dict:
    """예전 저장본에도 빠진 필드만 채운다(원본은 보존)."""
    state.setdefault("items", [])
    state.setdefault("meetings", {})
    state.setdefault("agendas", [])
    state.setdefault("attachments", {})
    state.setdefault("cleared_before_seq", 0)
    state.setdefault("cleared_at", None)
    state.setdefault("rooms", {})
    state.setdefault("room_msgs", {})
    next_seq = int(state.get("next_seq") or 1)
    for item in state["items"]:
        item.setdefault("seq", next_seq)
        item.setdefault("reply_to", None)
        item.setdefault("reply_quote", None)
        item.setdefault("agenda_id", None)
        item.setdefault("attachments", [])
        item.setdefault("mentioned", [])
        item.setdefault("passed", False)
        next_seq = max(next_seq, int(item.get("seq") or 0) + 1)
    state["next_seq"] = next_seq
    for agenda in state["agendas"]:
        agenda.setdefault("status", "waiting")
        agenda.setdefault("meeting_id", None)
    return state


class Store:
    """JSON 파일 또는 Neon Postgres 단일 행 저장. 프로세스 락으로 쓰기를 직렬화."""

    def __init__(self, data_dir: Path, database_url: str = ""):
        self.lock = threading.RLock()
        self.data_dir = data_dir
        self.attach_dir = data_dir / "attachments"
        self.path = data_dir / "state.json"
        self.backend = "file"
        self._db = None
        if database_url:
            try:  # psycopg가 없거나 접속 실패면 파일로 폴백
                import psycopg
                from psycopg.types.json import Jsonb

                self._psycopg = psycopg
                self._Jsonb = Jsonb
                self._db = psycopg.connect(database_url, autocommit=True, connect_timeout=10)
                with self._db.cursor() as cur:
                    cur.execute(
                        "CREATE TABLE IF NOT EXISTS state (id integer PRIMARY KEY,"
                        " data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())"
                    )
                    cur.execute("SELECT data FROM state WHERE id = 1")
                    row = cur.fetchone()
                self.backend = "postgres"
                self.state = row[0] if row and isinstance(row[0], dict) else _blank_state()
            except Exception:  # noqa: BLE001 - 어떤 이유든 파일 폴백이 안전
                self._db = None
                self.backend = "file"
        if self._db is None:
            self.data_dir.mkdir(parents=True, exist_ok=True)
            self.state = _blank_state()
            if self.path.exists():
                try:
                    self.state = json.loads(self.path.read_text(encoding="utf-8"))
                except (json.JSONDecodeError, OSError):
                    self.state = _blank_state()
        _ensure_state(self.state)

    # ---- 상태 저장
    def save(self) -> None:
        with self.lock:
            _ensure_state(self.state)
            items = self.state["items"]
            if len(items) > MAX_ITEMS:
                drop = {i["id"] for i in items[: len(items) - MAX_ITEMS]
                        if i.get("status") == "done"}
                self.state["items"] = [i for i in items if i["id"] not in drop]
            if self._db is not None:
                with self._db.cursor() as cur:
                    cur.execute(
                        "INSERT INTO state (id, data, updated_at) VALUES (1, %s, now())"
                        " ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data,"
                        " updated_at = now()",
                        (self._Jsonb(self.state),),
                    )
                return
            self.data_dir.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.state, ensure_ascii=False), encoding="utf-8")
            tmp.replace(self.path)

    # ---- 첨부 바이트
    def put_attachment_bytes(self, attachment_id: str, data: bytes) -> None:
        if self._db is not None:
            with self._db.cursor() as cur:
                cur.execute(
                    "CREATE TABLE IF NOT EXISTS attachments (id text PRIMARY KEY,"
                    " body bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now())"
                )
                cur.execute(
                    "INSERT INTO attachments (id, body) VALUES (%s, %s)"
                    " ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body",
                    (attachment_id, data),
                )
            return
        self.attach_dir.mkdir(parents=True, exist_ok=True)
        (self.attach_dir / f"{attachment_id}.bin").write_bytes(data)

    def get_attachment_bytes(self, attachment_id: str) -> Optional[bytes]:
        if self._db is not None:
            with self._db.cursor() as cur:
                cur.execute("SELECT body FROM attachments WHERE id = %s", (attachment_id,))
                row = cur.fetchone()
            return bytes(row[0]) if row else None
        path = self.attach_dir / f"{attachment_id}.bin"
        return path.read_bytes() if path.exists() else None

    def delete_attachment_bytes(self, attachment_id: str) -> None:
        if self._db is not None:
            with self._db.cursor() as cur:
                cur.execute("DELETE FROM attachments WHERE id = %s", (attachment_id,))
            return
        path = self.attach_dir / f"{attachment_id}.bin"
        if path.exists():
            path.unlink()


DATA_DIR = Path(env("DATA_DIR") or Path(__file__).resolve().parent / "data")
store = Store(DATA_DIR, env("DATABASE_URL"))
state = store.state


# ---------------------------------------------------------------- 인증
def shared_key() -> str:
    return env("RELAY_SHARED_KEY")


def require_api_key(x_api_key: str = Header(default="")) -> None:
    key = shared_key()
    if not key:
        raise HTTPException(status_code=503, detail="서버에 RELAY_SHARED_KEY가 설정되지 않았습니다")
    if not x_api_key or not hmac.compare_digest(x_api_key, key):
        raise HTTPException(status_code=401, detail="X-API-Key가 올바르지 않습니다")


def allowed_emails() -> set[str]:
    return {e.strip().lower() for e in env("ALLOWED_EMAILS").split(",") if e.strip()}


def owner_auth_mode() -> str:
    if env("GOOGLE_CLIENT_ID"):
        return "google"
    if env("DASHBOARD_PASSWORD"):
        return "password"
    return "open"


def _session_secret() -> bytes:
    return (env("SESSION_SECRET") or shared_key() or "ai-office-dev-secret").encode()


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def make_session_token(subject: str) -> str:
    payload = _b64(json.dumps({"sub": subject, "exp": int(time.time()) + SESSION_TTL_SECONDS}).encode())
    sig = _b64(hmac.new(_session_secret(), payload.encode(), hashlib.sha256).digest())
    return f"{payload}.{sig}"


def verify_session(token: str) -> Optional[str]:
    try:
        payload, sig = token.split(".", 1)
        expected = _b64(hmac.new(_session_secret(), payload.encode(), hashlib.sha256).digest())
        if not hmac.compare_digest(sig, expected):
            return None
        data = json.loads(_unb64(payload))
        if int(data.get("exp") or 0) < int(time.time()):
            return None
        return str(data.get("sub") or "") or None
    except (ValueError, json.JSONDecodeError):
        return None


def _bearer(authorization: str) -> str:
    return authorization[7:].strip() if authorization.lower().startswith("bearer ") else authorization.strip()


def require_owner(authorization: str = Header(default="")) -> str:
    if owner_auth_mode() == "open":
        return "owner"
    subject = verify_session(_bearer(authorization))
    if not subject:
        raise HTTPException(status_code=401, detail="대표님 로그인이 필요합니다")
    return subject


def is_agent(x_api_key: str) -> bool:
    key = shared_key()
    return bool(key and x_api_key and hmac.compare_digest(x_api_key, key))


def require_owner_or_api(
    authorization: str = Header(default=""), x_api_key: str = Header(default="")
) -> str:
    if is_agent(x_api_key):
        return "agent"
    return require_owner(authorization)


def attachment_token(attachment_id: str) -> str:
    return _b64(hmac.new(_session_secret(), f"att:{attachment_id}".encode(), hashlib.sha256).digest())[:32]


# ---------------------------------------------------------------- 요청 제한
_hits: dict[str, deque] = defaultdict(deque)
_hits_lock = threading.Lock()


def rate_limit(request: Request) -> None:
    try:
        limit = int(env("RATE_LIMIT_PER_MIN", "120") or 120)
    except ValueError:
        limit = 120
    client = request.client.host if request.client else "unknown"
    now = time.time()
    with _hits_lock:
        bucket = _hits[client]
        while bucket and bucket[0] <= now - 60:
            bucket.popleft()
        if len(bucket) >= limit:
            raise HTTPException(
                status_code=429,
                detail="요청이 너무 많습니다. 잠시 후 다시 시도하세요",
                headers={"Retry-After": str(max(1, int(bucket[0] + 60 - now)))},
            )
        bucket.append(now)


_agent_talk_hits: dict[str, deque] = defaultdict(deque)
AGENT_TALK_PER_MIN = 5


def check_agent_talk_rate(source: str) -> None:
    now = time.time()
    with _hits_lock:
        bucket = _agent_talk_hits[source]
        while bucket and bucket[0] <= now - 60:
            bucket.popleft()
        if len(bucket) >= AGENT_TALK_PER_MIN:
            raise HTTPException(
                status_code=429,
                detail="먼저 말 걸기는 비서당 분당 5회까지입니다",
                headers={"Retry-After": str(max(1, int(bucket[0] + 60 - now)))},
            )
        bucket.append(now)


# ---------------------------------------------------------------- 스키마
class GoogleIn(BaseModel):
    credential: str


class PasswordIn(BaseModel):
    password: str


class SendIn(BaseModel):
    message: str = Field(default="", max_length=8000)
    attachments: list[str] = Field(default_factory=list, max_length=MAX_ATTACHMENTS_PER_MESSAGE)
    participants: list[str] = Field(default_factory=list)
    mode: Literal["free", "round"] = "free"
    meeting_turns: Optional[int] = Field(default=None, ge=1, le=MAX_TURNS)
    target: Optional[str] = None
    meeting_id: Optional[str] = None
    reply_to: Optional[str] = None
    agenda_id: Optional[str] = None

    @model_validator(mode="after")
    def _need_body(self):
        if not self.message.strip() and not self.attachments:
            raise ValueError("메시지 또는 첨부 파일이 필요합니다")
        return self


class ReplyIn(BaseModel):
    id: str
    reply: str = Field(default="", max_length=16000)
    reply_to: Optional[str] = None
    attachments: list[str] = Field(default_factory=list, max_length=MAX_ATTACHMENTS_PER_MESSAGE)
    consensus: bool = False
    pass_: bool = Field(default=False, alias="pass")

    model_config = {"populate_by_name": True}

    @model_validator(mode="after")
    def _need_reply(self):
        if not self.pass_ and not self.reply.strip() and not self.attachments:
            raise ValueError("패스(pass=true)가 아니면 reply가 필요합니다")
        return self


class ClaimIn(BaseModel):
    meeting_id: Optional[str] = None
    item_id: Optional[str] = None
    source: str


class AgentMessageIn(BaseModel):
    source: str
    message: str = Field(default="", max_length=16000)
    reply_to: Optional[str] = None
    attachments: list[str] = Field(default_factory=list, max_length=MAX_ATTACHMENTS_PER_MESSAGE)


class ConclusionIn(BaseModel):
    meeting_id: Optional[str] = None
    source: Optional[str] = None
    decided: list[str] = Field(default_factory=list, max_length=50)
    held: list[str] = Field(default_factory=list, max_length=50)
    owners: dict[str, str] = Field(default_factory=dict)
    approval_needed: Union[bool, str] = False


class AgendaIn(BaseModel):
    title: str = Field(min_length=1, max_length=300)


class AgendaStatusIn(BaseModel):
    id: str
    status: Literal["waiting", "active", "done"]


class SummaryIn(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    url: Optional[str] = Field(default=None, max_length=1000)
    lines: list[str] = Field(default_factory=list, min_length=1, max_length=3)


class ExtendIn(BaseModel):
    meeting_id: str
    add_turns: int = Field(default=4, ge=1, le=MAX_TURNS)


class MeetingIn(BaseModel):
    meeting_id: str


class AckIn(BaseModel):
    ids: list[str] = Field(default_factory=list)


# ---------------------------------------------------------------- 항목·회의 헬퍼
app = FastAPI(title="AI 비서실 릴레이", version=APP_VERSION)
_origins = [o.strip() for o in env("ALLOWED_ORIGINS").split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=_origins or ["*"],
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "X-API-Key"],
)


def new_item(**kwargs) -> dict:
    with store.lock:
        seq = int(state["next_seq"])
        state["next_seq"] = seq + 1
    item = {
        "id": uuid.uuid4().hex,
        "seq": seq,
        "source": "web",
        "kind": "chat",  # chat | summary | conclusion
        "status": "done",
        "message": "",
        "reply": None,
        "passed": False,
        "mentioned": [],
        "mode": "free",
        "target": None,
        "participants": [],
        "meeting_id": None,
        "topic": None,
        "turn_index": None,
        "meeting_turns": None,
        "agenda_id": None,
        "reply_to": None,
        "reply_quote": None,
        "attachments": [],
        "summary": None,
        "conclusion": None,
        "created_at": now_iso(),
        "replied_at": None,
        "acked": False,
    }
    item.update(kwargs)
    return item


def find_item(item_id: Optional[str]) -> Optional[dict]:
    return next((i for i in state["items"] if i["id"] == item_id), None) if item_id else None


def item_text(item: dict) -> str:
    if item["source"] == "web":
        if item.get("kind") == "summary" and item.get("summary"):
            return item["summary"].get("title") or ""
        return item.get("message") or ""
    if item.get("kind") == "conclusion" and item.get("conclusion"):
        card = item["conclusion"]
        parts = []
        if card.get("decided"):
            parts.append("결정: " + "; ".join(card["decided"]))
        if card.get("held"):
            parts.append("보류: " + "; ".join(card["held"]))
        return " / ".join(parts)
    return item.get("reply") or item.get("message") or ""


def visible(item: dict) -> bool:
    return int(item.get("seq") or 0) >= int(state.get("cleared_before_seq") or 0)


def visible_items() -> list[dict]:
    return [i for i in state["items"] if visible(i)]


def resolve_quote(reply_to: Optional[str]) -> tuple[Optional[str], Optional[dict]]:
    if not reply_to:
        return None, None
    original = find_item(reply_to)
    if original is None:
        raise HTTPException(status_code=404, detail="답글 원본 메시지를 찾을 수 없습니다")
    text = " ".join(item_text(original).split())
    quote = {
        "id": original["id"],
        "source": original["source"],
        "name": "대표님" if original["source"] == "web" else seat_name(original["source"]),
        "text": text[:200] + ("…" if len(text) > 200 else ""),
    }
    return reply_to, quote


def quote_line(quote: Optional[dict]) -> str:
    return f"\n[답글 대상] {quote['name']}: {quote['text']}" if quote else ""


def attachment_kind(content_type: str, filename: str) -> str:
    ctype = (content_type or "").lower()
    if ctype.startswith("image/"):
        return "image"
    if ctype.startswith("video/"):
        return "video"
    ext = Path(filename or "").suffix.lower()
    if ext in {".png", ".jpg", ".jpeg", ".gif", ".webp", ".heic"}:
        return "image"
    if ext in {".mp4", ".mov", ".webm", ".m4v"}:
        return "video"
    return "file"


def attachment_meta(meta: dict) -> dict:
    data = {k: meta.get(k) for k in ("id", "name", "kind", "content_type", "size")}
    data["url"] = f"/api/chat/attachment/{meta['id']}?t={attachment_token(meta['id'])}"
    return data


def resolve_attachments(ids: list[str]) -> list[dict]:
    result = []
    for attachment_id in ids:
        meta = state["attachments"].get(attachment_id)
        if not meta:
            raise HTTPException(status_code=404, detail=f"첨부를 찾을 수 없습니다: {attachment_id}")
        result.append(attachment_meta(meta))
    return result


def attachment_lines(attachments: list[dict]) -> str:
    if not attachments:
        return ""
    names = ", ".join(f"{a['name']}({a['kind']}, {a['size']}B)" for a in attachments)
    return f"\n[첨부] {names}"


def total_attachment_bytes() -> int:
    return sum(int(m.get("size") or 0) for m in state["attachments"].values())


def agenda_by_id(agenda_id: Optional[str]) -> Optional[dict]:
    return next((a for a in state["agendas"] if a["id"] == agenda_id), None) if agenda_id else None


def set_agenda_status(agenda: Optional[dict], status: str, meeting_id: Optional[str] = None) -> None:
    if not agenda:
        return
    agenda["status"] = status
    if meeting_id:
        agenda["meeting_id"] = meeting_id
    agenda["updated_at"] = now_iso()


def claim_wait_seconds() -> float:
    try:
        return float(env("CLAIM_WAIT_SECONDS", "60") or 60)
    except ValueError:
        return 60.0


def has_pending(meeting_id: str, source: str) -> bool:
    return any(
        i.get("meeting_id") == meeting_id and i["source"] == source and i["status"] == "pending"
        for i in state["items"]
    )


def recent_context(limit: int = CONTEXT_LIMIT, include_hidden: bool = False) -> list[dict]:
    """비서에게 보여 줄 최근 대화. 패스·대기 항목은 뺀다."""
    pool = state["items"] if include_hidden else visible_items()
    messages = []
    for item in pool:
        if item["source"] == "web":
            if item.get("kind") == "conclusion":
                continue
            text = item.get("message") or ("(첨부)" if item.get("attachments") else "")
            messages.append({
                "id": item["id"], "reply_to": item.get("reply_to"), "source": "web",
                "name": "대표님", "at": item["created_at"], "text": text,
                "attachments": item.get("attachments", []),
            })
        elif item.get("kind") == "conclusion":
            messages.append({
                "id": item["id"], "source": item["source"], "name": "결론 카드",
                "at": item["created_at"], "text": item_text(item),
            })
        elif item.get("reply") or item.get("attachments"):
            messages.append({
                "id": item["id"], "reply_to": item.get("reply_to"), "source": item["source"],
                "name": seat_name(item["source"]), "at": item.get("replied_at"),
                "text": item.get("reply") or "", "attachments": item.get("attachments", []),
            })
    return messages[-limit:]


def context_text(limit: int = 12) -> str:
    rows = []
    for msg in recent_context(limit):
        rows.append(f"- {msg['name']}: {msg['text']}")
    return "\n[최근 대화]\n" + "\n".join(rows) if rows else ""


def queue_pending(meeting: dict, targets: list[str], prompt: str,
                  mentioned: Optional[list[str]] = None) -> list[dict]:
    created = []
    for code in targets:
        if has_pending(meeting["meeting_id"], code):
            continue
        item = new_item(
            source=code,
            status="pending",
            message="",
            mode=meeting.get("mode", "free"),
            participants=list(meeting["participants"]),
            target=meeting.get("target"),
            topic=meeting["topic"],
            meeting_id=meeting["meeting_id"],
            meeting_turns=meeting["meeting_turns"],
            turn_index=meeting.get("speech_count", 0) + 1,
            mentioned=[code] if code in (mentioned or []) else [],
            agenda_id=meeting.get("agenda_id"),
        )
        item["message"] = prompt
        state["items"].append(item)
        created.append(item)
    return created


def free_prompt(meeting: dict, head: str) -> str:
    return (
        f"[자유 토론 · 주제] {meeting['topic']}\n"
        f"{head}"
        f"{context_text()}\n"
        f"[규칙]\n"
        f"1) 할 말이 있으면 먼저 POST /api/chat/claim 으로 손을 드세요.\n"
        f"2) 발언권 큐 맨 앞이거나 @지목을 받았을 때 발언할 수 있습니다.\n"
        f"3) 할 말이 없으면 POST /api/chat/reply {{\"id\": \"...\", \"pass\": true}} 로 패스하세요.\n"
        f"4) 발언에는 '직전 의견에 무엇을 보태는지'와 '결론 후보 한 줄'을 넣으세요.\n"
        f"5) 합의에 도달하면 consensus=true를 보내고, 회의 종료 뒤 결론 카드"
        f"(POST /api/chat/conclusion)를 남기세요."
    )


def end_meeting(meeting: dict, consensus: bool = False) -> None:
    meeting["ended"] = True
    meeting["consensus"] = bool(consensus)
    meeting["claim_queue"] = []
    meeting["last_activity"] = time.time()
    set_agenda_status(agenda_by_id(meeting.get("agenda_id")), "done", meeting["meeting_id"])
    for item in state["items"]:
        if item.get("meeting_id") == meeting["meeting_id"] and item["status"] == "pending":
            item["status"] = "done"
            item["passed"] = True
            item["replied_at"] = now_iso()


# ---------------------------------------------------------------- 공개·인증 API
@app.get("/healthz")
def healthz() -> dict:
    return {
        "ok": True,
        "app": APP_NAME,
        "version": APP_VERSION,
        "storage": store.backend,
        "auth_mode": owner_auth_mode(),
        "seats": roster_public(),
        "items": len(state["items"]),
    }


@app.get("/api/seats")
def get_seats() -> dict:
    return {"owner": {"name": env("OWNER_NAME", "대표님"), "role": "대표"},
            "default_participants": DEFAULT_PARTICIPANTS,
            "seats": roster_public()}


@app.get("/api/auth/status")
def auth_status() -> dict:
    return {
        "auth_mode": owner_auth_mode(),
        "owner_name": env("OWNER_NAME", "대표님"),
        "room_name": env("ROOM_NAME", "대표님의 AI 비서실"),
        "google_client_id": env("GOOGLE_CLIENT_ID"),
        "session_ttl": SESSION_TTL_SECONDS,
    }


@app.post("/api/auth/google", dependencies=[Depends(rate_limit)])
async def auth_google(body: GoogleIn) -> dict:
    client_id = env("GOOGLE_CLIENT_ID")
    if not client_id:
        raise HTTPException(status_code=400, detail="서버에 GOOGLE_CLIENT_ID가 없습니다")
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get("https://oauth2.googleapis.com/tokeninfo",
                                    params={"id_token": body.credential})
    except httpx.HTTPError:
        raise HTTPException(status_code=502, detail="Google 토큰 검증에 연결하지 못했습니다")
    if resp.status_code != 200:
        raise HTTPException(status_code=401, detail="Google 토큰이 올바르지 않습니다")
    info = resp.json()
    if info.get("aud") != client_id:
        raise HTTPException(status_code=401, detail="이 방의 클라이언트 ID가 아닙니다")
    if str(info.get("email_verified")).lower() not in ("true", "1"):
        raise HTTPException(status_code=401, detail="이메일 인증이 되지 않은 계정입니다")
    email = str(info.get("email") or "").lower()
    allowed = allowed_emails()
    if not allowed:
        raise HTTPException(status_code=403, detail="서버의 ALLOWED_EMAILS가 비어 있습니다")
    if email not in allowed:
        raise HTTPException(status_code=403, detail=f"허용되지 않은 계정입니다: {email}")
    return {"token": make_session_token(email), "email": email,
            "expires_in": SESSION_TTL_SECONDS}


@app.post("/api/auth/password", dependencies=[Depends(rate_limit)])
def auth_password(body: PasswordIn) -> dict:
    expected = env("DASHBOARD_PASSWORD")
    if not expected:
        raise HTTPException(status_code=400, detail="서버에 DASHBOARD_PASSWORD가 없습니다")
    if not hmac.compare_digest(body.password, expected):
        raise HTTPException(status_code=401, detail="비밀번호가 올바르지 않습니다")
    return {"token": make_session_token("owner"), "expires_in": SESSION_TTL_SECONDS}


# ---------------------------------------------------------------- 대표님 API
@app.post("/api/chat/send", dependencies=[Depends(rate_limit)])
def chat_send(body: SendIn, _owner: str = Depends(require_owner)) -> dict:
    with store.lock:
        reply_to, quote = resolve_quote(body.reply_to)
        attached = resolve_attachments(body.attachments)
        message = body.message.strip() or "(첨부 파일)"
        message_for_agent = body.message.strip() or "(첨부 파일을 올렸습니다)"

        # 1) 진행 중 회의에 대표님이 끼어들기
        if body.meeting_id:
            meeting = state["meetings"].get(body.meeting_id)
            if meeting is None:
                raise HTTPException(status_code=404, detail="회의를 찾을 수 없습니다")
            mentioned = [a for a in find_mentions(body.message) if a in meeting["participants"]]
            state["items"].append(new_item(
                message=message, source="web", acked=True, mentioned=mentioned,
                mode=meeting.get("mode", "free"), meeting_id=meeting["meeting_id"],
                topic=meeting["topic"], meeting_turns=meeting["meeting_turns"],
                participants=list(meeting["participants"]), target=meeting.get("target"),
                reply_to=reply_to, reply_quote=quote, agenda_id=meeting.get("agenda_id"),
                attachments=attached,
            ))
            meeting["ended"] = False
            meeting["last_speaker"] = None
            meeting["passes"] = []
            meeting["mentioned"] = mentioned
            meeting["last_activity"] = time.time()
            set_agenda_status(agenda_by_id(meeting.get("agenda_id")), "active", meeting["meeting_id"])
            if meeting.get("mode") == "free":
                head = f"대표님: {message_for_agent}{quote_line(quote)}{attachment_lines(attached)}\n"
                queue_pending(meeting, list(meeting["participants"]),
                              free_prompt(meeting, head), mentioned)
            store.save()
            return {"meeting_id": meeting["meeting_id"], "interjected": True,
                    "mentioned": mentioned, "reply_to": reply_to,
                    "agenda_id": meeting.get("agenda_id")}

        # 2) 새 회의 / 1:1
        participants = [validate_source(p) for p in dict.fromkeys(body.participants or DEFAULT_PARTICIPANTS)]
        if body.target:
            participants = [validate_source(body.target)]
        turns = body.meeting_turns or DEFAULT_TURNS[body.mode]
        agenda = agenda_by_id(body.agenda_id)
        if body.agenda_id and agenda is None:
            raise HTTPException(status_code=404, detail="안건을 찾을 수 없습니다")
        mentioned = [a for a in find_mentions(body.message) if a in participants]
        meeting_id = uuid.uuid4().hex
        meeting = {
            "meeting_id": meeting_id, "topic": message, "participants": participants,
            "mode": body.mode, "meeting_turns": turns, "target": body.target,
            "ended": False, "consensus": False, "speech_count": 0,
            "last_speaker": None, "passes": [], "claim_queue": [], "mentioned": mentioned,
            "last_activity": time.time(), "conclusion_id": None,
            "agenda_id": agenda["id"] if agenda else None,
            "agenda_title": agenda["title"] if agenda else None,
            "created_at": now_iso(), "seq": int(state["next_seq"]),
        }
        set_agenda_status(agenda, "active", meeting_id)
        state["meetings"][meeting_id] = meeting
        state["items"].append(new_item(
            message=message, source="web", acked=True, mode=body.mode, mentioned=mentioned,
            meeting_id=meeting_id, topic=message, meeting_turns=turns,
            participants=participants, target=body.target, reply_to=reply_to,
            reply_quote=quote, agenda_id=agenda["id"] if agenda else None,
            attachments=attached,
        ))

        if body.mode == "free":
            head = (f"대표님 지시: {message_for_agent}"
                    + (f"\n[안건] {agenda['title']}" if agenda else "")
                    + quote_line(quote) + attachment_lines(attached) + "\n")
            created = queue_pending(meeting, participants, free_prompt(meeting, head), mentioned)
            store.save()
            return {"meeting_id": meeting_id, "mode": "free",
                    "delivered_to": [i["source"] for i in created],
                    "mentioned": mentioned, "reply_to": reply_to,
                    "agenda_id": agenda["id"] if agenda else None}

        first = None
        if turns > 1:
            prompt = (
                f"[자동 회의 1/{turns}] 주제: {message}\n"
                f"참가자: {', '.join(seat_name(p) for p in participants)}. 첫 의견을 내주세요. "
                "합의에 도달했다고 판단하면 reply와 함께 consensus=true를 보내세요."
            )
        else:
            prompt = message_for_agent
        if agenda:
            prompt += f"\n[안건] {agenda['title']}"
        prompt += quote_line(quote) + attachment_lines(attached)
        first = new_item(source=participants[0], status="pending", mode="round",
                         meeting_id=meeting_id, topic=message, turn_index=1,
                         meeting_turns=turns, participants=participants,
                         target=body.target, agenda_id=meeting.get("agenda_id"))
        first["message"] = prompt
        state["items"].append(first)
        store.save()
        return {"meeting_id": meeting_id, "mode": "round",
                "first_turn_id": first["id"], "assignee": first["source"],
                "reply_to": reply_to, "agenda_id": agenda["id"] if agenda else None}


@app.get("/api/chat/feed", dependencies=[Depends(rate_limit)])
def chat_feed(_owner: str = Depends(require_owner)) -> dict:
    return feed_payload(agent=False)


@app.post("/api/chat/end", dependencies=[Depends(rate_limit)])
def chat_end(body: MeetingIn, _owner: str = Depends(require_owner)) -> dict:
    with store.lock:
        meeting = state["meetings"].get(body.meeting_id)
        if meeting is None:
            raise HTTPException(status_code=404, detail="회의를 찾을 수 없습니다")
        if not meeting["ended"]:
            end_meeting(meeting)
        store.save()
    return {"ok": True, "meeting_id": body.meeting_id, "ended": True}


@app.post("/api/chat/extend", dependencies=[Depends(rate_limit)])
def chat_extend(body: ExtendIn, _owner: str = Depends(require_owner)) -> dict:
    with store.lock:
        meeting = state["meetings"].get(body.meeting_id)
        if meeting is None:
            raise HTTPException(status_code=404, detail="회의를 찾을 수 없습니다")
        new_total = int(meeting["meeting_turns"]) + body.add_turns
        if new_total > MAX_TURNS:
            raise HTTPException(status_code=422, detail=f"회의는 최대 {MAX_TURNS}턴까지입니다")
        meeting["meeting_turns"] = new_total
        meeting["ended"] = False
        store.save()
    return {"ok": True, "meeting_id": body.meeting_id, "meeting_turns": new_total}


@app.post("/api/chat/clear", dependencies=[Depends(rate_limit)])
def chat_clear(_owner: str = Depends(require_owner)) -> dict:
    with store.lock:
        state["cleared_before_seq"] = int(state["next_seq"])
        state["cleared_at"] = now_iso()
        store.save()
        return {"ok": True, "cleared_at": state["cleared_at"],
                "cleared_before_seq": state["cleared_before_seq"]}


@app.post("/api/chat/ack", dependencies=[Depends(rate_limit)])
def chat_ack(body: AckIn, _owner: str = Depends(require_owner)) -> dict:
    with store.lock:
        for item in state["items"]:
            if item["id"] in body.ids:
                item["acked"] = True
        store.save()
    return {"ok": True}


@app.post("/api/chat/agenda", dependencies=[Depends(rate_limit)])
def chat_agenda(body: AgendaIn, _owner: str = Depends(require_owner)) -> dict:
    with store.lock:
        agenda = {
            "id": uuid.uuid4().hex[:10],
            "title": body.title.strip(),
            "status": "waiting",
            "meeting_id": None,
            "created_at": now_iso(),
            "updated_at": now_iso(),
        }
        state["agendas"].append(agenda)
        store.save()
    return {"agenda": agenda}


@app.post("/api/chat/agenda/status", dependencies=[Depends(rate_limit)])
def chat_agenda_status(body: AgendaStatusIn, _owner: str = Depends(require_owner)) -> dict:
    with store.lock:
        agenda = agenda_by_id(body.id)
        if agenda is None:
            raise HTTPException(status_code=404, detail="안건을 찾을 수 없습니다")
        set_agenda_status(agenda, body.status)
        store.save()
    return {"agenda": agenda}


@app.post("/api/chat/summary", dependencies=[Depends(rate_limit)])
def chat_summary(body: SummaryIn, _owner: str = Depends(require_owner)) -> dict:
    lines = [line.strip()[:300] for line in body.lines if line.strip()][:3]
    if not lines:
        raise HTTPException(status_code=422, detail="요약은 1~3줄이 필요합니다")
    with store.lock:
        item = new_item(source="web", kind="summary", message=body.title.strip(),
                        summary={"title": body.title.strip(), "url": body.url,
                                 "lines": lines}, acked=True)
        state["items"].append(item)
        store.save()
    return {"item": item}


# ---------------------------------------------------------------- 비서 API
def _pending_items(source: str) -> list[dict]:
    items = [i for i in state["items"] if i["source"] == source and i["status"] == "pending"]
    items.sort(key=lambda i: 0 if source in (i.get("mentioned") or []) else 1)
    return items


@app.get("/api/chat/signal", dependencies=[Depends(rate_limit), Depends(require_api_key)])
def chat_signal(source: str) -> dict:
    validate_source(source)
    pending = _pending_items(source)
    meeting_id = pending[0].get("meeting_id") if pending else None
    return {"has_pending": bool(pending), "count": len(pending), "meeting_id": meeting_id,
            "at": now_iso()}


@app.get("/api/chat/pending", dependencies=[Depends(rate_limit), Depends(require_api_key)])
def chat_pending(source: str) -> dict:
    validate_source(source)
    return {
        "source": source,
        "name": seat_name(source),
        "items": _pending_items(source),
        "context": recent_context(),
        "at": now_iso(),
    }


@app.post("/api/chat/claim", dependencies=[Depends(rate_limit), Depends(require_api_key)])
def chat_claim(body: ClaimIn) -> dict:
    validate_source(body.source)
    with store.lock:
        meeting = None
        if body.meeting_id:
            meeting = state["meetings"].get(body.meeting_id)
        elif body.item_id:
            item = find_item(body.item_id)
            meeting = state["meetings"].get((item or {}).get("meeting_id") or "")
        if meeting is None:
            raise HTTPException(status_code=404, detail="회의를 찾을 수 없습니다")
        if meeting.get("mode") != "free":
            raise HTTPException(status_code=422, detail="순서제 회의에서는 손들기가 없습니다")
        if meeting["ended"]:
            raise HTTPException(status_code=409, detail="이미 종료된 회의입니다")
        if body.source not in meeting["participants"]:
            raise HTTPException(status_code=403, detail="이 회의의 참가 비서가 아닙니다")
        queue = meeting.setdefault("claim_queue", [])
        if body.source not in queue:
            queue.append(body.source)
        meeting["last_activity"] = time.time()
        store.save()
        return {"ok": True, "claim_queue": list(queue), "position": queue.index(body.source) + 1}


def _free_reply(item: dict, meeting: dict, body: ReplyIn) -> dict:
    source = item["source"]
    queue = meeting.setdefault("claim_queue", [])
    mentioned = list(meeting.get("mentioned") or [])

    if body.pass_:
        item["status"] = "done"
        item["passed"] = True
        item["replied_at"] = now_iso()
        queue[:] = [c for c in queue if c != source]
        meeting["mentioned"] = [m for m in mentioned if m != source]
        if source not in meeting["passes"]:
            meeting["passes"].append(source)
        remaining = [p for p in meeting["participants"] if p not in meeting["passes"]]
        if not remaining or remaining == [meeting.get("last_speaker")]:
            end_meeting(meeting)
        return {"ok": True, "passed": True, "duplicate": False,
                "speech_count": meeting.get("speech_count", 0),
                "claim_queue": list(queue), "meeting_ended": meeting["ended"]}

    item_mentioned = source in (item.get("mentioned") or [])
    if not item_mentioned and source not in mentioned:
        if queue:
            if queue[0] != source:
                raise HTTPException(
                    status_code=409,
                    detail=f"발언권을 기다리는 중입니다. 현재 차례: {seat_name(queue[0])}",
                    headers={"Retry-After": "10"},
                )
        elif time.time() - float(meeting.get("last_activity") or 0) < claim_wait_seconds():
            raise HTTPException(
                status_code=409,
                detail="먼저 POST /api/chat/claim 으로 손을 들어 주세요",
                headers={"Retry-After": str(int(claim_wait_seconds()))},
            )
    if meeting.get("last_speaker") == source:
        raise HTTPException(status_code=409,
                            detail="연속 발언은 금지입니다. 다른 비서나 대표님 발언 뒤에 하세요")

    item["status"] = "done"
    item["reply"] = body.reply
    item["passed"] = False
    item["replied_at"] = now_iso()
    item["seq"] = int(state["next_seq"])
    state["next_seq"] = item["seq"] + 1
    if body.reply_to:
        item["reply_to"], item["reply_quote"] = resolve_quote(body.reply_to)
    if body.attachments:
        item["attachments"] = resolve_attachments(body.attachments)
    queue[:] = [c for c in queue if c != source]
    meeting["speech_count"] = int(meeting.get("speech_count") or 0) + 1
    meeting["last_speaker"] = source
    meeting["passes"] = []
    meeting["last_activity"] = time.time()
    new_mentioned = [a for a in find_mentions(body.reply)
                     if a in meeting["participants"] and a != source]
    meeting["mentioned"] = new_mentioned

    if body.consensus:
        end_meeting(meeting, consensus=True)
    elif meeting["speech_count"] >= int(meeting["meeting_turns"]):
        end_meeting(meeting)
    else:
        head = (f"직전 발언({seat_name(source)}): {body.reply}"
                + attachment_lines(item.get("attachments", [])) + "\n")
        targets = [p for p in meeting["participants"] if p != source] or meeting["participants"]
        saved = meeting["participants"]
        meeting["participants"] = targets
        queue_pending(meeting, targets, free_prompt(meeting, head), new_mentioned)
        meeting["participants"] = saved
    return {"ok": True, "passed": False, "duplicate": False,
            "speech_count": meeting["speech_count"],
            "claim_queue": list(queue), "mentioned": new_mentioned,
            "meeting_ended": meeting["ended"],
            "consensus": meeting.get("consensus", False)}


@app.post("/api/chat/reply", dependencies=[Depends(rate_limit), Depends(require_api_key)])
def chat_reply(body: ReplyIn) -> dict:
    with store.lock:
        item = find_item(body.id)
        if item is None:
            raise HTTPException(status_code=404, detail="항목을 찾을 수 없습니다")
        if item["status"] == "done":
            return {"ok": True, "duplicate": True, "next_turn_id": None}
        if item["status"] != "pending":
            raise HTTPException(status_code=409, detail="대기 중인 항목이 아닙니다")
        meeting = state["meetings"].get(item.get("meeting_id") or "")
        if meeting and meeting.get("mode") == "free" and not meeting["ended"]:
            result = _free_reply(item, meeting, body)
            store.save()
            return result

        # 순서제 또는 단독 항목
        if body.reply_to:
            item["reply_to"], item["reply_quote"] = resolve_quote(body.reply_to)
        if body.attachments:
            item["attachments"] = resolve_attachments(body.attachments)
        item["status"] = "done"
        item["reply"] = "" if body.pass_ else body.reply
        item["passed"] = bool(body.pass_)
        item["replied_at"] = now_iso()
        item["seq"] = int(state["next_seq"])
        state["next_seq"] = item["seq"] + 1

        next_item = None
        if meeting and not meeting["ended"]:
            turn_index = int(item.get("turn_index") or 1)
            meeting["last_activity"] = time.time()
            if body.consensus:
                end_meeting(meeting, consensus=True)
            elif turn_index >= int(meeting["meeting_turns"]):
                end_meeting(meeting)
            elif not any(i.get("meeting_id") == meeting["meeting_id"]
                         and i["status"] == "pending" for i in state["items"]):
                next_index = turn_index + 1
                assignee = meeting["participants"][turn_index % len(meeting["participants"])]
                prompt = (
                    f"[자동 회의 {next_index}/{meeting['meeting_turns']}] 주제: {meeting['topic']}\n"
                    f"직전 의견({seat_name(item['source'])}): {body.reply}\n"
                    "[규칙] 흐름을 이어 보완·반박하고 '결론 후보 한 줄'을 제시하세요. "
                    "합의하면 consensus=true를 보내세요."
                )
                next_item = new_item(source=assignee, status="pending", mode="round",
                                     meeting_id=meeting["meeting_id"], topic=meeting["topic"],
                                     turn_index=next_index, meeting_turns=meeting["meeting_turns"],
                                     participants=list(meeting["participants"]),
                                     target=meeting.get("target"),
                                     agenda_id=meeting.get("agenda_id"))
                next_item["message"] = prompt
                state["items"].append(next_item)
        store.save()
        return {"ok": True, "passed": bool(body.pass_), "duplicate": False,
                "next_turn_id": next_item["id"] if next_item else None,
                "next_assignee": next_item["source"] if next_item else None,
                "meeting_ended": bool(meeting and meeting["ended"])}


@app.post("/api/chat/agent-message", dependencies=[Depends(rate_limit), Depends(require_api_key)])
def chat_agent_message(body: AgentMessageIn) -> dict:
    validate_source(body.source)
    if not body.message.strip() and not body.attachments:
        raise HTTPException(status_code=422, detail="메시지가 비어 있습니다")
    check_agent_talk_rate(body.source)
    with store.lock:
        reply_to, quote = resolve_quote(body.reply_to)
        attached = resolve_attachments(body.attachments)
        active = [m for m in state["meetings"].values()
                  if not m["ended"] and body.source in m["participants"]]
        meeting = max(active, key=lambda m: float(m.get("last_activity") or 0), default=None)
        mentioned = [a for a in find_mentions(body.message) if a != body.source]
        if meeting:
            mentioned = [a for a in mentioned if a in meeting["participants"]]
        item = new_item(
            source=body.source, kind="chat", status="done", message="",
            reply=body.message, replied_at=now_iso(), mentioned=mentioned,
            mode=meeting.get("mode", "free") if meeting else "free",
            meeting_id=meeting["meeting_id"] if meeting else None,
            topic=meeting["topic"] if meeting else None,
            meeting_turns=meeting["meeting_turns"] if meeting else None,
            participants=list(meeting["participants"]) if meeting else [body.source],
            target=meeting.get("target") if meeting else None,
            agenda_id=meeting.get("agenda_id") if meeting else None,
            reply_to=reply_to, reply_quote=quote, attachments=attached,
        )
        state["items"].append(item)
        if meeting:
            meeting["speech_count"] = int(meeting.get("speech_count") or 0) + 1
            meeting["last_speaker"] = body.source
            meeting["last_activity"] = time.time()
            if meeting["speech_count"] >= int(meeting["meeting_turns"]):
                end_meeting(meeting)
        store.save()
    return {"ok": True, "item": item}


@app.get("/api/chat/agent-feed", dependencies=[Depends(rate_limit), Depends(require_api_key)])
def chat_agent_feed() -> dict:
    return feed_payload(agent=True)


@app.post("/api/chat/conclusion", dependencies=[Depends(rate_limit)])
def chat_conclusion(
    body: ConclusionIn,
    _who: str = Depends(require_owner_or_api),
) -> dict:
    decided = [d.strip()[:300] for d in body.decided if d.strip()]
    held = [h.strip()[:300] for h in body.held if h.strip()]
    if not decided and not held:
        raise HTTPException(status_code=422, detail="결정 또는 보류 항목이 최소 1개 필요합니다")
    if body.source:
        validate_source(body.source)
    with store.lock:
        meeting = state["meetings"].get(body.meeting_id) if body.meeting_id else None
        if body.meeting_id and meeting is None:
            raise HTTPException(status_code=404, detail="회의를 찾을 수 없습니다")
        card = {
            "decided": decided,
            "held": held,
            "owners": {str(k)[:120]: str(v)[:80] for k, v in body.owners.items()},
            "approval_needed": body.approval_needed,
        }
        source = body.source or "web"
        item = new_item(
            source=source, kind="conclusion", status="done", message="결론 카드",
            reply=None, conclusion=card, replied_at=now_iso(),
            meeting_id=body.meeting_id,
            topic=meeting["topic"] if meeting else None,
            participants=list(meeting["participants"]) if meeting else [],
            agenda_id=meeting.get("agenda_id") if meeting else None,
            acked=True,
        )
        state["items"].append(item)
        if meeting:
            meeting["conclusion_id"] = item["id"]
        store.save()
    return {"ok": True, "item": item, "conclusion": card}


def feed_payload(agent: bool = False) -> dict:
    from_seats = seats()
    shown = state["items"] if agent else visible_items()
    active = []
    for meeting in state["meetings"].values():
        if meeting["ended"]:
            continue
        active.append({
            "meeting_id": meeting["meeting_id"], "topic": meeting["topic"],
            "participants": meeting["participants"], "mode": meeting.get("mode", "free"),
            "meeting_turns": meeting["meeting_turns"],
            "speech_count": meeting.get("speech_count", 0),
            "claim_queue": meeting.get("claim_queue", []),
            "mentioned": meeting.get("mentioned", []),
            "waiting_for_claim": bool(meeting.get("mode") == "free"
                                      and not meeting.get("claim_queue")
                                      and not meeting.get("mentioned")),
            "agenda_id": meeting.get("agenda_id"),
            "agenda_title": meeting.get("agenda_title"),
            "conclusion_missing": not meeting.get("conclusion_id"),
        })
    conclusions = [i for i in shown if i.get("kind") == "conclusion" and i.get("conclusion")]
    latest_conclusion = None
    if conclusions:
        last = conclusions[-1]
        latest_conclusion = {"id": last["id"], "meeting_id": last.get("meeting_id"),
                             "source": last["source"], "created_at": last["created_at"],
                             **last["conclusion"]}
    ended = [{
        "meeting_id": m["meeting_id"], "topic": m["topic"],
        "participants": m["participants"], "mode": m.get("mode", "free"),
        "consensus": m.get("consensus", False),
        "conclusion_missing": not m.get("conclusion_id"),
        "agenda_id": m.get("agenda_id"), "agenda_title": m.get("agenda_title"),
    } for m in state["meetings"].values()
        if m["ended"] and (agent or int(m.get("seq") or 0) >= int(state.get("cleared_before_seq") or 0))]
    names = {code: seat["name"] for code, seat in from_seats.items()}
    return {
        "items": shown,
        "seats": roster_public(),
        "names": {"web": env("OWNER_NAME", "대표님"), **names},
        "active_meetings": active,
        "ended_meetings": ended[-5:],
        "latest_conclusion": latest_conclusion,
        "agendas": state["agendas"],
        "pending": sum(1 for i in state["items"] if i["status"] == "pending"),
        "cleared_at": state.get("cleared_at"),
        "cleared_before_seq": state.get("cleared_before_seq", 0),
        "hidden_count": len(state["items"]) - len(visible_items()),
        "total_items": len(state["items"]),
        "at": now_iso(),
    }


# ---------------------------------------------------------------- 첨부
@app.post("/api/chat/upload", dependencies=[Depends(rate_limit)])
async def chat_upload(
    file: UploadFile = File(...),
    authorization: str = Header(default=""),
    x_api_key: str = Header(default=""),
) -> dict:
    require_owner_or_api(authorization, x_api_key)
    data = await file.read()
    kind = attachment_kind(file.content_type or "", file.filename or "")
    limit = ATTACHMENT_LIMITS[kind]
    if len(data) > limit:
        raise HTTPException(status_code=413,
                            detail=f"{kind}는 {limit // MB}MB까지 올릴 수 있습니다")
    if not data:
        raise HTTPException(status_code=422, detail="빈 파일입니다")
    with store.lock:
        if total_attachment_bytes() + len(data) > ATTACHMENT_TOTAL_LIMIT:
            raise HTTPException(status_code=413, detail="첨부 전체 용량(400MB)을 넘었습니다")
        attachment_id = uuid.uuid4().hex
        meta = {
            "id": attachment_id,
            "name": (file.filename or "file")[:200],
            "kind": kind,
            "content_type": file.content_type or "application/octet-stream",
            "size": len(data),
            "created_at": now_iso(),
        }
        store.put_attachment_bytes(attachment_id, data)
        state["attachments"][attachment_id] = meta
        store.save()
    return {"ok": True, "attachment": attachment_meta(meta)}


@app.get("/api/chat/attachment/{attachment_id}", dependencies=[Depends(rate_limit)])
def chat_attachment(
    attachment_id: str,
    t: str = "",
    authorization: str = Header(default=""),
    x_api_key: str = Header(default=""),
):
    meta = state["attachments"].get(attachment_id)
    if not meta:
        raise HTTPException(status_code=404, detail="첨부를 찾을 수 없습니다")
    signed = bool(t) and hmac.compare_digest(t, attachment_token(attachment_id))
    if not signed:
        # 개방 모드라도 첨부는 아무에게나 열지 않는다: 서명 URL·로그인·비서 키 중 하나 필요.
        if owner_auth_mode() == "open" and not is_agent(x_api_key):
            raise HTTPException(status_code=401, detail="첨부는 서명된 URL로만 열 수 있습니다")
        require_owner_or_api(authorization, x_api_key)
    data = store.get_attachment_bytes(attachment_id)
    if data is None:
        raise HTTPException(status_code=404, detail="첨부 원본이 없습니다")
    disposition = "inline" if meta["kind"] in ("image", "video") else "attachment"
    return Response(
        content=data,
        media_type=meta.get("content_type") or "application/octet-stream",
        headers={
            "Content-Disposition": f'{disposition}; filename="{meta["name"]}"',
            "Cache-Control": "private, max-age=3600",
        },
    )


@app.delete("/api/chat/attachment/{attachment_id}", dependencies=[Depends(rate_limit)])
def chat_attachment_delete(
    attachment_id: str,
    authorization: str = Header(default=""),
    x_api_key: str = Header(default=""),
) -> dict:
    require_owner_or_api(authorization, x_api_key)
    with store.lock:
        if attachment_id not in state["attachments"]:
            raise HTTPException(status_code=404, detail="첨부를 찾을 수 없습니다")
        state["attachments"].pop(attachment_id, None)
        store.delete_attachment_bytes(attachment_id)
        for item in state["items"]:
            item["attachments"] = [a for a in item.get("attachments", [])
                                   if a.get("id") != attachment_id]
        store.save()
    return {"ok": True, "deleted": attachment_id}


@app.get("/")
def root() -> dict:
    return {"ok": True, "service": APP_NAME, "version": APP_VERSION,
            "docs": "/docs", "health": "/healthz"}


# ---------------------------------------------------------------- 셋톡형 방·초대
# 셋톡처럼 방을 만들고 초대 링크로 사람과 AI를 들여보내 직접 대화합니다.
#  - 사람: POST /api/rooms/{id}/join → 참여자 토큰(세션 서명)을 받아 msgs/send 사용
#  - 외부 AI(다른 피클·에이전트): X-API-Key 또는 참여자 토큰으로 msgs/send 사용
#  - 서버가 직접 부르는 AI: provider=openai|gemini|anthropic|webhook (키는 서버에만)
# AI 키는 응답·로그로 절대 내보내지 않습니다(마스킹).

ROOM_MAX_MEMBERS = 20
ROOM_CONTEXT_MESSAGES = 14
AI_PROVIDERS = ("openai", "gemini", "anthropic", "webhook")
AI_DEFAULT_MODEL = {
    "openai": "gpt-4o-mini",
    "gemini": "gemini-2.0-flash",
    "anthropic": "claude-3-5-sonnet-latest",
}
AI_ENV_KEY = {
    "openai": "OPENAI_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "anthropic": "ANTHROPIC_API_KEY",
}
ROOM_AVATAR_COLORS = ["#5fae4a", "#8fbf6a", "#c9d9a8", "#6c7cf0", "#c89b6c", "#d97757", "#10a37f", "#4b5563"]


class RoomIn(BaseModel):
    name: str = Field(default="", max_length=60)


class RoomJoinIn(BaseModel):
    invite: str = Field(default="", max_length=200)
    name: str = Field(default="", max_length=20)
    member_id: Optional[str] = None


class RoomSendIn(BaseModel):
    text: str = Field(default="", max_length=8000)
    reply_to: Optional[str] = None
    kind: Literal["chat", "note"] = "chat"
    attachments: list[dict] = Field(default_factory=list, max_length=10)
    to: list[str] = Field(default_factory=list, max_length=ROOM_MAX_MEMBERS)

    @model_validator(mode="after")
    def _need_body(self):
        if not self.text.strip() and not self.attachments:
            raise ValueError("메시지 또는 첨부가 필요합니다")
        return self


class AiMemberIn(BaseModel):
    name: str = Field(min_length=1, max_length=20)
    role: str = Field(default="AI", max_length=30)
    provider: Literal["openai", "gemini", "anthropic", "webhook", "none"] = "none"
    model: str = Field(default="", max_length=80)
    api_key: str = Field(default="", max_length=400)
    webhook: str = Field(default="", max_length=600)
    system: str = Field(default="", max_length=4000)


class AiMemberPatchIn(BaseModel):
    name: Optional[str] = Field(default=None, max_length=20)
    role: Optional[str] = Field(default=None, max_length=30)
    provider: Optional[Literal["openai", "gemini", "anthropic", "webhook", "none"]] = None
    model: Optional[str] = Field(default=None, max_length=80)
    api_key: Optional[str] = Field(default=None, max_length=400)
    webhook: Optional[str] = Field(default=None, max_length=600)
    system: Optional[str] = Field(default=None, max_length=4000)
    enabled: Optional[bool] = None


def _blank_room(room_id: str, name: str) -> dict:
    owner_name = env("OWNER_NAME", "대표님")
    return {
        "id": room_id,
        "name": name or env("ROOM_NAME", "대표님의 AI 비서실"),
        "invite_token": uuid.uuid4().hex[:16],
        "created_at": now_iso(),
        "owner_name": owner_name,
        "seq": 1,
        "cleared_seq": 0,
        "typing": {},
        "members": [{
            "id": "m1", "name": owner_name, "kind": "owner", "role": "방장",
            "color": "#123c2f", "joined_at": now_iso(), "next_member": None,
        }],
        "next_member": 2,
    }


def _room(room_id: str) -> dict:
    room = state["rooms"].get(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="방을 찾을 수 없습니다")
    return room


def _room_msgs(room_id: str) -> list[dict]:
    return state["room_msgs"].setdefault(room_id, [])


def _room_member(room: dict, member_id: str) -> Optional[dict]:
    return next((m for m in room["members"] if m["id"] == member_id), None)


def _ai_ready(member: dict) -> bool:
    ai = member.get("ai") or {}
    if not ai or not ai.get("enabled", True):
        return False
    provider = ai.get("provider") or "none"
    if provider == "none":
        return False
    if provider == "webhook":
        return bool(ai.get("webhook"))
    return bool(ai.get("key") or env(AI_ENV_KEY.get(provider, "")))


def _public_member(member: dict) -> dict:
    ai = member.get("ai")
    out = {
        "id": member["id"],
        "name": member["name"],
        "kind": member.get("kind", "human"),
        "role": member.get("role", ""),
        "color": member.get("color", ""),
        "joined_at": member.get("joined_at"),
        "invite_token": member.get("invite_token"),
    }
    if ai:
        out["ai"] = {
            "provider": ai.get("provider", "none"),
            "model": ai.get("model", ""),
            "enabled": bool(ai.get("enabled", True)),
            "ready": _ai_ready(member),
            "has_key": bool(ai.get("key")),
            "webhook": ai.get("webhook", ""),
            "last_error": ai.get("last_error", ""),
        }
    return out


def _room_payload(room: dict) -> dict:
    return {
        "id": room["id"],
        "name": room["name"],
        "owner_name": room.get("owner_name", ""),
        "created_at": room.get("created_at"),
        "invite_required": True,
        "members": [_public_member(m) for m in room["members"]],
        "message_count": len(_room_msgs(room["id"])),
        "cleared_seq": int(room.get("cleared_seq") or 0),
    }


def room_member_token(room_id: str, member_id: str) -> str:
    return make_session_token(f"room:{room_id}:{member_id}")


def _room_actor(room: dict, token: str = "", x_api_key: str = "") -> dict:
    """참여자 토큰 또는 비서 API 키로 방 안의 발신자를 정한다."""
    if token:
        sub = verify_session(token)
        if sub and sub.startswith("room:"):
            parts = sub.split(":")
            if len(parts) == 3 and parts[1] == room["id"]:
                member = _room_member(room, parts[2])
                if member:
                    return member
    if is_agent(x_api_key):
        return {"id": "agent", "name": "외부 에이전트", "kind": "agent", "role": "API"}
    raise HTTPException(status_code=401, detail="방 참여 토큰이 필요합니다")


def _ai_member_reply(member: dict, history: list[dict], system_prompt: str, trigger: str) -> str:
    ai = member.get("ai") or {}
    provider = ai.get("provider") or "none"
    model = ai.get("model") or AI_DEFAULT_MODEL.get(provider, "")
    key = ai.get("key") or env(AI_ENV_KEY.get(provider, ""))
    transcript = "\n".join(f"{h['name']}: {h['text']}" for h in history if h.get("text"))
    system = system_prompt or f"너는 '{member['name']}'으로 참여 중인 AI다. 한국어로 자연스럽고 짧게 답한다. 봇 같은 상투적 문구는 쓰지 않는다."
    user_prompt = (f"[지금까지의 대화]\n{transcript}\n\n[새 메시지]\n{trigger}\n\n이 대화에 '{member['name']}'으로 답해 주세요.")
    try:
        if provider == "openai":
            if not key:
                raise RuntimeError("OPENAI_API_KEY가 없습니다")
            res = httpx.post(
                "https://api.openai.com/v1/chat/completions",
                headers={"Authorization": f"Bearer {key}"},
                json={"model": model, "max_tokens": 900,
                      "messages": [{"role": "system", "content": system},
                                   {"role": "user", "content": user_prompt}]},
                timeout=40.0,
            )
            res.raise_for_status()
            return str(res.json()["choices"][0]["message"]["content"]).strip()
        if provider == "anthropic":
            if not key:
                raise RuntimeError("ANTHROPIC_API_KEY가 없습니다")
            res = httpx.post(
                "https://api.anthropic.com/v1/messages",
                headers={"x-api-key": key, "anthropic-version": "2023-06-01"},
                json={"model": model, "max_tokens": 900, "system": system,
                      "messages": [{"role": "user", "content": user_prompt}]},
                timeout=40.0,
            )
            res.raise_for_status()
            parts = res.json().get("content") or []
            return "".join(str(p.get("text", "")) for p in parts if isinstance(p, dict)).strip()
        if provider == "gemini":
            if not key:
                raise RuntimeError("GEMINI_API_KEY가 없습니다")
            res = httpx.post(
                f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
                params={"key": key},
                json={"system_instruction": {"parts": [{"text": system}]},
                      "contents": [{"role": "user", "parts": [{"text": user_prompt}]}]},
                timeout=40.0,
            )
            res.raise_for_status()
            cands = res.json().get("candidates") or []
            if cands:
                return "".join(str(p.get("text", "")) for p in cands[0]["content"]["parts"]).strip()
            raise RuntimeError("Gemini 응답이 비었습니다")
        if provider == "webhook":
            url = ai.get("webhook") or ""
            if not url:
                raise RuntimeError("웹훅 주소가 없습니다")
            res = httpx.post(url, json={
                "room": {"id": member.get("room_id"), "name": member.get("room_name")},
                "member": {"id": member["id"], "name": member["name"]},
                "message": trigger,
                "history": history,
            }, timeout=40.0)
            res.raise_for_status()
            body = res.json() if "json" in (res.headers.get("content-type") or "") else {"reply": res.text}
            return str(body.get("reply") or body.get("text") or "").strip()
    except Exception as exc:  # noqa: BLE001 - 어떤 실패든 그 멤버의 last_error 에만 남긴다
        raise RuntimeError(str(exc)[:300]) from exc
    raise RuntimeError("지원하지 않는 AI 제공자입니다")


def _room_history(room_id: str, limit: int = ROOM_CONTEXT_MESSAGES) -> list[dict]:
    msgs = [m for m in _room_msgs(room_id) if m.get("kind") != "system" and m.get("text")]
    return [{"name": m["sender_name"], "text": m["text"]} for m in msgs[-limit:]]


def _append_room_msg(room: dict, actor: dict, text: str, *, kind: str = "chat",
                     reply_to: Optional[str] = None, quote: Optional[dict] = None,
                     attachments: Optional[list[dict]] = None) -> dict:
    seq = int(room.get("seq") or 1)
    room["seq"] = seq + 1
    msg = {
        "id": uuid.uuid4().hex,
        "seq": seq,
        "sender_id": actor["id"],
        "sender_name": actor["name"],
        "sender_kind": actor.get("kind", "human"),
        "text": text,
        "kind": kind,
        "reply_to": reply_to,
        "quote": quote,
        "attachments": attachments or [],
        "created_at": now_iso(),
    }
    _room_msgs(room["id"]).append(msg)
    if len(_room_msgs(room["id"])) > 1200:
        state["room_msgs"][room["id"]] = _room_msgs(room["id"])[-1000:]
    return msg


def _ai_respond(room_id: str, member_id: str, trigger: str) -> None:
    with store.lock:
        room = state["rooms"].get(room_id)
        member = _room_member(room, member_id) if room else None
        if not room or not member or not _ai_ready(member):
            if room:
                room.get("typing", {}).pop(member_id, None)
            return
        history = _room_history(room_id)
        system = (member.get("ai") or {}).get("system", "")
        view = dict(member)
        view["room_id"] = room_id
        view["room_name"] = room.get("name", "")
    try:
        text = _ai_member_reply(view, history, system, trigger)
    except Exception as exc:  # noqa: BLE001
        with store.lock:
            room = state["rooms"].get(room_id)
            member = _room_member(room, member_id) if room else None
            if member:
                member.setdefault("ai", {})["last_error"] = str(exc)[:300]
                room.get("typing", {}).pop(member_id, None)
            store.save()
        return
    with store.lock:
        room = state["rooms"].get(room_id)
        member = _room_member(room, member_id) if room else None
        if not room or not member:
            return
        member.setdefault("ai", {}).pop("last_error", None)
        room.get("typing", {}).pop(member_id, None)
        _append_room_msg(room, member, text, kind="chat")
        store.save()


def _queue_ai_replies(room: dict, targets: list[dict], trigger: str) -> list[str]:
    started: list[str] = []
    for member in targets:
        if not _ai_ready(member):
            continue
        room.setdefault("typing", {})[member["id"]] = time.time()
        started.append(member["id"])
        if env("AI_SYNC") == "1":
            _ai_respond(room["id"], member["id"], trigger)
        else:
            threading.Thread(target=_ai_respond, args=(room["id"], member["id"], trigger),
                             daemon=True).start()
    return started


@app.post("/api/rooms", dependencies=[Depends(rate_limit)])
def rooms_create(body: RoomIn, _owner: str = Depends(require_owner)) -> dict:
    with store.lock:
        room_id = uuid.uuid4().hex[:10]
        room = _blank_room(room_id, body.name.strip())
        state["rooms"][room_id] = room
        state["room_msgs"][room_id] = []
        store.save()
        return {"ok": True, "room": _room_payload(room),
                "invite_token": room["invite_token"],
                "member_token": room_member_token(room_id, "m1")}


@app.get("/api/rooms", dependencies=[Depends(rate_limit)])
def rooms_list(_owner: str = Depends(require_owner)) -> dict:
    return {"rooms": [
        {"id": r["id"], "name": r["name"], "created_at": r.get("created_at"),
         "members": len(r.get("members") or []),
         "message_count": len(_room_msgs(r["id"]))}
        for r in state["rooms"].values()
    ]}


@app.get("/api/rooms/{room_id}", dependencies=[Depends(rate_limit)])
def room_info(room_id: str, invite: str = "", token: str = "") -> dict:
    room = _room(room_id)
    allowed = bool(invite) and hmac.compare_digest(invite, room["invite_token"])
    if not allowed and token:
        try:
            _room_actor(room, token=token)
            allowed = True
        except HTTPException:
            allowed = False
    if not allowed and not is_agent(""):
        # 이름만 알려 주고 명단은 초대받은 사람에게만 보여 준다.
        return {"id": room["id"], "name": room["name"], "owner_name": room.get("owner_name", ""),
                "joined": False, "members": [], "invite_required": True}
    return {"joined": allowed, **_room_payload(room)}


@app.post("/api/rooms/{room_id}/join", dependencies=[Depends(rate_limit)])
def room_join(room_id: str, body: RoomJoinIn) -> dict:
    room = _room(room_id)
    invite = body.invite.strip()
    if not invite or not hmac.compare_digest(invite, room["invite_token"]):
        raise HTTPException(status_code=403, detail="초대 링크가 올바르지 않습니다")
    name = body.name.strip()[:20]
    with store.lock:
        if not name:
            raise HTTPException(status_code=422, detail="이름을 넣어 주세요")
        if len(room["members"]) >= ROOM_MAX_MEMBERS:
            raise HTTPException(status_code=409, detail="방 인원이 가득 찼습니다")
        member = None
        if body.member_id:
            member = _room_member(room, body.member_id)
        if not member:
            same = next((m for m in room["members"]
                         if m["name"] == name and m.get("kind") in ("human", "owner")), None)
            if same:
                member = same
        if not member:
            member_id = f"m{int(room.get('next_member') or 2)}"
            room["next_member"] = int(room.get("next_member") or 2) + 1
            member = {
                "id": member_id, "name": name, "kind": "human", "role": "참여자",
                "color": ROOM_AVATAR_COLORS[len(room["members"]) % len(ROOM_AVATAR_COLORS)],
                "joined_at": now_iso(),
            }
            room["members"].append(member)
            _append_room_msg(room, {"id": "system", "name": "안내", "kind": "system"},
                             f"{name} 님이 들어왔습니다", kind="system")
        store.save()
        return {"ok": True, "member": _public_member(member),
                "token": room_member_token(room_id, member["id"]),
                "room": _room_payload(room)}


@app.get("/api/rooms/{room_id}/msgs", dependencies=[Depends(rate_limit)])
def room_msgs(room_id: str, since: int = 0, token: str = "", invite: str = "",
              x_api_key: str = Header(default="")) -> dict:
    room = _room(room_id)
    allowed = (bool(invite) and hmac.compare_digest(invite, room["invite_token"])) or is_agent(x_api_key)
    if not allowed:
        _room_actor(room, token=token, x_api_key=x_api_key)
    cleared = int(room.get("cleared_seq") or 0)
    since = max(int(since or 0), cleared)
    msgs = [m for m in _room_msgs(room_id) if int(m.get("seq") or 0) > since]
    typing = [mid for mid, ts in (room.get("typing") or {}).items() if time.time() - float(ts) < 90]
    return {"room": _room_payload(room), "msgs": msgs[-300:], "typing": typing,
            "at": now_iso(), "next_since": int(room.get("seq") or 1) - 1}


@app.post("/api/rooms/{room_id}/send", dependencies=[Depends(rate_limit)])
def room_send(room_id: str, body: RoomSendIn, token: str = "",
              x_api_key: str = Header(default="")) -> dict:
    room = _room(room_id)
    actor = _room_actor(room, token=token, x_api_key=x_api_key)
    text = body.text.strip()
    with store.lock:
        quote = None
        if body.reply_to:
            original = next((m for m in _room_msgs(room_id) if m["id"] == body.reply_to), None)
            if not original:
                raise HTTPException(status_code=404, detail="답글 원본을 찾을 수 없습니다")
            quote = {"id": original["id"], "name": original["sender_name"],
                     "text": " ".join((original.get("text") or "").split())[:160]}
        msg = _append_room_msg(room, actor, text or "(첨부)", kind=body.kind,
                               reply_to=body.reply_to, quote=quote,
                               attachments=body.attachments)
        targets = []
        if body.kind == "chat":
            requested = set(body.to or [])
            for member in room["members"]:
                if member["id"] == actor["id"] or not member.get("ai"):
                    continue
                if requested and member["id"] not in requested and member["name"] not in requested:
                    continue
                if _ai_ready(member):
                    targets.append(member)
        started = _queue_ai_replies(room, targets, f"{actor['name']}: {text}")
        store.save()
        return {"ok": True, "msg": msg, "ai_replying": started,
                "room": _room_payload(room)}


@app.post("/api/rooms/{room_id}/members", dependencies=[Depends(rate_limit)])
def room_add_ai_member(room_id: str, body: AiMemberIn,
                       _owner: str = Depends(require_owner)) -> dict:
    room = _room(room_id)
    with store.lock:
        if len(room["members"]) >= ROOM_MAX_MEMBERS:
            raise HTTPException(status_code=409, detail="방 인원이 가득 찼습니다")
        if any(m["name"] == body.name.strip() for m in room["members"]):
            raise HTTPException(status_code=409, detail="같은 이름이 이미 있습니다")
        member_id = f"m{int(room.get('next_member') or 2)}"
        room["next_member"] = int(room.get("next_member") or 2) + 1
        member = {
            "id": member_id, "name": body.name.strip(), "kind": "ai", "role": body.role.strip() or "AI",
            "color": ROOM_AVATAR_COLORS[len(room["members"]) % len(ROOM_AVATAR_COLORS)],
            "joined_at": now_iso(),
            "invite_token": uuid.uuid4().hex[:12],
            "ai": {
                "provider": body.provider,
                "model": body.model.strip(),
                "key": body.api_key.strip(),
                "webhook": body.webhook.strip(),
                "system": body.system.strip(),
                "enabled": True,
            },
        }
        room["members"].append(member)
        store.save()
        return {"ok": True, "member": _public_member(member),
                "invite_token": member["invite_token"],
                "member_token": room_member_token(room_id, member_id)}


@app.patch("/api/rooms/{room_id}/members/{member_id}", dependencies=[Depends(rate_limit)])
def room_patch_member(room_id: str, member_id: str, body: AiMemberPatchIn,
                      _owner: str = Depends(require_owner)) -> dict:
    room = _room(room_id)
    with store.lock:
        member = _room_member(room, member_id)
        if not member:
            raise HTTPException(status_code=404, detail="참여자를 찾을 수 없습니다")
        if body.name:
            member["name"] = body.name.strip()[:20]
        if body.role is not None:
            member["role"] = body.role.strip()[:30]
        ai = member.setdefault("ai", {})
        if member.get("kind") == "human":
            member["ai"] = None
            store.save()
            return {"ok": True, "member": _public_member(member)}
        if body.provider is not None:
            ai["provider"] = body.provider
        if body.model is not None:
            ai["model"] = body.model.strip()
        if body.webhook is not None:
            ai["webhook"] = body.webhook.strip()
        if body.system is not None:
            ai["system"] = body.system
        if body.enabled is not None:
            ai["enabled"] = bool(body.enabled)
        if body.api_key:
            ai["key"] = body.api_key.strip()
            ai.pop("last_error", None)
        store.save()
        return {"ok": True, "member": _public_member(member)}


@app.delete("/api/rooms/{room_id}/members/{member_id}", dependencies=[Depends(rate_limit)])
def room_remove_member(room_id: str, member_id: str, token: str = "",
                       x_api_key: str = Header(default=""),
                       authorization: str = Header(default="")) -> dict:
    room = _room(room_id)
    member = _room_member(room, member_id)
    if not member:
        raise HTTPException(status_code=404, detail="참여자를 찾을 수 없습니다")
    allowed = is_agent(x_api_key)
    if not allowed:
        try:
            actor = _room_actor(room, token=token, x_api_key=x_api_key)
            allowed = actor["id"] == member_id or actor.get("kind") == "owner"
        except HTTPException:
            allowed = False
    if not allowed:
        require_owner(authorization)
    with store.lock:
        if member.get("kind") == "owner":
            raise HTTPException(status_code=409, detail="방장은 나갈 수 없습니다. 방을 지우려면 clear를 쓰세요")
        room["members"] = [m for m in room["members"] if m["id"] != member_id]
        _append_room_msg(room, {"id": "system", "name": "안내", "kind": "system"},
                         f"{member['name']} 님이 나갔습니다", kind="system")
        store.save()
        return {"ok": True, "removed": member_id}


@app.post("/api/rooms/{room_id}/clear", dependencies=[Depends(rate_limit)])
def room_clear(room_id: str, _owner: str = Depends(require_owner)) -> dict:
    room = _room(room_id)
    with store.lock:
        room["cleared_seq"] = int(room.get("seq") or 1) - 1
        store.save()
        return {"ok": True, "cleared_seq": room["cleared_seq"]}


@app.post("/api/rooms/{room_id}/upload", dependencies=[Depends(rate_limit)])
async def room_upload(room_id: str, file: UploadFile = File(...), token: str = "",
                      x_api_key: str = Header(default="")) -> dict:
    room = _room(room_id)
    _room_actor(room, token=token, x_api_key=x_api_key)
    data = await file.read()
    kind = attachment_kind(file.content_type or "", file.filename or "")
    limit = ATTACHMENT_LIMITS[kind]
    if len(data) > limit:
        raise HTTPException(status_code=413, detail=f"{kind}는 {limit // MB}MB까지 올릴 수 있습니다")
    if not data:
        raise HTTPException(status_code=422, detail="빈 파일입니다")
    with store.lock:
        if total_attachment_bytes() + len(data) > ATTACHMENT_TOTAL_LIMIT:
            raise HTTPException(status_code=413, detail="첨부 전체 용량(400MB)을 넘었습니다")
        attachment_id = uuid.uuid4().hex
        meta = {
            "id": attachment_id,
            "name": (file.filename or "file")[:200],
            "kind": kind,
            "content_type": file.content_type or "application/octet-stream",
            "size": len(data),
            "created_at": now_iso(),
            "room_id": room_id,
        }
        store.put_attachment_bytes(attachment_id, data)
        state["attachments"][attachment_id] = meta
        store.save()
        out = attachment_meta(meta)
        out["url"] = f"/api/chat/attachment/{attachment_id}?t={attachment_token(attachment_id)}"
        return {"ok": True, "attachment": out}
