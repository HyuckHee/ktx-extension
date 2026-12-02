// popup.js - 로그 표시 전용

function addLog(msg, type = '') {
  const box = document.getElementById('logBox');
  const el = document.createElement('div');
  el.className = 'log-entry ' + type;
  el.textContent = msg;
  box.appendChild(el);
  box.scrollTop = box.scrollHeight;
  while (box.children.length > 60) box.removeChild(box.firstChild);
}

// 저장된 로그 복원
chrome.storage.local.get(['ktxLogs'], (r) => {
  if (r.ktxLogs && r.ktxLogs.length > 0) {
    const box = document.getElementById('logBox');
    box.innerHTML = '';
    r.ktxLogs.forEach(log => {
      const el = document.createElement('div');
      el.className = 'log-entry ' + (log.type || '');
      el.textContent = log.msg;
      box.appendChild(el);
    });
    box.scrollTop = box.scrollHeight;
  }
});

// 실시간 로그 수신 (background.js → popup)
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'log') {
    const now = new Date();
    const t = String(now.getHours()).padStart(2,'0') + ':' +
              String(now.getMinutes()).padStart(2,'0') + ':' +
              String(now.getSeconds()).padStart(2,'0');
    addLog('[' + t + '] ' + msg.text, msg.level);
  }
});

// ── 카카오톡 알림 연결 ──────────────────────────────
const $ = id => document.getElementById(id);

function kakaoMsg(text, color = '#7a9ab8') {
  $('kakaoMsg').textContent = text;
  $('kakaoMsg').style.color = color;
}

function renderKakao(r) {
  const on = !!r?.connected;
  $('kakaoState').textContent = on ? '연결됨' : (r?.expired ? '만료됨' : '미연결');
  $('kakaoState').style.color = on ? '#00e676' : '#ffb300';
  $('kakaoConnectBtn').style.display = on ? 'none' : '';
  $('kakaoTestBtn').style.display = on ? '' : 'none';
  $('kakaoOffBtn').style.display = on ? '' : 'none';
}

function callBg(action) {
  return new Promise(resolve => chrome.runtime.sendMessage({ action }, r => resolve(r || { ok: false, error: '응답 없음' })));
}

callBg('kakaoStatus').then(r => {
  renderKakao(r);
  if (!r.connected) {
    callBg('kakaoRedirect').then(x => x.uri && kakaoMsg('리다이렉트 URI(카카오디벨로퍼스에 등록): ' + x.uri));
  }
});

$('kakaoConnectBtn').addEventListener('click', async () => {
  $('kakaoConnectBtn').disabled = true;
  kakaoMsg('카카오 로그인 창을 여는 중...');
  const r = await callBg('kakaoConnect');
  $('kakaoConnectBtn').disabled = false;
  if (r.ok) { renderKakao(r); kakaoMsg('연결 완료! "테스트"로 확인해보세요.', '#00e676'); }
  else kakaoMsg(r.error, '#ff5252');
});

$('kakaoTestBtn').addEventListener('click', async () => {
  $('kakaoTestBtn').disabled = true;
  kakaoMsg('전송 중...');
  const r = await callBg('kakaoTest');
  $('kakaoTestBtn').disabled = false;
  kakaoMsg(r.ok ? '전송 완료! 카톡을 확인하세요.' : r.error, r.ok ? '#00e676' : '#ff5252');
});

$('kakaoOffBtn').addEventListener('click', async () => {
  renderKakao(await callBg('kakaoDisconnect'));
  kakaoMsg('연결을 해제했습니다.');
});

// ── 예약 기록 ───────────────────────────────────────
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function fmtAt(iso) {
  const d = new Date(iso);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderHistory() {
  chrome.storage.local.get(['ktxHistory'], ({ ktxHistory = [] }) => {
    $('histCount').textContent = ktxHistory.length ? `(${ktxHistory.length})` : '';
    const box = $('histBox');
    if (!ktxHistory.length) { box.innerHTML = '<div class="hist-item sub">아직 예약 기록이 없습니다.</div>'; return; }
    box.innerHTML = ktxHistory.slice(0, 30).map(h => `
      <div class="hist-item">
        <b class="${h.type === '예약대기' ? 'w' : ''}">${esc(h.type)}</b> ${esc(h.train)} · ${esc(h.date)} ${esc(h.dep)}
        <div class="sub">${esc(h.route)} ${h.seat ? '· ' + esc(h.seat) : ''}</div>
        <div class="sub">${fmtAt(h.at)} 예약${h.deadline ? ` · 결제기한 ${esc(h.deadline)}` : ''}${h.attempts ? ` · ${h.attempts}회 시도` : ''}</div>
      </div>`).join('');
  });
}

function download(filename, text, type) {
  const blob = new Blob(['﻿' + text], { type }); // BOM: 엑셀에서 한글 깨짐 방지
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function today() { return fmtAt(new Date().toISOString()).slice(0, 10); }

$('histCsvBtn').addEventListener('click', () => {
  chrome.storage.local.get(['ktxHistory'], ({ ktxHistory = [] }) => {
    if (!ktxHistory.length) return alert('저장할 예약 기록이 없습니다.');
    const cols = [['at', '예약시각'], ['type', '구분'], ['train', '열차'], ['date', '승차일'], ['route', '구간'],
                  ['dep', '출발'], ['arr', '도착'], ['seat', '좌석'], ['price', '가격'], ['deadline', '결제기한'], ['attempts', '시도횟수']];
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = ktxHistory.map(h => cols.map(([k]) => q(k === 'at' ? fmtAt(h.at) : h[k])).join(','));
    download(`ktx-예약기록-${today()}.csv`, [cols.map(c => q(c[1])).join(','), ...rows].join('\r\n'), 'text/csv;charset=utf-8');
  });
});

$('logTxtBtn').addEventListener('click', () => {
  chrome.storage.local.get(['ktxLogs'], ({ ktxLogs = [] }) => {
    if (!ktxLogs.length) return alert('저장할 로그가 없습니다.');
    download(`ktx-실행로그-${today()}.txt`, ktxLogs.map(l => l.msg).join('\r\n'), 'text/plain;charset=utf-8');
  });
});

$('histClearBtn').addEventListener('click', () => {
  if (!confirm('예약 기록을 모두 삭제할까요?')) return;
  chrome.storage.local.set({ ktxHistory: [] }, renderHistory);
});

chrome.runtime.onMessage.addListener(msg => { if (msg.type === 'historyUpdated') renderHistory(); });
renderHistory();

// ── 사용 통계 동의 ─────────────────────────────────
chrome.storage.local.get(['ktxTelemetryOff'], ({ ktxTelemetryOff }) => {
  $('telemetryChk').checked = !ktxTelemetryOff;
});
$('telemetryChk').addEventListener('change', e => {
  chrome.storage.local.set({ ktxTelemetryOff: !e.target.checked });
});
