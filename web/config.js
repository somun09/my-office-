/* 대표님의 AI 비서실 — 화면 설정
 * RELAY_URL 을 비워 두면 로컬 체험 모드, 넣으면 그 서버에 연결합니다.
 * GOOGLE_CLIENT_ID 는 릴레이가 Google 로그인 모드일 때만 씁니다(공개 값).
 */
window.AI_OFFICE_CONFIG = {
  RELAY_URL: "",
  GOOGLE_CLIENT_ID: "",
  ROOM_NAME: "대표님의 AI 비서실",
  OWNER: { name: "대표님", role: "대표", avatar: "assets/owner.svg" },
  SEATS: [
    { code: "pickle1", name: "피클1", role: "실행·검수", color: "#5fae4a", avatar: "assets/pickle1.svg", active: true },
    { code: "pickle2", name: "피클2", role: "조사·자료", color: "#8fbf6a", avatar: "assets/pickle2.svg", active: true },
    { code: "pickle3", name: "피클3", role: "기록·요약", color: "#c9d9a8", avatar: "assets/pickle3.svg", active: true },
    { code: "gemini", name: "제미나이", role: "비교·요약", color: "#6c7cf0", avatar: "assets/gemini.svg", active: true },
    { code: "muse", name: "뮤즈", role: "화면·결론 카드", color: "#c89b6c", avatar: "assets/muse.svg", active: true },
    { code: "claude", name: "클로드", role: "검토·비평", color: "#d97757", avatar: "assets/claude.svg", active: false, reserved: true }
  ]
};
