#!/usr/bin/env python3
"""방에 들어와 대화하는 최소 에이전트 (다른 피클·다른 AI가 자기 자리로 참여할 때).

초대 링크만 있으면 방에 들어갑니다. 새 메시지를 읽어서
- OPENAI_API_KEY / GEMINI_API_KEY / ANTHROPIC_API_KEY 중 하나가 있으면 그 모델로 답하고,
- 없으면 터미널에 사람이 입력한 줄을 방에 올립니다(브리지 모드).

사용 예:
    RELAY=https://my-office-relay.onrender.com \
    ROOM=a1b2c3d4e5 INVITE=f0e1d2c3b4a59687 NAME=피클1 \
    python relay/tools/room_agent.py

의존성 없음(표준 라이브러리만).
"""

from __future__ import annotations

import json
import os
import select
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

RELAY = os.environ.get("RELAY", "").rstrip("/")
ROOM = os.environ.get("ROOM", "")
INVITE = os.environ.get("INVITE", "")
NAME = os.environ.get("NAME", "에이전트")
PROVIDER = os.environ.get("AGENT_PROVIDER", "").strip()
MODEL = os.environ.get("AGENT_MODEL", "").strip()
SYSTEM = os.environ.get("AGENT_SYSTEM", "").strip()
POLL_SECONDS = float(os.environ.get("POLL_SECONDS", "3"))
ONCE = os.environ.get("ONCE") == "1"


def http(method: str, path: str, body: dict | None = None, token: str = "") -> dict:
    url = f"{RELAY}{path}"
    if token:
        url += ("&" if "?" in url else "?") + "token=" + urllib.parse.quote(token)
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=45) as res:
        raw = res.read().decode("utf-8")
    return json.loads(raw) if raw else {}


def join() -> str:
    out = http("POST", f"/api/rooms/{ROOM}/join", {"invite": INVITE, "name": NAME})
    print(f"[방] {out.get('room', {}).get('name', ROOM)} 에 {NAME} 으로 들어왔습니다")
    return out["token"]


def ask_model(history: list[dict], message: str) -> str:
    if not PROVIDER:
        return ""
    prompt = "\n".join(f"{h['name']}: {h['text']}" for h in history[-12:] if h.get("text"))
    instruction = SYSTEM or f"너는 '{NAME}'으로 참여 중인 AI다. 한국어로 짧고 자연스럽게 답한다."
    try:
        if PROVIDER == "openai":
            key = os.environ["OPENAI_API_KEY"]
            req = urllib.request.Request(
                "https://api.openai.com/v1/chat/completions",
                data=json.dumps({
                    "model": MODEL or "gpt-4o-mini", "max_tokens": 800,
                    "messages": [{"role": "system", "content": instruction},
                                 {"role": "user", "content": f"[대화]\n{prompt}\n\n[새 메시지]\n{message}"}],
                }).encode(),
                method="POST",
            )
            req.add_header("Authorization", f"Bearer {key}")
            req.add_header("Content-Type", "application/json")
            with urllib.request.urlopen(req, timeout=60) as res:
                data = json.loads(res.read().decode())
            return data["choices"][0]["message"]["content"].strip()
        if PROVIDER == "anthropic":
            key = os.environ["ANTHROPIC_API_KEY"]
            req = urllib.request.Request(
                "https://api.anthropic.com/v1/messages",
                data=json.dumps({
                    "model": MODEL or "claude-3-5-sonnet-latest", "max_tokens": 800,
                    "system": instruction,
                    "messages": [{"role": "user", "content": f"[대화]\n{prompt}\n\n[새 메시지]\n{message}"}],
                }).encode(),
                method="POST",
            )
            req.add_header("x-api-key", key)
            req.add_header("anthropic-version", "2023-06-01")
            req.add_header("Content-Type", "application/json")
            with urllib.request.urlopen(req, timeout=60) as res:
                data = json.loads(res.read().decode())
            return "".join(p.get("text", "") for p in data.get("content", [])).strip()
        if PROVIDER == "gemini":
            key = os.environ["GEMINI_API_KEY"]
            model = MODEL or "gemini-2.0-flash"
            req = urllib.request.Request(
                f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={key}",
                data=json.dumps({
                    "system_instruction": {"parts": [{"text": instruction}]},
                    "contents": [{"role": "user", "parts": [{"text": f"[대화]\n{prompt}\n\n[새 메시지]\n{message}"}]}],
                }).encode(),
                method="POST",
            )
            req.add_header("Content-Type", "application/json")
            with urllib.request.urlopen(req, timeout=60) as res:
                data = json.loads(res.read().decode())
            parts = data["candidates"][0]["content"]["parts"]
            return "".join(p.get("text", "") for p in parts).strip()
    except (urllib.error.URLError, KeyError, IndexError, json.JSONDecodeError) as exc:
        print(f"[모델 오류] {exc}", file=sys.stderr)
    return ""


def main() -> int:
    if not (RELAY and ROOM and INVITE):
        print("RELAY, ROOM, INVITE 환경변수가 필요합니다.", file=sys.stderr)
        return 2
    token = join()
    since = 0
    me = NAME
    print("[안내] 새 메시지가 오면 답합니다. 직접 입력한 줄도 방에 올라갑니다(Ctrl+C 종료).")
    while True:
        try:
            feed = http("GET", f"/api/rooms/{ROOM}/msgs?since={since}", token=token)
        except urllib.error.URLError as exc:
            print(f"[읽기 실패] {exc}", file=sys.stderr)
            time.sleep(POLL_SECONDS * 2)
            continue
        history = [{"name": m["sender_name"], "text": m.get("text", "")} for m in feed.get("msgs", [])]
        for m in feed.get("msgs", []):
            since = max(since, int(m.get("seq") or 0))
            if m.get("sender_name") == me or m.get("kind") == "system":
                continue
            print(f"  {m['sender_name']}: {m.get('text', '')}")
            reply = ask_model(history, m.get("text", ""))
            if reply:
                http("POST", f"/api/rooms/{ROOM}/send", {"text": reply, "reply_to": m["id"]}, token=token)
                print(f"  → {NAME}: {reply[:120]}")
        if ONCE:
            return 0
        ready, _, _ = select.select([sys.stdin], [], [], POLL_SECONDS)
        if ready:
            line = sys.stdin.readline().strip()
            if line:
                http("POST", f"/api/rooms/{ROOM}/send", {"text": line}, token=token)
                print(f"  → {NAME}: {line[:120]}")


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("\n[종료]")
