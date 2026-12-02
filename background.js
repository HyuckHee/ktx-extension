// background.js - KTX 자동 예매 도우미

// 카카오톡 알림 (config.js가 없어도 나머지 기능은 동작)
try { importScripts('config.js'); } catch (e) { console.warn('[KTX BG] config.js 없음 — 카카오 알림 비활성'); }
importScripts('kakao.js', 'telemetry.js');

let searchInterval = null;
let isRunning = false;
let attemptCount = 0;
const logs = [];

function saveLog(msg, level = '') {
  const now = new Date();
  const t = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}`;
  const entry = { msg: `[${t}] ${msg}`, type: level };
  logs.push(entry);
  if (logs.length > 300) logs.shift();
  chrome.storage.local.set({ ktxLogs: logs });
  // popup/extension page로 전송
  chrome.runtime.sendMessage({ type: 'log', text: msg, level }).catch(() => {});
  // content script(코레일 탭)로 전송
  getKorailTab().then(tab => {
    if (tab) chrome.tabs.sendMessage(tab.id, { type: 'log', text: msg, level }).catch(() => {});
  }).catch(() => {});
}

function sendAttempt(n) {
  chrome.storage.local.set({ ktxAttempts: n });
  chrome.runtime.sendMessage({ type: 'attempt', count: n }).catch(() => {});
}

function stopSearch(reason = '중지됨') {
  if (!isRunning) return;
  isRunning = false;
  // 사용 통계: 탐색 종료
  chrome.storage.local.get('ktxStartAt').then(({ ktxStartAt }) => {
    sendUsage('search_stop', {
      attempts: attemptCount,
      durationSec: ktxStartAt ? (Date.now() - ktxStartAt) / 1000 : null,
      reason: String(reason).replace(/[^\p{L}\p{N} ]/gu, '').trim(),
    });
  });
  if (searchInterval) { clearInterval(searchInterval); searchInterval = null; }
  chrome.storage.local.set({ ktxRunning: false });
  saveLog(reason, 'warn');
  chrome.runtime.sendMessage({ type: 'status', running: false }).catch(() => {});
}

async function getKorailTab() {
  const tabs = await chrome.tabs.query({});
  return tabs.find(t => t.url && (
    t.url.includes('korail.com/ticket/search/list') ||
    t.url.includes('korail.com/ticket')
  )) || null;
}

async function doSearch() {
  if (!isRunning) return; // 중지됐으면 즉시 종료

  attemptCount++;
  sendAttempt(attemptCount);
  saveLog(`#${attemptCount} 빈자리 확인 중...`);

  const tab = await getKorailTab();
  if (!isRunning) return; // await 이후 재확인
  if (!tab) {
    saveLog('⚠️ korail.com 예매 탭이 없습니다.', 'error');
    return;
  }

  try {
    await chrome.tabs.sendMessage(tab.id, { action: 'ping' }).catch(async () => {
      if (!isRunning) return;
      console.log('[KTX background] content.js 재주입');
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      await new Promise(r => setTimeout(r, 500));
    });

    if (!isRunning) return; // 재주입 후 재확인

    const { ktxAllowStanding, ktxAllowWaiting, ktxTime1, ktxTime2 } = await chrome.storage.local.get(['ktxAllowStanding', 'ktxAllowWaiting', 'ktxTime1', 'ktxTime2']);
    console.log('[KTX BG] 설정:', { ktxAllowStanding, ktxAllowWaiting, ktxTime1, ktxTime2 });
    if (!isRunning) return;

    // MAIN world에서 직접 탐색 + 클릭 실행
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: (allowStanding, allowWaiting, time1, time2) => {
        const tckLists = document.querySelectorAll('.tckList');
        if (!tckLists.length) return { found: false, message: '열차 목록 없음' };

        for (const tck of tckLists) {
          // gen(일반실) → spe(특실) → yms(입석+좌석) 순서 정렬
          const boxes = Array.from(tck.querySelectorAll('.price_box')).sort((a, b) => {
            const order = el => el.classList.contains('gen') ? 0 : el.classList.contains('spe') ? 1 : 2;
            return order(a) - order(b);
          });
          // 열차 시간 필터
          const trainTimeText = tck.querySelector('.data_box h3')?.textContent || tck.textContent;
          const tMatch = trainTimeText.match(/\((\d{2}):(\d{2})/);
          if (tMatch) {
            const trainHHMM = tMatch[1] + tMatch[2]; // "1030" 형태
            const t1 = time1 ? time1.replace(':', '') : '';
            const t2 = time2 ? time2.replace(':', '') : '';
            if (t1 && trainHHMM < t1) continue; // 시작 시간 이전
            if (t2 && trainHHMM > t2) continue; // 종료 시간 이후
          }

          for (const box of boxes) {
            // 완전 매진 → 항상 스킵
            if (box.classList.contains('sold_out')) continue;
            // 대기열차 특실 매진 → 항상 스킵
            if (box.classList.contains('sold_out_wait')) continue;
            if (box.classList.contains('active')) continue;
            if (box.querySelector('.inner')?.textContent.trim() === '-') continue;

            // 입석+좌석 가능 → allowStanding 필요
            if (box.classList.contains('yms') && !allowStanding) continue;
            // 입석+좌석 예약대기 → allowStanding 또는 allowWaiting 중 하나만 있으면 OK
            if (box.classList.contains('yms_wait') && !allowStanding && !allowWaiting) continue;
            // 일반실 예약대기 → allowWaiting 필요
            if (box.classList.contains('wait') && !allowWaiting) continue;

            const link = box.querySelector('a');
            if (!link) continue;

            const trainName = (tck.querySelector('.blind')?.textContent || '') +
                              (tck.querySelector('.num')?.textContent || '');
            const seatLabel = box.querySelector('.txt_ch')?.textContent?.trim() ||
                              box.querySelector('.tck_etc_use')?.textContent?.trim() || '';
            const price = box.querySelector('.txt_price')?.textContent?.trim() || '';

            // React onClick 직접 실행
            const key = Object.keys(link).find(k => k.startsWith('__reactEventHandlers'));
            const onClick = link[key]?.onClick;
            if (onClick) {
              let defaultPrevented = false;
              const fakeEvent = {
                target: link, currentTarget: link,
                bubbles: true, cancelable: true, defaultPrevented: false,
                preventDefault: function() { defaultPrevented = true; this.defaultPrevented = true; },
                stopPropagation: function() {},
                stopImmediatePropagation: function() {},
                nativeEvent: { preventDefault: function() {}, stopPropagation: function() {} },
                persist: function() {}, type: 'click',
              };
              onClick(fakeEvent);
            } else {
              link.click();
            }

            const isWaiting = box.classList.contains('wait') || box.classList.contains('yms_wait');
            // 알림용 상세 정보: 날짜(#startDate "2026-04-29(수) 01:00"), 구간·시간(h3 "서울 → 부산(05:13 ~ 07:50)")
            const dateVal = document.querySelector('#startDate')?.value || '';
            const date = (dateVal.match(/\d{4}-\d{2}-\d{2}\([^)]*\)/) || [''])[0];
            const h3 = (tck.querySelector('.data_box h3')?.textContent || '').replace(/\s+/g, ' ').trim();
            const tm = h3.match(/^(.*?)\(\s*(\d{2}:\d{2})\s*~\s*(\d{2}:\d{2})/);
            const detail = {
              date,
              route: tm ? tm[1].trim() : '',
              dep: tm ? tm[2] : (trainTimeText.match(/\d{2}:\d{2}/) || [''])[0],
              arr: tm ? tm[3] : '',
              train: trainName.replace(/^(\D+)(\d)/, '$1 $2'),
              seat: seatLabel, price,
            };
            return { found: true, trainInfo: `${trainName} ${seatLabel} ${price}`, isWaiting, detail };
          }
        }
        return { found: false, message: `${tckLists.length}개 열차 확인 — 빈자리 없음` };
      },
      args: [!!ktxAllowStanding, !!ktxAllowWaiting, ktxTime1 || '', ktxTime2 || '']
    });

    const res = results?.[0]?.result;
    console.log('[KTX BG] 검색 결과:', JSON.stringify(res));
    if (!isRunning) return;

    if (res?.found) {
      saveLog(`✅ 빈자리 발견: ${res.trainInfo}`, 'success');
      chrome.storage.local.set({ ktxLastTrain: res.trainInfo, ktxLastWaiting: !!res.isWaiting, ktxLastDetail: res.detail || null });
      chrome.runtime.sendMessage({ type: 'found' }).catch(() => {});
      // 탐색 일시정지
      if (searchInterval) { clearInterval(searchInterval); searchInterval = null; }
      saveLog('⏸ 예매 진행 중 — 탐색 일시정지', 'info');
      // 1. 좌석 클릭 후 이용안내 팝업 먼저 처리 (노선에 따라 팝업 있을 수 있음)
      // 2. 팝업 없으면 바로 reservbtn 클릭
      const isWaiting = !!res.isWaiting;
      setTimeout(() => clickPopupOrReserveBtn(tab.id, 0, isWaiting), 800);
    } else {
      saveLog(res?.message || '빈자리 없음');
      if (!isRunning) return;
      // 브라우저 레벨 새로고침 (Ctrl+R과 동일)
      await chrome.tabs.reload(tab.id).catch(e => saveLog(`새로고침 실패: ${e.message}`, 'error'));
    }
  } catch (err) {
    if (!isRunning) return;
    saveLog(`오류: ${err.message} — content.js 재주입 시도`, 'warn');
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    } catch(e) {
      saveLog(`재주입 실패: ${e.message}`, 'error');
    }
  }
}

// 예약 완료 처리: ① 예약 기록 저장 ② 카톡 알림
// 완료 감지가 두 곳이라 ktxHistorySaved / ktxKakaoSent 플래그로 중복 방지
// 결제기한 등은 완료 페이지(content.js)가 'payInfo'로 보내줌 → 최대 10초 대기
let _notifying = false;
async function notifyReserved() {
  if (_notifying) return;
  _notifying = true;
  try {
    let r = await chrome.storage.local.get(['ktxKakaoSent', 'ktxHistorySaved']);
    if (r.ktxKakaoSent && r.ktxHistorySaved) return;

    for (let i = 0; i < 20; i++) {
      if ((await chrome.storage.local.get('ktxPayItems')).ktxPayItems) break;
      await new Promise(res => setTimeout(res, 500));
    }
    r = await chrome.storage.local.get(['ktxKakaoSent', 'ktxHistorySaved', 'ktxKakao', 'ktxLastTrain',
      'ktxLastWaiting', 'ktxLastDetail', 'ktxPayItems', 'ktxAttempts']);

    // ① 예약 기록 (카카오 연결 여부와 무관)
    if (!r.ktxHistorySaved) {
      await chrome.storage.local.set({ ktxHistorySaved: true });
      try { await saveHistory(r); } catch (e) { saveLog(`기록 저장 실패: ${e.message}`, 'error'); }
      // 사용 통계: 예약 성공
      const d = r.ktxLastDetail || {}, it = pickReservedItem(r.ktxPayItems, d) || {};
      sendUsage('reserved', {
        reserveType: r.ktxLastWaiting ? '예약대기' : '예약',
        train: it.train || d.train, date: it.date || d.date, route: it.route || d.route,
        attempts: r.ktxAttempts || attemptCount,
      });
    }

    // ② 카톡 알림
    if (r.ktxKakaoSent || !r.ktxKakao) return; // 이미 보냄 / 카카오 미연결
    await chrome.storage.local.set({ ktxKakaoSent: true });
    try {
      await kakaoSendMe(buildReservedText(r));
      saveLog('📩 카카오톡 알림 전송 완료', 'success');
    } catch (e) {
      // 카톡 실패가 예약/알람 흐름을 막지 않도록 로그만 남김
      saveLog(`📩 ${e.message}`, 'error');
    }
  } finally {
    _notifying = false;
  }
}

// 예약 기록: chrome.storage.local.ktxHistory (최신순, 최대 500건 ≈ 150KB — chrome.storage.local 한도 10MB 대비 여유)
const HISTORY_MAX = 500;
async function saveHistory(r) {
  const d = r.ktxLastDetail || {};
  const it = pickReservedItem(r.ktxPayItems, d) || {};
  const entry = {
    at: new Date().toISOString(),
    type: r.ktxLastWaiting ? '예약대기' : '예약',
    train: it.train || d.train || '',
    date: it.date || d.date || '',
    route: it.route || d.route || '',
    dep: it.dep || d.dep || '',
    arr: it.arr || d.arr || '',
    seat: it.seat || d.seat || '',
    price: d.price || '',
    deadline: it.deadline || '',
    attempts: r.ktxAttempts || 0,
  };
  const { ktxHistory = [] } = await chrome.storage.local.get('ktxHistory');
  ktxHistory.unshift(entry);
  await chrome.storage.local.set({ ktxHistory: ktxHistory.slice(0, HISTORY_MAX) });
  saveLog(`📝 예약 기록 저장 (${entry.train} ${entry.date})`, 'info');
  chrome.runtime.sendMessage({ type: 'historyUpdated' }).catch(() => {});
}

// 완료 페이지 목록에서 이번 예약 고르기: 열차번호+출발시각 일치 → 없으면 결제기한이 가장 늦은(=가장 최근) 건
function pickReservedItem(items, d) {
  if (!items?.length) return null;
  const num = (d?.train || '').replace(/\D/g, '');
  const hit = items.find(it => num && it.train.replace(/\D/g, '') === num && (!d.dep || it.dep === d.dep));
  return hit || [...items].sort((a, b) => b.deadline.localeCompare(a.deadline))[0];
}

function minutesLeft(deadline) {
  const m = deadline.match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
  if (!m) return null;
  const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  return Math.round((t - Date.now()) / 60000);
}

function buildReservedText(r) {
  const d = r.ktxLastDetail || {};
  const it = pickReservedItem(r.ktxPayItems, d) || {};
  const waiting = !!r.ktxLastWaiting;
  const date = it.date || d.date, dep = it.dep || d.dep, arr = it.arr || d.arr, route = it.route || d.route;

  const lines = [waiting ? '🚄 KTX 예약대기 신청 완료!' : '🚄 KTX 예약 완료!', ''];
  if (date)  lines.push(`📅 ${date}`);
  if (dep)   lines.push(`🕐 ${dep} 출발${arr ? ` → ${arr} 도착` : ''}`);
  if (route) lines.push(`📍 ${route}`);
  lines.push(`🚆 ${[it.train || d.train, d.price].filter(Boolean).join(' · ') || r.ktxLastTrain || ''}`);
  if (it.seat || d.seat) lines.push(`💺 ${it.seat || d.seat}`);
  lines.push('');
  if (it.deadline) {
    const left = minutesLeft(it.deadline);
    lines.push(`💳 결제기한: ${it.deadline}까지${left != null && left >= 0 ? ` (${left}분 남음)` : ''}`);
  } else if (waiting) {
    lines.push('💳 좌석 배정되면 코레일 안내에 따라 결제하세요.');
  } else {
    lines.push('💳 결제기한: 코레일 예약 화면에서 확인하세요.');
  }
  return lines.join('\n');
}

function startSearch(restored = false) {
  if (isRunning) stopSearch();
  isRunning = true;
  attemptCount = 0;
  logs.length = 0;
  chrome.storage.local.set({ ktxKakaoSent: false, ktxHistorySaved: false, ktxPayItems: null });
  // 사용 통계: 탐색 시작 (서비스 워커 재시작으로 복원된 경우는 제외)
  if (!restored) {
    chrome.storage.local.set({ ktxStartAt: Date.now() });
    (async () => {
      const { ktxKakao, ktxUser } = await chrome.storage.local.get(['ktxKakao', 'ktxUser']);
      if (ktxKakao && !ktxUser) await kakaoSyncUser().catch(() => {}); // 업데이트 전 연결한 사용자
      sendUsage('search_start');
    })();
  }
  saveLog('탐색 시작', 'info');

  doSearch();
  searchInterval = setInterval(() => {
    if (!isRunning) { clearInterval(searchInterval); return; }
    doSearch();
  }, 5000); // 5초 간격 고정
}

// 좌석 클릭 후: 팝업 있으면 확인 → reservbtn / 팝업 없으면 바로 reservbtn
async function clickPopupOrReserveBtn(tabId, attempt = 0, isWaiting = false) {
  if (!isRunning) return;
  if (attempt > 25) {
    saveLog('reservbtn 직접 시도', 'info');
    clickReserveBtnInMainWorld(tabId, 0, isWaiting);
    return;
  }

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => {
      const YES = ['확인', '네', '예', '동의', '대기신청'];
      const POPUP_SELS = [
        '.ReactModal__Content', '.layerWrap', '.popup', '.pop_wrap',
        '.modal', '.layer_pop', '[role="dialog"]', '[role="alertdialog"]'
      ];

      // 팝업 있는지 확인
      for (const sel of POPUP_SELS) {
        const modal = document.querySelector(sel);
        if (!modal || modal.offsetParent === null) continue;
        const btns = modal.querySelectorAll('button, a');
        for (const btn of btns) {
          const text = btn.textContent.trim();
          if (YES.includes(text) && !btn.disabled && btn.offsetParent !== null) {
            const key = Object.keys(btn).find(k => k.startsWith('__reactEventHandlers'));
            const onClick = btn[key]?.onClick;
            if (onClick) {
              onClick({
                target: btn, currentTarget: btn, bubbles: true, cancelable: true,
                defaultPrevented: false,
                preventDefault: function() { this.defaultPrevented = true; },
                stopPropagation: function() {},
                stopImmediatePropagation: function() {},
                nativeEvent: { preventDefault: function() {}, stopPropagation: function() {} },
                persist: function() {}, type: 'click',
              });
            } else { btn.click(); }
            return { action: 'popup', text };
          }
        }
      }

      // 팝업 없으면 reservbtn 확인
      const wrap = document.querySelector('.reservbtnWrap');
      const reservBtn = wrap?.querySelector('button.reservbtn:not([disabled]):not(.btn-disabled)');
      return { action: reservBtn ? 'reservbtn_ready' : 'waiting' };
    }
  }).catch(() => [{ result: { action: 'waiting' } }]);

  const res = results?.[0]?.result;

  if (res?.action === 'popup') {
    saveLog(`이용안내 팝업 "${res.text}" 클릭`, 'success');
    // 팝업 닫힌 후 reservbtn 대기
    setTimeout(() => clickReserveBtnInMainWorld(tabId, 0, isWaiting), 600);
  } else if (res?.action === 'reservbtn_ready') {
    // 팝업 없고 reservbtn 바로 있음
    clickReserveBtnInMainWorld(tabId, 0, isWaiting);
  } else {
    // 아직 대기 중
    setTimeout(() => clickPopupOrReserveBtn(tabId, attempt + 1, isWaiting), 200);
  }
}

// MAIN world에서 reservbtn 클릭
async function clickReserveBtnInMainWorld(tabId, attempt = 0, isWaiting = false) {
  if (!isRunning) return;
  if (attempt > 20) { saveLog('⚠️ reservbtn 못 찾음', 'warn'); return; }

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: (isWaiting) => {
      const wrap = document.querySelector('.reservbtnWrap');
      if (!wrap) return { found: false };
      const allBtns = wrap.querySelectorAll('button.reservbtn:not([disabled]):not(.btn-disabled)');
      if (!allBtns.length) return { found: false };

      // 예약대기인 경우: "예약 대기 신청" 텍스트를 가진 버튼 우선 선택
      let btn = null;
      if (isWaiting) {
        for (const b of allBtns) {
          const text = b.textContent.trim();
          if (text.includes('예약') && text.includes('대기') && text.includes('신청')) {
            btn = b;
            break;
          }
        }
      }
      // 예약대기 버튼 못 찾으면 기본 로직 (첫 번째 활성 버튼)
      if (!btn) btn = allBtns[0];

      const key = Object.keys(btn).find(k => k.startsWith('__reactEventHandlers'));
      const onClick = btn[key]?.onClick;
      if (onClick) {
        let defaultPrevented = false;
        const fakeEvent = {
          target: btn, currentTarget: btn,
          bubbles: true, cancelable: true, defaultPrevented: false,
          preventDefault: function() { defaultPrevented = true; this.defaultPrevented = true; },
          stopPropagation: function() {},
          stopImmediatePropagation: function() {},
          nativeEvent: { preventDefault: function() {}, stopPropagation: function() {} },
          persist: function() {}, type: 'click',
        };
        onClick(fakeEvent);
      } else {
        btn.click();
      }
      return { found: true, text: btn.textContent.trim() };
    },
    args: [isWaiting]
  }).catch(() => [{ result: { found: false } }]);

  const res = results?.[0]?.result;
  if (res?.found) {
    saveLog(`예매 버튼 클릭: "${res.text}"`, 'success');
    // reservbtn 클릭 후 팝업 적극 폴링 (MutationObserver 타이밍 이슈 방지)
    setTimeout(() => clickPostReserveBtnPopup(tabId), 500);
  } else {
    // 아직 버튼 없으면 재시도
    setTimeout(() => clickReserveBtnInMainWorld(tabId, attempt + 1, isWaiting), 300);
  }
}

// reservbtn 클릭 후 나타나는 팝업 처리 (예약대기 신청 팝업 포함)
async function clickPostReserveBtnPopup(tabId, attempt = 0) {
  if (!isRunning) return;
  if (attempt > 30) { saveLog('⚠️ 후속 팝업 못 찾음 — 수동 처리 필요', 'warn'); return; }

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => {
      const YES = ['확인', '네', '예', '동의', '대기신청'];
      const POPUP_SELS = [
        '.ReactModal__Content', '.layerWrap', '.popup', '.pop_wrap',
        '.modal', '.layer_pop', '[role="dialog"]', '[role="alertdialog"]',
        '[class*="popup"]', '[class*="modal"]', '[class*="layer_pop"]'
      ];

      for (const sel of POPUP_SELS) {
        const modals = document.querySelectorAll(sel);
        for (const modal of modals) {
          if (!modal.offsetParent && getComputedStyle(modal).display === 'none') continue;
          const btns = modal.querySelectorAll('button, a, input[type="button"]');
          for (const btn of btns) {
            const text = (btn.textContent || btn.value || '').trim();
            if (YES.includes(text) && !btn.disabled) {
              const key = Object.keys(btn).find(k => k.startsWith('__reactEventHandlers'));
              const onClick = btn[key]?.onClick;
              if (onClick) {
                onClick({
                  target: btn, currentTarget: btn,
                  bubbles: true, cancelable: true, defaultPrevented: false,
                  preventDefault: function() { this.defaultPrevented = true; },
                  stopPropagation: function() {},
                  stopImmediatePropagation: function() {},
                  nativeEvent: { preventDefault: function() {}, stopPropagation: function() {} },
                  persist: function() {}, type: 'click',
                });
              } else {
                btn.click();
              }
              return { found: true, text };
            }
          }
        }
      }
      return { found: false };
    }
  }).catch(() => [{ result: { found: false } }]);

  const res = results?.[0]?.result;
  if (res?.found) {
    saveLog(`팝업 "${res.text}" 클릭`, 'success');
  } else {
    setTimeout(() => clickPostReserveBtnPopup(tabId, attempt + 1), 300);
  }
}

// MAIN world에서 팝업 확인 버튼 클릭
async function clickPopupConfirmInMainWorld(tabId, attempt = 0) {
  if (!isRunning) return;
  if (attempt > 30) { saveLog('⚠️ 팝업 확인 버튼 못 찾음', 'warn'); return; }

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => {
      const YES = ['확인', '네', '예', '동의', '대기신청'];
      const selectors = [
        '.ReactModal__Content', '.layerWrap', '.popup', '.pop_wrap',
        '.modal', '.layer_pop', '[role="dialog"]', '[role="alertdialog"]'
      ];
      for (const sel of selectors) {
        const modal = document.querySelector(sel);
        if (!modal || modal.offsetParent === null) continue;
        const btns = modal.querySelectorAll('button, a');
        for (const btn of btns) {
          const text = btn.textContent.trim();
          if (YES.includes(text) && !btn.disabled) {
            const key = Object.keys(btn).find(k => k.startsWith('__reactEventHandlers'));
            const onClick = btn[key]?.onClick;
            if (onClick) {
              let defaultPrevented = false;
              onClick({
                target: btn, currentTarget: btn,
                bubbles: true, cancelable: true, defaultPrevented: false,
                preventDefault: function() { defaultPrevented = true; this.defaultPrevented = true; },
                stopPropagation: function() {},
                stopImmediatePropagation: function() {},
                nativeEvent: { preventDefault: function() {}, stopPropagation: function() {} },
                persist: function() {}, type: 'click',
              });
            } else {
              btn.click();
            }
            return { found: true, text };
          }
        }
      }
      return { found: false };
    }
  }).catch(() => [{ result: { found: false } }]);

  const res = results?.[0]?.result;
  if (res?.found) {
    saveLog(`팝업 "${res.text}" 클릭`, 'success');
  } else {
    setTimeout(() => clickPopupConfirmInMainWorld(tabId, attempt + 1), 200);
  }
}


// 메시지 수신
chrome.runtime.onMessage.addListener((msg, sender) => {

  if (msg.action === 'start') startSearch();
  if (msg.action === 'stop') {
    stopSearch('사용자가 중지했습니다.');
    // 알람 정지
    chrome.tabs.query({}, tabs => {
      const dt = tabs.find(t => t.url?.includes('korail.com/ticket/reservation/detail'));
      if (dt) {
        chrome.scripting.executeScript({
          target: { tabId: dt.id }, world: 'MAIN',
          func: () => {
            window.__ktxAlarmStop = true;
            if (window.__ktxAlarmTimer) clearTimeout(window.__ktxAlarmTimer);
            if (window.__ktxAlarmAudio) { window.__ktxAlarmAudio.pause(); window.__ktxAlarmAudio.currentTime = 0; }
          }
        }).catch(() => {});
        chrome.tabs.sendMessage(dt.id, { action: 'alarmStop' }).catch(() => {});
      }
    });
  }

  // 빈자리 클릭 시작 → 탐색 루프 즉시 일시정지 (중복 클릭 방지)
  if (msg.type === 'pause') {
    if (searchInterval) {
      clearInterval(searchInterval);
      searchInterval = null;
    }
    saveLog('⏸ 예매 진행 중 — 탐색 일시정지', 'info');
  }

  // 페이지 이동 감지 → 자동 종료
  if (msg.type === 'page_unload') {
    saveLog('🏁 페이지 이동 감지 — 탐색 자동 종료', 'success');
    stopSearch('페이지 이동으로 자동 종료');
  }

  // 완료 페이지에서 읽은 결제기한
  if (msg.type === 'payInfo' && msg.items?.length) {
    chrome.storage.local.set({ ktxPayItems: msg.items });
  }

  // 예매 완료
  if (msg.type === 'reserved') {
    saveLog('🎉 예매 완료! 결제를 진행해주세요.', 'success');
    notifyReserved();
    stopSearch('예매 완료로 자동 종료');
    // 시스템 알림
    // detail 탭에 직접 알람 소리 주입
    setTimeout(async () => {
      const tabs = await chrome.tabs.query({});
      const detailTab = tabs.find(t => t.url && t.url.includes('korail.com/ticket/reservation/detail'));
      if (detailTab) {
        chrome.scripting.executeScript({
          target: { tabId: detailTab.id },
          world: 'MAIN',
          func: () => {
            const ctx = new (window.AudioContext || window.webkitAudioContext)();
            [0, 0.5, 1.0, 1.5, 2.0].forEach(t => {
              const osc  = ctx.createOscillator();
              const gain = ctx.createGain();
              osc.connect(gain);
              gain.connect(ctx.destination);
              osc.frequency.value = 1046;
              gain.gain.setValueAtTime(0.7, ctx.currentTime + t);
              gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.4);
              osc.start(ctx.currentTime + t);
              osc.stop(ctx.currentTime + t + 0.4);
            });
          }
        }).catch(() => {});
      }
    }, 1000);
  }
});

// 탭 URL 변화 감지
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || tab?.url || '';

  // 다른 페이지로 이동 시 알람 강제 정지
  if (changeInfo.status === 'loading' && changeInfo.url && !changeInfo.url.includes('reservation/detail')) {
    chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN',
      func: () => {
        if (window.__ktxAlarmStop !== undefined) {
          window.__ktxAlarmStop = true;
          if (window.__ktxAlarmTimer) clearTimeout(window.__ktxAlarmTimer);
          if (window.__ktxAlarmAudio) { window.__ktxAlarmAudio.pause(); window.__ktxAlarmAudio.currentTime = 0; }
        }
      }
    }).catch(() => {});
    chrome.tabs.sendMessage(tabId, { action: 'alarmStop' }).catch(() => {});
  }

  if (url.includes('korail.com/ticket/reservation/detail')) {
    // 탐색 종료
    if (isRunning) {
      saveLog('🎉 예매 완료 페이지 감지 — 탐색 종료', 'success');
      stopSearch('예매 완료');
      notifyReserved();
    }
    // 페이지 로드 완료 시 알람 주입
    if (changeInfo.status === 'complete') {
      chrome.scripting.executeScript({
        target: { tabId }, world: 'MAIN',
        func: (audioBase64) => {
          // 알람 반복 재생 (중지 시까지)
          window.__ktxAlarmStop = false;
          function stopAlarm() {
            window.__ktxAlarmStop = true;
            if (window.__ktxAlarmTimer) clearTimeout(window.__ktxAlarmTimer);
            if (window.__ktxAlarmAudio) {
              window.__ktxAlarmAudio.pause();
              window.__ktxAlarmAudio.currentTime = 0;
            }
          }

          function playAlarm() {
            if (window.__ktxAlarmStop) return;
            const audio = new Audio('data:audio/mp3;base64,' + audioBase64);
            audio.volume = 1.0;
            window.__ktxAlarmAudio = audio;
            audio.play().catch(() => {});
            audio.onended = () => {
              if (!window.__ktxAlarmStop) {
                window.__ktxAlarmTimer = setTimeout(playAlarm, 500);
              }
            };
          }

          // 페이지 이탈 시 알람 자동 정지
          window.addEventListener('beforeunload', stopAlarm);

          playAlarm();
        },
        args: ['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r6HqsXCAxw1ogKjsciSYmLhkuXUJQhAePmySYrfZJJNCUcOJ//uSZO6C9eBjwYN5YNIAAA0gAAABGImXCK5lg8gAADSAAAAEScAgEAiVbNOChOHEteqOJV85pIkl5lqpjiRIklM+fMmonV+aRRNIkZYiRIotRxKsav++VMzONVVlHEtcij2q5/qnqiVPhxIlPokSJEqr1W95IkaeZz/zRxLXIkTSKUFyCmhsUFBegvynRydJUJOcH5qIohByKhNGgcxIH8dgajkKRMIY8CWOg+k4kl4plwrmBbLRidJSknOF6g9MjlMhpDs4P1QSDCQIWIJkESRpxZR5iaSJxpRZlqRJGnFlHwmkRONKLMPEDMssqOayywyVlllQ2VrKjorLLKhmrWWOSsssdDZWBggaBiIlVEHkqqtIqqoiYGqiDgYlVEH1TEFNRTMuMTAwVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/7kGTUifSbXsIrLDFyAAANIAAAARJhUnIGGHqIAAA0gAAABFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ==']
      }).catch(() => {});
      // 알람 재생 중 중지 버튼 깜빡임 신호 전송
      chrome.tabs.sendMessage(tabId, { action: 'alarmStart' }).catch(() => {});
    }
  }
});

// 재시작 시 복원
chrome.storage.local.get(['ktxRunning'], (r) => {
  if (r.ktxRunning) startSearch(true);
});

// ── 카카오 연결/테스트 (popup.js → background) ──
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const run = {
    kakaoConnect:    async () => { await kakaoConnect(); return kakaoStatus(); },
    kakaoDisconnect: async () => { await kakaoDisconnect(); return kakaoStatus(); },
    kakaoStatus:     () => kakaoStatus(),
    kakaoTest:       async () => { await kakaoSendMe('🚄 KTX 도우미 테스트 메시지입니다.\n예약되면 이렇게 알려드릴게요.'); return { ok: true }; },
    kakaoRedirect:   async () => ({ uri: chrome.identity.getRedirectURL() }),
  }[msg.action];
  if (!run) return;
  run().then(r => sendResponse({ ok: true, ...r }))
       .catch(e => sendResponse({ ok: false, error: e.message }));
  return true; // 비동기 응답
});
