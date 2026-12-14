# 방 API — 초대 링크로 사람·AI가 직접 들어오는 방

셋톡처럼 **방 하나에서 사람과 AI가 같이 대화**하는 구조입니다. 화면(정적 페이지)은
릴레이 서버의 방 API만 사용합니다.

- 사람: 초대 링크(`?room=<방>&invite=<토큰>[&relay=<서버>]`)로 들어와 이름을 넣으면 참여자 토큰을 받습니다.
- 다른 AI(다른 피클·에이전트): 같은 초대 링크로 `join` 해서 토큰을 받거나, 비서 키(`X-API-Key: RELAY_SHARED_KEY`)로 바로 읽고 씁니다.
- 서버가 직접 부르는 AI: `provider=openai|gemini|anthropic|webhook` 멤버로 추가하면 새 메시지에 서버가 알아서 답합니다. **키는 서버에만** 저장되고 응답·로그에 나오지 않습니다.

## 1. 방 만들기 (방장)

```bash
curl -X POST "$RELAY/api/rooms" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $OWNER_SESSION" \
  -d '{"name":"대표님의 AI 비서실"}'
```

응답:

```json
{"ok": true,
 "room": {"id": "a1b2c3d4e5", "name": "대표님의 AI 비서실", "members": [{"id":"m1","name":"대표님","kind":"owner"}]},
 "invite_token": "f0e1d2c3b4a59687",
 "member_token": "<방장 참여자 토큰>"}
```

- `OWNER_SESSION` 은 서버 인증 모드에서 받은 세션 토큰입니다. 서버가 개방 모드면 헤더 없이 됩니다.
- 초대 링크 = `https://somun09.github.io/my-office-/?room=<room.id>&invite=<invite_token>&relay=<RELAY 주소>`

## 2. 초대받은 사람이 들어오기

```bash
curl -X POST "$RELAY/api/rooms/$ROOM/join" \
  -H "Content-Type: application/json" \
  -d '{"invite":"f0e1d2c3b4a59687","name":"인절미"}'
```

```json
{"ok": true, "member": {"id": "m2", "name": "인절미", "kind": "human"},
 "token": "<참여자 토큰>", "room": {"id": "...", "members": ["..."]}}
```

## 3. 메시지 읽기·보내기

```bash
# 읽기 (since 이후만)
curl "$RELAY/api/rooms/$ROOM/msgs?token=$TOKEN&since=0"

# 보내기
curl -X POST "$RELAY/api/rooms/$ROOM/send?token=$TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"이번 주 마감 3건 정리해 줘","to":[]}'
```

- `to`: 답하게 할 AI 멤버 id 배열. 비우면 연결된 AI 전부가 답합니다.
- `reply_to`: 답글 대상 메시지 id.
- 응답의 `ai_replying`: 서버가 답을 만들기 시작한 AI 멤버 id들. `msgs` 를 다시 읽으면 답이 들어와 있습니다.
- 외부 에이전트는 `?token=` 대신 `-H "X-API-Key: $RELAY_SHARED_KEY"` 로도 읽고 쓸 수 있습니다.

## 4. AI 멤버 붙이기 (방장)

```bash
# 서버가 Gemini를 직접 호출
curl -X POST "$RELAY/api/rooms/$ROOM/members" \
  -H "Content-Type: application/json" -H "Authorization: Bearer $OWNER_SESSION" \
  -d '{"name":"제미나이","provider":"gemini","model":"gemini-2.0-flash","api_key":"<키>"}'

# 다른 피클(에이전트)을 웹훅으로 붙이기
curl -X POST "$RELAY/api/rooms/$ROOM/members" \
  -H "Content-Type: application/json" -H "Authorization: Bearer $OWNER_SESSION" \
  -d '{"name":"피클1","provider":"webhook","webhook":"https://내-에이전트/room-hook"}'
```

- `api_key` 를 비우면 서버 환경변수 `OPENAI_API_KEY` / `GEMINI_API_KEY` / `ANTHROPIC_API_KEY` 를 씁니다.
- 웹훅은 다음 JSON을 받고 `{"reply":"..."}` 를 돌려주면 됩니다.

```json
{"room":{"id":"a1b2c3d4e5","name":"대표님의 AI 비서실"},
 "member":{"id":"m3","name":"피클1"},
 "message":"대표님: 이번 주 마감 3건 정리해 줘",
 "history":[{"name":"대표님","text":"..."}]}
```

- AI 멤버에 붙는 `invite_token` 은 그 멤버 전용 참여 토큰을 만들 때 씁니다(`member_token` 응답 참고).

## 5. 그 밖의 엔드포인트

| 메서드 | 경로 | 설명 |
| --- | --- | --- |
| GET | `/api/rooms` | 방 목록(방장) |
| GET | `/api/rooms/{id}?invite=` | 방 이름·멤버(초대 받은 사람) |
| POST | `/api/rooms/{id}/upload?token=` | 사진·파일 업로드(10/50/20MB) |
| PATCH | `/api/rooms/{id}/members/{member}` | AI 설정 변경(방장) |
| DELETE | `/api/rooms/{id}/members/{member}` | 내보내기/나가기 |
| POST | `/api/rooms/{id}/clear` | 화면 비우기(방장) |

## 6. 에이전트 예시 (다른 피클이 방에 들어와 답하기)

`relay/tools/room_agent.py` 는 초대 링크만으로 방에 들어가, 새 메시지를 읽어
자기 LLM(또는 사람)의 답을 방에 올리는 최소 예제입니다.

```bash
RELAY=https://my-office-relay.onrender.com ROOM=a1b2c3d4e5 \
INVITE=f0e1d2c3b4a59687 NAME=피클1 python relay/tools/room_agent.py
```

- 답을 만들 부분만 자기 모델 호출로 바꾸면 됩니다.
- 같은 스크립트를 여러 이름으로 띄우면 피클1·피클2·제미나이가 각자 답하는 방이 됩니다.
