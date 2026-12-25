// 2026-12-02 보안 패치 검증 — 첨부 SVG 차단 · 보안 헤더 · CORS · 에러 원문 숨김 · 봇 인증 유지
import worker from '../_worker.js';

let pass = 0, total = 0;
function check(ok, name, extra) {
  total++;
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}

const KEY = 'test-key';
const ORIGIN = 'https://ai-team-room-2jc.pages.dev';

function makeEnv(opts = {}) {
  const rows = {
    1: { filename: 'evil.svg', mime_type: 'image/svg+xml', data_base64: btoa('<svg onload="alert(1)"/>') },
    2: { filename: 'ok.png', mime_type: 'image/png', data_base64: btoa('89504e47') },
    3: { filename: 'doc.pdf', mime_type: 'application/pdf', data_base64: btoa('%PDF-1.4') },
  };
  const env = { API_KEY: KEY, ROOM_KEY: 'room-key', ...opts };
  env.DB = {
    prepare(sql) {
      const st = {
        _b: [],
        bind(...a) { st._b = a; return st; },
        async first() {
          if (/select 1 as ok/.test(sql)) {
            if (opts.throwOnDb) throw new Error('D1 internal detail: table locked');
            return { ok: 1 };
          }
          if (/from attachments where id/.test(sql)) return rows[st._b[0]] || null;
          if (
            /from rooms where slug/.test(sql)
          ) return { slug: 'general', name: '종합', description: '' };
          return null;
        },
        async run() { return { meta: {} }; },
        async all() {
          if (opts.throwOnDb && /from rooms r/.test(sql)) throw new Error('D1 internal detail: table locked');
          if (/from rooms r/.test(sql)) return { results: [{ slug: 'general', name: '종합', description: '' }] };
          return { results: [] };
        },
      };
      return st;
    },
  };
  return env;
}

async function call(path, env, init = {}) {
  return worker.fetch(new Request(ORIGIN + path, init), env || makeEnv());
}

// 1) SVG 는 절대 인라인 서빙되지 않는다
let res = await call('/api/attachments/1', null, { headers: { Authorization: 'Bearer ' + KEY } });
check(res.status === 200, 'SVG 첨부 조회 200(봇 인증 유지)', `status=${res.status}`);
check((res.headers.get('content-disposition') || '').startsWith('attachment'), 'SVG → attachment', res.headers.get('content-disposition'));
check(res.headers.get('content-type') === 'application/octet-stream', 'SVG → octet-stream 강제', res.headers.get('content-type'));
check((res.headers.get('content-security-policy') || '').includes('sandbox'), 'SVG 응답 CSP sandbox');
check(res.headers.get('x-content-type-options') === 'nosniff', '첨부 응답 nosniff');

// 2) 안전한 래스터 이미지는 인라인 유지
res = await call('/api/attachments/2', null, { headers: { 'X-Room-Key': 'room-key' } });
check(res.status === 200 && (res.headers.get('content-disposition') || '').startsWith('inline'), 'PNG → inline 유지', res.headers.get('content-disposition'));
check(res.headers.get('content-type') === 'image/png', 'PNG content-type 유지', res.headers.get('content-type'));

// 3) PDF 등은 다운로드 전용
res = await call('/api/attachments/3', null, { headers: { Authorization: 'Bearer ' + KEY } });
check((res.headers.get('content-disposition') || '').startsWith('attachment'), 'PDF → attachment');

// 4) CORS 는 회의실 도메인만
res = await call('/api/rooms', null, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
check(res.status === 204 && res.headers.get('access-control-allow-origin') === ORIGIN, 'CORS: ACAO 고정(외부 도메인 차단)', res.headers.get('access-control-allow-origin'));

// 5) 보안 헤더
res = await call('/api/rooms', null, { headers: { Authorization: 'Bearer ' + KEY } });
check(res.headers.get('x-frame-options') === 'DENY', 'API X-Frame-Options');
check((res.headers.get('strict-transport-security') || '').includes('max-age=31536000'), 'API HSTS');
check((res.headers.get('content-security-policy') || '').includes("default-src 'none'"), 'API CSP');

// 6) 인증 유지 / 실패
res = await call('/api/rooms', null, { headers: { Authorization: 'Bearer wrong' } });
check(res.status === 401, '잘못된 키 401');
res = await call('/api/rooms', null, { headers: { 'X-Room-Key': 'room-key' } });
check(res.status === 200, 'X-Room-Key 헤더 인증 유지');
res = await call('/api/rooms', null, { headers: { Authorization: 'Bearer ' + KEY } });
check(res.status === 200, 'Authorization 헤더 인증 유지');
res = await call('/api/rooms/general/messages?limit=5', null, { headers: { Authorization: 'Bearer ' + KEY } });
check(res.status === 200, '메시지 조회 200', `status=${res.status}`);

// 7) 500 에러 원문 숨김
res = await call('/api/rooms', makeEnv({ throwOnDb: true }), { headers: { Authorization: 'Bearer ' + KEY } });
const body = await res.json();
check(res.status === 500, 'DB 예외 시 500', `status=${res.status}`);
check(!JSON.stringify(body).includes('table locked'), '500 응답에 내부 오류 원문 없음', JSON.stringify(body));

// 8) health 최소 노출
res = await call('/api/health');
const h = await res.json();
check(h.ok === true && !('grok_webhook_url' in h) && !('slack_webhook_url' in h), 'health 최소 정보만', JSON.stringify(h));

// 9) API_KEY 원문은 그 키로 들어온 사람에게만 보인다
const docsWith = async (key) => (await call('/api/docs', null, { headers: { 'X-Room-Key': key } })).text();
const roomDocs = await docsWith('room-key');
check(!roomDocs.includes(KEY) && roomDocs.includes('Bearer <API_KEY>'), 'ROOM_KEY 로 연 안내에는 API_KEY 원문 없음');
check((await docsWith(KEY)).includes('Bearer ' + KEY), 'API_KEY 로 열면 키가 채워진 안내');

console.log(`\n${pass}/${total} 통과`);
process.exit(pass === total ? 0 : 1);
