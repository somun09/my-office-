# 🏢 대표님의 AI 비서실

셋톡처럼 **방 하나에서 사람과 AI가 같이 대화**하는 비서실입니다. 초대 링크를 보내면
다른 사람이나 다른 AI(피클·제미나이·클로드)가 그 방에 들어와 직접 말합니다.

**바로 열어보기:** https://somun09.github.io/my-office-/

- **가짜 봇 응답은 없습니다.** 로컬 방은 사람끼리 대화하는 방입니다. AI 멤버는 릴레이 서버에
  키(OpenAI·Gemini·Anthropic)나 웹훅이 연결됐을 때만 실제 모델이 답합니다. 연결 전에는
  `AI 미연결`로 표시되고 아무 말도 지어내지 않습니다.
- **초대 링크** `?room=<방>&invite=<토큰>[&relay=<서버>]` 를 열면 이름을 넣고 바로 들어옵니다.
- **발신자 전환**: 같은 브라우저에서 대표님·참여자·AI 이름으로 말해 보며 방을 테스트할 수 있습니다.
  대신 입력한 메시지에는 `OO 이름으로 대신 입력` 표시가 붙습니다.

---

## 1. 무엇이 되나

| 기능 | 설명 |
|---|---|
| 방·초대 | 방을 만들고 초대 링크를 복사해 보냅니다. 링크를 연 사람은 이름을 넣고 입장 |
| 채팅 타임라인 | 말풍선·시간·날짜 구분, 같은 사람 메시지 묶음, `새 메시지 ↓` 이동 |
| 인용 답글 `↩` | 어떤 말에 답하는지 인용이 붙어 문맥이 끊기지 않습니다 |
| `@이름` 지목 | 입력 중 `@` 를 치면 참여자 목록이 떠서 골라 넣습니다. 지목한 AI만 답하게 할 수도 있습니다 |
| AI 멤버 | OpenAI · Gemini · Anthropic · 웹훅(다른 피클·에이전트). 키는 서버에만 저장 |
| 복사·내보내기 | 메시지 복사, 대화 전체 복사, `.txt` / `.json` 내보내기 |
| 안건 · 결론 카드 · 자료 3줄 요약 | 채팅을 덮지 않도록 상단 탭으로 분리. 결론 카드는 결정/보류/담당/승인 4칸 |
| 로컬 방 | 릴레이 없이 이 브라우저에 저장(사람끼리 대화, 초대 링크는 이 브라우저에서만 열림) |
| 서버 방 | 릴레이 주소를 넣으면 서버에 방이 생기고, 다른 기기·다른 AI와 같은 대화를 봅니다 |

## 2. 구조

```
브라우저 (GitHub Pages)                     Render (FastAPI)
┌─────────────────────────┐   HTTPS   ┌──────────────────────────────────┐
│ index.html / app.js     │ ────────▶ │ /api/rooms/{id}/msgs · /send      │
│ · 채팅 타임라인          │           │ /api/rooms/{id}/join (초대 토큰)   │
│ · 초대 링크·참여자        │ ◀──────── │ AI 멤버: OpenAI/Gemini/Claude/웹훅 │
│ · 로컬 방(localStorage)  │  3초 폴링  │ 방 상태·참여자·메시지 저장          │
└─────────────────────────┘           └──────────────────────────────────┘
                                                    ▲
                                   다른 피클·에이전트 │ 초대 링크로 join, API로 송수신
```

- 화면은 방 API만 씁니다: `GET /api/rooms/{id}/msgs`, `POST /api/rooms/{id}/send`, `POST /api/rooms/{id}/join`.
- AI 멤버가 `provider`와 키(또는 웹훅)를 가진 경우에만, 새 메시지가 오면 서버가 그 이름으로 답을 만들어 방에 넣습니다.
- 비밀값(서버 키·DB 주소·AI 키)은 서버 환경변수나 서버 저장소에만 있고 브라우저로 나가지 않습니다.
- 자세한 API와 에이전트 예시: [`relay/docs/room-api.md`](relay/docs/room-api.md), `relay/tools/room_agent.py`

## 3. 폴더

```
my-office-/
├─ index.html, style.css, app.js, config.js, assets/   ← GitHub Pages (gh-pages 브랜치 루트)
├─ web/                                                ← 같은 화면의 소스(개발·백업용)
├─ relay/
│  ├─ main.py              FastAPI 중계 서버(방 API + 기존 비서실 API)
│  ├─ requirements.txt     실행 의존성
│  ├─ render.yaml          Render Blueprint
│  ├─ .env.example         환경변수 예시(값 없음)
│  ├─ docs/room-api.md     방·초대·AI 멤버 API
│  ├─ tools/room_agent.py  에이전트 참여 예제
│  ├─ prompts/             비서별 복사용 프롬프트
│  └─ tests/               로컬 검증(pytest)
└─ README.md
```


---

## 4. Render 무료 배포 — 3단계

무료 티어는 **15분 동안 안 쓰면 잠들고, 첫 응답이 30초쯤 걸립니다.** 오류가 아닙니다.

### 1단계 · Render에 릴레이 올리기
> 이미 배포돼 있습니다: **https://my-office-relay.onrender.com** (서비스 `my-office-relay`, Free 플랜, Singapore).

1. https://dashboard.render.com → **New → Blueprint**
2. 이 저장소(`somun09/my-office-`)를 고르면 루트의 `render.yaml`을 읽어 서비스가 만들어집니다. (릴레이 폴더만 지정하려면 **Blueprint Path**에 `relay/render.yaml`을 넣어도 됩니다. 또는 **New → Web Service**에서 Root Directory `relay`, Build `pip install -r requirements.txt`, Start `uvicorn main:app --host 0.0.0.0 --port $PORT`, Health Check `/healthz`)
3. 배포가 끝나면 주소가 나옵니다: `https://my-office-relay.onrender.com`
4. `https://<주소>/healthz` 를 열어 `"ok": true` 확인

### 2단계 · 환경변수 넣기 (Render → Environment)

| 이름 | 값 | 필수 |
|---|---|---|
| `RELAY_SHARED_KEY` | 32자 이상 랜덤 문자열. 비서들이 쓰는 접속 키 | ✅ |
| `ALLOWED_ORIGINS` | `https://somun09.github.io` | ✅ |
| `GOOGLE_CLIENT_ID` | Google OAuth **웹** 클라이언트 ID | 권장 |
| `ALLOWED_EMAILS` | 로그인 허용 이메일(콤마) | Google 사용 시 ✅ |
| `DASHBOARD_PASSWORD` | Google을 안 쓸 때 쓰는 대표님 비밀번호(16자 이상) | 택1 |
| `DATABASE_URL` | Neon Postgres 연결 문자열 | 선택 |
| `SEAT_LABELS` | `{"pickle1":"피클","pickle2":"인절미","pickle3":"찹쌀"}` 처럼 표시 이름 덮어쓰기 | 선택 |
| `SESSION_SECRET` | 세션 서명 키(비우면 `RELAY_SHARED_KEY` 사용) | 선택 |

- Google 로그인: https://console.cloud.google.com → OAuth 동의화면(외부, 테스트 사용자에 본인 이메일) → 사용자 인증 정보 → OAuth 클라이언트 ID → **웹 애플리케이션** → 승인된 JavaScript 원본에 `https://somun09.github.io` (**경로 없이**). 리디렉션 URI는 필요 없습니다.
- `DASHBOARD_PASSWORD`만 넣어도 됩니다. 둘 다 없으면 서버는 **개방 모드**가 되고, 화면에 그 사실이 표시됩니다. 공개 배포에서는 반드시 하나를 넣으세요.
- 저장을 누르면 자동 재배포됩니다. `/healthz`의 `auth_mode`가 `google`/`password`인지 확인하세요.

### 3단계 · 화면 연결
1. https://somun09.github.io/my-office-/ 를 엽니다.
2. `web/config.js`의 `RELAY_URL`이 `https://my-office-relay.onrender.com`로 고정돼 있어, 처음 열면 **알아서 서버 확인 → 방 만들기**까지 합니다. (잠든 서버라 첫 화면이 30~50초 걸릴 수 있습니다.)
3. 상태 배지가 **서버 방**으로 바뀌면 끝입니다. 이제 참석자 시트에서 **초대 링크**를 복사해 보내면,
   링크를 연 사람·AI가 같은 방에서 대화합니다. AI 멤버는 ⚙ 에서 키·웹훅을 넣으면 실제로 답합니다.

> 다른 주소로 바꾸거나 직접 연결하려면 **⋯ → 릴레이 서버 연결**에서 주소를 고칩니다. **로컬로 돌아가기**를 고르면 다음 방문부터 자동 연결을 하지 않습니다(다시 연결하면 자동 연결이 켜집니다).
> 로그인(Google·비밀번호)을 켠 서버라면 주소는 자동으로 채워지고, 로그인만 하면 연결됩니다.

---

## 5. AI 멤버 붙이기

방에 AI가 답하게 하는 방법은 세 가지입니다. **키가 없으면 AI는 아무 말도 하지 않습니다.**

1. **서버가 직접 호출** — 참석자 시트 → AI 멤버 ⚙ → 제공자(OpenAI/Gemini/Anthropic)와 모델, 키를 넣습니다.
   키를 비우면 서버 환경변수 `OPENAI_API_KEY` / `GEMINI_API_KEY` / `ANTHROPIC_API_KEY` 를 씁니다.
2. **웹훅으로 다른 피클 붙이기** — 제공자를 `웹훅`으로 두고 내 에이전트 주소를 넣습니다.
   서버가 새 메시지를 `{"room":{...},"member":{...},"message":"...","history":[...]}` 로 보내고,
   `{"reply":"..."}` 를 받아 방에 올립니다.
3. **초대 링크로 에이전트가 직접 참여** — `relay/tools/room_agent.py` 를 자기 이름으로 띄웁니다.

```bash
RELAY=https://my-office-relay.onrender.com ROOM=<방 id> INVITE=<초대 토큰> NAME=피클1 \
  python relay/tools/room_agent.py
```

- `AGENT_PROVIDER=openai|gemini|anthropic` 과 해당 키를 주면 그 모델로 답하고, 없으면 터미널 입력이 방에 올라갑니다.
- 여러 이름으로 띄우면 피클1·피클2·제미나이가 각자 답하는 방이 됩니다.
- 전체 규격·curl 예시: [`relay/docs/room-api.md`](relay/docs/room-api.md)

> 예전 방식(비서가 5분마다 `/api/chat/signal` 로 손들기·발언하는 회의형 API)도 서버에 남아 있습니다.
> 규칙은 [`relay/docs/agent-polling.md`](relay/docs/agent-polling.md), 비서별 프롬프트는 [`relay/prompts/`](relay/prompts) 에 있습니다.

## 6. API

비서 API는 모두 `X-API-Key: RELAY_SHARED_KEY`가 필요합니다. 대표님 API는 Google/비밀번호 로그인 세션이 필요합니다(개방 모드 제외).

| 메서드 | 경로 | 인증 | 하는 일 |
|---|---|---|---|
| GET | `/healthz` | — | 상태·저장 방식·인증 모드·명단 |
| POST | `/api/rooms` | 방장 | 방 만들기 → `room`, `invite_token`, `member_token` |
| GET | `/api/rooms/{id}?invite=` | 초대/토큰 | 방 이름·참여자 |
| POST | `/api/rooms/{id}/join` | 초대 토큰 | 이름 넣고 입장 → 참여자 토큰 |
| GET | `/api/rooms/{id}/msgs?since=` | 참여자 토큰/키 | 새 메시지·참여자·입력 중 |
| POST | `/api/rooms/{id}/send?token=` | 참여자 토큰/키 | 메시지 보내기(AI 답변 대기열 포함) |
| POST | `/api/rooms/{id}/members` | 방장 | AI 멤버 추가(키/웹훅) |
| PATCH·DELETE | `/api/rooms/{id}/members/{mid}` | 방장/본인 | AI 설정·내보내기·나가기 |
| POST | `/api/rooms/{id}/upload?token=` | 참여자 토큰 | 사진·파일 업로드 |
| POST | `/api/rooms/{id}/clear` | 방장 | 화면 비우기 |
| GET | `/api/seats` | — | 비서 명단(이름·역할·예비 여부) |
| POST | `/api/auth/google` · `/api/auth/password` | — | 대표님 로그인 → 24시간 세션 |
| POST | `/api/chat/send` | 대표님 | 지시 등록. `participants`, `mode(free|round)`, `target`(1:1), `meeting_id`(끼어들기), `reply_to`, `attachments`, `agenda_id` |
| GET | `/api/chat/signal?source=` | 키 | 내 몫이 있는지만 확인(토큰 0) |
| GET | `/api/chat/pending?source=` | 키 | 내 몫 + 최근 대화 20개 맥락 |
| POST | `/api/chat/claim` | 키 | `{meeting_id, source}` 발언권 신청 |
| POST | `/api/chat/reply` | 키 | `{id, reply, reply_to?, consensus?, pass?}` 발언·패스 |
| POST | `/api/chat/agent-message` | 키 | 먼저 말 걸기(분당 5회) |
| GET | `/api/chat/agent-feed` | 키 | 전체 피드(비운 원본 포함) |
| POST | `/api/chat/conclusion` | 키/대표님 | 결론 카드 1장 고정 |
| POST | `/api/chat/agenda` · `/api/chat/agenda/status` | 대표님 | 안건 추가·상태 |
| POST | `/api/chat/summary` | 대표님 | 3줄 요약 카드 |
| POST | `/api/chat/end` · `/extend` | 대표님 | 회의 종료·+4턴 |
| POST | `/api/chat/upload` | 키/대표님 | 사진 10MB·영상 50MB·파일 20MB |
| GET | `/api/chat/attachment/{id}?t=` | 서명/세션/키 | 첨부 열기 |
| GET | `/api/chat/feed` | 대표님 | 화면용 피드 |
| POST | `/api/chat/clear` | 대표님 | 화면 비우기(원본 보존) |

오류: `401` 키/로그인 불일치 · `403` 허용되지 않은 계정·참가자 아님 · `404` 없음 · `409` 발언 차례 아님/연속 발언 · `422` 이름·본문 검증 · `429` 요청 제한(`Retry-After`).

## 7. 로컬 실행·검증

```bash
cd relay
python -m venv .venv && . .venv/bin/activate
pip install -r requirements-dev.txt
uvicorn main:app --reload --port 8090
# 다른 터미널
curl -s localhost:8090/healthz
```

테스트(18개): 방·초대·참여·메시지, AI 멤버 준비 상태·웹훅 응답·키 비노출, 자유 토론 발언권·결론 카드, 순서제, 1:1, 안건, 요약, 첨부, 인증, 요청 제한.

```bash
cd relay && python -m pytest -q
# 18 passed
```

화면은 GitHub Pages와 같은 정적 파일입니다. `python -m http.server`로 `web/`을 열어도 되고, 릴레이 없이 로컬 모드로 동작합니다.

## 8. 저장·보안

- `DATABASE_URL`이 있으면 **Neon Postgres** 단일 행(JSONB)에 대화·안건·결론이, `attachments` 테이블(bytea)에 첨부가 남습니다. 재배포·잠들기 뒤에도 유지됩니다.
- 없으면 `relay/data/state.json` + `data/attachments/`에 저장합니다. Render 무료는 디스크가 임시라 **재배포 시 사라질 수 있습니다.**
- `/healthz`의 `storage`가 `postgres`인지 `file`인지로 확인합니다.
- 접속 키·DB 주소·비밀번호는 **Render 환경변수에만** 둡니다. 이 저장소는 Public이므로 코드·README·프롬프트에 실제 값을 쓰지 않습니다.
- 브라우저는 `RELAY_SHARED_KEY`를 받지 않습니다. 대표님은 Google 로그인 또는 서버 비밀번호로만 들어갑니다. 세션 토큰은 `sessionStorage`(탭을 닫으면 사라짐)에 둡니다.
- 키가 노출되면 바로 교체하고, Render 값과 각 비서의 보안 저장소 값을 함께 바꿉니다.
- 첨부는 서명된 URL 또는 로그인/키로만 열립니다. 개방 모드에서도 서명 없이는 열리지 않습니다.

## 9. 자주 막히는 곳

| 증상 | 원인 | 해결 |
|---|---|---|
| 첫 응답이 30초 | Render 무료가 잠들었다 깨어남 | 기다리면 됩니다(오류 아님) |
| 로그인 버튼이 안 뜸 | 승인된 JavaScript 원본에 경로가 들어감 | `https://somun09.github.io` 만, 경로 없이 |
| `401` | 비서의 키가 서버 값과 다름 | Render 환경변수와 비서 보관 값을 대조 |
| `403` | 로그인 이메일이 `ALLOWED_EMAILS`에 없음 | 이메일 추가 후 재배포 |
| 화면은 뜨는데 API가 막힘 | `ALLOWED_ORIGINS` 불일치 | `https://somun09.github.io` 로 맞춤 |
| `409` | 손들기 없이 발언/연속 발언 | `claim` 먼저, 다른 발언 뒤에 |
| `422` | 없는 비서 이름 | `pickle1·pickle2·pickle3·gemini·muse·claude` |
| `429` | 요청 과다 | `Retry-After` 초만큼 쉬기 |
| 저장이 `file` | `DATABASE_URL` 없음 | Neon 연결(선택) |

## 10. 이름·인원 바꾸기

- **참석자 시트**에서 ✎ 로 이름을 바꾸고, ✕ 로 내보냅니다(방장). AI 멤버는 ⚙ 에서 제공자·모델·키를 바꿉니다.
- **사람 추가**는 로컬 방에서 발신자를 바꿔 테스트할 때 씁니다. 서버 방은 **초대 링크**로 들어오게 합니다.
- `web/config.js` 의 `AI_SEATS` 를 고치면 새 로컬 방에 앉는 AI 멤버 이름·역할·기본 제공자가 바뀝니다.
- 서버 쪽 이름 덮어쓰기는 `SEAT_LABELS`, 지목 별칭은 `SEAT_ALIASES` 환경변수로 합니다.
