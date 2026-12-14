/* 대표님의 AI 비서실 — 화면 설정
 * RELAY_URL: 비워 두면 로컬 방(이 브라우저 저장), 넣으면 그 서버의 방에 연결합니다.
 *   주소를 넣어 두면 처음 화면에서 알아서 서버 방을 열고 초대 링크까지 바로 만듭니다.
 * GOOGLE_CLIENT_ID: 릴레이가 Google 로그인 모드일 때만 쓰는 공개 값입니다.
 * AI_SEATS: 방을 처음 만들 때 앉혀 두는 AI 멤버입니다.
 *   provider 는 "none" 이면 아직 연결 안 됨(서버에서 키/웹훅을 넣어야 답합니다)입니다.
 */
window.AI_OFFICE_CONFIG = {
  RELAY_URL: "https://my-office-relay.onrender.com",
  GOOGLE_CLIENT_ID: "",
  ROOM_NAME: "대표님의 AI 비서실",
  OWNER: { name: "대표님", avatar: "assets/owner.svg" },
  AI_SEATS: [
    { code: "pickle1", name: "피클1", role: "실행·검수", color: "#5fae4a", avatar: "assets/pickle1.svg", provider: "webhook" },
    { code: "pickle2", name: "피클2", role: "조사·자료", color: "#8fbf6a", avatar: "assets/pickle2.svg", provider: "webhook" },
    { code: "pickle3", name: "피클3", role: "기록·요약", color: "#c9d9a8", avatar: "assets/pickle3.svg", provider: "webhook" },
    { code: "gemini", name: "제미나이", role: "비교·요약", color: "#6c7cf0", avatar: "assets/gemini.svg", provider: "gemini" },
    { code: "muse", name: "뮤즈", role: "화면·초안", color: "#c89b6c", avatar: "assets/muse.svg", provider: "none" },
    { code: "claude", name: "클로드", role: "검토·비평", color: "#d97757", avatar: "assets/claude.svg", provider: "none" }
  ]
};
