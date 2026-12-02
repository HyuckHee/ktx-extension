// kakao.js - 카카오톡 "나에게 보내기" (background.js에서 importScripts로 로드)
// 키는 config.js(KTX_CONFIG)에서 읽음. config.js는 git에 올리지 않음.

const KAKAO_AUTH = 'https://kauth.kakao.com';
const KAKAO_API  = 'https://kapi.kakao.com';

function kakaoConfig() {
  const c = self.KTX_CONFIG || {};
  if (!c.KAKAO_REST_API_KEY) throw new Error('config.js에 KAKAO_REST_API_KEY가 없습니다.');
  return c;
}

function kakaoRedirectUri() {
  // https://<확장ID>.chromiumapp.org/  ← 카카오디벨로퍼스에 이 값을 리다이렉트 URI로 등록
  return chrome.identity.getRedirectURL();
}

async function kakaoSaveTokens(t) {
  const prev = (await chrome.storage.local.get('ktxKakao')).ktxKakao || {};
  const now = Date.now();
  const next = {
    accessToken: t.access_token,
    accessExp: now + (t.expires_in || 0) * 1000,
    // 갱신 응답에는 refresh_token이 없을 수 있음 → 기존 값 유지
    refreshToken: t.refresh_token || prev.refreshToken,
    refreshExp: t.refresh_token_expires_in ? now + t.refresh_token_expires_in * 1000 : prev.refreshExp,
  };
  await chrome.storage.local.set({ ktxKakao: next });
  return next;
}

async function kakaoTokenRequest(params) {
  const c = kakaoConfig();
  const body = new URLSearchParams({ client_id: c.KAKAO_REST_API_KEY, ...params });
  if (c.KAKAO_CLIENT_SECRET) body.set('client_secret', c.KAKAO_CLIENT_SECRET);
  const res = await fetch(`${KAKAO_AUTH}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body,
  });
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(`토큰 발급 실패: ${json.error_description || json.error || res.status}`);
  return json;
}

// 카카오 로그인 → 토큰 저장
async function kakaoConnect() {
  const c = kakaoConfig();
  const redirect = kakaoRedirectUri();
  const authUrl = `${KAKAO_AUTH}/oauth/authorize?` + new URLSearchParams({
    client_id: c.KAKAO_REST_API_KEY,
    redirect_uri: redirect,
    response_type: 'code',
    scope: 'talk_message',
  });
  const resultUrl = await chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true });
  const u = new URL(resultUrl);
  const err = u.searchParams.get('error');
  if (err) throw new Error(`카카오 로그인 실패: ${u.searchParams.get('error_description') || err}`);
  const code = u.searchParams.get('code');
  if (!code) throw new Error('인가 코드를 받지 못했습니다.');
  const tokens = await kakaoTokenRequest({ grant_type: 'authorization_code', redirect_uri: redirect, code });
  await kakaoSaveTokens(tokens);
  await kakaoSyncUser().catch(e => console.warn('[KTX] 회원번호 조회 실패', e.message));
}

// 회원번호 조회 → 통계용 구분값(해시 + 끝 4자리)만 저장 (추가 동의 불필요)
async function kakaoSyncUser() {
  const token = await kakaoGetToken();
  const res = await fetch(`${KAKAO_API}/v2/user/me?property_keys=${encodeURIComponent('[]')}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const json = await res.json();
  if (!res.ok || !json.id) throw new Error(json.msg || res.status);
  if (typeof telemetrySetKakaoUser === 'function') await telemetrySetKakaoUser(json.id);
}

async function kakaoDisconnect() {
  await chrome.storage.local.remove('ktxKakao');
  if (typeof telemetryClearKakaoUser === 'function') await telemetryClearKakaoUser();
}

async function kakaoStatus() {
  const k = (await chrome.storage.local.get('ktxKakao')).ktxKakao;
  if (!k?.refreshToken) return { connected: false };
  if (k.refreshExp && Date.now() > k.refreshExp) return { connected: false, expired: true };
  return { connected: true, refreshExp: k.refreshExp || null };
}

// 유효한 access token 반환 (만료 1분 전이면 갱신)
async function kakaoGetToken() {
  const k = (await chrome.storage.local.get('ktxKakao')).ktxKakao;
  if (!k?.refreshToken) throw new Error('카카오 미연결 — 팝업에서 "카카오 연결"을 눌러주세요.');
  if (k.accessToken && Date.now() < k.accessExp - 60_000) return k.accessToken;
  if (k.refreshExp && Date.now() > k.refreshExp) throw new Error('카카오 연결 만료 — 팝업에서 다시 연결해주세요.');
  const t = await kakaoTokenRequest({ grant_type: 'refresh_token', refresh_token: k.refreshToken });
  return (await kakaoSaveTokens(t)).accessToken;
}

// 나에게 보내기 (텍스트 템플릿)
async function kakaoSendMe(text, url = 'https://www.korail.com/ticket/reservation/detail') {
  const token = await kakaoGetToken();
  const template = {
    object_type: 'text',
    text: text.slice(0, 200), // 텍스트 템플릿 최대 200자
    link: { web_url: url, mobile_web_url: url },
    button_title: '코레일 열기',
  };
  const res = await fetch(`${KAKAO_API}/v2/api/talk/memo/default/send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
    },
    body: new URLSearchParams({ template_object: JSON.stringify(template) }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.result_code !== 0) throw new Error(`카톡 전송 실패: ${json.msg || res.status} (code ${json.code ?? '-'})`);
}
