// telemetry.js - 사용 통계 전송 (background.js에서 importScripts로 로드)
// 예약 성공 시에만 1건 전송 (탐색 반복마다 보내지 않음)
// 보내는 것: 사용자 구분값(해시), 카카오 회원번호 끝 4자리, 버전, 열차/날짜/구간, 시도 횟수, 소요 시간
// 보내지 않는 것: 카카오 회원번호 전체, 닉네임, 이메일, 전화번호, 좌석번호, 가격, 결제기한
// 팝업의 "사용 통계 보내기" 체크를 끄면 전송하지 않음 (기본: 켜짐)

const TELEMETRY_TABLE = 'ktx_usage_events';
const TELEMETRY_SALT = 'ktx-extension-usage-v1'; // 해시 구분용 고정값 (비밀 아님)

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// 카카오 연결 시 회원번호로 구분값 생성 → 원래 번호는 저장하지 않음
async function telemetrySetKakaoUser(kakaoId) {
  const id = String(kakaoId);
  await chrome.storage.local.set({
    ktxUser: { hash: await sha256Hex(`${TELEMETRY_SALT}:kakao:${id}`), tail: id.slice(-4), kakao: true },
  });
}

async function telemetryClearKakaoUser() {
  await chrome.storage.local.remove('ktxUser');
}

// 사용자 구분값: 카카오 연결 → 회원번호 해시 / 미연결 → 설치ID 해시
async function telemetryUser() {
  const { ktxUser, ktxInstallId } = await chrome.storage.local.get(['ktxUser', 'ktxInstallId']);
  if (ktxUser?.hash) return ktxUser;
  let installId = ktxInstallId;
  if (!installId) {
    installId = crypto.randomUUID();
    await chrome.storage.local.set({ ktxInstallId: installId });
  }
  return { hash: await sha256Hex(`${TELEMETRY_SALT}:install:${installId}`), tail: null, kakao: false };
}

let _telemetryConfigWarned = false;
async function telemetryEnabled() {
  const c = self.KTX_CONFIG || {};
  if (!c.SUPABASE_URL || !c.SUPABASE_ANON_KEY) {
    if (!_telemetryConfigWarned && typeof saveLog === 'function') {
      _telemetryConfigWarned = true;
      saveLog('📊 통계 미설정: config.js에 SUPABASE_URL / SUPABASE_ANON_KEY가 없습니다.', 'info');
    }
    return false;
  }
  const { ktxTelemetryOff } = await chrome.storage.local.get('ktxTelemetryOff');
  return !ktxTelemetryOff;
}

// 실패해도 예매 흐름에 영향 없도록 조용히 처리
async function sendUsage(event, extra = {}) {
  try {
    if (!(await telemetryEnabled())) return;
    const c = self.KTX_CONFIG;
    const u = await telemetryUser();
    const clip = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
    const row = {
      event,
      user_hash: u.hash,
      user_tail: u.tail,
      kakao_linked: !!u.kakao,
      version: chrome.runtime.getManifest().version,
      reserve_type: extra.reserveType || null,
      train: clip(extra.train, 30),
      travel_date: clip(extra.date, 30),
      route: clip(extra.route, 60),
      attempts: Number.isFinite(extra.attempts) ? extra.attempts : null,
      duration_sec: Number.isFinite(extra.durationSec) ? Math.max(0, Math.round(extra.durationSec)) : null,
      reason: clip(extra.reason, 60),
    };
    const key = c.SUPABASE_ANON_KEY.trim();
    const headers = {
      apikey: key,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    };
    // 새 publishable 키(sb_publishable_...)는 JWT가 아니라서 Authorization 헤더에 넣으면 'Invalid JWT'로 거부됨
    // → 예전 anon 키(eyJ...로 시작하는 JWT)일 때만 Bearer로 함께 보냄
    if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;

    // SUPABASE_URL에 '/rest/v1' 등 경로가 붙어 있어도 동작하도록 origin만 사용 (PGRST125 방지)
    const base = new URL(c.SUPABASE_URL.trim()).origin;
    const res = await fetch(`${base}/rest/v1/${TELEMETRY_TABLE}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(row),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn('[KTX 통계] 전송 실패', res.status, body);
      if (typeof saveLog === 'function') saveLog(`📊 통계 전송 실패 (${res.status}) ${body.slice(0, 80)}`, 'error');
    }
  } catch (e) {
    console.warn('[KTX 통계] 전송 오류', e.message);
    if (typeof saveLog === 'function') saveLog(`📊 통계 전송 오류: ${e.message}`, 'error');
  }
}
