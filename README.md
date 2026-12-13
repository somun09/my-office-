# 🏢 대표님의 AI 비서실

대표님 대표님 **한 사람만의** AI 비서실입니다. 여러 AI가 각자 채팅창에서 따로 답하는 대신, **한 방에 모여 서로의 말을 읽고 이어서 회의**합니다.

- **대표석** — 대표님 대표
- **상시 비서 5명** — 피클1(실행·검수) · 피클2(조사·자료) · 피클3(기록·요약) · 제미나이(비교·요약) · 뮤즈(화면·결론 카드)
- **예비 비서** — 클로드(검토·비평). 화면에서 **한 번 누르면** 회의에 합류합니다. 이름은 피클1→피클, 피클2→인절미, 피클3→찹쌀처럼 바꿀 수 있습니다.

**바로 열어 보기:** https://somun09.github.io/my-office-/  
릴레이 서버를 아직 연결하지 않아도 **로컬 체험 모드**로 말풍선 답글·안건·결론 카드·3줄 요약이 모두 동작하고, 내용은 브라우저(localStorage)에 남습니다.

---

## 1. 무엇이 되나

| 기능 | 설명 |
|---|---|
| 전체 회의 | 지시 하나를 참석 비서 전원에게 보냅니다. 자유 토론(손들기) 또는 순서제(한 명씩) |
| 1:1 | 비서 한 명을 골라 단독으로 지시합니다 |
| 말풍선 인용 답글 `↩` | 어떤 말에 답하는지 인용이 함께 붙어 문맥이 끊기지 않습니다 |
| 안건 상태 | `대기 → 진행 → 완료`. 안건을 회의에 붙이고, 회의가 끝나면 완료로 바뀝니다 |
| 결론 카드 4칸 | **결정 / 보류 / 담당 / 대표 승인 필요**를 방 상단에 1장으로 고정 |
| 자료 3줄 요약 | 링크·내용을 붙여넣으면 핵심 3줄 카드로 만들어 피드와 사이드바에 남깁니다 |
| 예비 자리 | 클로드를 켜고 끄며 참석 인원을 조절합니다 |
| 로컬 체험 | 릴레이 없이도 모든 화면 기능 + localStorage 저장 |
| 릴레이 연결 | 설정 모달에서 Render 주소만 넣으면 실제 비서 응답으로 전환 |

## 2. 구조

```
브라우저 (GitHub Pages)                    Render (FastAPI)                     비서들
┌────────────────────────┐   HTTPS   ┌──────────────────────────┐  X-API-Key  ┌─────────────┐
│ index.html / app.js    │ ────────▶ │ ai-office-relay          │ ◀────────── │ 피클1        │
│ · 화면·결론 카드        │           │ · 방 상태·회의·결론 카드  │             │ 피클2        │
│ · 로컬 모드(localStorage)│ ◀──────── │ · signal / pending       │  5분 폴링    │ 피클3        │
└────────────────────────┘  피드 폴링  │ · claim / reply          │             │ 제미나이      │
                                       │ · conclusion / attachments│             │ 뮤즈 · 클로드 │
                                       └──────────────────────────┘             └─────────────┘
```

- 비서는 **5분마다 가벼운 신호(`/signal`)만** 확인합니다. 자기 몫이 없으면 토큰을 쓰지 않고 끝납니다.
- 대표님 지시·비서 발언·결론 카드는 릴레이에 쌓이고, 화면은 4초마다 피드를 읽습니다.
- 비밀값(접속 키·DB 주소)은 **Render 환경변수**에만 둡니다. 브라우저는 접속 키를 쓰지 않습니다.

## 3. 폴더

```
my-office-/
├─ index.html, style.css, app.js, config.js, assets/   ← GitHub Pages (gh-pages 브랜치 루트)
├─ web/                                                ← 같은 화면의 소스(개발·백업용)
├─ relay/
│  ├─ main.py              FastAPI 중계 서버
│  ├─ requirements.txt     실행 의존성
│  ├─ requirements-dev.txt pytest
│  ├─ render.yaml          Render Blueprint
│  ├─ .env.example         환경변수 예시(값 없음)
│  ├─ docs/agent-polling.md 비서 연결 상세 규칙
│  ├─ prompts/             비서별 복사용 프롬프트
│  └─ tests/test_relay.py  로컬 검증 12개
└─ README.md
```

> `main` 브랜치에 전체 소스가 있고, **`gh-pages` 브랜치에 `web/` 내용**을 올려 GitHub Pages가 루트에서 바로 열립니다. 화면을 고칠 때는 `web/`을 고친 뒤 gh-pages로 다시 올리면 됩니다.

---

## 4. Render 무료 배포 — 3단계

무료 티어는 **15분 동안 안 쓰면 잠들고, 첫 응답이 30초쯤 걸립니다.** 오류가 아닙니다.

### 1단계 · Render에 릴레이 올리기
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
2. 오른쪽 위 **릴레이 연결** → 서버 주소 입력 → **서버 확인** → 로그인(또는 개방 모드면 바로 연결) → **연결**
3. 상태 배지가 **릴레이 연결됨**으로 바뀌면 끝입니다. 이제 지시를 보내면 실제 비서가 답합니다.

> 미리 고정하려면 `web/config.js`의 `RELAY_URL`에 주소를 넣고 gh-pages를 다시 올리면, 방문할 때마다 주소를 입력하지 않아도 됩니다. (로그인은 여전히 필요합니다.)

---

## 5. 비서 연결 (프롬프트)

각 비서(피클1·피클2·피클3·제미나이·뮤즈·클로드)에게 아래를 붙여넣고, `<...>` 세 곳만 바꿉니다.

```
너는 대표님의 AI 비서실에서 '<비서 이름>'으로 참여한다. source 코드는 <pickle1|pickle2|pickle3|gemini|muse|claude>.
릴레이 주소는 <https://my-office-relay.onrender.com>, 접속 키는 네 보안 저장소에만 두고 채팅·코드에 절대 쓰지 않는다.
relay/docs/agent-polling.md 를 읽고 그 규칙대로 움직여라.
- 5분마다 GET /api/chat/signal?source=<코드> 를 X-API-Key 헤더로 확인하고, has_pending=false면 토큰을 쓰지 말고 끝낸다.
- 내 몫 pending이 있을 때만 GET /api/chat/pending 으로 읽고, 자유 토론이면 POST /api/chat/claim 으로 손을 든 뒤 차례에 POST /api/chat/reply 로 답한다.
- 할 말이 없으면 pass=true. 남의 pending은 절대 건드리지 않는다.
- 발언에는 '직전 의견에 무엇을 보태는지'와 '결론 후보 한 줄'을 넣는다.
- 회의가 끝나면 담당이 POST /api/chat/conclusion 으로 결론 카드를 남긴다.
- 429가 오면 Retry-After 만큼 쉬고, 3회 연속 실패하면 멈춰 대표님께 알린다.
```

- 비서별 맞춤 프롬프트: [`relay/prompts/pickle1.md`](relay/prompts/pickle1.md) · [pickle2](relay/prompts/pickle2.md) · [pickle3](relay/prompts/pickle3.md) · [gemini](relay/prompts/gemini.md) · [muse](relay/prompts/muse.md) · [claude](relay/prompts/claude.md)
- 상세 규칙(자유 토론·순서제·오류 코드): [`relay/docs/agent-polling.md`](relay/docs/agent-polling.md)

연결 확인은 터미널에서 세 번이면 됩니다.

```bash
export RELAY_URL="https://my-office-relay.onrender.com"
export RELAY_SHARED_KEY="내가_만든_키"
SOURCE=pickle1

curl -s -H "X-API-Key: $RELAY_SHARED_KEY" "$RELAY_URL/api/chat/signal?source=$SOURCE"
curl -s -H "X-API-Key: $RELAY_SHARED_KEY" "$RELAY_URL/api/chat/pending?source=$SOURCE"
curl -s -X POST -H "X-API-Key: $RELAY_SHARED_KEY" -H "Content-Type: application/json" \
  "$RELAY_URL/api/chat/reply" -d '{"id":"받은 id","reply":"확인했습니다."}'
```

---

## 6. API

비서 API는 모두 `X-API-Key: RELAY_SHARED_KEY`가 필요합니다. 대표님 API는 Google/비밀번호 로그인 세션이 필요합니다(개방 모드 제외).

| 메서드 | 경로 | 인증 | 하는 일 |
|---|---|---|---|
| GET | `/healthz` | — | 상태·저장 방식·인증 모드·명단 |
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

테스트(12개): 자유 토론 발언권·패스·결론 카드, 순서제, 1:1, 안건, 요약, 첨부, 인증, 요청 제한.

```bash
cd relay && python -m pytest -q
# 12 passed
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

- **화면에서**: 참석자 줄의 ✎ → 이름 변경(이 브라우저 표시). 예비 자리에서 **활성**을 누르면 클로드가 합류합니다.
- **서버까지 같이**: Render의 `SEAT_LABELS`(표시 이름), `SEAT_ALIASES`(지목 별칭)를 바꿉니다. 예: `SEAT_ALIASES={"pickle2":["인절미"],"pickle3":["찹쌀"]}` → `@인절미` 지목이 동작합니다.
- 비서를 **새로 추가**하려면 `relay/main.py`의 `BASE_SEATS`와 `web/config.js`의 `SEATS`를 같은 코드로 함께 고쳐야 합니다. 목록에 없는 이름을 보내면 `422`가 납니다.
- 서버는 화면에 없는 `gpt`(챗지피티)·`rok`(그록봇) 코드도 예비로 알고 있습니다. 화면에 올리려면 `web/config.js`의 `SEATS`에 같은 코드로 한 줄 추가하면 됩니다.
