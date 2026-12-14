/* 대표님의 AI 비서실 — 화면 동작
 * 원칙
 *  1) 가짜 봇 응답을 만들지 않습니다. AI 멤버는 서버(릴레이)에 키·웹훅이 연결됐을 때만 실제로 답합니다.
 *  2) 방은 셋톡처럼 초대 링크로 사람·AI를 들입니다. 로컬 방은 이 브라우저에만 저장됩니다.
 *  3) 레이아웃은 flex + min-height:0 으로만 나누고, 채팅 위에 카드를 겹쳐 놓지 않습니다.
 *  4) API 키는 브라우저에 저장하지 않습니다. 키는 릴레이 서버로만 보냅니다.
 */
(function () {
  'use strict';

  var CFG = window.AI_OFFICE_CONFIG || {};
  var STORE_KEY = 'aiOffice.room.v2';
  var TOKEN_KEY = 'aiOffice.tokens.v1';
  var RELAY_AUTH_KEY = 'aiOffice.relayAuth';
  var MAX_FILE = 10 * 1024 * 1024;
  var POLL_MS = 3000;

  /* ------------------------------------------------------------ 도우미 */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function rand(n) {
    var s = '';
    var abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
    for (var i = 0; i < n; i++) s += abc[Math.floor(Math.random() * abc.length)];
    return s;
  }
  function nowIso() { return new Date().toISOString(); }
  function trim(s, n) { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
  function fmtTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  function dayKey(iso) { var d = new Date(iso); return isNaN(d.getTime()) ? '' : d.toDateString(); }
  function dayLabel(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var t = new Date();
    var y = new Date(Date.now() - 86400000);
    if (d.toDateString() === t.toDateString()) return '오늘';
    if (d.toDateString() === y.toDateString()) return '어제';
    return d.getFullYear() + '년 ' + (d.getMonth() + 1) + '월 ' + d.getDate() + '일';
  }
  var toastTimer = null;
  function toast(msg, ms) {
    var box = $('toast');
    box.textContent = msg;
    box.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { box.classList.add('hidden'); }, ms || 2600);
  }
  function copyText(text) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast('복사했습니다'); } catch (e) { toast('복사하지 못했습니다'); }
      document.body.removeChild(ta);
    }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () { toast('복사했습니다'); }, fallback);
    } else fallback();
  }
  function download(filename, text, mime) {
    var blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  /* ------------------------------------------------------------ 저장 */
  function blankState() { return { version: 2, activeRoomId: null, rooms: {} }; }
  var state = blankState();

  function load() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.rooms) { state = parsed; state.version = 2; }
      }
    } catch (e) { state = blankState(); }
  }
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* 용량 초과 */ }
  }
  function tokens() {
    try { return JSON.parse(localStorage.getItem(TOKEN_KEY) || '{}'); } catch (e) { return {}; }
  }
  function setToken(roomId, token) {
    var t = tokens();
    if (token) t[roomId] = token; else delete t[roomId];
    try { localStorage.setItem(TOKEN_KEY, JSON.stringify(t)); } catch (e) { /* 무시 */ }
  }
  function getToken(roomId) { return tokens()[roomId] || ''; }
  function relayAuth() { try { return sessionStorage.getItem(RELAY_AUTH_KEY) || ''; } catch (e) { return ''; } }
  function setRelayAuth(v) { try { if (v) sessionStorage.setItem(RELAY_AUTH_KEY, v); else sessionStorage.removeItem(RELAY_AUTH_KEY); } catch (e) { /* 무시 */ } }

  /* ------------------------------------------------------------ 방·멤버 */
  function ownerMember() {
    return { id: 'm1', name: (CFG.OWNER && CFG.OWNER.name) || '대표님', kind: 'owner', role: '방장',
             avatar: (CFG.OWNER && CFG.OWNER.avatar) || 'assets/owner.svg', color: '#123c2f' };
  }
  function seedMembers() {
    var list = [ownerMember()];
    (CFG.AI_SEATS || []).forEach(function (s, i) {
      list.push({
        id: 'm' + (i + 2), name: s.name, kind: 'ai', role: s.role || 'AI', color: s.color || '#c89b6c',
        avatar: s.avatar || '', ai: { provider: 'none', ready: false, enabled: true, model: '' }
      });
    });
    return list;
  }
  function makeRoom(opts) {
    opts = opts || {};
    var room = {
      id: opts.id || ('r' + rand(9)),
      name: opts.name || CFG.ROOM_NAME || '대표님의 AI 비서실',
      createdAt: opts.createdAt || nowIso(),
      invite: opts.invite || rand(16),
      relay: opts.relay || null,
      meId: opts.meId || 'm1',
      members: opts.members || seedMembers(),
      messages: [],
      seq: 0,
      typing: [],
      agendas: [],
      conclusion: null,
      summaries: [],
      draft: { senderId: opts.meId || 'm1', to: [], quote: null, files: [] },
      clearedAt: null,
      lastReadSeq: 0
    };
    return room;
  }
  function room() { return state.rooms[state.activeRoomId] || null; }
  function members() { var r = room(); return r ? r.members : []; }
  function memberById(id) { return members().filter(function (m) { return m.id === id; })[0] || null; }
  function me() { var r = room(); return r ? memberById(r.meId) : null; }
  function isRelayRoom() { var r = room(); return !!(r && r.relay && r.relay.url && r.relay.id); }
  function isOwner() { var m = me(); return !!(m && m.kind === 'owner'); }
  function avatarOf(m) {
    if (!m) return 'assets/muse.svg';
    if (m.avatar) return m.avatar;
    if (m.kind === 'owner') return (CFG.OWNER && CFG.OWNER.avatar) || 'assets/owner.svg';
    var seat = (CFG.AI_SEATS || []).filter(function (s) { return s.name === m.name; })[0];
    if (seat && seat.avatar) return seat.avatar;
    var color = m.color || '#8fbf6a';
    var initial = (m.name || '?').slice(0, 1);
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">' +
      '<rect width="64" height="64" rx="32" fill="' + color + '"/>' +
      '<text x="32" y="41" font-size="28" font-family="sans-serif" text-anchor="middle" fill="#ffffff">' +
      initial.replace(/[<>&]/g, '') + '</text></svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }
  function personLabel(m) {
    if (!m) return '알 수 없음';
    if (m.kind === 'ai') {
      if (!room().relay) return m.name + ' · 로컬(답 안 함)';
      return m.name + (m.ai && m.ai.ready ? ' · AI 연결됨' : ' · AI 연결 필요');
    }
    return m.name + (m.kind === 'owner' ? ' · 방장' : ' · 참여자');
  }

  var stateI = { sending: false, polling: null, aiEditing: null, renamedMember: null, join: null };

  /* ------------------------------------------------------------ 서버 통신 */
  function relayBase() {
    var r = room();
    return String((r && r.relay && r.relay.url) || CFG.RELAY_URL || '').replace(/\/+$/, '');
  }
  function api(path, opts) {
    opts = opts || {};
    var headers = Object.assign({}, opts.headers || {});
    if (opts.auth === 'owner' && relayAuth()) headers['Authorization'] = 'Bearer ' + relayAuth();
    var init = { method: opts.method || 'GET', headers: headers };
    if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.json);
    }
    if (opts.form) init.body = opts.form;
    return fetch(relayBase() + path, init).then(function (res) {
      return res.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = null; }
        if (!res.ok) {
          var detail = data && (data.detail || data.message);
          if (Array.isArray(detail)) detail = detail.map(function (d) { return d.msg || ''; }).join(', ');
          var err = new Error(typeof detail === 'string' && detail ? detail : ('요청 실패 (' + res.status + ')'));
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  /* ------------------------------------------------------------ 메시지 */
  function normalizeServerMsg(m) {
    return {
      id: m.id,
      seq: Number(m.seq || 0),
      senderId: m.sender_id,
      senderName: m.sender_name,
      senderKind: m.sender_kind || 'human',
      text: m.text || '',
      kind: m.kind === 'system' ? 'system' : 'chat',
      replyTo: m.reply_to || null,
      quote: m.quote || null,
      attachments: m.attachments || [],
      createdAt: m.created_at || nowIso()
    };
  }
  function appendMessage(msg) {
    var r = room();
    r.seq = Math.max(Number(r.seq || 0), Number(msg.seq || 0)) + (msg.seq ? 0 : 1);
    if (!msg.seq) msg.seq = r.seq;
    r.messages.push(msg);
    if (r.messages.length > 800) r.messages = r.messages.slice(-600);
    save();
    return msg;
  }
  function appendTo(target, senderName, text, kind, senderId) {
    target.seq = Number(target.seq || 0) + 1;
    target.messages.push({
      id: 'l' + rand(8), seq: target.seq, senderId: senderId || 'system', senderName: senderName,
      senderKind: kind === 'system' ? 'system' : 'human', text: text,
      kind: kind || 'chat', createdAt: nowIso()
    });
    return target;
  }

  function visibleMessages() {
    var r = room();
    if (!r) return [];
    var cut = r.clearedAt ? new Date(r.clearedAt).getTime() : 0;
    return r.messages.filter(function (m) {
      if (!cut) return true;
      var t = new Date(m.createdAt).getTime();
      return !isNaN(t) && t > cut;
    }).sort(function (a, b) { return (a.seq || 0) - (b.seq || 0); });
  }

  /* ------------------------------------------------------------ 렌더: 헤더·탭 */
  function renderHeader() {
    var r = room();
    if (!r) return;
    $('roomTitle').textContent = r.name;
    var names = r.members.map(function (m) { return m.name; });
    $('roomSub').textContent = names.slice(0, 4).join(' · ') + (names.length > 4 ? ' 외 ' + (names.length - 4) + '명' : '');
    var stack = r.members.slice(0, 4).map(function (m) {
      return '<img src="' + esc(avatarOf(m)) + '" alt="">';
    }).join('');
    $('avatarStack').innerHTML = stack;
    $('peopleCount').textContent = String(r.members.length);
    var badge = $('modeBadge');
    if (isRelayRoom()) {
      badge.className = 'mode-badge relay';
      badge.textContent = '서버 방';
      $('footMode').textContent = '릴레이 ' + relayBase().replace(/^https?:\/\//, '') + ' · 방 ' + r.relay.id;
      $('relayMenuState').textContent = '연결됨 · ' + r.relay.id;
    } else {
      badge.className = 'mode-badge local';
      badge.textContent = '로컬 방';
      $('footMode').textContent = '로컬 저장(localStorage)';
      $('relayMenuState').textContent = '로컬 방';
    }
  }

  function renderTabs() {
    var r = room();
    var waiting = r.agendas.filter(function (a) { return a.status !== 'done'; }).length;
    var ab = $('agendaBadge');
    ab.textContent = String(waiting);
    ab.classList.toggle('hidden', waiting === 0);
    $('filesBadge').textContent = String(r.summaries.length);
    $('filesBadge').classList.toggle('hidden', r.summaries.length === 0);
    var hasConclusion = !!(r.conclusion && ((r.conclusion.decided || []).length || (r.conclusion.held || []).length));
    $('conclusionDot').classList.toggle('hidden', !hasConclusion);
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      var on = t.getAttribute('data-view') === state.view;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('viewChat').classList.toggle('hidden', state.view !== 'chat');
    $('viewAgenda').classList.toggle('hidden', state.view !== 'agenda');
    $('viewConclusion').classList.toggle('hidden', state.view !== 'conclusion');
    $('viewFiles').classList.toggle('hidden', state.view !== 'files');
  }

  /* ------------------------------------------------------------ 렌더: 타임라인 */
  function nearBottom(el) { return el.scrollHeight - el.scrollTop - el.clientHeight < 140; }

  function attachmentsHTML(list) {
    if (!list || !list.length) return '';
    var html = '<div class="attach-grid">';
    list.forEach(function (a) {
      var url = a.url ? String(a.url) : '';
      if (url && url.charAt(0) === '/' && isRelayRoom()) url = relayBase() + url;
      if (a.kind === 'image' && url) {
        html += '<a href="' + esc(url) + '" target="_blank" rel="noopener"><img src="' + esc(url) + '" alt="' + esc(a.name) + '"></a>';
      } else if (url) {
        html += '<a class="attach-file" href="' + esc(url) + '" target="_blank" rel="noopener">📎 ' + esc(a.name) + '</a>';
      } else {
        html += '<span class="attach-file">📎 ' + esc(a.name) + '</span>';
      }
    });
    return html + '</div>';
  }

  function msgHTML(m, showHead) {
    var r = room();
    var mine = m.senderId === r.meId;
    var sender = memberById(m.senderId) || { name: m.senderName, kind: m.senderKind, role: '' };
    var quote = m.quote
      ? '<div class="quote-line"><strong>↩ ' + esc(m.quote.name || '') + '</strong><span>' + esc(m.quote.text || '') + '</span></div>'
      : '';
    var manual = !mine && m.manual ? ' · 대신 입력' : '';
    var head = showHead
      ? '<div class="msg-meta"><strong>' + esc(sender.name || m.senderName) + '</strong>' +
        '<span class="role">' + esc(sender.role || (sender.kind === 'ai' ? 'AI' : '참여자')) + '</span>' +
        '<span>' + esc(fmtTime(m.createdAt)) + '</span>' +
        '<span class="msg-tools">' +
          '<button type="button" class="tool-btn" data-quote="' + esc(m.id) + '" title="답글">↩</button>' +
          '<button type="button" class="tool-btn" data-copy="' + esc(m.id) + '" title="복사">⧉</button>' +
        '</span></div>'
      : '';
    return '<div class="msg ' + (mine ? 'me' : 'agent') + '" data-id="' + esc(m.id) + '">' +
      '<img class="avatar" src="' + esc(avatarOf(sender)) + '" alt="">' +
      '<div class="msg-body">' + head +
        '<div class="bubble">' + quote + esc(m.text) + attachmentsHTML(m.attachments) + '</div>' +
        (manual ? '<div class="msg-note">' + esc(sender.name) + ' 이름으로 대신 입력' + '</div>' : '') +
      '</div></div>';
  }

  function feedCardHTML(s) {
    var lines = (s.lines || []).slice(0, 3);
    return '<article class="feed-card"><h3>' + esc(s.title || '자료 요약') + '</h3>' +
      (s.url ? '<a href="' + esc(s.url) + '" target="_blank" rel="noopener">' + esc(trim(s.url, 50)) + '</a>' : '') +
      '<ul>' + lines.map(function (l) { return '<li>' + esc(l) + '</li>'; }).join('') + '</ul>' +
      '<span class="when">' + esc(fmtTime(s.createdAt)) + ' · 3줄 요약</span></article>';
  }

  function renderFeed() {
    var r = room();
    if (!r) return;
    var feed = $('feed');
    var stick = nearBottom(feed) || feed.dataset.init !== '1';
    var msgs = visibleMessages();
    var html = '';
    if (!msgs.length) {
      html = '<div class="feed-empty"><div class="big">💬</div><h3>아직 대화가 없습니다</h3>' +
        '<p>아래에 메시지를 적어 보내 보세요. 초대 링크를 보내면 다른 사람이나 AI가 같은 방에 들어와 직접 답합니다.</p>' +
        '<button type="button" class="btn small invite-cta" data-open-invite>초대 링크 만들기</button></div>';
    } else {
      var lastDay = null, prevSender = null;
      msgs.forEach(function (m) {
        var dk = dayKey(m.createdAt);
        if (dk && dk !== lastDay) {
          html += '<div class="day-divider">' + esc(dayLabel(m.createdAt)) + '</div>';
          lastDay = dk; prevSender = null;
        }
        if (m.kind === 'system') {
          html += '<div class="sys-line">' + esc(m.text) + '</div>';
          prevSender = null;
          return;
        }
        if (m.kind === 'summary' && m.summary) { html += feedCardHTML(m.summary); prevSender = null; return; }
        html += msgHTML(m, prevSender !== m.senderId);
        prevSender = m.senderId;
      });
    }
    (r.typing || []).forEach(function (id) {
      var m = memberById(id);
      if (!m) return;
      html += '<div class="msg agent"><img class="avatar" src="' + esc(avatarOf(m)) + '" alt="">' +
        '<div class="msg-body"><div class="msg-meta"><strong>' + esc(m.name) + '</strong>' +
        '<span class="role">답하는 중</span></div>' +
        '<div class="bubble pending"><span class="typing"><i></i><i></i><i></i></span></div></div></div>';
    });
    feed.innerHTML = html;
    if (stick) feed.scrollTop = feed.scrollHeight;
    feed.dataset.init = '1';
    $('btnJump').classList.toggle('hidden', nearBottom(feed));
  }

  /* ------------------------------------------------------------ 렌더: 입력창 */
  function renderComposer() {
    var r = room();
    if (!r) return;
    var sender = memberById(r.draft.senderId) || me() || r.members[0];
    var fake = sender && sender.id !== r.meId;
    $('whoSender').textContent = sender ? sender.name + (fake ? ' (대신 입력)' : '') : '나';
    var to = (r.draft.to || []).map(function (id) { var m = memberById(id); return m ? m.name : ''; }).filter(Boolean);
    $('whoRecipients').textContent = to.length ? (to.length === 1 ? to[0] : to.length + '명') : '모두';
    var q = r.draft.quote;
    $('quoteBar').classList.toggle('hidden', !q);
    if (q) { $('quoteName').textContent = q.name || ''; $('quoteText').textContent = q.text || ''; }
    var files = r.draft.files || [];
    $('attachBar').classList.toggle('hidden', !files.length);
    $('attachBar').innerHTML = files.map(function (f, i) {
      return '<span class="attach-pill">📎 ' + esc(f.name) + '<button type="button" data-remove-file="' + i + '" aria-label="첨부 취소">✕</button></span>';
    }).join('');
    $('composerHint').textContent = isRelayRoom() ? '@이름 으로 지목 · Enter 전송' : '사람끼리 대화 · Enter 전송';
    $('btnSend').disabled = stateI.sending;
  }

  /* ------------------------------------------------------------ 렌더: 안건·결론·자료 */
  function renderAgenda() {
    var r = room();
    var counts = { waiting: 0, active: 0, done: 0 };
    r.agendas.forEach(function (a) { counts[a.status] = (counts[a.status] || 0) + 1; });
    $('agendaStats').textContent = '대기 ' + counts.waiting + ' · 진행 ' + counts.active + ' · 완료 ' + counts.done;
    $('agendaEmpty').classList.toggle('hidden', r.agendas.length > 0);
    $('agendaList').innerHTML = r.agendas.map(function (a) {
      var label = a.status === 'waiting' ? '대기' : a.status === 'active' ? '진행' : '완료';
      return '<li class="agenda ' + a.status + '">' +
        '<button type="button" class="status-chip ' + a.status + '" data-cycle="' + esc(a.id) + '">' + label + '</button>' +
        '<span class="agenda-title">' + esc(a.title) + '</span>' +
        '<button type="button" class="mini-btn" data-start-agenda="' + esc(a.id) + '" title="입력창에 넣기">▶</button>' +
        '<button type="button" class="del" data-del-agenda="' + esc(a.id) + '" title="삭제">✕</button>' +
        '</li>';
    }).join('');
  }

  function renderConclusion() {
    var r = room();
    var c = r.conclusion || { decided: [], held: [], owners: {}, approval: false, updatedAt: null };
    var items = function (arr) {
      if (!arr || !arr.length) return '<li class="none">없음</li>';
      return arr.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('');
    };
    $('conclusionDecided').innerHTML = items(c.decided);
    $('conclusionHeld').innerHTML = items(c.held);
    var owners = Object.keys(c.owners || {});
    $('conclusionOwners').innerHTML = owners.length
      ? owners.map(function (k) { return '<li>' + esc(k) + ' → <strong>' + esc(c.owners[k]) + '</strong></li>'; }).join('')
      : '<li class="none">없음</li>';
    var approval = c.approval;
    var label = approval === true ? '필요' : !approval ? '불필요' : String(approval);
    var el = $('conclusionApproval');
    el.textContent = label;
    el.className = 'approval-value' + (label === '불필요' ? ' no' : '');
    var empty = !((c.decided || []).length || (c.held || []).length || owners.length);
    $('conclusionWhen').textContent = empty ? '아직 고정된 결론이 없습니다'
      : (c.updatedAt ? new Date(c.updatedAt).toLocaleString('ko-KR') + ' 고정' : '고정됨');
    $('conclusionEmpty').classList.toggle('hidden', !empty);
  }

  function renderFiles() {
    var r = room();
    var list = r.summaries || [];
    $('summaryList').innerHTML = list.slice().reverse().map(function (s, i) {
      return '<article class="summary-card"><button type="button" class="del" data-del-summary="' + esc(s.id) + '" aria-label="지우기">✕</button>' +
        '<h3>' + esc(s.title) + '</h3>' +
        (s.url ? '<a href="' + esc(s.url) + '" target="_blank" rel="noopener">' + esc(s.url) + '</a>' : '') +
        '<ul>' + (s.lines || []).map(function (l) { return '<li>' + esc(l) + '</li>'; }).join('') + '</ul>' +
        '<span class="when">' + esc(fmtTime(s.createdAt)) + ' · 3줄 요약</span></article>';
    }).join('') || '<p class="empty-line">아직 만든 요약 카드가 없습니다.</p>';
  }

  /* ------------------------------------------------------------ 렌더: 참석자 시트 */
  function renderPeople() {
    var r = room();
    if (!r) return;
    $('peopleSheetCount').textContent = r.members.length + '명';
    $('memberHint').textContent = isRelayRoom()
      ? 'AI 멤버는 서버에 키·웹훅이 연결됐을 때 답합니다.'
      : '로컬 방에서는 AI가 답하지 않습니다. 발신자를 바꿔 대화를 테스트할 수 있습니다.';

    var senders = r.members.filter(function (m) { return m.kind !== 'ai' || isRelayRoom() === false; });
    $('senderChips').innerHTML = senders.map(function (m) {
      var on = m.id === r.draft.senderId;
      return '<button type="button" class="chip ' + (on ? 'on' : '') + '" data-sender="' + esc(m.id) + '">' +
        '<img src="' + esc(avatarOf(m)) + '" alt="">' + esc(m.name) + '</button>';
    }).join('');

    $('seatList').innerHTML = r.members.map(function (m) {
      var status = m.kind === 'ai'
        ? (isRelayRoom() ? (m.ai && m.ai.ready ? 'AI 연결됨' : 'AI 연결 필요') : 'AI 미연결')
        : (m.kind === 'owner' ? '방장' : '참여자');
      var sub = (m.role && m.role !== status) ? m.role + ' · ' + status : status;
      var tools = '';
      if (m.kind === 'ai' && isRelayRoom()) tools += '<button type="button" class="mini-btn" data-act="dm" data-id="' + esc(m.id) + '" title="1:1로 부르기">1:1</button>';
      if (m.kind === 'ai') tools += '<button type="button" class="mini-btn" data-act="ai" data-id="' + esc(m.id) + '" title="AI 설정">⚙</button>';
      if (isOwner() || m.id === r.meId) tools += '<button type="button" class="mini-btn" data-act="rename" data-id="' + esc(m.id) + '" title="이름 바꾸기">✎</button>';
      if (m.kind !== 'owner' && (isOwner() || m.id === r.meId)) tools += '<button type="button" class="mini-btn" data-act="remove" data-id="' + esc(m.id) + '" title="내보내기">✕</button>';
      return '<div class="seat"><img class="avatar sm" src="' + esc(avatarOf(m)) + '" alt="">' +
        '<div class="person-meta"><strong>' + esc(m.name) + '</strong><span>' + esc(sub) + '</span></div>' +
        '<div class="seat-btns">' + tools + '</div></div>';
    }).join('');

    var ais = r.members.filter(function (m) { return m.kind === 'ai'; });
    $('recipientChips').innerHTML = ais.length ? ais.map(function (m) {
      var on = (r.draft.to || []).indexOf(m.id) >= 0;
      return '<button type="button" class="chip ' + (on ? 'on' : '') + '" data-to="' + esc(m.id) + '">' +
        '<img src="' + esc(avatarOf(m)) + '" alt="">' + esc(m.name) + '</button>';
    }).join('') + '<span class="hint">' + ((r.draft.to || []).length ? '고른 사람에게만 답합니다' : '아무도 안 고르면 연결된 AI 모두가 답합니다') + '</span>'
      : '<span class="hint">AI 멤버가 없습니다.</span>';
  }

  function renderAll() {
    if (!room()) return;
    renderHeader();
    renderTabs();
    renderFeed();
    renderComposer();
    renderAgenda();
    renderConclusion();
    renderFiles();
    renderPeople();
    save();
  }

  /* ------------------------------------------------------------ 보내기 */
  function recipientsTo() {
    var r = room();
    var names = [];
    (r.draft.to || []).forEach(function (id) { var m = memberById(id); if (m) names.push(m.name); });
    return names;
  }

  function localSend(text, files) {
    var r = room();
    var sender = memberById(r.draft.senderId) || me();
    var attachments = (files || []).map(function (f) {
      return { name: f.name, kind: f.kind, size: f.size, url: f.url || '' };
    });
    var quote = r.draft.quote;
    appendMessage({
      id: 'l' + rand(10),
      seq: Number(r.seq || 0) + 1,
      senderId: sender.id,
      senderName: sender.name,
      senderKind: sender.kind,
      text: text,
      kind: 'chat',
      replyTo: quote ? quote.id : null,
      quote: quote ? { name: quote.name, text: quote.text } : null,
      attachments: attachments,
      manual: sender.id !== r.meId,
      createdAt: nowIso()
    });
    clearDraft();
    renderAll();
    $('feed').scrollTop = $('feed').scrollHeight;
  }

  function relaySend(text, files) {
    var r = room();
    var token = getToken(r.id) || getToken(r.relay.id);
    stateI.sending = true;
    renderComposer();
    var uploads = (files || []).map(function (f) {
      if (f.relay) return Promise.resolve(f.relay);
      if (!f.file) return Promise.resolve(null);
      var fd = new FormData();
      fd.append('file', f.file, f.name);
      return api('/api/rooms/' + r.relay.id + '/upload?token=' + encodeURIComponent(token),
                 { method: 'POST', form: fd }).then(function (out) {
        var a = out.attachment;
        a.url = a.url || '/api/chat/attachment/' + a.id + '?t=' + (a.token || '');
        return a;
      });
    });
    Promise.all(uploads).then(function (atts) {
      var body = {
        text: text,
        reply_to: r.draft.quote ? r.draft.quote.id : null,
        attachments: (atts || []).filter(Boolean),
        to: recipientsTo()
      };
      return api('/api/rooms/' + r.relay.id + '/send?token=' + encodeURIComponent(token),
                 { method: 'POST', json: body });
    }).then(function (out) {
      if (out && out.msg) mergeServerMsgs([out.msg]);
      if (out && out.room) applyServerRoom(out.room);
      stateI.sending = false;
      clearDraft();
      renderAll();
      pollOnce(true);
    }).catch(function (err) {
      stateI.sending = false;
      renderComposer();
      toast('보내지 못했습니다: ' + err.message, 4200);
    });
  }

  function unreadyMentionNote(text) {
    var r = room();
    if (!r) return '';
    var out = [];
    r.members.forEach(function (m) {
      if (m.kind !== 'ai') return;
      if (String(text).indexOf('@' + m.name) < 0) return;
      if (!(isRelayRoom() && m.ai && m.ai.ready)) out.push(m.name);
    });
    if (!out.length) return '';
    return out.join(', ') + ' 은(는) 아직 AI가 연결되지 않아 답하지 않습니다. 릴레이와 키를 연결해 주세요';
  }

  function sendMessage() {
    var input = $('messageInput');
    var text = input.value.trim();
    var r = room();
    var files = (r.draft.files || []).slice();
    if (stateI.sending) return;
    if (!text && !files.length) { toast('보낼 내용을 적어 주세요'); return; }
    var note = unreadyMentionNote(text);
    if (isRelayRoom()) relaySend(text || '(첨부)', files);
    else localSend(text || '(첨부)', files);
    if (note) toast(note, 4200);
  }

  function clearDraft() {
    var r = room();
    r.draft.quote = null;
    r.draft.files = [];
    $('messageInput').value = '';
    $('mentionPop').classList.add('hidden');
    autoGrow();
    renderComposer();
    save();
  }

  /* ------------------------------------------------------------ 릴레이 동기화 */
  function mergeServerMsgs(list) {
    var r = room();
    if (!r) return false;
    var known = {};
    r.messages.forEach(function (m) { known[m.id] = true; });
    var added = 0;
    list.forEach(function (raw) {
      if (!raw || !raw.id || known[raw.id]) return;
      r.messages.push(normalizeServerMsg(raw));
      known[raw.id] = true;
      added++;
    });
    if (added) {
      r.messages.sort(function (a, b) { return (a.seq || 0) - (b.seq || 0); });
      r.seq = r.messages.reduce(function (m, x) { return Math.max(m, Number(x.seq || 0)); }, Number(r.seq || 0));
    }
    return added > 0;
  }

  function applyServerRoom(payload) {
    var r = room();
    if (!r || !payload) return;
    if (payload.name) r.name = payload.name;
    if (Array.isArray(payload.members)) {
      r.members = payload.members.map(function (m) {
        return {
          id: m.id, name: m.name, kind: m.kind, role: m.role || '', color: m.color || '',
          avatar: ((CFG.AI_SEATS || []).filter(function (s) { return s.name === m.name; })[0] || {}).avatar || '',
          ai: m.ai || null
        };
      });
      if (!r.members.some(function (m) { return m.id === r.meId; })) {
        var own = r.members.filter(function (m) { return m.kind === 'owner'; })[0];
        if (own) r.meId = own.id;
      }
      if (!r.members.some(function (m) { return m.id === r.draft.senderId; })) r.draft.senderId = r.meId;
    }
    if (payload.cleared_seq !== undefined) {
      var cut = Number(payload.cleared_seq || 0);
      if (cut) r.messages = r.messages.filter(function (m) { return Number(m.seq || 0) > cut; });
    }
  }

  function pollOnce(silent) {
    var r = room();
    if (!r || !isRelayRoom()) return Promise.resolve();
    var token = getToken(r.id) || getToken(r.relay.id);
    var since = Number(r.seq || 0);
    var q = '/api/rooms/' + r.relay.id + '/msgs?since=' + since;
    if (token) q += '&token=' + encodeURIComponent(token);
    return api(q).then(function (data) {
      var changed = false;
      if (data.room) { applyServerRoom(data.room); changed = true; }
      if (Array.isArray(data.msgs) && mergeServerMsgs(data.msgs)) changed = true;
      r.typing = Array.isArray(data.typing) ? data.typing : [];
      if (changed || !silent) {
        var stick = nearBottom($('feed'));
        renderHeader(); renderFeed(); renderComposer();
        if (stick) $('feed').scrollTop = $('feed').scrollHeight;
      }
      save();
    }).catch(function (err) {
      if (err.status === 401 || err.status === 403) {
        toast('방 참여 권한이 없습니다. 초대 링크로 다시 들어와 주세요', 4200);
        stopPolling();
      } else if (!silent) {
        toast('서버 응답 없음: ' + err.message, 3200);
      }
    });
  }
  function startPolling() {
    stopPolling();
    if (!isRelayRoom()) return;
    pollOnce(true);
    stateI.polling = setInterval(function () {
      if (document.hidden) return;
      pollOnce(true);
    }, POLL_MS);
  }
  function stopPolling() {
    if (stateI.polling) clearInterval(stateI.polling);
    stateI.polling = null;
  }

  /* ------------------------------------------------------------ 초대·참여 */
  function inviteUrl(r) {
    var base = location.origin + location.pathname;
    var params = new URLSearchParams();
    if (r.relay) {
      params.set('room', r.relay.id);
      params.set('invite', r.relay.invite || r.invite);
      params.set('relay', r.relay.url);
    } else {
      params.set('room', r.id);
      params.set('invite', r.invite);
    }
    return base + '?' + params.toString();
  }

  function copyInvite() {
    var r = room();
    if (!r) return;
    if (r.relay && !r.relay.invite) {
      toast('서버에서 초대 토큰을 받지 못했습니다. 릴레이를 다시 연결해 주세요');
      return;
    }
    var url = inviteUrl(r);
    $('inviteUrl').value = url;
    $('inviteField').classList.remove('hidden');
    copyText(url);
  }

  function openJoin(params) {
    stateI.join = params;
    $('joinScreen').classList.remove('hidden');
    $('joinTitle').textContent = '방에 들어가기';
    $('joinDesc').textContent = '초대받은 방입니다. 이름을 넣으면 바로 들어갑니다.';
    $('joinNote').textContent = params.relay
      ? '이 방은 서버 방입니다. 들어가면 초대한 사람과 같은 대화를 봅니다.'
      : '이 초대 링크는 서버 주소가 없어 이 브라우저에만 방을 만듭니다.';
    $('joinSuggestions').innerHTML = ['피클1', '인절미', '찹쌀', '제미나이'].map(function (n) {
      return '<button type="button" class="name-chip" data-name="' + n + '">' + n + '</button>';
    }).join('');
    if (params.relay) {
      fetch(String(params.relay).replace(/\/+$/, '') + '/api/rooms/' + encodeURIComponent(params.roomId) +
            '?invite=' + encodeURIComponent(params.invite))
        .then(function (res) { return res.json(); })
        .then(function (info) {
          if (info && info.name) {
            $('joinTitle').textContent = info.name;
            $('joinDesc').textContent = '초대받은 방입니다. 이름을 넣으면 바로 들어갑니다.';
            if (info.members && info.members.length) {
              $('joinSuggestions').innerHTML = info.members.slice(0, 6).map(function (m) {
                return '<button type="button" class="name-chip" data-name="' + esc(m.name) + '">' + esc(m.name) + '</button>';
              }).join('');
            }
          }
        }).catch(function () {
          $('joinNote').textContent = '서버 정보를 읽지 못했습니다. 그래도 초대 토큰으로 들어가 봅니다.';
        });
    }
  }

  function doJoin() {
    var p = stateI.join;
    if (!p) return;
    var name = $('joinName').value.trim();
    if (!name) { toast('이름을 넣어 주세요'); return; }
    $('btnJoin').disabled = true;
    if (!p.relay) {
      var existing = state.rooms[p.roomId];
      if (existing) {
        var found = existing.members.filter(function (x) {
          return x.name === name && (x.kind === 'human' || x.kind === 'owner');
        })[0];
        if (!found) {
          found = { id: 'm' + rand(5), name: name, kind: 'human', role: '참여자', color: '#6c7cf0' };
          existing.members.push(found);
          appendTo(existing, '안내', name + ' 님이 들어왔습니다', 'system');
        }
        existing.meId = found.id;
        existing.draft.senderId = found.id;
        state.activeRoomId = existing.id;
        save();
        finishJoin();
        return;
      }
      var r = makeRoom({ id: p.roomId, invite: p.invite, name: CFG.ROOM_NAME || '대표님의 AI 비서실' });
      r.members = [ownerMember(), { id: 'm2', name: name, kind: 'human', role: '참여자', color: '#6c7cf0' }];
      r.meId = 'm2';
      r.draft.senderId = 'm2';
      appendTo(r, '안내', name + ' 님이 들어왔습니다 · 로컬 방(이 브라우저에만 저장)', 'system');
      state.rooms[r.id] = r;
      state.activeRoomId = r.id;
      save();
      finishJoin();
      return;
    }
    var base = String(p.relay).replace(/\/+$/, '');
    fetch(base + '/api/rooms/' + encodeURIComponent(p.roomId) + '/join', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invite: p.invite, name: name })
    }).then(function (res) { return res.text().then(function (t) {
      var d = null; try { d = JSON.parse(t); } catch (e) { d = null; }
      if (!res.ok) throw new Error((d && d.detail) || ('참여 실패 (' + res.status + ')'));
      return d;
    }); }).then(function (out) {
      var r = makeRoom({ id: 'srv-' + p.roomId + '-' + out.member.id, name: (out.room && out.room.name) || CFG.ROOM_NAME,
        invite: p.invite, relay: { url: base, id: p.roomId, invite: p.invite }, meId: out.member.id });
      r.members = (out.room && out.room.members) ? out.room.members : (out.members || []);
      r.draft.senderId = out.member.id;
      state.rooms[r.id] = r;
      state.activeRoomId = r.id;
      setToken(r.id, out.token);
      setToken(p.roomId, out.token);
      save();
      finishJoin();
    }).catch(function (err) {
      $('btnJoin').disabled = false;
      toast('들어가지 못했습니다: ' + err.message, 4200);
    });
  }

  function finishJoin() {
    $('joinScreen').classList.add('hidden');
    if (location.search) {
      try { history.replaceState(null, '', location.pathname); } catch (e) { /* 무시 */ }
    }
    state.view = 'chat';
    renderAll();
    startPolling();
    toast('방에 들어왔습니다');
  }

  /* ------------------------------------------------------------ 릴레이 연결 */
  var relayCandidate = null;
  function openConnect() {
    $('relayUrl').value = (room() && room().relay && room().relay.url) || CFG.RELAY_URL || '';
    $('relayStatus').classList.add('hidden');
    $('authArea').classList.add('hidden');
    $('authArea').innerHTML = '';
    $('btnDoConnect').disabled = true;
    relayCandidate = null;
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
      return fetch(url + '/api/auth/status').then(function (res) { return res.json(); }).then(function (auth) {
        relayCandidate = { url: url, health: health, auth: auth, authMode: auth.auth_mode || health.auth_mode || 'open' };
        showRelayStatus('<strong>서버 정상</strong><br>저장: ' + esc(health.storage || '-') +
          ' · 인증: ' + (relayCandidate.authMode === 'open' ? '개방(개인용)' :
            relayCandidate.authMode === 'google' ? 'Google 로그인' : '비밀번호') +
          ' · 방: ' + esc(auth.room_name || '-'), false);
        renderAuthArea(relayCandidate);
        $('btnDoConnect').disabled = false;
      });
    }).catch(function (err) {
      relayCandidate = null;
      showRelayStatus('서버에 연결하지 못했습니다. 주소와 서버 상태를 확인해 주세요.<br><small>' + esc(err.message) + '</small>', true);
    });
  }
  function renderAuthArea(cand) {
    var area = $('authArea');
    area.classList.remove('hidden');
    if (cand.authMode === 'password') {
      area.innerHTML = '<label class="field"><span>서버 비밀번호</span>' +
        '<input id="relayPassword" type="password" autocomplete="current-password" placeholder="DASHBOARD_PASSWORD" /></label>';
      $('btnDoConnect').textContent = '로그인하고 연결';
    } else if (cand.authMode === 'google') {
      area.innerHTML = '<div id="googleBtn"></div><p class="hint">허용된 Google 계정으로 로그인하면 자동으로 연결됩니다.</p>';
      $('btnDoConnect').textContent = '로그인하고 연결';
      loadGoogle(cand.auth && cand.auth.google_client_id ? cand.auth.google_client_id : CFG.GOOGLE_CLIENT_ID, cand);
    } else {
      area.innerHTML = '<p class="hint">개방 모드 서버입니다. 연결만 하면 됩니다.</p>';
      $('btnDoConnect').textContent = '연결';
    }
  }
  function loadGoogle(clientId, cand) {
    var area = $('authArea');
    if (!clientId) {
      area.innerHTML = '<p class="hint">서버가 Google 로그인 모드인데 클라이언트 ID를 받지 못했습니다. web/config.js의 GOOGLE_CLIENT_ID를 채워 주세요.</p>';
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
              setRelayAuth(out.b.token);
              adoptRelay(cand);
            })
            .catch(function (err) { showRelayStatus('Google 로그인 실패: ' + esc(err.message), true); });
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

  function connectRelay() {
    if (!relayCandidate) { toast('먼저 서버 확인을 눌러 주세요'); return; }
    var cand = relayCandidate;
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
          setRelayAuth(out.b.token);
          adoptRelay(cand);
        }).catch(function (err) {
          $('btnDoConnect').disabled = false;
          showRelayStatus('로그인 실패: ' + esc(err.message), true);
        });
      return;
    }
    if (cand.authMode === 'google') {
      showRelayStatus('아래 Google 버튼으로 로그인하면 자동으로 연결됩니다.', false);
      return;
    }
    adoptRelay(cand);
  }
  function adoptRelay(cand, opts) {
    opts = opts || {};
    var current = room() || makeRoom();
    var headers = {};
    if (relayAuth()) headers['Authorization'] = 'Bearer ' + relayAuth();
    fetch(cand.url + '/api/rooms', {
      method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
      body: JSON.stringify({ name: current.name })
    }).then(function (res) {
      return res.text().then(function (t) {
        var d = null; try { d = JSON.parse(t); } catch (e) { d = null; }
        if (!res.ok) throw new Error((d && d.detail) || ('방 만들기 실패 (' + res.status + ')'));
        return d;
      });
    }).then(function (out) {
      var r = makeRoom({
        id: 'srv-' + out.room.id,
        name: out.room.name,
        invite: out.invite_token,
        relay: { url: cand.url, id: out.room.id, invite: out.invite_token },
        meId: 'm1'
      });
      r.members = out.room.members;
      r.draft.senderId = 'm1';
      state.rooms[r.id] = r;
      state.activeRoomId = r.id;
      if (current && current.id !== r.id && !current.relay && isBlankRoom(current)) {
        delete state.rooms[current.id];
      }
      setToken(r.id, out.member_token);
      setToken(out.room.id, out.member_token);
      setAutoConnect(true);
      save();
      closeModal('connectModal');
      renderAll();
      startPolling();
      toast(opts.auto ? '릴레이 서버에 연결하고 방을 열었습니다' : '서버 방을 열었습니다. 초대 링크로 다른 사람·AI를 부르세요');
    }).catch(function (err) {
      $('btnDoConnect').disabled = false;
      if (opts.auto) { toast('서버 방을 열지 못했습니다: ' + err.message); return; }
      showRelayStatus('방을 만들지 못했습니다: ' + esc(err.message), true);
    });
  }

  /* config.js 의 RELAY_URL 로 알아서 연결 — 주소를 치지 않아도 서버 방이 열린다. */
  var AUTO_KEY = 'aiOffice.relayAuto';
  var autoTrying = false;
  function autoConnectAllowed() {
    try { return localStorage.getItem(AUTO_KEY) !== 'off'; } catch (e) { return true; }
  }
  function setAutoConnect(on) {
    try { if (on) localStorage.removeItem(AUTO_KEY); else localStorage.setItem(AUTO_KEY, 'off'); } catch (e) { /* 무시 */ }
  }
  function isBlankRoom(r) {
    return (r.messages || []).filter(function (m) {
      return m.senderId !== 'system' && m.kind !== 'system';
    }).length === 0;
  }
  function autoConnect() {
    var base = normalizeUrl(CFG.RELAY_URL);
    if (!base || autoTrying || !autoConnectAllowed()) return;
    var r = room();
    if (r && r.relay && r.relay.url) return;   /* 이미 서버 방에 연결됨 */
    autoTrying = true;
    fetch(base + '/healthz').then(function (res) {
      if (!res.ok) throw new Error('healthz ' + res.status);
      return res.json();
    }).then(function (health) {
      return fetch(base + '/api/auth/status').then(function (res) { return res.json(); })
        .then(function (auth) {
          autoTrying = false;
          var cand = { url: base, health: health, auth: auth,
                       authMode: (auth && auth.auth_mode) || health.auth_mode || 'open' };
          if (cand.authMode === 'open') { adoptRelay(cand, { auto: true }); return; }
          openConnect();
          $('relayUrl').value = base;
          checkRelay();
        });
    }).catch(function () {
      autoTrying = false;   /* 잠들었거나 꺼진 서버: 조용히 로컬 방으로 둔다 */
    });
  }
  function backToLocal() {
    stopPolling();
    setAutoConnect(false);   /* 로컬 방을 고르면 다음 방문에 다시 서버로 붙지 않는다 */
    var local = Object.keys(state.rooms).map(function (k) { return state.rooms[k]; })
      .filter(function (r) { return !r.relay; })[0];
    if (!local) {
      local = makeRoom();
      state.rooms[local.id] = local;
    }
    state.activeRoomId = local.id;
    closeModal('connectModal');
    renderAll();
    startPolling();
    toast('로컬 방으로 돌아왔습니다');
  }

  /* ------------------------------------------------------------ 참석자 동작 */
  function addPerson() {
    var r = room();
    if (isRelayRoom()) { copyInvite(); toast('초대 링크로 들어오게 하세요'); return; }
    var name = window.prompt('이름을 넣어 주세요 (같은 화면에서 발신자를 바꿔 테스트할 수 있습니다)', '인절미');
    if (!name) return;
    name = name.trim().slice(0, 20);
    if (!name) return;
    if (r.members.some(function (m) { return m.name === name; })) { toast('같은 이름이 이미 있습니다'); return; }
    var id = 'm' + (r.members.length + 1) + rand(3);
    r.members.push({ id: id, name: name, kind: 'human', role: '참여자', color: '#6c7cf0' });
    renderAll();
    toast(name + ' 님을 참여자로 추가했습니다');
  }

  function openAiModal(member) {
    var r = room();
    if (!isRelayRoom()) { closeSheet('people'); openConnect(); toast('릴레이 서버를 연결하면 AI 멤버를 추가할 수 있습니다', 3600); return; }
    stateI.aiEditing = member ? member.id : null;
    var ai = (member && member.ai) || null;
    $('aiTitle').textContent = member ? member.name + ' 설정' : 'AI 멤버 추가';
    $('aiName').value = member ? member.name : '';
    $('aiProvider').value = ai ? (ai.provider || 'none') : 'webhook';
    $('aiModel').value = ai ? (ai.model || '') : '';
    $('aiKey').value = '';
    $('aiWebhook').value = ai ? (ai.webhook || '') : '';
    $('aiSystem').value = '';
    closeSheet('people');
    openModal('aiModal');
  }
  function saveAi() {
    var r = room();
    if (!r || !isRelayRoom()) return;
    var body = {
      name: $('aiName').value.trim() || 'AI',
      role: 'AI',
      provider: $('aiProvider').value,
      model: $('aiModel').value.trim(),
      api_key: $('aiKey').value.trim(),
      webhook: $('aiWebhook').value.trim(),
      system: $('aiSystem').value.trim()
    };
    var req = stateI.aiEditing
      ? api('/api/rooms/' + r.relay.id + '/members/' + stateI.aiEditing, { method: 'PATCH', auth: 'owner', json: body })
      : api('/api/rooms/' + r.relay.id + '/members', { method: 'POST', auth: 'owner', json: body });
    req.then(function () {
      closeModal('aiModal');
      pollOnce(true);
      toast(stateI.aiEditing ? 'AI 설정을 저장했습니다' : 'AI 멤버를 추가했습니다');
    }).catch(function (err) {
      toast('저장 실패: ' + err.message, 4200);
    });
  }

  function renameMember(id) {
    var m = memberById(id);
    if (!m) return;
    stateI.renamedMember = id;
    $('renameTitle').textContent = m.name + ' 이름 바꾸기';
    $('renameInput').value = m.name;
    openModal('renameModal');
    setTimeout(function () { $('renameInput').focus(); $('renameInput').select(); }, 60);
  }
  function saveRename() {
    var m = memberById(stateI.renamedMember);
    if (!m) return;
    var name = $('renameInput').value.trim().slice(0, 20);
    if (!name) { toast('이름을 넣어 주세요'); return; }
    if (isRelayRoom()) {
      api('/api/rooms/' + room().relay.id + '/members/' + m.id, { method: 'PATCH', auth: 'owner', json: { name: name } })
        .then(function () { closeModal('renameModal'); pollOnce(true); toast('이름을 바꿨습니다'); })
        .catch(function (err) { toast('이름 변경 실패: ' + err.message); });
      return;
    }
    m.name = name;
    closeModal('renameModal');
    renderAll();
    toast('이름을 바꿨습니다');
  }
  function removeMember(id) {
    var m = memberById(id);
    if (!m) return;
    if (!window.confirm(m.name + ' 님을 방에서 내보낼까요?')) return;
    if (isRelayRoom()) {
      var token = getToken(room().id) || getToken(room().relay.id);
      api('/api/rooms/' + room().relay.id + '/members/' + m.id + '?token=' + encodeURIComponent(token), { method: 'DELETE', auth: 'owner' })
        .then(function () { pollOnce(true); toast('내보냈습니다'); })
        .catch(function (err) { toast('내보내지 못했습니다: ' + err.message); });
      return;
    }
    var r = room();
    r.members = r.members.filter(function (x) { return x.id !== id; });
    if (r.draft.senderId === id) r.draft.senderId = r.meId;
    renderAll();
  }

  /* ------------------------------------------------------------ 안건·결론·자료 */
  function addAgenda(title) {
    var r = room();
    title = String(title || '').trim();
    if (!title) return;
    r.agendas.push({ id: rand(8), title: title, status: 'waiting', createdAt: nowIso() });
    renderAll();
  }
  function cycleAgenda(id) {
    var r = room();
    var a = r.agendas.filter(function (x) { return x.id === id; })[0];
    if (!a) return;
    a.status = a.status === 'waiting' ? 'active' : a.status === 'active' ? 'done' : 'waiting';
    renderAll();
  }
  function deleteAgenda(id) {
    var r = room();
    r.agendas = r.agendas.filter(function (x) { return x.id !== id; });
    renderAll();
  }

  function openConclusionModal() {
    var r = room();
    var c = r.conclusion || { decided: [], held: [], owners: {}, approval: false };
    $('cdDecided').value = (c.decided || []).join('\n');
    $('cdHeld').value = (c.held || []).join('\n');
    $('cdOwners').value = Object.keys(c.owners || {}).map(function (k) { return k + '=' + c.owners[k]; }).join('\n');
    $('cdApproval').value = c.approval && c.approval !== true ? String(c.approval) : (c.approval === true ? '필요' : '');
    openModal('conclusionModal');
  }
  function saveConclusion() {
    var r = room();
    var decided = $('cdDecided').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    var held = $('cdHeld').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    var owners = {};
    $('cdOwners').value.split('\n').forEach(function (line) {
      var i = line.indexOf('=');
      if (i > 0) owners[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    });
    var approvalRaw = $('cdApproval').value.trim();
    if (!decided.length && !held.length && !Object.keys(owners).length && !approvalRaw) {
      toast('결정·보류·담당 중 하나는 적어 주세요'); return;
    }
    r.conclusion = { decided: decided, held: held, owners: owners,
      approval: approvalRaw || false, updatedAt: nowIso() };
    closeModal('conclusionModal');
    renderAll();
    toast('결론 카드를 고정했습니다');
  }

  function summarize(text, title) {
    if (!text) return ['내용을 붙여넣으면 핵심 3줄로 정리됩니다', '제목·링크와 함께 저장됩니다', '채팅에도 카드로 남습니다'];
    var parts = text.split(/\n+/).map(function (s) { return s.replace(/^[\s•\-*·]+/, '').trim(); }).filter(function (s) { return s.length > 4; });
    if (parts.length < 3) parts = text.split(/[.!?。]\s+/).map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 4; });
    if (!parts.length) parts = [text.trim()];
    var score = function (s) {
      var n = 0;
      if (/\d/.test(s)) n += 2;
      if (/(마감|기간|신청|대상|금액|발표|일시|조건|요약|정리)/.test(s)) n += 2;
      if (s.length >= 12 && s.length <= 90) n += 1;
      return n;
    };
    var ranked = parts.map(function (s, i) { return { s: trim(s, 90), i: i, n: score(s) }; })
      .sort(function (a, b) { return b.n - a.n || a.i - b.i; });
    var picked = ranked.slice(0, 3).sort(function (a, b) { return a.i - b.i; }).map(function (x) { return x.s; });
    while (picked.length < 3) picked.push(picked.length === 0 ? trim(title, 90) : '세부 내용은 원문을 확인하세요');
    return picked.slice(0, 3);
  }
  function makeSummary() {
    var r = room();
    var title = $('summaryTitle').value.trim();
    var body = $('summaryBody').value.trim();
    if (!title && body) title = trim(body.split('\n')[0], 40);
    if (!title) { toast('제목이나 내용을 넣어 주세요'); return; }
    var lines = summarize(body, title);
    var url = /^https?:\/\//.test(title) ? title : '';
    var summary = { id: rand(8), title: title, url: url, lines: lines, createdAt: nowIso() };
    r.summaries.push(summary);
    var text = '[자료] ' + title + '\n' + lines.map(function (l) { return '· ' + l; }).join('\n');
    if (isRelayRoom()) {
      relaySend(text, []);
    } else {
      appendMessage({ id: 'l' + rand(10), seq: Number(r.seq || 0) + 1, senderId: r.meId,
        senderName: (me() || {}).name || '대표님', senderKind: 'owner', text: text, kind: 'chat',
        attachments: [], createdAt: nowIso() });
    }
    $('summaryTitle').value = '';
    $('summaryBody').value = '';
    renderAll();
    toast('3줄 요약을 만들었습니다');
  }

  /* ------------------------------------------------------------ 내보내기 */
  function transcriptText() {
    var r = room();
    return visibleMessages().map(function (m) {
      if (m.kind === 'system') return '· ' + m.text;
      var who = (memberById(m.senderId) || {}).name || m.senderName;
      return '[' + fmtTime(m.createdAt) + '] ' + who + ': ' + (m.text || '');
    }).join('\n');
  }
  function exportJson() {
    var r = room();
    var copy = JSON.parse(JSON.stringify(r));
    download('ai-office-' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify(copy, null, 2), 'application/json');
    toast('JSON으로 내보냈습니다');
  }
  function exportTxt() {
    download('ai-office-' + new Date().toISOString().slice(0, 10) + '.txt', transcriptText(), 'text/plain;charset=utf-8');
    toast('텍스트로 내보냈습니다');
  }
  function clearRoom() {
    var r = room();
    if (!window.confirm('이 방 화면을 비울까요? 메시지는 모두에게서 숨겨집니다.')) return;
    if (isRelayRoom()) {
      api('/api/rooms/' + r.relay.id + '/clear', { method: 'POST', auth: 'owner', json: {} })
        .then(function () { r.messages = []; r.seq = 0; renderAll(); toast('화면을 비웠습니다'); pollOnce(true); })
        .catch(function (err) { toast('비우지 못했습니다: ' + err.message); });
      return;
    }
    r.clearedAt = nowIso();
    renderAll();
    toast('화면을 비웠습니다');
  }

  /* ------------------------------------------------------------ 첨부 */
  function handleFiles(fileList) {
    var r = room();
    var list = Array.prototype.slice.call(fileList || []);
    list.slice(0, 5).forEach(function (file) {
      var kind = file.type.indexOf('image/') === 0 ? 'image' : file.type.indexOf('video/') === 0 ? 'video' : 'file';
      var limit = kind === 'image' ? 10 * 1024 * 1024 : kind === 'video' ? 50 * 1024 * 1024 : 20 * 1024 * 1024;
      if (file.size > limit) { toast(file.name + ' 이 너무 큽니다 (' + Math.round(limit / 1024 / 1024) + 'MB까지)'); return; }
      if (r.draft.files.length >= 5) { toast('첨부는 최대 5개입니다'); return; }
      var entry = { file: file, name: file.name, size: file.size, kind: kind, url: '' };
      if (kind === 'image' && file.size <= 1.2 * 1024 * 1024 && !isRelayRoom()) {
        var reader = new FileReader();
        reader.onload = function (e) { entry.url = e.target.result; r.draft.files.push(entry); renderComposer(); };
        reader.readAsDataURL(file);
      } else {
        r.draft.files.push(entry);
        renderComposer();
      }
    });
  }

  /* ------------------------------------------------------------ 시트·모달 */
  function openSheet(name) {
    var map = { people: 'peopleLayer', menu: 'menuLayer' };
    var el = $(map[name]);
    if (!el) return;
    if (name === 'people') renderPeople();
    el.classList.remove('hidden');
  }
  function closeSheet(name) {
    var map = { people: 'peopleLayer', menu: 'menuLayer' };
    var el = $(map[name]);
    if (el) el.classList.add('hidden');
  }
  function openModal(id) { $(id).classList.remove('hidden'); }
  function closeModal(id) { $(id).classList.add('hidden'); }
  function closeAll() {
    ['connectModal', 'conclusionModal', 'renameModal', 'aiModal'].forEach(function (id) {
      if ($(id)) $(id).classList.add('hidden');
    });
    ['people', 'menu'].forEach(closeSheet);
    $('mentionPop').classList.add('hidden');
  }

  /* ------------------------------------------------------------ @지목 */
  function mentionContext() {
    var el = $('messageInput');
    var upto = el.value.slice(0, el.selectionStart);
    var m = upto.match(/@([^\s@]{0,12})$/);
    return m ? m[1] : null;
  }
  function renderMentions(query) {
    var r = room();
    if (!r || query === null) { $('mentionPop').classList.add('hidden'); return; }
    var q = String(query || '').toLowerCase();
    var list = r.members.filter(function (m) {
      return m.id !== r.meId && m.name.toLowerCase().indexOf(q) >= 0;
    }).slice(0, 6);
    if (!list.length) { $('mentionPop').classList.add('hidden'); return; }
    $('mentionPop').innerHTML = list.map(function (m) {
      return '<button type="button" class="mention-item" data-mention="' + esc(m.name) + '">' +
        '<img src="' + esc(avatarOf(m)) + '" alt="">' + esc(m.name) +
        '<small>' + esc(m.kind === 'ai' ? 'AI' : '참여자') + '</small></button>';
    }).join('');
    $('mentionPop').classList.remove('hidden');
  }
  function insertMention(name) {
    var el = $('messageInput');
    var v = el.value;
    var upto = v.slice(0, el.selectionStart);
    var rest = v.slice(el.selectionStart);
    var replaced = upto.replace(/@([^\s@]{0,12})$/, '@' + name + ' ');
    el.value = replaced + rest;
    el.selectionStart = el.selectionEnd = replaced.length;
    $('mentionPop').classList.add('hidden');
    el.focus();
    autoGrow();
  }

  /* ------------------------------------------------------------ 이벤트 */
  function bind() {
    document.addEventListener('click', function (e) {
      var t = e.target;
      var sheetClose = t.closest && t.closest('[data-sheet-close]');
      if (sheetClose) { closeSheet(sheetClose.getAttribute('data-sheet-close')); return; }
      var closeAttr = t.closest && t.closest('[data-close]');
      if (closeAttr) { closeModal(closeAttr.getAttribute('data-close')); return; }
      if (t.classList && t.classList.contains('modal')) { closeAll(); return; }
      if (t.closest && t.closest('[data-open-invite]')) { openSheet('people'); return; }
      if ($('mentionPop') && !$('mentionPop').contains(t) && t.id !== 'messageInput') $('mentionPop').classList.add('hidden');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeAll();
    });

    $('composer').addEventListener('submit', function (e) { e.preventDefault(); sendMessage(); });
    $('messageInput').addEventListener('input', function () {
      autoGrow();
      renderMentions(mentionContext());
    });
    $('messageInput').addEventListener('keydown', function (e) {
      if (e.isComposing) return;
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); return; }
      if (e.key === 'Escape') $('mentionPop').classList.add('hidden');
    });

    $('feed').addEventListener('scroll', function () {
      $('btnJump').classList.toggle('hidden', nearBottom($('feed')));
    });
    $('btnJump').addEventListener('click', function () {
      $('feed').scrollTop = $('feed').scrollHeight;
      $('btnJump').classList.add('hidden');
    });
    $('feed').addEventListener('click', function (e) {
      var quote = e.target.closest('[data-quote]');
      var copy = e.target.closest('[data-copy]');
      var r = room();
      if (quote) {
        var m = r.messages.filter(function (x) { return x.id === quote.getAttribute('data-quote'); })[0];
        if (m) {
          r.draft.quote = { id: m.id, name: (memberById(m.senderId) || {}).name || m.senderName, text: trim(m.text, 120) };
          renderComposer();
          $('messageInput').focus();
        }
        return;
      }
      if (copy) {
        var msg = r.messages.filter(function (x) { return x.id === copy.getAttribute('data-copy'); })[0];
        if (msg) copyText(msg.text || '');
      }
    });

    $('btnWho').addEventListener('click', function () { openSheet('people'); });
    $('btnPeople').addEventListener('click', function () { openSheet('people'); });
    $('btnMenu').addEventListener('click', function () { openSheet('menu'); });
    $('btnInvite').addEventListener('click', copyInvite);
    $('btnAddPerson').addEventListener('click', addPerson);
    $('btnAddAi').addEventListener('click', function () { openAiModal(null); });
    $('btnQuoteClear').addEventListener('click', function () {
      room().draft.quote = null; renderComposer(); save();
    });
    $('btnAttach').addEventListener('click', function () { $('fileInput').click(); });
    $('fileInput').addEventListener('change', function () { handleFiles(this.files); this.value = ''; });
    $('attachBar').addEventListener('click', function (e) {
      var b = e.target.closest('[data-remove-file]');
      if (!b) return;
      room().draft.files.splice(parseInt(b.getAttribute('data-remove-file'), 10), 1);
      renderComposer(); save();
    });

    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      t.addEventListener('click', function () {
        state.view = t.getAttribute('data-view');
        renderTabs();
        if (state.view === 'chat') $('feed').scrollTop = $('feed').scrollHeight;
      });
    });

    $('mentionPop').addEventListener('mousedown', function (e) {
      if (e.target.closest('[data-mention]')) e.preventDefault();
    });
    $('mentionPop').addEventListener('click', function (e) {
      var b = e.target.closest('[data-mention]');
      if (!b) return;
      insertMention(b.getAttribute('data-mention'));
    });

    $('senderChips').addEventListener('click', function (e) {
      var b = e.target.closest('[data-sender]');
      if (!b) return;
      room().draft.senderId = b.getAttribute('data-sender');
      renderComposer(); renderPeople(); save();
    });
    $('recipientChips').addEventListener('click', function (e) {
      var b = e.target.closest('[data-to]');
      if (!b) return;
      var r = room();
      var id = b.getAttribute('data-to');
      var i = r.draft.to.indexOf(id);
      if (i >= 0) r.draft.to.splice(i, 1); else r.draft.to.push(id);
      renderComposer(); renderPeople(); save();
    });
    $('seatList').addEventListener('click', function (e) {
      var b = e.target.closest('[data-act]');
      if (!b) return;
      var id = b.getAttribute('data-id');
      var act = b.getAttribute('data-act');
      if (act === 'dm') {
        var r = room();
        r.draft.to = [id];
        var m = memberById(id);
        if (m) r.draft.senderId = r.meId;
        closeSheet('people');
        renderAll();
        $('messageInput').focus();
        toast((m ? m.name : 'AI') + '에게만 보냅니다');
        return;
      }
      if (act === 'ai') { openAiModal(memberById(id)); return; }
      if (act === 'rename') { renameMember(id); return; }
      if (act === 'remove') { removeMember(id); return; }
    });

    $('agendaForm').addEventListener('submit', function (e) {
      e.preventDefault();
      addAgenda($('agendaInput').value);
      $('agendaInput').value = '';
    });
    $('agendaList').addEventListener('click', function (e) {
      var c = e.target.closest('[data-cycle]');
      var d = e.target.closest('[data-del-agenda]');
      var s = e.target.closest('[data-start-agenda]');
      if (c) { cycleAgenda(c.getAttribute('data-cycle')); return; }
      if (d) { deleteAgenda(d.getAttribute('data-del-agenda')); return; }
      if (s) {
        var r = room();
        var a = r.agendas.filter(function (x) { return x.id === s.getAttribute('data-start-agenda'); })[0];
        if (!a) return;
        state.view = 'chat';
        renderTabs();
        $('messageInput').value = a.title;
        autoGrow();
        $('messageInput').focus();
      }
    });
    $('summaryForm').addEventListener('submit', function (e) { e.preventDefault(); makeSummary(); });
    $('summaryList').addEventListener('click', function (e) {
      var d = e.target.closest('[data-del-summary]');
      if (!d) return;
      room().summaries = room().summaries.filter(function (s) { return s.id !== d.getAttribute('data-del-summary'); });
      renderAll();
    });

    $('btnEditConclusion').addEventListener('click', openConclusionModal);
    $('btnSaveConclusion').addEventListener('click', saveConclusion);
    $('btnSaveRename').addEventListener('click', saveRename);
    $('renameInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') saveRename(); });
    $('btnSaveAi').addEventListener('click', saveAi);

    $('btnConnect').addEventListener('click', function () { closeSheet('menu'); openConnect(); });
    $('btnCheckRelay').addEventListener('click', checkRelay);
    $('btnDoConnect').addEventListener('click', connectRelay);
    $('btnLocalMode').addEventListener('click', backToLocal);

    $('btnCopyAll').addEventListener('click', function () { copyText(transcriptText()); closeSheet('menu'); });
    $('btnExportTxt').addEventListener('click', function () { exportTxt(); closeSheet('menu'); });
    $('btnExport').addEventListener('click', function () { exportJson(); closeSheet('menu'); });
    $('btnClear').addEventListener('click', function () { closeSheet('menu'); clearRoom(); });

    $('joinSuggestions').addEventListener('click', function (e) {
      var b = e.target.closest('[data-name]');
      if (!b) return;
      $('joinName').value = b.getAttribute('data-name');
    });
    $('btnJoin').addEventListener('click', doJoin);
    $('joinName').addEventListener('keydown', function (e) { if (e.key === 'Enter') doJoin(); });
  }

  function keepBottom() {
    var feed = $('feed');
    if (feed && nearBottom(feed)) feed.scrollTop = feed.scrollHeight;
  }

  function autoGrow() {
    var el = $('messageInput');
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 132) + 'px';
  }

  /* ------------------------------------------------------------ 시작 */
  function ensureRoom() {
    var ids = Object.keys(state.rooms);
    if (!ids.length) {
      var r = makeRoom();
      r.messages.push({
        id: 'l' + rand(8), seq: 1, senderId: 'system', senderName: '안내', senderKind: 'system',
        text: '방이 열렸습니다. 초대 링크로 사람을 부르고, 릴레이를 연결하면 AI 멤버가 실제로 답합니다.',
        kind: 'system', createdAt: nowIso()
      });
      r.seq = 1;
      state.rooms[r.id] = r;
      state.activeRoomId = r.id;
      save();
      return r;
    }
    if (!state.rooms[state.activeRoomId]) state.activeRoomId = ids[0];
    return state.rooms[state.activeRoomId];
  }

  function boot() {
    load();
    state.view = 'chat';
    bind();
    var params = new URLSearchParams(location.search);
    var invRoom = params.get('room');
    var invToken = params.get('invite');
    if (invRoom && invToken) {
      openJoin({ roomId: invRoom, invite: invToken, relay: params.get('relay') || '' });
      return;
    }
    ensureRoom();
    renderAll();
    startPolling();
    autoGrow();
    autoConnect();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
