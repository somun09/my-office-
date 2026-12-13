/* 대표님의 AI 비서실 — 화면 동작
 * 1) 로컬 체험 모드: 릴레이 없이 localStorage에 저장하며 비서 답변을 시뮬레이션합니다.
 * 2) 릴레이 모드: Render 서버에 연결해 실제 비서 응답을 받습니다.
 * 접속 키(RELAY_SHARED_KEY)는 이 파일에서도, 브라우저에서도 쓰지 않습니다.
 */
(function () {
  'use strict';

  /* ---------------------------------------------------------- 설정·상태 */
  var CFG = window.AI_OFFICE_CONFIG || {};
  var STORAGE_KEY = 'aiOffice.state.v1';
  var TOKEN_KEY = 'aiOffice.token';
  var OWNER_CODES = { web: true };

  var state = loadState();
  var pollTimer = null;
  var simulating = false;
  var sending = false;
  var typing = [];          // 로컬에서 답을 쓰는 중인 비서 코드
  var pendingCodes = [];    // 릴레이 pending 비서 코드
  var lastFeedError = 0;

  function freshState() {
    var nowIso = new Date().toISOString();
    return {
      version: 1,
      seeded: false,
      roomName: CFG.ROOM_NAME || '대표님의 AI 비서실',
      ownerName: (CFG.OWNER && CFG.OWNER.name) || '대표님',
      seats: (CFG.SEATS || []).map(function (s) {
        return { code: s.code, name: s.name, role: s.role, color: s.color, avatar: s.avatar,
                 active: !!s.active, reserved: !!s.reserved, customName: false };
      }),
      items: [],
      agendas: [],
      conclusion: null,
      meeting: null,
      clearedAt: null,
      relay: { url: CFG.RELAY_URL || '', connected: false, authMode: '' },
      draft: { mode: 'all', target: '', style: 'free', excluded: [], agendaId: null, quote: null, files: [] },
      ui: { sidebar: false },
      updatedAt: nowIso
    };
  }

  function migrate(saved) {
    var base = freshState();
    if (!saved || typeof saved !== 'object') return base;
    base.seeded = !!saved.seeded;
    base.roomName = saved.roomName || base.roomName;
    base.ownerName = saved.ownerName || base.ownerName;
    base.items = Array.isArray(saved.items) ? saved.items : [];
    base.agendas = Array.isArray(saved.agendas) ? saved.agendas : [];
    base.conclusion = saved.conclusion || null;
    base.meeting = saved.meeting || null;
    base.clearedAt = saved.clearedAt || null;
    base.relay = Object.assign(base.relay, saved.relay || {});
    base.draft = Object.assign(base.draft, saved.draft || {});
    base.draft.files = [];
    base.draft.quote = saved.draft && saved.draft.quote ? saved.draft.quote : null;
    var byCode = {};
    (saved.seats || []).forEach(function (s) { if (s && s.code) byCode[s.code] = s; });
    base.seats = base.seats.map(function (seat) {
      var old = byCode[seat.code];
      if (!old) return seat;
      return Object.assign({}, seat, {
        name: old.name || seat.name,
        active: typeof old.active === 'boolean' ? old.active : seat.active,
        customName: !!old.customName
      });
    });
    // 설정에서 빠진 비서(예: gpt)가 저장본에 있으면 예비로 유지
    (saved.seats || []).forEach(function (old) {
      if (!old || !old.code) return;
      if (base.seats.some(function (s) { return s.code === old.code; })) return;
      base.seats.push({ code: old.code, name: old.name || old.code, role: old.role || '비서',
                        color: old.color || '#c89b6c', avatar: old.avatar || 'assets/muse.svg',
                        active: false, reserved: true, customName: !!old.customName });
    });
    return base;
  }

  function loadState() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return migrate(JSON.parse(raw));
    } catch (e) { /* 손상된 저장은 새로 시작 */ }
    return freshState();
  }

  var saveTimer = null;
  function save() {
    state.updatedAt = new Date().toISOString();
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state, function (key, value) { return key === 'file' ? undefined : value; })); } catch (e) { /* 용량 초과 등 */ }
    }, 120);
  }

  /* ---------------------------------------------------------- 도우미 */
  function $(id) { return document.getElementById(id); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function nowIso() { return new Date().toISOString(); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function trimText(s, n) {
    s = String(s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }
  function particle(name, kind) {
    var last = String(name || '').charCodeAt(String(name || '').length - 1);
    var batchim = last >= 0xac00 && last <= 0xd7a3 ? (last - 0xac00) % 28 !== 0 : true;
    var table = { ro: ['으로', '로'], eul: ['을', '를'], i: ['이', '가'], un: ['은', '는'] };
    var pair = table[kind] || table.i;
    return name + (batchim ? pair[0] : pair[1]);
  }
  function fmtTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    var today = new Date();
    var sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
    return sameDay ? hh + ':' + mm : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hh + ':' + mm;
  }
  function relTime(iso) {
    if (!iso) return '';
    var t = new Date(iso).getTime();
    if (isNaN(t)) return '';
    var diff = Math.floor((Date.now() - t) / 1000);
    if (diff < 60) return '방금';
    if (diff < 3600) return Math.floor(diff / 60) + '분 전';
    if (diff < 86400) return Math.floor(diff / 3600) + '시간 전';
    return fmtTime(iso);
  }
  function seatByCode(code) {
    return state.seats.filter(function (s) { return s.code === code; })[0] || null;
  }
  function nameOf(source) {
    if (source === 'web') return state.ownerName;
    var seat = seatByCode(source);
    return seat ? seat.name : source;
  }
  function roleOf(source) {
    if (source === 'web') return '대표';
    var seat = seatByCode(source);
    return seat ? seat.role : '비서';
  }
  function avatarOf(source) {
    if (source === 'web') return (CFG.OWNER && CFG.OWNER.avatar) || 'assets/owner.svg';
    var seat = seatByCode(source);
    return seat ? seat.avatar : 'assets/muse.svg';
  }
  function activeSeats() {
    return state.seats.filter(function (s) { return s.active; });
  }
  function reserveSeats() {
    return state.seats.filter(function (s) { return !s.active; });
  }
  function isRelay() { return !!(state.relay && state.relay.connected && state.relay.url); }
  function safeUrl(u) {
    u = String(u || '');
    if (/^https?:\/\//i.test(u) || /^data:image\//i.test(u) || /^blob:/i.test(u) || u.charAt(0) === '/') return u;
    return '';
  }
  function baseUrl() { return String(state.relay.url || '').replace(/\/+$/, ''); }
  function authToken() { try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; } }
  function setAuthToken(t) {
    try { if (t) sessionStorage.setItem(TOKEN_KEY, t); else sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* 무시 */ }
  }

  var toastTimer = null;
  function toast(msg, ms) {
    var box = $('toast');
    box.textContent = msg;
    box.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { box.classList.add('hidden'); }, ms || 2800);
  }

  /* ---------------------------------------------------------- 시드(첫 화면) */
  function seedIfNeeded() {
    if (state.seeded || state.items.length) return;
    state.seeded = true;
    var t = nowIso();
    state.items.push({
      id: uid(), source: 'muse', kind: 'chat', status: 'done', message: '', reply:
        '대표님, 비서실 문 열었습니다. 아래에 지시를 내리면 피클1이 실행부터 확인하고, 제가 결론 카드를 네 칸으로 고정해 둡니다.',
      reply_to: null, reply_quote: null, attachments: [], mentioned: [], mode: 'free',
      created_at: t, replied_at: t
    });
    state.items.push({
      id: uid(), source: 'pickle1', kind: 'chat', status: 'done', message: '', reply:
        '지시만 주시면 바로 움직입니다. 예: "이번 주 마감 3건 정리해서 담당 나눠 줘". 릴레이를 연결하면 실제 비서가 답합니다.',
      reply_to: null, reply_quote: null, attachments: [], mentioned: [], mode: 'free',
      created_at: t, replied_at: new Date(Date.now() + 1000).toISOString()
    });
    state.agendas.push({ id: uid().slice(0, 10), title: '예시 · 이번 주 마감 정리', status: 'waiting',
                         meeting_id: null, created_at: t, updated_at: t, example: true });
    state.items.push({
      id: uid(), source: 'web', kind: 'summary', status: 'done',
      message: '예시 자료 · 응모 마감 정리', summary: {
        title: '예시 자료 · 응모 마감 정리',
        url: '',
        lines: ['마감 임박 3건은 오늘 18시까지 제출', '설문 2건은 5분 내 완료 가능', '체험단 결과는 다음 주 발표']
      },
      created_at: t, replied_at: null, attachments: []
    });
  }

  /* ---------------------------------------------------------- 헤더·참석자 */
  function renderHeader() {
    $('roomTitle').textContent = state.roomName;
    $('ownerName').textContent = state.ownerName;
    $('ownerAvatar').src = avatarOf('web');
    var badge = $('modeBadge');
    if (isRelay()) {
      badge.className = 'mode-badge relay';
      badge.textContent = '릴레이 연결됨';
      $('footMode').textContent = '릴레이 ' + baseUrl().replace(/^https?:\/\//, '');
      $('btnConnect').textContent = '연결 설정';
    } else {
      badge.className = 'mode-badge local';
      badge.textContent = '로컬 체험 모드';
      $('footMode').textContent = '로컬 저장(localStorage)';
      $('btnConnect').textContent = '릴레이 연결';
    }
    $('roomSub').textContent = state.ownerName + ' 대표 · ' +
      activeSeats().map(function (s) { return s.name; }).join(' · ');
    var names = activeSeats().map(function (s) { return s.name; }).join(', ');
    $('peopleCount').textContent = activeSeats().length + '명 참여';
    $('peopleCount').title = names;
  }

  function seatState(code) {
    if (typing.indexOf(code) >= 0) return { cls: 'thinking', label: '답변 준비 중' };
    if (pendingCodes.indexOf(code) >= 0) return { cls: 'thinking', label: '생각 중' };
    var m = state.meeting;
    if (m && !m.ended && m.claimQueue && m.claimQueue[0] === code) return { cls: 'speaking', label: '발언 차례' };
    return { cls: '', label: '대기' };
  }

  function seatRowHTML(seat, isReserve) {
    var st = isReserve ? { cls: '', label: '예비' } : seatState(seat.code);
    var buttons = isReserve
      ? '<button class="activate" data-activate="' + seat.code + '">활성</button>'
      : '<div class="seat-btns">' +
          '<button class="mini-btn" data-rename="' + seat.code + '" title="이름 편집">✎</button>' +
          '<button class="mini-btn" data-deactivate="' + seat.code + '" title="이번 회의에서 제외">–</button>' +
        '</div>';
    return '<div class="seat' + (isReserve ? ' off' : '') + '" data-seat="' + seat.code + '">' +
      '<img class="avatar sm" src="' + esc(seat.avatar) + '" alt="">' +
      '<div class="person-meta"><strong>' + esc(seat.name) + '</strong><span>' + esc(seat.role) + '</span></div>' +
      '<span class="seat-state ' + st.cls + '">' + esc(st.label) + '</span>' + buttons + '</div>';
  }

  function renderSeats() {
    $('seatList').innerHTML = activeSeats().map(function (s) { return seatRowHTML(s, false); }).join('');
    var reserves = reserveSeats();
    $('reserveList').innerHTML = reserves.map(function (s) { return seatRowHTML(s, true); }).join('');
    if (!reserves.length) {
      $('reserveList').innerHTML = '<p class="empty-line">예비 비서를 모두 켰습니다.</p>';
    }
  }

  /* ---------------------------------------------------------- 안건 */
  function renderAgendas() {
    var list = $('agendaList');
    var counts = { waiting: 0, active: 0, done: 0 };
    state.agendas.forEach(function (a) { counts[a.status] = (counts[a.status] || 0) + 1; });
    $('agendaStats').textContent = state.agendas.length ? ('대기 ' + counts.waiting + ' · 진행 ' + counts.active + ' · 완료 ' + counts.done) : '';
    $('agendaEmpty').classList.toggle('hidden', state.agendas.length > 0);
    list.innerHTML = state.agendas.map(function (a) {
      var label = a.status === 'waiting' ? '대기' : a.status === 'active' ? '진행' : '완료';
      return '<li class="agenda ' + a.status + '" data-agenda="' + a.id + '">' +
        '<button class="status-chip ' + a.status + '" data-cycle="' + a.id + '" title="누르면 대기→진행→완료">' + label + '</button>' +
        '<span class="agenda-title">' + esc(a.title) + '</span>' +
        '<button class="mini-btn" data-start-agenda="' + a.id + '" title="이 안건으로 회의 시작">▶</button>' +
        '<button class="del" data-del-agenda="' + a.id + '" title="안건 삭제">✕</button>' +
        '</li>';
    }).join('');
  }

  /* ---------------------------------------------------------- 요약 카드 */
  function summaryItems() {
    return state.items.filter(function (i) { return i.kind === 'summary' && i.summary; });
  }
  function renderSummaries() {
    var items = summaryItems().slice(-3).reverse();
    var host = $('summaryList');
    if (!items.length) { host.innerHTML = ''; return; }
    host.innerHTML = items.map(function (i) { return summaryCardHTML(i, true); }).join('');
  }
  function summaryCardHTML(item, compact) {
    var s = item.summary || {};
    var lines = (s.lines || []).slice(0, 3);
    var url = s.url ? safeUrl(s.url) : '';
    if (url) url = '<a href="' + esc(url) + '" target="_blank" rel="noopener">' + esc(trimText(url, 48)) + '</a>';
    var del = compact && !isRelay()
      ? '<button class="del" data-del-summary="' + esc(item.id) + '" title="요약 카드 지우기">✕</button>' : '';
    return '<article class="summary-card' + (compact ? '' : ' feed-summary') + '" data-id="' + esc(item.id) + '">' +
      del +
      '<h3>' + esc(s.title || item.message || '자료 요약') + '</h3>' +
      (url ? url : '') +
      '<ul>' + lines.map(function (l) { return '<li>' + esc(l) + '</li>'; }).join('') + '</ul>' +
      '<span class="when">' + esc(relTime(item.created_at)) + ' · 3줄 요약</span></article>';
  }

  /* ---------------------------------------------------------- 피드 */
  function visibleItems() {
    var cutoff = state.clearedAt ? new Date(state.clearedAt).getTime() : 0;
    return state.items.filter(function (i) {
      if (i.status === 'pending') return false;
      if (!cutoff) return true;
      var t = new Date(i.replied_at || i.created_at).getTime();
      return !isNaN(t) && t > cutoff;
    });
  }

  function attachmentsHTML(list) {
    if (!list || !list.length) return '';
    var html = '<div class="attach-grid">';
    list.forEach(function (a) {
      var url = safeUrl(a.url);
      if (url && url.charAt(0) === '/' && isRelay()) url = baseUrl() + url;
      if (a.kind === 'image' && url) {
        html += '<a href="' + esc(url) + '" target="_blank" rel="noopener"><img src="' + esc(url) + '" alt="' + esc(a.name) + '"></a>';
      } else if (url) {
        html += '<a class="attach-file" href="' + esc(url) + '" target="_blank" rel="noopener">📎 ' + esc(a.name) +
          ' <small>' + fmtSize(a.size) + '</small></a>';
      } else {
        html += '<span class="attach-file">📎 ' + esc(a.name) + ' <small>' + fmtSize(a.size) + '</small></span>';
      }
    });
    return html + '</div>';
  }
  function fmtSize(bytes) {
    if (!bytes && bytes !== 0) return '';
    if (bytes < 1024) return bytes + 'B';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + 'KB';
    return (bytes / 1024 / 1024).toFixed(1) + 'MB';
  }

  function messageHTML(item) {
    var mine = item.source === 'web';
    var text = mine ? (item.message || '') : (item.reply || '');
    if (!text && !(item.attachments && item.attachments.length)) return '';
    var quote = item.reply_quote
      ? '<div class="quote"><strong>↩ ' + esc(item.reply_quote.name || '') + '</strong><span>' + esc(item.reply_quote.text || '') + '</span></div>'
      : '';
    var body = quote + esc(text) + attachmentsHTML(item.attachments);
    return '<div class="msg ' + (mine ? 'me' : 'agent') + '" data-id="' + esc(item.id) + '">' +
      '<img class="avatar" src="' + esc(avatarOf(item.source)) + '" alt="">' +
      '<div class="msg-body">' +
        '<div class="msg-meta"><strong>' + esc(nameOf(item.source)) + '</strong>' +
          '<span class="role">' + esc(roleOf(item.source)) + '</span>' +
          '<span>' + esc(fmtTime(item.replied_at || item.created_at)) + '</span>' +
          '<button class="reply-btn" data-quote="' + esc(item.id) + '" title="이 말에 답글">↩</button>' +
        '</div>' +
        '<div class="bubble">' + body + '</div>' +
      '</div></div>';
  }

  function typingHTML(code) {
    return '<div class="msg agent" data-typing="' + esc(code) + '">' +
      '<img class="avatar" src="' + esc(avatarOf(code)) + '" alt="">' +
      '<div class="msg-body"><div class="msg-meta"><strong>' + esc(nameOf(code)) + '</strong>' +
      '<span class="role">' + esc(roleOf(code)) + '</span></div>' +
      '<div class="bubble"><span class="typing"><i></i><i></i><i></i></span></div></div></div>';
  }

  function renderFeed() {
    var feed = $('feed');
    var nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 160;
    var items = visibleItems();
    var html = '';
    if (!items.length) {
      html = '<div class="feed-empty"><div class="big">🗂️</div><h3>아직 대화가 없습니다</h3>' +
        '<p>아래에 지시를 내려 회의를 시작하세요. 로컬 체험 모드에서도 말풍선 답글·안건·결론 카드가 모두 동작합니다.</p></div>';
    } else {
      items.forEach(function (item) {
        if (item.kind === 'conclusion') return;      // 결론 카드는 위에 고정
        if (item.kind === 'summary') { html += summaryCardHTML(item, false); return; }
        if (item.passed) return;                      // 패스는 말풍선을 만들지 않음
        html += messageHTML(item);
      });
    }
    var busy = typing.slice();
    pendingCodes.forEach(function (c) { if (busy.indexOf(c) < 0) busy.push(c); });
    busy.slice(0, 4).forEach(function (code) { html += typingHTML(code); });
    feed.innerHTML = html;
    if (nearBottom) feed.scrollTop = feed.scrollHeight;
  }

  /* ---------------------------------------------------------- 결론 카드 */
  function normalizedConclusion(c) {
    if (!c) return null;
    return {
      decided: Array.isArray(c.decided) ? c.decided : [],
      held: Array.isArray(c.held) ? c.held : [],
      owners: c.owners && typeof c.owners === 'object' ? c.owners : {},
      approval: c.approval_needed != null ? c.approval_needed : (c.approval != null ? c.approval : false),
      updatedAt: c.updated_at || c.updatedAt || c.created_at || nowIso(),
      meetingId: c.meeting_id || c.meetingId || null
    };
  }

  function renderConclusion() {
    var card = normalizedConclusion(state.conclusion);
    var host = $('conclusionCard');
    if (!card || (!card.decided.length && !card.held.length && !Object.keys(card.owners).length)) {
      host.classList.add('hidden');
      return;
    }
    host.classList.remove('hidden');
    var itemsHTML = function (arr) {
      if (!arr.length) return '<li class="none">없음</li>';
      return arr.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('');
    };
    $('conclusionDecided').innerHTML = itemsHTML(card.decided);
    $('conclusionHeld').innerHTML = itemsHTML(card.held);
    var ownerRows = Object.keys(card.owners).map(function (k) {
      return '<li>' + esc(k) + ' → <strong>' + esc(card.owners[k]) + '</strong></li>';
    });
    $('conclusionOwners').innerHTML = ownerRows.length ? ownerRows.join('') : '<li class="none">없음</li>';
    var approval = card.approval;
    var label = approval === true ? '필요' : approval === false || approval == null || approval === '' ? '불필요' : String(approval);
    var approvalEl = $('conclusionApproval');
    approvalEl.textContent = label;
    approvalEl.className = 'approval-value' + (label === '불필요' ? ' no' : '');
    $('conclusionWhen').textContent = relTime(card.updatedAt);
  }

  /* ---------------------------------------------------------- 회의 바 */
  function renderMeeting() {
    var m = state.meeting;
    var bar = $('meetingBar');
    if (!m || m.ended) { bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    $('meetingTitle').textContent = trimText(m.topic || '회의', 42);
    var modeLabel = m.style === 'round' ? '순서제' : '자유 토론';
    if (m.mode === 'one' || (m.participants && m.participants.length === 1)) modeLabel = '1:1';
    $('meetingMeta').textContent = modeLabel + ' · 발언 ' + (m.speechCount || 0) + '/' + (m.turns || 12) + ' · ' + m.participants.length + '명';
    var q = '';
    if (m.mode === 'one') {
      q = '<span class="qchip">' + esc(m.participants.map(nameOf).join(', ')) + ' 단독</span>';
    } else if (m.style === 'round') {
      var head = m.roundHead ? nameOf(m.roundHead) : '대기';
      q = '<span class="qchip head">' + esc(head) + '</span><span class="qchip">순서대로 발언</span>';
    } else if (m.claimQueue && m.claimQueue.length) {
      q = m.claimQueue.map(function (code, idx) {
        return '<span class="qchip' + (idx === 0 ? ' head' : '') + '">' + esc(nameOf(code)) + (idx === 0 ? ' 발언 차례' : '') + '</span>';
      }).join('');
    } else {
      q = '<span class="qchip">손들기 대기</span>';
    }
    $('meetingQueues').innerHTML = q;
  }

  /* ---------------------------------------------------------- 입력창 */
  function renderComposer() {
    var modeButtons = document.querySelectorAll('.mode-switch button');
    Array.prototype.forEach.call(modeButtons, function (b) {
      b.classList.toggle('active', b.getAttribute('data-mode') === state.draft.mode);
    });
    $('targetSelect').classList.toggle('hidden', state.draft.mode !== 'one');
    var sel = $('targetSelect');
    var actives = activeSeats();
    if (state.draft.mode === 'one') {
      var stillActive = actives.some(function (s) { return s.code === state.draft.target; });
      if (!stillActive) state.draft.target = actives.length ? actives[0].code : '';
    }
    sel.innerHTML = actives.map(function (s) {
      return '<option value="' + s.code + '"' + (s.code === state.draft.target ? ' selected' : '') + '>' + esc(s.name) + '</option>';
    }).join('');
    $('styleSelect').value = state.draft.style || 'free';
    $('styleSelect').classList.toggle('hidden', state.draft.mode === 'one');

    var chips = $('seatChips');
    chips.classList.toggle('hidden', state.draft.mode === 'one');
    chips.innerHTML = actives.map(function (s) {
      var excluded = state.draft.excluded.indexOf(s.code) >= 0;
      return '<button type="button" class="chip ' + (excluded ? 'off' : 'on') + '" data-chip="' + s.code + '">' +
        '<img src="' + esc(s.avatar) + '" alt="">' + esc(s.name) + '</button>';
    }).join('');

    var q = state.draft.quote;
    $('quoteBar').classList.toggle('hidden', !q);
    if (q) {
      $('quoteName').textContent = q.name;
      $('quoteText').textContent = q.text;
    }
    var files = state.draft.files || [];
    $('attachBar').classList.toggle('hidden', !files.length);
    $('attachBar').innerHTML = files.map(function (f, idx) {
      return '<span class="attach-pill">📎 ' + esc(f.name) + ' <small>' + fmtSize(f.size) + '</small>' +
        '<button type="button" data-remove-file="' + idx + '" aria-label="첨부 취소">✕</button></span>';
    }).join('');
    $('btnSend').disabled = sending;
    $('btnSend').textContent = sending ? '보내는 중…' : '보내기';
    $('composerHint').textContent = isRelay() ? 'Ctrl+Enter 전송 · 릴레이 연결됨' : 'Ctrl+Enter 전송 · 로컬 체험';
  }

  function renderAll() {
    renderHeader();
    renderSeats();
    renderAgendas();
    renderSummaries();
    renderFeed();
    renderMeeting();
    renderConclusion();
    renderComposer();
    save();
  }

  /* ---------------------------------------------------------- 로컬 답변 생성 */
  var TEMPLATES = {
    pickle1: [
      '지시하신 "{topic}"부터 바로 확인하겠습니다. 마감 기준으로 목록을 훑고, 실제 제출까지 끝난 것만 통과로 표시하겠습니다. 결론 후보: 오늘 안에 1차 실행 결과를 숫자로 보고.',
      '실행 순서는 ① 대상 확인 ② 제출 ③ 증빙 저장입니다. "{topic}"은 제가 직접 맡아 오늘 안에 끝내겠습니다. 결론 후보: 실행 담당 피클1, 마감은 오늘.',
      '"{topic}" 관련해서 막히는 곳은 제가 먼저 확인했습니다. 남은 건 제출뿐이고, 확인되는 즉시 캡처로 남기겠습니다. 결론 후보: 제출 완료 후 증빙 1장 첨부.'
    ],
    pickle2: [
      '자료를 모아 보니 "{topic}"은 확인할 곳이 두 갈래입니다. 공식 공지와 신청 페이지를 대조해 마감 시각을 먼저 확정하는 게 안전합니다. 결론 후보: 공식 공지 기준으로 마감표 1장 정리.',
      '"{topic}" 관련해 비교할 자료를 정리했습니다. 조건·기간·대상 세 줄만 뽑으면 판단이 빨라집니다. 결론 후보: 조건 비교표를 피클3에게 넘겨 기록.',
      '조사해 보면 이번 건은 숫자보다 마감 시각이 중요합니다. 제가 링크와 마감을 함께 확인해 표로 만들겠습니다. 결론 후보: 마감표 작성 담당 피클2.'
    ],
    pickle3: [
      '방금까지 나온 이야기를 세 줄로 남겨 두겠습니다. ① 지시 ② 확인할 것 ③ 다음 행동. "{topic}"은 결론 카드에 그대로 옮길 수 있게 정리합니다. 결론 후보: 기록은 이번 회의로 마감.',
      '"{topic}" 회의록 초안을 잡았습니다. 결정된 것과 보류된 것을 나눠 적고, 담당 칸은 비서 이름으로 채워 두겠습니다. 결론 후보: 결론 카드 1장으로 고정.',
      '말씀하신 흐름대로 순서를 정리했습니다. 빠진 항목은 없는지 한 번 더 훑어보겠습니다. 결론 후보: 정리본 공유 후 다음 지시 대기.'
    ],
    gemini: [
      '두 가지 안을 비교하면, 빠른 쪽은 오늘 바로 제출, 정확한 쪽은 조건 확인 뒤 제출입니다. "{topic}"은 정확한 쪽을 먼저 하고 빠른 쪽을 보조로 두는 편이 낫습니다. 결론 후보: 조건 확인 후 제출, 보조로 병행.',
      '"{topic}"을 기준으로 보면 자료마다 마감 표현이 조금씩 다릅니다. 가장 이른 시각을 기준으로 잡는 게 안전합니다. 결론 후보: 가장 이른 마감을 기준으로 역산.',
      '비교 결과를 세 줄로 줄이면 ① 대상 ② 기간 ③ 필요한 준비물입니다. 준비물이 없는 쪽부터 처리하는 게 효율적입니다. 결론 후보: 준비물 없는 건부터 오늘 처리.'
    ],
    muse: [
      '화면에는 결론 카드 네 칸으로 고정해 두겠습니다. 결정·보류·담당·대표 승인 필요가 한눈에 보이게요. "{topic}"은 결정 칸에 한 줄로 넣겠습니다. 결론 후보: 카드 고정 후 다음 지시 대기.',
      '말풍선으로 이어 보니 흐름이 잘 남았습니다. 제가 결론 후보를 뽑아 카드로 올릴게요. 필요한 부분만 고쳐 주세요. 결론 후보: 결론 카드 1장 고정.',
      '보기 편하도록 결정과 보류를 나눠 배치했습니다. 승인이 필요한 항목은 오른쪽 칸에 따로 표시합니다. 결론 후보: 승인 항목만 대표님 확인.'
    ],
    claude: [
      '검토 의견을 보태면, 이 계획에서 빠진 건 "누가 최종 확인하는가"입니다. "{topic}"에 그 한 줄만 정하면 나머지는 그대로 진행해도 됩니다. 결론 후보: 최종 확인자 1명 지정.',
      '반대 관점에서 보면 일정이 낙관적입니다. 마감이 하루 밀릴 경우를 가정해 보조 순서를 정해 두는 편이 안전합니다. 결론 후보: 예비 일정 1개 확보.',
      '내용은 탄탄합니다. 다만 확인 없이 넘어가면 되돌리기 어려운 항목이 하나 보입니다. 그 항목만 대표 승인으로 남기죠. 결론 후보: 되돌리기 어려운 1건만 승인 요청.'
    ],
    default: [
      '"{topic}" 확인했습니다. 제가 맡을 수 있는 부분부터 정리해 보겠습니다. 결론 후보: 담당을 나눠 오늘 안에 1차 마무리.',
      '말씀 이해했습니다. 필요한 자료를 먼저 확인하고 결과를 짧게 보고하겠습니다. 결론 후보: 확인 후 결과 보고.',
      '진행 가능합니다. 순서를 정해 하나씩 처리하겠습니다. 결론 후보: 순서대로 처리 후 보고.'
    ]
  };

  function localReplyText(code, topic, seq) {
    var pool = TEMPLATES[code] || TEMPLATES.default;
    var pick = pool[(seq + code.length) % pool.length];
    return pick.replace('{topic}', trimText(topic, 40));
  }

  function makeLocalReply(code, topic, meeting) {
    var text = localReplyText(code, topic, meeting.seq || 0);
    var quote = null;
    var ownerItem = null;
    for (var i = state.items.length - 1; i >= 0; i--) {
      if (state.items[i].source === 'web' && state.items[i].status !== 'pending') { ownerItem = state.items[i]; break; }
    }
    var lastAgent = state.items.slice().reverse().filter(function (x) {
      return x.source !== 'web' && x.reply && x.status !== 'pending';
    })[0];
    if (meeting.seq % 3 === 0 && lastAgent) {
      quote = { id: lastAgent.id, source: lastAgent.source, name: nameOf(lastAgent.source), text: trimText(lastAgent.reply, 120) };
    } else if (ownerItem && (code === 'pickle1' || code === 'pickle2')) {
      quote = { id: ownerItem.id, source: 'web', name: state.ownerName, text: trimText(ownerItem.message || '지시', 120) };
    }
    return {
      id: uid(), source: code, kind: 'chat', status: 'done', message: '', reply: text,
      passed: false, mentioned: [], mode: meeting.mode || 'free',
      meeting_id: meeting.id, reply_to: quote ? quote.id : null, reply_quote: quote,
      attachments: [], created_at: nowIso(), replied_at: nowIso()
    };
  }

  function startLocalMeeting(participants, topic) {
    var active = state.meeting;
    if (active && !active.ended && state.draft.mode !== 'one' && active.mode !== 'one') {
      active.topic = active.topic || topic;
      active.lastSpeaker = null;
      active.passes = [];
      return active;
    }
    return {
      id: uid(), mode: state.draft.mode === 'one' ? 'one' : state.draft.style,
      style: state.draft.style || 'free', participants: participants.slice(),
      turns: state.draft.style === 'round' ? 8 : 12,
      speechCount: 0, claimQueue: [], lastSpeaker: null, ended: false,
      topic: topic, startedAt: nowIso(), seq: 0, agendaId: state.draft.agendaId || null,
      roundHead: null
    };
  }

  function simulateLocal(meeting, participants, topic) {
    simulating = true;
    var queue = participants.slice();
    var index = 0;
    meeting.claimQueue = [];
    meeting.roundHead = null;

    if (meeting.mode !== 'one' && meeting.style === 'free') {
      participants.forEach(function (code, i) {
        setTimeout(function () {
          if (state.meeting && state.meeting.id === meeting.id && !meeting.ended) {
            if (meeting.claimQueue.indexOf(code) < 0) meeting.claimQueue.push(code);
            renderMeeting(); renderSeats(); save();
          }
        }, 320 + i * 170);
      });
    }

    function step() {
      if (!state.meeting || state.meeting.id !== meeting.id || meeting.ended) { simulating = false; return; }
      if (index >= queue.length) {
        simulating = false;
        meeting.claimQueue = [];
        meeting.roundHead = null;
        renderAll();
        return;
      }
      var code = queue[index++];
      if (meeting.mode !== 'one' && meeting.style === 'round') meeting.roundHead = code;
      typing.push(code);
      renderSeats(); renderFeed();
      setTimeout(function () {
        typing = typing.filter(function (c) { return c !== code; });
        if (!state.meeting || state.meeting.id !== meeting.id || meeting.ended) { simulating = false; return; }
        meeting.seq = (meeting.seq || 0) + 1;
        var item = makeLocalReply(code, topic, meeting);
        state.items.push(item);
        meeting.speechCount = (meeting.speechCount || 0) + 1;
        meeting.lastSpeaker = code;
        meeting.claimQueue = meeting.claimQueue.filter(function (c) { return c !== code; });
        if (meeting.style === 'round') meeting.roundHead = null;
        if (meeting.speechCount >= meeting.turns) {
          meeting.ended = true;
          meeting.claimQueue = [];
          completeAgenda(meeting.agendaId);
        }
        renderAll();
        step();
      }, 820 + Math.random() * 620);
    }
    setTimeout(step, 560);
  }

  function completeAgenda(agendaId) {
    if (!agendaId) return;
    var agenda = state.agendas.filter(function (a) { return a.id === agendaId; })[0];
    if (agenda) { agenda.status = 'done'; agenda.updated_at = nowIso(); }
  }

  /* ---------------------------------------------------------- 로컬 전송 */
  function localSend(text) {
    var participants = state.draft.mode === 'one'
      ? [state.draft.target].filter(function (code) { return !!code; })
      : activeSeats().map(function (s) { return s.code; }).filter(function (c) {
          return state.draft.excluded.indexOf(c) < 0;
        });
    if (!participants.length) { toast('참여할 비서를 한 명 이상 켜 주세요'); return; }
    if (!text) { toast('보낼 내용을 적어 주세요'); return; }
    var quote = state.draft.quote;
    var attachments = (state.draft.files || []).map(function (f) {
      return { name: f.name, kind: f.kind, size: f.size, type: f.type, url: f.url || '' };
    });
    var meeting = startLocalMeeting(participants, text);
    state.meeting = meeting;
    if (!meeting.topic) meeting.topic = text;
    state.items.push({
      id: uid(), source: 'web', kind: 'chat', status: 'done', message: text,
      reply: null, passed: false, mentioned: [], mode: meeting.mode,
      meeting_id: meeting.id, reply_to: quote ? quote.id : null,
      reply_quote: quote || null, attachments: attachments,
      created_at: nowIso(), replied_at: null
    });
    if (state.draft.agendaId) {
      var agenda = state.agendas.filter(function (a) { return a.id === state.draft.agendaId; })[0];
      if (agenda) { agenda.status = 'active'; agenda.meeting_id = meeting.id; agenda.updated_at = nowIso(); }
    }
    clearDraft(true);
    renderAll();
    simulateLocal(meeting, participants, text);
  }

  function clearDraft(keepAgenda) {
    state.draft.quote = null;
    state.draft.files = [];
    if (!keepAgenda) state.draft.agendaId = null;
    $('messageInput').value = '';
    autoGrow();
    renderComposer();
  }

  /* ---------------------------------------------------------- 릴레이 API */
  function api(path, options) {
    options = options || {};
    var headers = {};
    var token = authToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    if (options.body && !(options.body instanceof FormData)) headers['Content-Type'] = 'application/json';
    options.headers = Object.assign(headers, options.headers || {});
    return fetch(baseUrl() + path, options).then(function (res) {
      return res.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = null; }
        if (!res.ok) {
          var detail = data && (data.detail || data.message);
          if (Array.isArray(detail)) detail = detail.map(function (d) { return d.msg || JSON.stringify(d); }).join(', ');
          var err = new Error(typeof detail === 'string' ? detail : ('요청 실패 (' + res.status + ')'));
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function applyFeed(data) {
    if (!data) return;
    state.items = Array.isArray(data.items) ? data.items : state.items;
    state.agendas = Array.isArray(data.agendas) ? data.agendas : state.agendas;
    if (data.latest_conclusion) state.conclusion = normalizedConclusion(data.latest_conclusion);
    if (data.names) {
      state.seats.forEach(function (seat) {
        if (!seat.customName && data.names[seat.code]) seat.name = data.names[seat.code];
      });
      if (data.names.web) state.ownerName = data.names.web;
    }
    var active = data.active_meetings && data.active_meetings.length
      ? data.active_meetings[data.active_meetings.length - 1] : null;
    if (active) {
      state.meeting = {
        id: active.meeting_id, mode: active.mode === 'round' ? 'round' : 'free',
        style: active.mode === 'round' ? 'round' : 'free',
        participants: active.participants || [], turns: active.meeting_turns || 12,
        speechCount: active.speech_count || 0, claimQueue: active.claim_queue || [],
        roundHead: active.mode === 'round' ? (active.claim_queue || [])[0] || null : null,
        topic: active.topic || '', ended: false,
        agendaId: active.agenda_id || null, waiting: active.waiting_for_claim
      };
    } else {
      state.meeting = null;
    }
    pendingCodes = (state.items || []).filter(function (i) { return i.status === 'pending'; })
      .map(function (i) { return i.source; });
    renderAll();
  }

  function pollFeed(silent) {
    if (!isRelay()) return Promise.resolve();
    return api('/api/chat/feed').then(function (data) {
      applyFeed(data);
      lastFeedError = 0;
    }).catch(function (err) {
      if (err.status === 401) {
        toast('릴레이 로그인이 만료되었습니다. 연결 설정에서 다시 로그인해 주세요', 4200);
        stopPolling();
        setAuthToken('');
        state.relay.connected = false;
        renderAll();
      } else if (!silent && Date.now() - lastFeedError > 8000) {
        lastFeedError = Date.now();
        toast('릴레이 응답이 없습니다: ' + err.message, 3600);
      }
    });
  }

  function startPolling() {
    stopPolling();
    pollFeed(false);
    pollTimer = setInterval(function () {
      if (document.hidden) return;
      pollFeed(true);
    }, 4000);
  }
  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  function relaySend(text) {
    var participants = state.draft.mode === 'one'
      ? [state.draft.target].filter(function (code) { return !!code; })
      : activeSeats().map(function (s) { return s.code; }).filter(function (c) {
          return state.draft.excluded.indexOf(c) < 0;
        });
    if (!participants.length) { toast('참여할 비서를 한 명 이상 켜 주세요'); return; }
    if (!text && !(state.draft.files || []).length) { toast('보낼 내용을 적어 주세요'); return; }
    sending = true;
    renderComposer();
    var files = (state.draft.files || []).slice();
    var uploads = files.map(function (f) {
      if (f.relayId) return Promise.resolve(f.relayId);
      var fd = new FormData();
      fd.append('file', f.file, f.name);
      return api('/api/chat/upload', { method: 'POST', body: fd }).then(function (res) {
        return res.attachment.id;
      });
    });
    Promise.all(uploads).then(function (ids) {
      var body = {
        message: text,
        participants: participants,
        mode: state.draft.style === 'round' && state.draft.mode !== 'one' ? 'round' : 'free',
        attachments: ids,
        reply_to: state.draft.quote && state.draft.quote.id ? state.draft.quote.id : null,
        agenda_id: state.draft.agendaId || null
      };
      if (state.draft.mode === 'one') body.target = state.draft.target;
      var active = state.meeting;
      if (active && !active.ended && state.draft.mode !== 'one') body.meeting_id = active.id;
      return api('/api/chat/send', { method: 'POST', body: JSON.stringify(body) });
    }).then(function () {
      sending = false;
      clearDraft(true);
      toast('지시를 보냈습니다');
      return pollFeed(true);
    }).catch(function (err) {
      sending = false;
      renderComposer();
      toast('전송 실패: ' + err.message, 4200);
    });
  }

  /* ---------------------------------------------------------- 보내기 */
  function sendMessage() {
    var input = $('messageInput');
    var text = input.value.trim();
    var files = state.draft.files || [];
    if (sending) return;
    if (!text && files.length) text = '(첨부 파일)';
    if (!text) { toast('보낼 내용을 적어 주세요'); return; }
    if (isRelay()) { relaySend(text); return; }
    if (simulating) { toast('비서들이 답하는 중입니다. 잠시 뒤에 이어서 지시해 주세요'); return; }
    localSend(text);
  }

  /* ---------------------------------------------------------- 첨부 선택 */
  function handleFiles(files) {
    var list = Array.prototype.slice.call(files || []);
    var maxCount = 5;
    list.slice(0, maxCount).forEach(function (file) {
      var kind = file.type.indexOf('image/') === 0 ? 'image'
        : file.type.indexOf('video/') === 0 ? 'video' : 'file';
      var limit = kind === 'image' ? 10 * 1024 * 1024 : kind === 'video' ? 50 * 1024 * 1024 : 20 * 1024 * 1024;
      if (file.size > limit) { toast(file.name + ' 이 너무 큽니다 (' + fmtSize(limit) + '까지)'); return; }
      if (state.draft.files.length >= maxCount) { toast('첨부는 최대 ' + maxCount + '개입니다'); return; }
      var entry = { file: file, name: file.name, size: file.size, type: file.type, kind: kind, url: '' };
      if (kind === 'image' && file.size <= 1.4 * 1024 * 1024) {
        var reader = new FileReader();
        reader.onload = function (e) {
          entry.url = e.target.result;
          state.draft.files.push(entry);
          renderComposer();
        };
        reader.readAsDataURL(file);
      } else {
        state.draft.files.push(entry);
        renderComposer();
      }
    });
  }

  /* ---------------------------------------------------------- 결론 카드 모달 */
  function openConclusionModal() {
    var card = normalizedConclusion(state.conclusion) || { decided: [], held: [], owners: {}, approval: false };
    var prefill = card.decided.length || card.held.length ? card : localConclusionPrefill();
    $('cdDecided').value = (prefill.decided || []).join('\n');
    $('cdHeld').value = (prefill.held || []).join('\n');
    $('cdOwners').value = Object.keys(prefill.owners || {}).map(function (k) { return k + '=' + prefill.owners[k]; }).join('\n');
    var ap = prefill.approval;
    $('cdApproval').value = ap && ap !== true ? String(ap) : (ap === true ? '필요' : '');
    openModal('conclusionModal');
  }

  function localConclusionPrefill() {
    var id = state.meeting ? state.meeting.id : null;
    var candidates = state.items.filter(function (i) {
      return i.source !== 'web' && i.reply && (!id || i.meeting_id === id);
    }).map(function (i) {
      var m = String(i.reply).match(/결론 후보[:：]\s*(.+)$/m);
      return m ? m[1].trim() : '';
    }).filter(Boolean);
    return { decided: candidates.slice(-2), held: [], owners: {}, approval: false };
  }

  function saveConclusion() {
    var decided = $('cdDecided').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    var held = $('cdHeld').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    var owners = {};
    $('cdOwners').value.split('\n').forEach(function (line) {
      var idx = line.indexOf('=');
      if (idx > 0) owners[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    });
    var approvalRaw = $('cdApproval').value.trim();
    var approval = approvalRaw ? approvalRaw : false;
    if (!decided.length && !held.length) { toast('결정 또는 보류 항목을 한 줄 이상 적어 주세요'); return; }
    if (isRelay()) {
      var meetingId = state.meeting && !state.meeting.ended ? state.meeting.id : (state.conclusion && state.conclusion.meetingId) || null;
      var body = { meeting_id: meetingId, decided: decided, held: held, owners: owners, approval_needed: approval };
      api('/api/chat/conclusion', { method: 'POST', body: JSON.stringify(body) }).then(function (res) {
        state.conclusion = normalizedConclusion(Object.assign({}, res.conclusion, {
          created_at: nowIso(), meeting_id: meetingId
        }));
        closeModal('conclusionModal');
        renderAll();
        pollFeed(true);
        toast('결론 카드를 고정했습니다');
      }).catch(function (err) { toast('결론 카드 저장 실패: ' + err.message, 4000); });
      return;
    }
    state.conclusion = {
      decided: decided, held: held, owners: owners, approval: approval,
      updatedAt: nowIso(), meetingId: state.meeting ? state.meeting.id : null
    };
    if (state.meeting) state.meeting.conclusion = true;
    completeAgenda(state.meeting ? state.meeting.agendaId : null);
    closeModal('conclusionModal');
    renderAll();
    toast('결론 카드를 고정했습니다');
  }

  /* ---------------------------------------------------------- 안건 동작 */
  function addAgenda(title) {
    title = String(title || '').trim();
    if (!title) return;
    if (isRelay()) {
      api('/api/chat/agenda', { method: 'POST', body: JSON.stringify({ title: title }) })
        .then(function () { toast('안건을 추가했습니다'); return pollFeed(true); })
        .catch(function (err) { toast('안건 추가 실패: ' + err.message); });
      return;
    }
    state.agendas.push({ id: uid().slice(0, 10), title: title, status: 'waiting', meeting_id: null, created_at: nowIso(), updated_at: nowIso() });
    renderAll();
  }

  function cycleAgenda(id) {
    var agenda = state.agendas.filter(function (a) { return a.id === id; })[0];
    if (!agenda) return;
    var next = agenda.status === 'waiting' ? 'active' : agenda.status === 'active' ? 'done' : 'waiting';
    if (isRelay()) {
      api('/api/chat/agenda/status', { method: 'POST', body: JSON.stringify({ id: id, status: next }) })
        .then(function () { return pollFeed(true); })
        .catch(function (err) { toast('안건 상태 변경 실패: ' + err.message); });
      return;
    }
    agenda.status = next; agenda.updated_at = nowIso();
    renderAll();
  }

  function deleteAgenda(id) {
    state.agendas = state.agendas.filter(function (a) { return a.id !== id; });
    renderAll();
  }

  /* ---------------------------------------------------------- 요약 만들기 */
  function makeSummary(title, body) {
    title = String(title || '').trim();
    body = String(body || '').trim();
    if (!title && body) title = trimText(body.split('\n')[0], 40);
    if (!title) { toast('자료 제목이나 내용을 넣어 주세요'); return; }
    var lines = summarize(body, title);
    var url = /^https?:\/\//.test(title) ? title : '';
    if (isRelay()) {
      api('/api/chat/summary', { method: 'POST', body: JSON.stringify({ title: title, url: url || null, lines: lines }) })
        .then(function () { toast('3줄 요약 카드를 만들었습니다'); return pollFeed(true); })
        .catch(function (err) { toast('요약 저장 실패: ' + err.message); });
      return;
    }
    state.items.push({
      id: uid(), source: 'web', kind: 'summary', status: 'done', message: title,
      summary: { title: title, url: url, lines: lines },
      created_at: nowIso(), replied_at: null, attachments: []
    });
    $('summaryTitle').value = ''; $('summaryBody').value = '';
    renderAll();
    toast('3줄 요약 카드를 만들었습니다');
  }

  function summarize(text, title) {
    if (!text) return ['내용을 붙여넣으면 핵심 3줄로 정리됩니다', '제목·링크와 함께 저장됩니다', '결론 카드 옆에서 바로 확인'];
    var parts = text.split(/\n+/).map(function (s) { return s.replace(/^[\s•\-*·]+/, '').trim(); }).filter(function (s) { return s.length > 4; });
    if (parts.length < 3) {
      parts = text.split(/[.!?。]\s+/).map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 4; });
    }
    if (parts.length < 3) parts = text.split(/[.!?。]/).map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 4; });
    if (!parts.length) parts = [text.trim()];
    var score = function (s) {
      var n = 0;
      if (/\d/.test(s)) n += 2;
      if (/(마감|기간|신청|대상|금액|발표|일시|조건|요약|정리)/.test(s)) n += 2;
      if (s.length >= 12 && s.length <= 90) n += 1;
      return n;
    };
    var ranked = parts.map(function (s, i) { return { s: trimText(s, 90), i: i, n: score(s) }; })
      .sort(function (a, b) { return b.n - a.n || a.i - b.i; });
    var picked = ranked.slice(0, 3).sort(function (a, b) { return a.i - b.i; }).map(function (x) { return x.s; });
    while (picked.length < 3) picked.push(picked.length === 0 ? trimText(title, 90) : '세부 내용은 원문을 확인하세요');
    return picked.slice(0, 3);
  }

  /* ---------------------------------------------------------- 릴레이 연결 */
  var relayCandidate = null;

  function openConnectModal() {
    $('relayUrl').value = state.relay.url || CFG.RELAY_URL || '';
    $('relayStatus').classList.add('hidden');
    $('authArea').classList.add('hidden');
    $('authArea').innerHTML = '';
    $('btnDoConnect').disabled = true;
    relayCandidate = null;
    if (isRelay()) {
      $('btnDoConnect').textContent = '연결 유지';
      $('btnDoConnect').disabled = false;
      relayCandidate = { url: baseUrl(), authMode: state.relay.authMode || 'open', keep: true };
      showRelayStatus('이미 연결되어 있습니다. 서버 주소를 바꾸려면 새 주소를 넣고 서버 확인을 눌러 주세요.', false);
    }
    openModal('connectModal');
  }

  function normalizeUrl(raw) {
    var url = String(raw || '').trim().replace(/\/+$/, '');
    if (!url) return '';
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    return url;
  }

  function showRelayStatus(html, isError) {
    var box = $('relayStatus');
    box.innerHTML = html;
    box.classList.remove('hidden');
    box.classList.toggle('error', !!isError);
  }

  function checkRelay() {
    var url = normalizeUrl($('relayUrl').value);
    if (!url) { showRelayStatus('서버 주소를 넣어 주세요. 예: https://my-office-relay.onrender.com', true); return; }
    showRelayStatus('서버 확인 중…', false);
    $('btnDoConnect').disabled = true;
    fetch(url + '/healthz').then(function (res) {
      if (!res.ok) throw new Error('healthz ' + res.status);
      return res.json();
    }).then(function (health) {
      return fetch(url + '/api/auth/status').then(function (res) { return res.json(); })
        .then(function (auth) {
          relayCandidate = { url: url, health: health, auth: auth, authMode: auth.auth_mode || health.auth_mode || 'open' };
          showRelayStatus(
            '<strong>서버 정상</strong><br>' +
            '저장: ' + esc(health.storage || '-') + ' · 버전: ' + esc(health.version || '-') + '<br>' +
            '인증: ' + (relayCandidate.authMode === 'open' ? '개방(개인용)' : relayCandidate.authMode === 'google' ? 'Google 로그인' : '비밀번호') +
            ' · 방 이름: ' + esc(auth.room_name || '-'),
            false
          );
          renderAuthArea(relayCandidate);
          $('btnDoConnect').disabled = false;
        });
    }).catch(function (err) {
      relayCandidate = null;
      showRelayStatus('서버에 연결하지 못했습니다. 주소와 Render 상태를 확인해 주세요.<br><small>' + esc(err.message) + '</small>', true);
    });
  }

  function renderAuthArea(cand) {
    var area = $('authArea');
    area.classList.remove('hidden');
    if (cand.authMode === 'password') {
      area.innerHTML = '<label class="field"><span>대표님 비밀번호</span>' +
        '<input id="relayPassword" type="password" autocomplete="current-password" placeholder="DASHBOARD_PASSWORD" /></label>' +
        '<p class="hint">서버의 DASHBOARD_PASSWORD 값입니다. 브라우저에는 저장하지 않습니다.</p>';
      $('btnDoConnect').textContent = '로그인하고 연결';
    } else if (cand.authMode === 'google') {
      area.innerHTML = '<div id="googleBtn"></div><p class="hint">허용된 Google 계정으로 로그인합니다. 세션은 24시간 유지됩니다.</p>';
      $('btnDoConnect').textContent = '로그인하고 연결';
      loadGoogle(cand.auth.google_client_id || CFG.GOOGLE_CLIENT_ID, cand);
    } else {
      area.innerHTML = '<p class="hint">이 서버는 개방 모드입니다. 연결만 하면 됩니다. 공개 배포라면 서버에 GOOGLE_CLIENT_ID나 DASHBOARD_PASSWORD를 꼭 설정하세요.</p>';
      $('btnDoConnect').textContent = '연결';
    }
  }

  function loadGoogle(clientId, cand) {
    if (!clientId) {
      $('authArea').innerHTML = '<p class="hint">서버가 Google 로그인 모드인데 클라이언트 ID를 받지 못했습니다. web/config.js의 GOOGLE_CLIENT_ID를 채워 주세요.</p>';
      return;
    }
    var mount = function () {
      if (!window.google || !google.accounts || !google.accounts.id) { setTimeout(mount, 300); return; }
      google.accounts.id.initialize({
        client_id: clientId,
        callback: function (resp) {
          fetch(cand.url + '/api/auth/google', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ credential: resp.credential })
          }).then(function (res) { return res.json().then(function (b) { return { ok: res.ok, b: b }; }); })
            .then(function (out) {
              if (!out.ok) throw new Error(out.b.detail || 'Google 로그인 거절');
              setAuthToken(out.b.token);
              finishConnect(cand, 'google');
            }).catch(function (err) { showRelayStatus('Google 로그인 실패: ' + esc(err.message), true); });
        }
      });
      var host = $('googleBtn');
      if (host) google.accounts.id.renderButton(host, { theme: 'outline', size: 'large', text: 'signin_with', locale: 'ko' });
    };
    if (window.google && google.accounts) { mount(); return; }
    var script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = mount;
    script.onerror = function () { showRelayStatus('Google 로그인 스크립트를 불러오지 못했습니다', true); };
    document.head.appendChild(script);
  }

  function doConnect() {
    if (!relayCandidate) { toast('먼저 서버 확인을 눌러 주세요'); return; }
    var cand = relayCandidate;
    if (cand.keep) { closeModal('connectModal'); return; }
    if (cand.authMode === 'google') {
      var mounted = document.querySelector('#googleBtn iframe, #googleBtn div');
      showRelayStatus('위의 Google 버튼으로 로그인하면 자동으로 연결됩니다.', false);
      if (!mounted) toast('Google 로그인 버튼을 눌러 주세요');
      return;
    }
    if (cand.authMode === 'password') {
      var pw = ($('relayPassword') && $('relayPassword').value) || '';
      if (!pw) { toast('비밀번호를 넣어 주세요'); return; }
      $('btnDoConnect').disabled = true;
      fetch(cand.url + '/api/auth/password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: pw })
      }).then(function (res) { return res.json().then(function (b) { return { ok: res.ok, b: b }; }); })
        .then(function (out) {
          if (!out.ok) throw new Error(out.b.detail || '비밀번호가 올바르지 않습니다');
          setAuthToken(out.b.token);
          finishConnect(cand, 'password');
        }).catch(function (err) {
          $('btnDoConnect').disabled = false;
          showRelayStatus('로그인 실패: ' + esc(err.message), true);
        });
      return;
    }
    finishConnect(cand, 'open');
  }

  function finishConnect(cand, authMode) {
    state.relay = { url: cand.url, connected: true, authMode: authMode };
    state.draft.quote = null;
    state.draft.files = [];
    state.draft.agendaId = null;
    state.draft.excluded = [];
    state.meeting = null;
    if (cand.auth && cand.auth.owner_name) state.ownerName = cand.auth.owner_name;
    if (cand.auth && cand.auth.room_name) state.roomName = cand.auth.room_name;
    if (cand.authMode !== 'google' && cand.authMode !== 'password') setAuthToken('');
    closeModal('connectModal');
    renderAll();
    startPolling();
    toast(cand.authMode === 'open' ? '릴레이에 연결했습니다 (개방 모드)' : '릴레이에 로그인해 연결했습니다');
  }

  function disconnectRelay() {
    stopPolling();
    setAuthToken('');
    state.relay.connected = false;
    state.meeting = null;
    pendingCodes = [];
    renderAll();
    closeModal('connectModal');
    toast('로컬 체험 모드로 돌아왔습니다');
  }

  /* ---------------------------------------------------------- 내보내기·비우기 */
  function exportData() {
    var copy = JSON.parse(JSON.stringify({
      room: state.roomName, owner: state.ownerName, seats: state.seats,
      items: state.items, agendas: state.agendas, conclusion: state.conclusion,
      exportedAt: nowIso()
    }));
    var blob = new Blob([JSON.stringify(copy, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'ai-office-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  function clearRoom() {
    if (!window.confirm('화면을 비울까요? 원본은 서버/저장소에 남고 표시만 숨깁니다.')) return;
    if (isRelay()) {
      api('/api/chat/clear', { method: 'POST', body: JSON.stringify({}) })
        .then(function () { toast('화면을 비웠습니다'); return pollFeed(true); })
        .catch(function (err) { toast('비우기 실패: ' + err.message); });
      return;
    }
    state.clearedAt = nowIso();
    renderAll();
    toast('화면을 비웠습니다 (원본은 저장소에 남음)');
  }

  /* ---------------------------------------------------------- 모달 */
  function openModal(id) { $(id).classList.remove('hidden'); }
  function closeModal(id) { $(id).classList.add('hidden'); }
  function closeAllModals() {
    ['connectModal', 'conclusionModal', 'renameModal'].forEach(function (id) {
      $(id) && $(id).classList.add('hidden');
    });
  }

  var renameCode = null;
  function openRename(code) {
    var seat = seatByCode(code);
    if (!seat) return;
    renameCode = code;
    $('renameInput').value = seat.name;
    $('renameTitle').textContent = seat.name + ' 이름 바꾸기';
    openModal('renameModal');
    setTimeout(function () { $('renameInput').focus(); $('renameInput').select(); }, 60);
  }
  function saveRename() {
    var seat = seatByCode(renameCode);
    if (!seat) return;
    var name = $('renameInput').value.trim().slice(0, 12);
    if (!name) { toast('이름을 넣어 주세요'); return; }
    seat.name = name;
    seat.customName = true;
    closeModal('renameModal');
    renderAll();
    toast(particle(seat.name, 'ro') + ' 바꿨습니다' + (isRelay() ? ' (릴레이 표시 이름은 SEAT_LABELS에서 맞춰 주세요)' : ''), 3600);
  }

  /* ---------------------------------------------------------- 이벤트 */
  function bindEvents() {
    $('composer').addEventListener('submit', function (e) { e.preventDefault(); sendMessage(); });
    $('messageInput').addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); sendMessage(); }
    });
    $('messageInput').addEventListener('input', autoGrow);

    Array.prototype.forEach.call(document.querySelectorAll('.mode-switch button'), function (btn) {
      btn.addEventListener('click', function () {
        state.draft.mode = btn.getAttribute('data-mode');
        renderComposer();
        save();
      });
    });
    $('targetSelect').addEventListener('change', function () {
      state.draft.target = this.value; save();
    });
    $('styleSelect').addEventListener('change', function () {
      state.draft.style = this.value; save();
    });

    $('feed').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-quote]');
      if (!btn) return;
      var id = btn.getAttribute('data-quote');
      var item = state.items.filter(function (i) { return i.id === id; })[0];
      if (!item) return;
      var text = item.source === 'web' ? item.message : item.reply;
      state.draft.quote = { id: id, name: nameOf(item.source), text: trimText(text || '(첨부)', 140) };
      renderComposer();
      $('messageInput').focus();
    });

    $('seatChips').addEventListener('click', function (e) {
      var chip = e.target.closest('[data-chip]');
      if (!chip) return;
      var code = chip.getAttribute('data-chip');
      var idx = state.draft.excluded.indexOf(code);
      if (idx >= 0) state.draft.excluded.splice(idx, 1);
      else state.draft.excluded.push(code);
      renderComposer(); save();
    });

    $('seatList').addEventListener('click', function (e) {
      var rename = e.target.closest('[data-rename]');
      var deact = e.target.closest('[data-deactivate]');
      if (rename) { openRename(rename.getAttribute('data-rename')); return; }
      if (deact) {
        var seat = seatByCode(deact.getAttribute('data-deactivate'));
        if (!seat) return;
        seat.active = false;
        renderAll();
        toast(particle(seat.name, 'eul') + ' 예비로 내렸습니다');
      }
    });
    $('reserveList').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-activate]');
      if (!btn) return;
      var seat = seatByCode(btn.getAttribute('data-activate'));
      if (!seat) return;
      seat.active = true;
      renderAll();
      toast(particle(seat.name, 'i') + ' 회의에 합류했습니다');
    });

    $('agendaForm').addEventListener('submit', function (e) {
      e.preventDefault();
      addAgenda($('agendaInput').value);
      $('agendaInput').value = '';
    });
    $('agendaList').addEventListener('click', function (e) {
      var cycle = e.target.closest('[data-cycle]');
      var del = e.target.closest('[data-del-agenda]');
      var start = e.target.closest('[data-start-agenda]');
      if (cycle) { cycleAgenda(cycle.getAttribute('data-cycle')); return; }
      if (del) { deleteAgenda(del.getAttribute('data-del-agenda')); return; }
      if (start) {
        var id = start.getAttribute('data-start-agenda');
        var agenda = state.agendas.filter(function (a) { return a.id === id; })[0];
        if (!agenda) return;
        state.draft.agendaId = id;
        $('messageInput').value = agenda.title;
        autoGrow();
        $('messageInput').focus();
        toast('안건을 입력창에 넣었습니다. 지시를 다듬어 보내세요');
      }
    });

    $('summaryForm').addEventListener('submit', function (e) {
      e.preventDefault();
      makeSummary($('summaryTitle').value, $('summaryBody').value);
    });
    $('summaryList').addEventListener('click', function (e) {
      var del = e.target.closest('[data-del-summary]');
      if (!del) return;
      state.items = state.items.filter(function (i) { return i.id !== del.getAttribute('data-del-summary'); });
      renderAll();
      toast('요약 카드를 지웠습니다');
    });

    $('fileInput').addEventListener('change', function () {
      handleFiles(this.files);
      this.value = '';
    });
    $('attachBar').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-remove-file]');
      if (!btn) return;
      state.draft.files.splice(parseInt(btn.getAttribute('data-remove-file'), 10), 1);
      renderComposer(); save();
    });
    $('btnQuoteClear').addEventListener('click', function () {
      state.draft.quote = null; renderComposer(); save();
    });

    $('btnConclusion').addEventListener('click', openConclusionModal);
    $('btnEditConclusion').addEventListener('click', openConclusionModal);
    $('btnSaveConclusion').addEventListener('click', saveConclusion);

    $('btnEndMeeting').addEventListener('click', function () {
      if (!state.meeting) return;
      if (isRelay()) {
        api('/api/chat/end', { method: 'POST', body: JSON.stringify({ meeting_id: state.meeting.id }) })
          .then(function () { toast('회의를 종료했습니다'); return pollFeed(true); })
          .catch(function (err) { toast('종료 실패: ' + err.message); });
        return;
      }
      state.meeting.ended = true;
      completeAgenda(state.meeting.agendaId);
      renderAll();
      toast('회의를 종료했습니다');
    });
    $('btnExtend').addEventListener('click', function () {
      if (!state.meeting) return;
      if (isRelay()) {
        api('/api/chat/extend', { method: 'POST', body: JSON.stringify({ meeting_id: state.meeting.id, add_turns: 4 }) })
          .then(function () { toast('4턴 연장했습니다'); return pollFeed(true); })
          .catch(function (err) { toast('연장 실패: ' + err.message); });
        return;
      }
      state.meeting.turns = (state.meeting.turns || 12) + 4;
      state.meeting.ended = false;
      renderAll();
      toast('4턴 연장했습니다');
    });

    $('btnConnect').addEventListener('click', openConnectModal);
    $('btnCheckRelay').addEventListener('click', checkRelay);
    $('btnDoConnect').addEventListener('click', doConnect);
    $('btnLocalMode').addEventListener('click', disconnectRelay);

    $('btnExport').addEventListener('click', exportData);
    $('btnClear').addEventListener('click', clearRoom);

    $('btnSaveRename').addEventListener('click', saveRename);
    $('renameInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') saveRename(); });

    document.addEventListener('click', function (e) {
      var close = e.target.closest('[data-close]');
      if (close) { closeModal(close.getAttribute('data-close')); return; }
      if (e.target.classList && e.target.classList.contains('modal')) closeAllModals();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeAllModals();
    });

    $('btnSidebar').addEventListener('click', function () {
      $('sidebar').classList.toggle('open');
    });
    document.querySelector('.room').addEventListener('click', function () {
      if (window.innerWidth <= 920) $('sidebar').classList.remove('open');
    });
    $('sidebar').addEventListener('click', function (e) {
      if (window.innerWidth <= 920 && e.target.classList.contains('card-head')) return;
    });
  }

  function autoGrow() {
    var el = $('messageInput');
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 180) + 'px';
  }

  /* ---------------------------------------------------------- 시작 */
  function boot() {
    seedIfNeeded();
    bindEvents();
    renderAll();
    autoGrow();
    if (state.relay.url && state.relay.connected) {
      startPolling();
    } else if (CFG.RELAY_URL) {
      state.relay.url = CFG.RELAY_URL;
      save();
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
