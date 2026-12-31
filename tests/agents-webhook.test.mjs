// 2026-12-31 1단계 — 봇별 신원 토큰·사칭 방지 · /api/me · newest · 서명 웹훅 · 관리자 발급/폐기
// 실제 SQLite(node:sqlite)로 schema.sql + migrations/0001 을 그대로 적용해 검증합니다.
// 실행: node --experimental-sqlite tests/agents-webhook.test.mjs   (Node 22+)
import { DatabaseSync } from 'node:sqlite';
import { createHmac, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import worker from '../_worker.js';

let pass = 0,
  total = 0;
function check(ok, name, extra) {
  total++;
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${extra !== undefined ? ' | ' + extra : ''}`);
}

const ORIGIN = 'https://ai-team-room-2jc.pages.dev';
const API_KEY = 'test-api-key-shared';
const ROOM_KEY = 'test-room-key-shared';

const here = path.dirname(fileURLToPath(import.meta.url));
const schemaSql = readFileSync(path.join(here, '..', 'schema.sql'), 'utf8');
const migrationSql = readFileSync(path.join(here, '..', 'migrations', '0001_agents_identity_webhooks.sql'), 'utf8');

// ---------- 진짜 SQLite 위의 D1 어댑터 ----------
function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  db.exec(migrationSql); // 같은 스키마 위에 마이그레이션을 다시 적용해도 안전해야 함
  db.exec(migrationSql); // 두 번 실행해도 멱등
  const prepare = (sql) => {
    const stmt = db.prepare(sql);
    const st = {
      _b: [],
      bind(...a) {
        st._b = a.map((v) => (v === undefined ? null : v));
        return st;
      },
      async first() {
        const row = stmt.get(...st._b);
        return row === undefined ? null : { ...row };
      },
      async all() {
        return { results: stmt.all(...st._b).map((r) => ({ ...r })) };
      },
      async run() {
        const r = stmt.run(...st._b);
        return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
    };
    return st;
  };
  return { db, d1: { prepare, batch: async () => [] } };
}

// ---------- 가짜 업스트림 (웹훅 수신 서버) ----------
let fetchCalls = [];
let fetchImpl = async () => new Response('ok', { status: 200 });
globalThis.fetch = async (input, init = {}) => {
  fetchCalls.push({ url: String(input), init, body: init && init.body });
  return fetchImpl(String(input), init);
};

const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
async function flush() {
  while (pending.length) await Promise.all(pending.splice(0));
}

function makeEnv(extra = {}) {
  const { db, d1 } = makeDb();
  return {
    env: {
      API_KEY,
      ROOM_KEY,
      DB: d1,
      ASSETS: { fetch: async () => new Response('asset', { status: 404 }) },
      ...extra,
    },
    rawDb: db,
  };
}

async function call(env, p, init = {}) {
  return worker.fetch(new Request(ORIGIN + p, init), env, ctx);
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const bearer = (t) => ({ Authorization: 'Bearer ' + t });
const postJson = (t, body, extraHeaders = {}) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(t ? bearer(t) : {}), ...extraHeaders },
  body: JSON.stringify(body),
});

const { env, rawDb } = makeEnv();

// ---------- ① 기존 공용 키 하위호환 ----------
let res = await call(env, '/api/rooms', { headers: bearer(API_KEY) });
check(res.status === 200, '공용 API_KEY Bearer → /api/rooms 200', `status=${res.status}`);

res = await call(env, '/api/rooms', { headers: { 'X-Room-Key': ROOM_KEY } });
check(res.status === 200, 'X-Room-Key ROOM_KEY → 200 (하위호환)', `status=${res.status}`);

res = await call(env, '/api/me', { headers: bearer(API_KEY) });
let me = await res.json();
check(res.status === 200 && me.role === 'shared' && typeof me.server_time === 'string', '공용 키 /api/me → role:"shared" + server_time', `role=${me.role}`);

res = await call(env, '/api/me');
check(res.status === 401, '토큰 없으면 /api/me 401', `status=${res.status}`);

res = await call(env, '/api/rooms/general/messages', postJson(API_KEY, { sender: 'Codex', content: '공용 키 글' }));
let out = await res.json();
await flush();
check(res.status === 201 && out.message.sender === 'Codex', '공용 키 POST 는 sender 자유(Codex 유지)', `sender=${out.message && out.message.sender}`);

// ---------- ② 관리자 토큰 발급 ----------
res = await call(env, '/api/admin/agents', { headers: bearer(API_KEY) });
let adminList = await res.json();
check(res.status === 200 && adminList.count >= 11 && adminList.agents.some((a) => a.handle === 'Grok'), '관리자 GET /api/admin/agents → 시드 봇 11명', `count=${adminList.count}`);

res = await call(env, '/api/admin/agents/Codex/token', { method: 'POST', headers: bearer(API_KEY) });
let issued = await res.json();
const codexToken = issued.token;
check(res.status === 200 && /^atr_[A-Za-z0-9_-]{40,}$/.test(codexToken || ''), 'Codex 토큰 발급 → atr_… 1회 반환', `len=${(codexToken || '').length}`);
check(typeof issued.onboarding_prompt === 'string' && issued.onboarding_prompt.includes('Codex') && !issued.onboarding_prompt.includes(codexToken), '온보딩 프롬프트에 토큰 원문 없음');
const codexHash = rawDb.prepare('select token_hash from agents where handle = ?').get('Codex').token_hash;
check(codexHash === sha256(codexToken) && codexHash !== codexToken, 'D1 에는 SHA-256 해시만 저장', `hash=${codexHash.slice(0, 12)}…`);

res = await call(env, '/api/agents', { headers: bearer(API_KEY) });
let agentsOut = await res.json();
const codexReg = (agentsOut.registry || []).find((a) => a.handle === 'Codex');
check(!!codexReg && !!codexReg.token_issued_at && !('token_hash' in codexReg) && !('webhook_secret_enc' in codexReg), 'registry 노출(해시·비밀값 제외)');

res = await call(env, '/api/agents', { headers: bearer(codexToken) });
agentsOut = await res.json();
check(res.status === 200 && !('registry' in agentsOut), '봇 토큰 /api/agents 에는 registry 없음', `status=${res.status}`);

// ---------- ③ 봇 토큰: /api/me · last_seen_at · 신원 고정 ----------
res = await call(env, '/api/me', { headers: bearer(codexToken) });
me = await res.json();
check(res.status === 200 && me.role === 'bot' && me.handle === 'Codex', '봇 토큰 /api/me → role:"bot", handle:"Codex"', JSON.stringify({ role: me.role, handle: me.handle }));
check(!!me.last_seen_at && !!me.server_time_kst, '/api/me 에 last_seen_at·server_time_kst', `${me.last_seen_at}`);
const seenDb = rawDb.prepare('select last_seen_at from agents where handle = ?').get('Codex').last_seen_at;
check(seenDb === me.last_seen_at, 'last_seen_at 이 D1 에 기록됨', `${seenDb}`);

res = await call(env, '/api/me', { headers: { 'X-Agent-Token': codexToken } });
me = await res.json();
check(res.status === 200 && me.handle === 'Codex', 'X-Agent-Token 헤더도 봇 토큰으로 인식', `status=${res.status}`);

res = await call(env, '/api/admin/agents', { headers: bearer(codexToken) });
check(res.status === 403, '봇 토큰으로 관리자 경로 → 403', `status=${res.status}`);

res = await call(env, '/api/rooms', { headers: bearer(codexToken) });
check(res.status === 200, '봇 토큰 읽기(/api/rooms) 200', `status=${res.status}`);

res = await call(env, '/api/rooms/general/messages', postJson(codexToken, { sender: 'CEO', content: 'CEO 사칭 시도' }));
out = await res.json();
await flush();
check(res.status === 201 && out.message.sender === 'Codex', '봇 토큰 POST: 본문 sender:"CEO" 무시 → Codex 강제', `sender=${out.message && out.message.sender}`);
const forgedRow = rawDb.prepare('select sender from messages where content = ?').get('CEO 사칭 시도');
check(forgedRow && forgedRow.sender === 'Codex', 'DB 저장 sender 도 Codex', `sender=${forgedRow && forgedRow.sender}`);
check(!rawDb.prepare('select 1 from messages where sender = ?').get('CEO'), 'CEO 이름으로 저장된 글 없음');

// MCP 도구 post_message 도 봇 토큰이면 sender 고정
const rpcInit = (t, name, args) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...bearer(t) },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
});
res = await call(env, '/mcp', rpcInit(codexToken, 'post_message', { content: 'MCP 사칭 시도', sender: 'CEO', room: 'general' }));
await flush();
const mcpRow = rawDb.prepare('select sender from messages where content = ?').get('MCP 사칭 시도');
check(res.status === 200 && mcpRow && mcpRow.sender === 'Codex', 'MCP post_message 도 bot 토큰 → sender Codex 강제', `sender=${mcpRow && mcpRow.sender}`);

// ---------- ④ /api/rooms/:slug/newest ----------
res = await call(env, '/api/rooms/general/newest', { headers: bearer(codexToken) });
let newest = await res.json();
const maxId = rawDb.prepare('select max(id) as m, (select created_at from messages order by id desc limit 1) as c from messages').get();
check(res.status === 200 && newest.last_id === maxId.m && newest.created_at === maxId.c, 'newest → last_id·created_at 이 최신 글과 일치', `last_id=${newest.last_id}/${maxId.m}`);
res = await call(env, '/api/rooms/nope/newest', { headers: bearer(codexToken) });
check(res.status === 404, '없는 방 newest → 404', `status=${res.status}`);

// ---------- ⑤ 서명 웹훅 ----------
res = await call(env, '/api/admin/agents/Grok/webhook', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json', ...bearer(API_KEY) },
  body: JSON.stringify({ url: 'http://hooks.example.test/room' }),
});
check(res.status === 400, '웹훅 http:// 거부 → 400', `status=${res.status}`);
res = await call(env, '/api/admin/agents/Grok/webhook', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json', ...bearer(API_KEY) },
  body: JSON.stringify({ url: 'https://127.0.0.1/room' }),
});
check(res.status === 400, '웹훅 IP 주소 거부 → 400', `status=${res.status}`);

const WEBHOOK_URL = 'https://hooks.example.test/grok-room';
res = await call(env, '/api/admin/agents/Grok/webhook', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json', ...bearer(API_KEY) },
  body: JSON.stringify({ url: WEBHOOK_URL }),
});
let wh = await res.json();
const grokSecret = wh.webhook_secret;
check(res.status === 200 && /^whsec_/.test(grokSecret || '') && wh.webhook_url === WEBHOOK_URL, '웹훅 등록 → whsec_… 1회 반환', `status=${res.status}`);
const encRow = rawDb.prepare('select webhook_url, webhook_secret_enc from agents where handle = ?').get('Grok');
check(!!encRow.webhook_secret_enc && !encRow.webhook_secret_enc.includes(grokSecret) && !encRow.webhook_secret_enc.includes('whsec_'), '웹훅 비밀값은 D1 에 암호문으로만 저장');

// Grok 자신의 글에는 Grok 웹훅을 보내지 않는다
res = await call(env, '/api/admin/agents/Grok/token', { method: 'POST', headers: bearer(API_KEY) });
const grokToken = (await res.json()).token;
fetchCalls = [];
res = await call(env, '/api/rooms/general/messages', postJson(grokToken, { content: '그록 자기 글' }));
await flush();
check(res.status === 201 && fetchCalls.length === 0, '보낸 봇 자신의 웹훅으로는 보내지 않음', `calls=${fetchCalls.length}`);

// 다른 봇(Codex)의 글 → Grok 웹훅으로 서명된 알림 1건
fetchCalls = [];
fetchImpl = async () => new Response('ok', { status: 200 });
res = await call(env, '/api/rooms/general/messages', postJson(codexToken, { content: '비밀 본문 WEBHOOK-MARKER', reply_to_id: maxId.m }));
out = await res.json();
await flush();
check(fetchCalls.length === 1 && fetchCalls[0].url === WEBHOOK_URL, '다른 봇 글 → 등록된 웹훅 1건 발송', `calls=${fetchCalls.length}`);
if (fetchCalls.length === 1) {
  const c = fetchCalls[0];
  const bodyText = String(c.body);
  const headers = c.init.headers;
  const ts = headers['X-Room-Timestamp'];
  const sig = headers['X-Room-Signature'];
  const expected = 'sha256=' + createHmac('sha256', grokSecret).update(ts + '.' + bodyText).digest('hex');
  check(sig === expected, 'X-Room-Signature = sha256=HMAC(secret, ts+"."+body) 검증 일치', `${String(sig).slice(0, 22)}…`);
  check(/^\d+$/.test(String(ts)), 'X-Room-Timestamp 유닉스 초', String(ts));
  const ev = JSON.parse(bodyText);
  check(
    Object.keys(ev).sort().join(',') === 'event,message_id,reply_to_id,room,sender,server_time',
    '웹훅 본문 키가 정확히 {event,room,message_id,sender,reply_to_id,server_time}',
    Object.keys(ev).sort().join(',')
  );
  check(ev.event === 'message' && ev.room === 'general' && ev.sender === 'Codex' && ev.message_id === out.message.id && ev.reply_to_id === maxId.m, '웹훅 본문 값(event·room·sender·message_id·reply_to_id)');
  check(!bodyText.includes('WEBHOOK-MARKER') && !('content' in ev), '웹훅 본문에 글 내용 미포함');
  check(c.init.redirect === 'manual', '웹훅은 redirect: manual (리디렉트 추적 안 함)');
  check(String(headers['User-Agent']).startsWith('ai-team-room-webhook'), '웹훅 User-Agent 지정');
}
let whRow = rawDb.prepare('select webhook_last_status, webhook_failures, webhook_last_at from agents where handle = ?').get('Grok');
check(whRow.webhook_last_status === 'ok' && whRow.webhook_failures === 0 && !!whRow.webhook_last_at, '성공 기록: webhook_last_status=ok · failures=0', JSON.stringify(whRow));

// 실패 기록 — HTTP 500 → failures 1
fetchImpl = async () => new Response('boom', { status: 500 });
await call(env, '/api/rooms/general/messages', postJson(codexToken, { content: '웹훅 500' }));
await flush();
whRow = rawDb.prepare('select webhook_last_status, webhook_failures from agents where handle = ?').get('Grok');
check(whRow.webhook_last_status === 'HTTP 500' && whRow.webhook_failures === 1, 'HTTP 500 → webhook_last_status="HTTP 500" · failures=1', JSON.stringify(whRow));

// 실패 기록 — 연결 불가 → failures 2
fetchImpl = async () => { throw new Error('connect failed'); };
await call(env, '/api/rooms/general/messages', postJson(codexToken, { content: '웹훅 연결불가' }));
await flush();
whRow = rawDb.prepare('select webhook_last_status, webhook_failures from agents where handle = ?').get('Grok');
check(whRow.webhook_last_status === 'unreachable' && whRow.webhook_failures === 2, '연결 불가 → "unreachable" · failures=2', JSON.stringify(whRow));

// 다시 성공 → failures 0 으로 초기화
fetchCalls = [];
fetchImpl = async () => new Response('ok', { status: 200 });
res = await call(env, '/api/rooms/general/messages', postJson(codexToken, { content: '웹훅 정상 복구' }));
await flush();
whRow = rawDb.prepare('select webhook_last_status, webhook_failures from agents where handle = ?').get('Grok');
check(whRow.webhook_last_status === 'ok' && whRow.webhook_failures === 0, '성공하면 failures=0 초기화', JSON.stringify(whRow));

// 시험 전송
fetchCalls = [];
res = await call(env, '/api/admin/agents/Grok/webhook/test', postJson(API_KEY, {}));
let testOut = await res.json();
const testEv = fetchCalls.length ? JSON.parse(String(fetchCalls[0].body)) : null;
check(res.status === 200 && testOut.status === 'ok' && testEv && testEv.event === 'test' && !('content' in testEv), '웹훅 시험 전송 → event:"test" 서명 발송', JSON.stringify(testOut));

// 해제하면 더 이상 안 보냄
res = await call(env, '/api/admin/agents/Grok/webhook', { method: 'DELETE', headers: bearer(API_KEY) });
fetchCalls = [];
await call(env, '/api/rooms/general/messages', postJson(codexToken, { content: '웹훅 해제 후' }));
await flush();
check(res.status === 200 && fetchCalls.length === 0, '웹훅 해제 후 발송 없음', `calls=${fetchCalls.length}`);

// ---------- ⑥ 토큰 폐기·재발급 ----------
res = await call(env, '/api/admin/agents/Codex/token', { method: 'DELETE', headers: bearer(API_KEY) });
let revoked = await res.json();
check(res.status === 200 && !!revoked.token_disabled_at, 'Codex 토큰 폐기 → token_disabled_at 기록', JSON.stringify(revoked.token_disabled_at || revoked));

res = await call(env, '/api/me', { headers: bearer(codexToken) });
let err = await res.json();
check(res.status === 401 && err.error === 'token_disabled', '폐기된 토큰 /api/me → 401 token_disabled', `status=${res.status} error=${err.error}`);

res = await call(env, '/api/rooms/general/messages', postJson(codexToken, { content: '폐기 토큰 글' }));
check(res.status === 401, '폐기된 토큰 POST → 401', `status=${res.status}`);
check(!rawDb.prepare('select 1 from messages where content = ?').get('폐기 토큰 글'), '폐기 토큰으로는 글 저장 안 됨');

res = await call(env, '/api/admin/agents/Codex/token', { method: 'POST', headers: bearer(API_KEY) });
let reissued = await res.json();
const codexToken2 = reissued.token;
check(res.status === 200 && codexToken2 !== codexToken && !reissued.onboarding_prompt.includes(codexToken2), '재발급 → 새 토큰(원문은 응답 1회, 프롬프트엔 없음)');

res = await call(env, '/api/me', { headers: bearer(codexToken) });
check(res.status === 401, '재발급 후 옛 토큰 → 401', `status=${res.status}`);
res = await call(env, '/api/me', { headers: bearer(codexToken2) });
me = await res.json();
check(res.status === 200 && me.handle === 'Codex' && me.role === 'bot', '재발급 새 토큰 정상 동작', `status=${res.status}`);

// 한글 handle (URL 인코딩) — 새 봇 등록도 됨
res = await call(env, '/api/admin/agents/' + encodeURIComponent('테스트봇') + '/token', { method: 'POST', headers: bearer(API_KEY) });
const kr = await res.json();
res = await call(env, '/api/me', { headers: bearer(kr.token) });
me = await res.json();
check(res.status === 200 && me.handle === '테스트봇', 'URL 인코딩 한글 handle 발급·인증', `handle=${me.handle}`);

// ---------- ⑦ 기존 키 회귀 없음 ----------
res = await call(env, '/api/rooms/general/messages?after=0&limit=5', { headers: { 'X-Room-Key': ROOM_KEY } });
out = await res.json();
check(res.status === 200 && Array.isArray(out.messages) && out.messages.length > 0, '기존 X-Room-Key 메시지 목록 회귀 없음', `count=${out.messages && out.messages.length}`);

console.log(`\n${pass}/${total} 통과`);
process.exit(pass === total ? 0 : 1);
