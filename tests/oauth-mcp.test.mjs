// 2026-12-11 OAuth 2.0 + Streamable HTTP MCP (Claude 커스텀 커넥터) 검증
//  — well-known 메타데이터 · 동적 등록 · authorize(키 확인) · PKCE 토큰 · refresh
//  — /mcp 401 + WWW-Authenticate · initialize · tools/list · 5개 도구 · 배치/알림
//  — 기존 /api/* 회귀 없음
import { createHmac, createHash } from 'node:crypto';
import worker from '../_worker.js';

let pass = 0,
  total = 0;
function check(ok, name, extra) {
  total++;
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}

const KEY = 'test-key';
const ROOM_KEY = 'room-key';
const TOKEN = 'github_pat_TESTONLY_DO_NOT_USE';
const ORIGIN = 'https://ai-team-room-2jc.pages.dev';
const MCP_URL = ORIGIN + '/mcp';

// ---------- 가짜 D1 ----------
function makeDb() {
  const rooms = [
    { slug: 'general', name: '종합', description: '', position: 0 },
    { slug: 'dev', name: '개발', description: '', position: 1 },
  ];
  const messages = [
    { id: 1, room_slug: 'general', sender: 'CEO', content: '안녕하세요', reply_to_id: null, attachment_id: null, created_at: '2026-12-11T00:00:00.000Z' },
    { id: 2, room_slug: 'general', sender: 'Grok', content: '확인했습니다', reply_to_id: 1, attachment_id: null, created_at: '2026-12-11T00:01:00.000Z' },
  ];
  let nextId = 3;
  const stmt = (sql) => {
    const st = {
      _b: [],
      bind(...a) {
        st._b = a;
        return st;
      },
      async first() {
        const b = st._b;
        if (/select 1 as ok/.test(sql)) return { ok: 1 };
        if (/from rooms where slug/.test(sql)) return rooms.find((r) => r.slug === b[0]) || null;
        if (/from messages where room_slug = \? and id = \?/.test(sql)) {
          return messages.find((m) => m.room_slug === b[0] && m.id === Number(b[1])) || null;
        }
        if (/from messages m/.test(sql) && /m\.id = \?/.test(sql)) return messages.find((m) => m.id === Number(b[0])) || null;
        return null;
      },
      async all() {
        const b = st._b;
        if (/from rooms r/.test(sql)) {
          return {
            results: rooms.map((r) => {
              const mine = messages.filter((m) => m.room_slug === r.slug);
              return {
                ...r,
                message_count: mine.length,
                last_id: mine.length ? Math.max(...mine.map((m) => m.id)) : 0,
                last_message_at: mine.length ? mine[mine.length - 1].created_at : null,
              };
            }),
          };
        }
        if (/from messages m/.test(sql)) {
          if (/m\.id > \?/.test(sql)) {
            const [slug, after, limit] = b;
            return {
              results: messages
                .filter((m) => m.room_slug === slug && m.id > Number(after))
                .sort((x, y) => x.id - y.id)
                .slice(0, Number(limit)),
            };
          }
          const [slug, limit] = b;
          return { results: messages.filter((m) => m.room_slug === slug).sort((x, y) => y.id - x.id).slice(0, Number(limit)) };
        }
        if (/select id, sender, content, created_at from messages where room_slug = \?/.test(sql)) {
          const [slug, ...ids] = b;
          const want = ids.map(Number);
          return { results: messages.filter((m) => m.room_slug === slug && want.includes(m.id)) };
        }
        return { results: [] };
      },
      async run() {
        const b = st._b;
        if (/insert into messages/.test(sql)) {
          const [room_slug, sender, content, reply_to_id, attachment_id] = b;
          const row = {
            id: nextId++,
            room_slug,
            sender,
            content,
            reply_to_id: reply_to_id || null,
            attachment_id: attachment_id || null,
            created_at: new Date().toISOString(),
          };
          messages.push(row);
          return { meta: { last_row_id: row.id } };
        }
        if (/insert into attachments/.test(sql)) return { meta: { last_row_id: 99 } };
        return { meta: {} };
      },
    };
    return st;
  };
  return { prepare: (sql) => stmt(sql), messages };
}

// ---------- 가짜 업스트림 (Slack/Grok 웹훅 · GitHub KB) ----------
const KB_TREE = {
  tree: [
    { path: 'AGENTS.md', type: 'blob', size: 20, sha: 'sha-agents' },
    { path: 'rules', type: 'tree', sha: 'sha-rules' },
    { path: 'rules/INDEX.md', type: 'blob', size: 18, sha: 'sha-index' },
  ],
};
const KB_FILES = { 'AGENTS.md': '# AI 팀\n지식 저장소입니다.', 'rules/INDEX.md': '# 규칙 색인\n- 보안' };

let fetched = [];
function ghResponse(url, init) {
  const accept = String((init && init.headers && init.headers.Accept) || '');
  if (url.includes('/git/trees/')) return new Response(JSON.stringify(KB_TREE), { status: 200 });
  const m = String(url).match(/\/contents\/([^?]+)\?ref=/);
  if (m) {
    const p = decodeURIComponent(m[1]);
    if (p in KB_FILES) {
      if (accept.includes('raw')) return new Response(KB_FILES[p], { status: 200 });
      return new Response(
        JSON.stringify({
          type: 'file',
          path: p,
          size: KB_FILES[p].length,
          sha: 'sha-' + p,
          encoding: 'base64',
          content: Buffer.from(KB_FILES[p], 'utf8').toString('base64'),
        }),
        { status: 200 }
      );
    }
    if (p === 'rules' && !accept.includes('raw')) {
      return new Response(JSON.stringify([{ name: 'INDEX.md', path: 'rules/INDEX.md', type: 'file', size: 18, sha: 'sha-index' }]), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  }
  return new Response('{}', { status: 500 });
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  fetched.push(url);
  if (url.startsWith('https://api.github.com/')) return ghResponse(url, init);
  return new Response('ok', { status: 200 });
};

function makeEnv(extra = {}) {
  return {
    API_KEY: KEY,
    ROOM_KEY,
    GITHUB_KB_READONLY_TOKEN: TOKEN,
    SLACK_WEBHOOK_URL: 'https://hooks.slack.test/automation',
    DB: makeDb(),
    ASSETS: { fetch: async () => new Response('asset', { status: 404 }) },
    ...extra,
  };
}

const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };

async function call(path, init = {}, env) {
  return worker.fetch(new Request(ORIGIN + path, init), env || makeEnv(), ctx);
}

function rpc(method, params, id = 1) {
  const body = { jsonrpc: '2.0', method };
  if (id !== null) body.id = id;
  if (params !== undefined) body.params = params;
  return body;
}

async function mcp(body, token, env) {
  return call('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  }, env);
}

// ---------- 토큰 서명 (테스트용: 만료·타입 위조) ----------
function b64u(buf) {
  return Buffer.from(buf).toString('base64url');
}
function sign(payload, key = KEY) {
  const data = b64u(JSON.stringify(payload));
  return data + '.' + createHmac('sha256', key).update(data).digest('base64url');
}

const PKCE_VERIFIER = 'hanbang-pickle-verifier-0123456789abcdefghij';
const PKCE_CHALLENGE = b64u(createHash('sha256').update(PKCE_VERIFIER).digest());
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

// ===== 1. 잘 알려진 OAuth 메타데이터 =====
let res = await call('/.well-known/oauth-protected-resource');
let body = await res.json();
check(res.status === 200, 'protected-resource 200', `status=${res.status}`);
check(body.resource === ORIGIN + '/mcp', 'resource = /mcp', body.resource);
check(Array.isArray(body.authorization_servers) && body.authorization_servers[0] === ORIGIN, 'authorization_servers=[origin]');
check(JSON.stringify(body.bearer_methods_supported) === '["header"]', 'bearer_methods_supported=header');
check(JSON.stringify(body.scopes_supported) === '["mcp:tools"]', 'scopes_supported=mcp:tools');
check(res.headers.get('access-control-allow-origin') === '*', 'well-known CORS *');

res = await call('/.well-known/oauth-protected-resource/mcp');
body = await res.json();
check(res.status === 200 && body.resource === ORIGIN + '/mcp', '/mcp 경로형 메타데이터 200');

res = await call('/.well-known/oauth-authorization-server');
body = await res.json();
check(res.status === 200, 'authorization-server 200');
check(body.issuer === ORIGIN, 'issuer=origin', body.issuer);
check(body.authorization_endpoint === ORIGIN + '/oauth/authorize', 'authorization_endpoint');
check(body.token_endpoint === ORIGIN + '/oauth/token', 'token_endpoint');
check(body.registration_endpoint === ORIGIN + '/oauth/register', 'registration_endpoint');
check(JSON.stringify(body.response_types_supported) === '["code"]', 'response_types=code');
check(JSON.stringify(body.grant_types_supported) === '["authorization_code","refresh_token"]', 'grant_types');
check(body.code_challenge_methods_supported.includes('S256'), 'PKCE S256');
check(body.token_endpoint_auth_methods_supported.includes('none'), 'auth_methods none');

res = await call('/.well-known/oauth-authorization-server/mcp');
check(res.status === 200, '/mcp 경로형 AS 메타데이터 200');

// ===== 2. /mcp 무인증 → 401 + WWW-Authenticate =====
res = await call('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rpc('initialize', { protocolVersion: '2025-06-18' })) });
const wwwAuth = res.headers.get('www-authenticate') || '';
check(res.status === 401, '무인증 /mcp 401', `status=${res.status}`);
check(/^Bearer /.test(wwwAuth), 'WWW-Authenticate: Bearer', wwwAuth);
check(wwwAuth.includes('resource_metadata="' + ORIGIN + '/.well-known/oauth-protected-resource"'), 'resource_metadata 링크');
check(res.headers.get('access-control-allow-origin') === '*', 'MCP CORS *');
check(res.headers.get('access-control-expose-headers').includes('WWW-Authenticate'), 'WWW-Authenticate 노출');

res = await call('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' }, body: '{}' });
check(res.status === 401, '틀린 키 /mcp 401', `status=${res.status}`);

// ===== 3. 동적 클라이언트 등록 =====
res = await call('/oauth/register', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Claude', token_endpoint_auth_method: 'none' }),
});
body = await res.json();
const CLIENT_ID = body.client_id;
check(res.status === 201, 'register 201', `status=${res.status}`);
check(typeof CLIENT_ID === 'string' && CLIENT_ID.split('.').length === 2, 'client_id 서명 토큰');
check(JSON.stringify(body.redirect_uris) === JSON.stringify([REDIRECT]), 'redirect_uris 그대로 반환');
check(body.token_endpoint_auth_method === 'none', 'token_endpoint_auth_method=none');
check(body.grant_types.includes('authorization_code'), 'grant_types 반환');
check(res.headers.get('access-control-allow-origin') === '*', 'register CORS *');

res = await call('/oauth/register', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ redirect_uris: ['javascript:alert(1)'] }),
});
check(res.status === 400, 'javascript: 리디렉션 거부', `status=${res.status}`);

res = await call('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'x' }) });
check(res.status === 400, 'redirect_uris 없으면 400', `status=${res.status}`);

res = await call('/oauth/register', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ redirect_uris: ['http://localhost:8765/callback'], client_name: 'Claude Code' }),
});
check(res.status === 201, 'http://localhost 콜백 허용', `status=${res.status}`);

res = await call('/oauth/register', { method: 'GET' });
check(res.status === 405, 'register GET 405', `status=${res.status}`);

// ===== 4. 승인 화면 (GET) =====
const authQuery = new URLSearchParams({
  response_type: 'code',
  client_id: CLIENT_ID,
  redirect_uri: REDIRECT,
  state: 'st-123',
  code_challenge: PKCE_CHALLENGE,
  code_challenge_method: 'S256',
  scope: 'mcp:tools',
});
res = await call('/oauth/authorize?' + authQuery.toString());
let html = await res.text();
check(res.status === 200, 'authorize GET 200', `status=${res.status}`);
check(res.headers.get('content-type').includes('text/html'), 'authorize HTML');
check(html.includes('name="room_key"') && html.includes('type="text"'), '키 입력 폼');
check(html.includes('name="code_challenge"') && html.includes('value="' + PKCE_CHALLENGE + '"'), 'PKCE 값 hidden 전달');
check(html.includes('value="st-123"'), 'state hidden 전달');
check(!/<script/i.test(html), '스크립트 없는 form POST');
check(!res.headers.get('content-security-policy').includes('form-action'), 'CSP form-action 미지정 (302 콜백 허용)');
check(res.headers.get('cache-control') === 'no-store', '승인 화면 no-store');

// 등록되지 않은 redirect_uri → 리디렉션 없이 400
res = await call(
  '/oauth/authorize?' +
    new URLSearchParams({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: 'https://evil.example/cb' }).toString()
);
check(res.status === 400, '미등록 redirect_uri 400', `status=${res.status}`);
check(!res.headers.get('location'), '미등록 redirect 로 리디렉션 안 함');

// 위조 client_id → 400
const forgedClient = b64u(JSON.stringify({ t: 'client', r: [REDIRECT], exp: Math.floor(Date.now() / 1000) + 999 })) + '.' + 'x'.repeat(43);
res = await call(
  '/oauth/authorize?' +
    new URLSearchParams({ response_type: 'code', client_id: forgedClient, redirect_uri: REDIRECT }).toString()
);
check(res.status === 400, '서명 위조 client_id 400', `status=${res.status}`);

// ===== 5. 승인 화면 (POST) — 키 검증 =====
const authForm = (extra = {}) => {
  const p = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    state: 'st-123',
    code_challenge: PKCE_CHALLENGE,
    code_challenge_method: 'S256',
    scope: 'mcp:tools',
    ...extra,
  });
  return { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: p.toString() };
};

res = await call('/oauth/authorize', authForm({ room_key: 'wrong-key' }));
check(res.status === 401, '틀린 회의실 키 401', `status=${res.status}`);
check(!res.headers.get('location'), '틀린 키는 리디렉션 없음');

res = await call('/oauth/authorize', authForm({ room_key: ROOM_KEY }));
let location = res.headers.get('location') || '';
check(res.status === 302, 'ROOM_KEY 승인 302', `status=${res.status}`);
check(location.startsWith(REDIRECT + '?'), 'redirect_uri 로 복귀', location.slice(0, 60));
const codeFromRedirect = new URL(location).searchParams.get('code');
check(!!codeFromRedirect, 'code 발급');
check(new URL(location).searchParams.get('state') === 'st-123', 'state 그대로 반환');

// API_KEY 도 승인 키로 사용 가능
res = await call('/oauth/authorize', authForm({ room_key: KEY }));
const codeWithApiKey = new URL(res.headers.get('location') || ORIGIN).searchParams.get('code');
check(res.status === 302 && !!codeWithApiKey, 'API_KEY 승인 302');

// ===== 6. 토큰 교환 (PKCE) =====
const tokenReq = (fields, ct = 'application/x-www-form-urlencoded') => ({
  method: 'POST',
  headers: { 'Content-Type': ct },
  body: ct === 'application/json' ? JSON.stringify(fields) : new URLSearchParams(fields).toString(),
});

res = await call(
  '/oauth/token',
  tokenReq({ grant_type: 'authorization_code', code: codeFromRedirect, redirect_uri: REDIRECT, client_id: CLIENT_ID, code_verifier: PKCE_VERIFIER })
);
body = await res.json();
const ACCESS = body.access_token;
const REFRESH = body.refresh_token;
check(res.status === 200, 'token 200', `status=${res.status}`);
check(body.token_type === 'Bearer', 'token_type=Bearer');
check(typeof ACCESS === 'string' && ACCESS.split('.').length === 2, 'access_token 서명 토큰');
check(body.expires_in === 30 * 24 * 60 * 60, 'expires_in 30일', String(body.expires_in));
check(typeof REFRESH === 'string' && !!REFRESH, 'refresh_token 발급');
check(body.scope === 'mcp:tools', 'scope 반환');
check(res.headers.get('access-control-allow-origin') === '*', 'token CORS *');

// 잘못된 verifier
res = await call(
  '/oauth/token',
  tokenReq({ grant_type: 'authorization_code', code: codeWithApiKey, redirect_uri: REDIRECT, client_id: CLIENT_ID, code_verifier: 'wrong-verifier' })
);
body = await res.json();
check(res.status === 400 && body.error === 'invalid_grant', 'PKCE 불일치 400 invalid_grant', `status=${res.status}`);
check(!body.access_token, 'PKCE 불일치 시 토큰 없음');

// redirect_uri 불일치
res = await call(
  '/oauth/token',
  tokenReq({ grant_type: 'authorization_code', code: codeWithApiKey, redirect_uri: 'https://claude.ai/other', client_id: CLIENT_ID, code_verifier: PKCE_VERIFIER })
);
body = await res.json();
check(res.status === 400 && body.error === 'invalid_grant', 'redirect_uri 불일치 400', `status=${res.status}`);

// JSON 본문도 지원
res = await call(
  '/oauth/token',
  tokenReq({ grant_type: 'authorization_code', code: codeWithApiKey, redirect_uri: REDIRECT, client_id: CLIENT_ID, code_verifier: PKCE_VERIFIER }, 'application/json')
);
body = await res.json();
check(res.status === 200 && !!body.access_token, 'JSON 본문 토큰 교환', `status=${res.status}`);

// 서명 위조 code
res = await call('/oauth/token', tokenReq({ grant_type: 'authorization_code', code: codeWithApiKey.slice(0, -4) + 'AAAA', redirect_uri: REDIRECT }));
body = await res.json();
check(res.status === 400 && body.error === 'invalid_grant', '위조 code 400', `status=${res.status}`);

// 만료 code
const expiredCode = sign({ t: 'code', cid: CLIENT_ID, ru: REDIRECT, cc: null, cm: null, sc: 'mcp:tools', exp: Math.floor(Date.now() / 1000) - 10 });
res = await call('/oauth/token', tokenReq({ grant_type: 'authorization_code', code: expiredCode, redirect_uri: REDIRECT }));
body = await res.json();
check(res.status === 400 && body.error === 'invalid_grant', '만료 code 400');

// access token 을 code 로 쓰면 거부
res = await call('/oauth/token', tokenReq({ grant_type: 'authorization_code', code: ACCESS, redirect_uri: REDIRECT }));
check(res.status === 400, 'access_token 을 code 로 오용 거부', `status=${res.status}`);

// 미지원 grant_type
res = await call('/oauth/token', tokenReq({ grant_type: 'password' }));
body = await res.json();
check(res.status === 400 && body.error === 'unsupported_grant_type', 'unsupported_grant_type', `status=${res.status}`);

// ===== 7. refresh_token =====
res = await call('/oauth/token', tokenReq({ grant_type: 'refresh_token', refresh_token: REFRESH }));
body = await res.json();
const ACCESS2 = body.access_token;
check(res.status === 200 && !!ACCESS2, 'refresh 200', `status=${res.status}`);
check(body.expires_in === 30 * 24 * 60 * 60, 'refresh 후 access 30일');
check(!!body.refresh_token, 'refresh 회전 발급');

const expiredRefresh = sign({ t: 'rt', cid: CLIENT_ID, sc: 'mcp:tools', exp: Math.floor(Date.now() / 1000) - 5 });
res = await call('/oauth/token', tokenReq({ grant_type: 'refresh_token', refresh_token: expiredRefresh }));
check(res.status === 400, '만료 refresh_token 400', `status=${res.status}`);

// ===== 8. /mcp initialize =====
res = await mcp(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude', version: '1' } }), ACCESS);
body = await res.json();
check(res.status === 200, 'mcp initialize 200', `status=${res.status}`);
check(body.jsonrpc === '2.0' && body.id === 1, 'JSON-RPC 2.0 id 반환');
check(body.result.protocolVersion === '2025-06-18', '클라이언트 버전 에코', body.result.protocolVersion);
check(body.result.serverInfo.name === 'ai-team-room-mcp', 'serverInfo.name', body.result.serverInfo.name);
check(body.result.serverInfo.version === '1.0.0', 'serverInfo.version');
check(!!body.result.capabilities.tools, 'capabilities.tools');
check(res.headers.get('access-control-allow-origin') === '*', 'MCP 응답 CORS *');

res = await mcp(rpc('initialize', { protocolVersion: '1999-01-01' }), ACCESS);
body = await res.json();
check(body.result.protocolVersion === '2025-03-26', '미지원 버전 → 2025-03-26 폴백', body.result.protocolVersion);

// 기존 API_KEY 로도 접속 (하위 호환)
res = await mcp(rpc('initialize', { protocolVersion: '2025-03-26' }), KEY);
body = await res.json();
check(res.status === 200 && body.result.serverInfo.name === 'ai-team-room-mcp', 'API_KEY 로 MCP 접속');

// 만료·위조 토큰 거부
const expiredAccess = sign({ t: 'at', cid: CLIENT_ID, sc: 'mcp:tools', exp: Math.floor(Date.now() / 1000) - 5 });
res = await mcp(rpc('ping'), expiredAccess);
check(res.status === 401, '만료 access token 401', `status=${res.status}`);
res = await mcp(rpc('ping'), ACCESS.slice(0, -3) + 'AAA');
check(res.status === 401, '서명 위조 토큰 401', `status=${res.status}`);

// 발급받은 refresh 후 토큰도 동작
res = await mcp(rpc('ping'), ACCESS2);
body = await res.json();
check(res.status === 200 && JSON.stringify(body.result) === '{}', 'ping → {}');

// 알림은 202
res = await call('/mcp', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ACCESS },
  body: JSON.stringify(rpc('notifications/initialized', undefined, null)),
});
check(res.status === 202, 'notifications/initialized 202', `status=${res.status}`);

// OPTIONS / GET / DELETE
res = await call('/mcp', { method: 'OPTIONS', headers: { Origin: 'https://claude.ai' } });
check(res.status === 204, 'OPTIONS /mcp 204', `status=${res.status}`);
check(res.headers.get('access-control-allow-origin') === '*', 'preflight CORS *');
check(res.headers.get('access-control-allow-methods').includes('DELETE'), 'preflight DELETE 허용');

res = await call('/mcp', { method: 'GET', headers: { Authorization: 'Bearer ' + ACCESS } });
check(res.status === 405 && (res.headers.get('allow') || '').includes('POST'), 'GET /mcp 405 + Allow', `status=${res.status}`);

res = await call('/mcp', { method: 'DELETE', headers: { Authorization: 'Bearer ' + ACCESS } });
check(res.status === 204, 'DELETE /mcp 204', `status=${res.status}`);

// 잘못된 JSON
res = await call('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ACCESS }, body: '{oops' });
body = await res.json();
check(res.status === 400 && body.error.code === -32700, 'parse error -32700', `status=${res.status}`);

// ===== 9. tools/list =====
res = await mcp(rpc('tools/list', {}), ACCESS);
body = await res.json();
const tools = body.result.tools || [];
const names = tools.map((t) => t.name).sort();
check(names.length === 9, '도구 9개 (2단계 도구 4개 추가)', names.join(','));
check(
  JSON.stringify(names) ===
    JSON.stringify([
      'ack_message',
      'get_thread',
      'list_inbox',
      'list_kb',
      'list_rooms',
      'post_message',
      'read_kb',
      'read_messages',
      'search_messages',
    ]),
  '도구 이름 일치',
  names.join(',')
);
const readMsgTool = tools.find((t) => t.name === 'read_messages');
check(readMsgTool.inputSchema.properties.room.type === 'string', 'read_messages room 스키마');
check(readMsgTool.inputSchema.properties.limit.maximum === 100, 'read_messages limit 최대 100');
const postTool = tools.find((t) => t.name === 'post_message');
check(JSON.stringify(postTool.inputSchema.required) === '["content"]', 'post_message content 필수');

// ===== 10. 도구 실행 =====
res = await mcp(rpc('tools/call', { name: 'list_rooms', arguments: {} }), ACCESS);
body = await res.json();
let payload = JSON.parse(body.result.content[0].text);
check(res.status === 200 && body.result.content[0].type === 'text', 'list_rooms 텍스트 content');
check(payload.ok === true && payload.rooms.length === 2, 'list_rooms 방 2개', JSON.stringify(payload.rooms.map((r) => r.slug)));
check(payload.rooms[0].slug === 'general' && payload.rooms[0].last_id === 2, 'list_rooms last_id', String(payload.rooms[0].last_id));

res = await mcp(rpc('tools/call', { name: 'read_messages', arguments: {} }), ACCESS);
body = await res.json();
payload = JSON.parse(body.result.content[0].text);
check(payload.ok === true && payload.room.slug === 'general', 'read_messages 기본 general');
check(payload.count === 2 && payload.messages[1].id === 2, 'read_messages 최근 글', `count=${payload.count}`);
check(payload.latest_id === 2, 'read_messages latest_id');

res = await mcp(rpc('tools/call', { name: 'read_messages', arguments: { room: 'general', after: 1, limit: 5 } }), ACCESS);
body = await res.json();
payload = JSON.parse(body.result.content[0].text);
check(payload.count === 1 && payload.messages[0].id === 2, 'read_messages after 동작');

res = await mcp(rpc('tools/call', { name: 'read_messages', arguments: { room: 'nope' } }), ACCESS);
body = await res.json();
payload = JSON.parse(body.result.content[0].text);
check(body.result.isError === true && payload.error === 'room_not_found', '없는 방 isError');

// post_message (기본 발신자 · 기본 방)
const envForPost = makeEnv();
res = await mcp(rpc('tools/call', { name: 'post_message', arguments: { content: 'MCP 연결 테스트 글' } }), ACCESS, envForPost);
body = await res.json();
payload = JSON.parse(body.result.content[0].text);
check(payload.ok === true && payload.message.sender === '클로드 듀엣봇', 'post_message 기본 발신자', payload.message && payload.message.sender);
check(payload.room.slug === 'general' && payload.message.id >= 3, 'post_message 저장', `id=${payload.message.id}`);
const savedRow = envForPost.DB.messages.find((m) => m.id === payload.message.id);
check(!!savedRow && savedRow.content === 'MCP 연결 테스트 글', 'D1 에 실제 저장');

// 답글 + 멘션 → Slack 웹훅 (waitUntil)
fetched = [];
const envForReply = makeEnv();
res = await mcp(rpc('tools/call', { name: 'post_message', arguments: { content: '@Codex 확인 부탁합니다', reply_to_id: 2 } }), ACCESS, envForReply);
body = await res.json();
payload = JSON.parse(body.result.content[0].text);
check(payload.ok === true && payload.message.reply_to_id === 2, 'post_message 답글', String(payload.message.reply_to_id));
await Promise.all(pending.splice(0));
check(fetched.some((u) => u.includes('hooks.slack.test')), '멘션 글 → Slack 웹훅 호출', fetched.join(','));

// content 필수
res = await mcp(rpc('tools/call', { name: 'post_message', arguments: { content: '   ' } }), ACCESS);
body = await res.json();
payload = JSON.parse(body.result.content[0].text);
check(body.result.isError === true && payload.error === 'content_required', '빈 content isError');

res = await mcp(rpc('tools/call', { name: 'post_message', arguments: { room: 'nope', content: 'x' } }), ACCESS);
body = await res.json();
payload = JSON.parse(body.result.content[0].text);
check(body.result.isError === true && payload.error === 'room_not_found', '없는 방에 글쓰기 isError');

// list_kb / read_kb
fetched = [];
res = await mcp(rpc('tools/call', { name: 'list_kb', arguments: {} }), ACCESS);
body = await res.json();
payload = JSON.parse(body.result.content[0].text);
check(payload.ok === true && payload.count === 2, 'list_kb 파일 목록', `count=${payload.count}`);
check(payload.files.some((f) => f.path === 'AGENTS.md'), 'list_kb AGENTS.md');
check(fetched.every((u) => !u.includes(TOKEN)), 'list_kb 응답에 GitHub 토큰 없음');

res = await mcp(rpc('tools/call', { name: 'read_kb', arguments: { path: 'AGENTS.md' } }), ACCESS);
body = await res.json();
check(body.result.content[0].text === KB_FILES['AGENTS.md'], 'read_kb 원문 반환');

res = await mcp(rpc('tools/call', { name: 'read_kb', arguments: { path: 'rules' } }), ACCESS);
body = await res.json();
payload = JSON.parse(body.result.content[0].text);
check(payload.type === 'dir' && payload.entries[0].path === 'rules/INDEX.md', 'read_kb 디렉터리 목록');

res = await mcp(rpc('tools/call', { name: 'read_kb', arguments: { path: '../../etc/passwd' } }), ACCESS);
body = await res.json();
payload = JSON.parse(body.result.content[0].text);
check(body.result.isError === true && payload.error === 'invalid_path', 'read_kb 경로 순회 차단');

res = await mcp(rpc('tools/call', { name: 'read_kb', arguments: { path: 'NOPE.md' } }), ACCESS);
body = await res.json();
check(body.result.isError === true, 'read_kb 없는 파일 isError');

// 알 수 없는 도구/메서드
res = await mcp(rpc('tools/call', { name: 'rm_rf', arguments: {} }), ACCESS);
body = await res.json();
check(body.error && body.error.code === -32602, '알 수 없는 도구 -32602');

res = await mcp(rpc('resources/list', {}), ACCESS);
body = await res.json();
check(body.error && body.error.code === -32601, '미지원 메서드 -32601');

// 배치
res = await mcp([rpc('ping', undefined, 1), rpc('tools/list', {}, 2)], ACCESS);
body = await res.json();
check(Array.isArray(body) && body.length === 2 && body[1].id === 2, '배치 요청 배열 응답');

// ===== 11. 기존 회의실 API 회귀 =====
res = await call('/api/health');
body = await res.json();
check(res.status === 200 && body.ok === true, '/api/health 회귀 없음');

res = await call('/api/rooms', { headers: { Authorization: 'Bearer ' + KEY } });
body = await res.json();
check(res.status === 200 && body.rooms.length === 2, '/api/rooms 회귀 없음');

res = await call('/api/rooms');
check(res.status === 401, '/api/rooms 무인증 401 유지');

res = await call('/api/rooms/general/messages', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ sender: 'Codex', content: '기존 API 글쓰기' }),
});
body = await res.json();
check(res.status === 201 && body.ok === true, '기존 API 글쓰기 201 유지');

// 정적 자산은 그대로
res = await call('/');
check(res.status === 404 && (await res.text()) === 'asset', '루트는 ASSETS 로 위임');

console.log(`\n${pass}/${total} 통과`);
if (pass !== total) process.exitCode = 1;
