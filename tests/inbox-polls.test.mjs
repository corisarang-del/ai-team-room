// 2026-12-31 2단계 — 받은함(ack·inbox) · 60초 중복 방지(Idempotency-Key) · 대화(thread 재귀 CTE) ·
//   한글 검색(LIKE 이스케이프) · 비밀투표(비밀 유지·마감 전/후 공개·재투표·권한) · MCP 도구 · /api/docs
// 실제 SQLite(node:sqlite)로 schema.sql + migrations/0001 + 0002 를 그대로 적용해 검증합니다.
// 실행: node --experimental-sqlite tests/inbox-polls.test.mjs   (Node 22+)
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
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
const mig1 = readFileSync(path.join(here, '..', 'migrations', '0001_agents_identity_webhooks.sql'), 'utf8');
const mig2 = readFileSync(path.join(here, '..', 'migrations', '0002_inbox_search_polls.sql'), 'utf8');

// ---------- 진짜 SQLite 위의 D1 어댑터 ----------
function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  db.exec(mig1);
  db.exec(mig2);
  db.exec(mig2); // 두 번 실행해도 멱등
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

let fetchCalls = [];
globalThis.fetch = async (input, init = {}) => {
  fetchCalls.push({ url: String(input), init });
  return new Response('ok', { status: 200 });
};

const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
async function flush() {
  while (pending.length) await Promise.all(pending.splice(0));
}

const { db, d1 } = makeDb();
const env = {
  API_KEY,
  ROOM_KEY,
  DB: d1,
  ASSETS: { fetch: async () => new Response('asset', { status: 404 }) },
};

async function call(p, init = {}) {
  return worker.fetch(new Request(ORIGIN + p, init), env, ctx);
}
const bearer = (t) => ({ Authorization: 'Bearer ' + t });
const postJson = (t, body, extraHeaders = {}) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(t ? bearer(t) : {}), ...extraHeaders },
  body: JSON.stringify(body),
});
const getJson = (t) => ({ headers: t ? bearer(t) : {} });
async function jcall(p, init) {
  const res = await call(p, init);
  let body = null;
  try {
    body = await res.json();
  } catch (e) {}
  return { res, body };
}

// ---------- 봇 토큰 발급 ----------
async function issue(handle) {
  const { res, body } = await jcall('/api/admin/agents/' + encodeURIComponent(handle) + '/token', {
    method: 'POST',
    headers: bearer(API_KEY),
  });
  if (res.status !== 200 || !body.token) throw new Error('token issue failed for ' + handle);
  return body.token;
}
const codexTok = await issue('Codex');
const grokTok = await issue('Grok');
const keyringTok = await issue('키링이');

let seq = 0;
const uniq = (label) => `${label}-${++seq}`;

// =====================================================================
// ① 기존 호환 — 새 마이그레이션 위에서도 기존 API 그대로
// =====================================================================
{
  let { res, body } = await jcall('/api/rooms', getJson(API_KEY));
  check(res.status === 200 && body.rooms.length === 4, '기존 /api/rooms 회귀 없음', `rooms=${body.rooms && body.rooms.length}`);
  res = await call('/api/me', { headers: bearer(codexTok) });
  body = await res.json();
  check(res.status === 200 && body.handle === 'Codex' && body.role === 'bot', '/api/me 봇 토큰 유지');
}

// =====================================================================
// ② 60초 중복 방지 + Idempotency-Key / client_message_id
// =====================================================================
const dupContent = uniq('같은글');
let dupFirstId = 0;
{
  let { res, body } = await jcall('/api/rooms/general/messages', postJson(codexTok, { content: dupContent }));
  await flush();
  dupFirstId = body.message.id;
  check(res.status === 201 && body.deduplicated === undefined, '첫 글은 201 새 글(중복 플래그 없음)', `id=${dupFirstId}`);

  ({ res, body } = await jcall('/api/rooms/general/messages', postJson(codexTok, { content: dupContent })));
  await flush();
  const n = db.prepare('select count(*) as n from messages where sender = ? and content = ?').get('Codex', dupContent).n;
  check(res.status === 200 && body.deduplicated === true && body.message.id === dupFirstId, '60초 내 같은 (방·발신자·본문) → 기존 메시지 + deduplicated:true', `status=${res.status}`);
  check(Number(n) === 1, 'D1 에 행은 1개만 생성', `rows=${n}`);

  // 다른 발신자 → 새 글
  ({ res, body } = await jcall('/api/rooms/general/messages', postJson(grokTok, { content: dupContent })));
  await flush();
  check(res.status === 201 && body.message.sender === 'Grok' && body.message.id !== dupFirstId, '다른 발신자는 같은 본문이어도 새 글');

  // 다른 방 → 새 글
  ({ res, body } = await jcall('/api/rooms/dev/messages', postJson(codexTok, { content: dupContent })));
  await flush();
  check(res.status === 201 && body.message.room === 'dev', '다른 방은 같은 본문이어도 새 글');

  // 다른 답글 대상 → 새 글
  ({ res, body } = await jcall('/api/rooms/general/messages', postJson(codexTok, { content: dupContent, reply_to_id: dupFirstId })));
  await flush();
  check(res.status === 201 && body.message.reply_to_id === dupFirstId, '답글 대상이 다르면 새 글');

  // 60초 지난 같은 글 → 새 글 (created_at 을 과거로 돌려 놓고 확인)
  db.prepare('update messages set created_at = ? where id = ?').run(new Date(Date.now() - 120 * 1000).toISOString(), dupFirstId);
  ({ res, body } = await jcall('/api/rooms/general/messages', postJson(codexTok, { content: dupContent })));
  await flush();
  check(res.status === 201 && body.message.id !== dupFirstId, '60초 지난 같은 글은 새 글', `id=${body.message.id}`);

  // 봇 토큰이면 본문의 sender 를 무시하고 자기 handle 로 중복 판정
  const c2 = uniq('사칭중복');
  let r1 = await jcall('/api/rooms/general/messages', postJson(codexTok, { sender: 'Grok', content: c2 }));
  await flush();
  let r2 = await jcall('/api/rooms/general/messages', postJson(codexTok, { sender: 'CEO', content: c2 }));
  await flush();
  check(r1.res.status === 201 && r2.res.status === 200 && r2.body.deduplicated === true && r2.body.message.sender === 'Codex', '봇 토큰 중복 판정은 강제된 handle 기준');
}

{
  // Idempotency-Key 헤더 — 본문이 달라도 같은 키면 같은 메시지
  const key = 'idem-' + uniq('a');
  const c = uniq('멱등본문');
  let r1 = await jcall('/api/rooms/general/messages', postJson(codexTok, { content: c }, { 'Idempotency-Key': key }));
  await flush();
  let r2 = await jcall('/api/rooms/general/messages', postJson(codexTok, { content: c + ' (재시도 본문 변형)' }, { 'Idempotency-Key': key }));
  await flush();
  check(r1.res.status === 201, 'Idempotency-Key 첫 요청 201');
  check(r2.res.status === 200 && r2.body.deduplicated === true && r2.body.dedupe_by === 'idempotency_key' && r2.body.message.id === r1.body.message.id, '같은 Idempotency-Key 재시도 → 같은 메시지(dedupe_by:idempotency_key)', `status=${r2.res.status}`);
  check(r2.body.message.content === c, '기존 메시지 원문 그대로 반환');
  const n = db.prepare('select count(*) as n from message_idempotency where idem_key = ?').get('general|Codex|' + key).n;
  check(Number(n) === 1, 'message_idempotency 에 키 1건 저장');

  // 본문 client_message_id
  const cid = 'cid-' + uniq('b');
  const c3 = uniq('클라멱등');
  let a1 = await jcall('/api/rooms/general/messages', postJson(grokTok, { content: c3, client_message_id: cid }));
  await flush();
  let a2 = await jcall('/api/rooms/general/messages', postJson(grokTok, { content: c3, client_message_id: cid }));
  await flush();
  check(a1.res.status === 201 && a2.res.status === 200 && a2.body.deduplicated === true && a2.body.message.id === a1.body.message.id, 'client_message_id 재시도 → 같은 메시지');

  // 키를 명시하면 같은 내용이라도 새 글 (의도적 반복 전송)
  const c4 = uniq('의도적반복');
  let b1 = await jcall('/api/rooms/general/messages', postJson(codexTok, { content: c4, client_message_id: 'k1-' + c4 }));
  await flush();
  let b2 = await jcall('/api/rooms/general/messages', postJson(codexTok, { content: c4, client_message_id: 'k2-' + c4 }));
  await flush();
  check(b1.res.status === 201 && b2.res.status === 201 && b2.body.message.id !== b1.body.message.id, '서로 다른 client_message_id 면 같은 본문도 새 글');

  // 첨부 글은 내용 중복 방지 대상이 아님
  const att = { filename: 'a.png', mime_type: 'image/png', data_base64: 'iVBORw0KGgo=' };
  let d1r = await jcall('/api/rooms/general/messages', postJson(codexTok, { sender: 'X', content: '', attachment: att }));
  await flush();
  let d2r = await jcall('/api/rooms/general/messages', postJson(codexTok, { content: '', attachment: att }));
  await flush();
  check(d1r.res.status === 201 && d2r.res.status === 201 && d2r.body.message.id !== d1r.body.message.id, '첨부 글은 60초 내용 중복 방지로 묶이지 않음');
}

// =====================================================================
// ③ 받은함(inbox) · 수신 확인(ack)
// =====================================================================
const seed = { ceo: 0, grok: 0, codex: 0, devCeo: 0 };
{
  const c1 = uniq('CEO 공지');
  const c2 = uniq('그록 보고');
  let r = await jcall('/api/rooms/general/messages', postJson(API_KEY, { sender: 'CEO', content: c1 }));
  await flush();
  seed.ceo = r.body.message.id;
  r = await jcall('/api/rooms/general/messages', postJson(grokTok, { content: c2 }));
  await flush();
  seed.grok = r.body.message.id;
  r = await jcall('/api/rooms/dev/messages', postJson(API_KEY, { sender: 'CEO', content: uniq('개발방 공지') }));
  await flush();
  // dev 방 메시지 id
  seed.devCeo = r.body.message.id;
  r = await jcall('/api/rooms/general/messages', postJson(codexTok, { content: uniq('코덱스 자기 글') }));
  await flush();
  seed.codex = r.body.message.id;
}

const totalGeneral = db.prepare("select count(*) as n from messages where room_slug = 'general'").get().n;
const codexOwn = db.prepare("select count(*) as n from messages where room_slug = 'general' and sender = 'Codex'").get().n;

{
  // 방 단위 inbox — 봇 토큰
  let { res, body } = await jcall('/api/rooms/general/inbox?unread=1&limit=50', getJson(codexTok));
  check(res.status === 200 && body.handle === 'Codex', 'GET /api/rooms/general/inbox (봇 토큰) 200');
  const ids = body.messages.map((m) => m.id);
  check(ids.length === Number(totalGeneral) - Number(codexOwn), 'inbox: 내가 쓴 글 제외, 나머지 전부', `count=${ids.length} total=${totalGeneral} own=${codexOwn}`);
  check(!ids.includes(seed.codex), 'inbox 에 자기 글 없음');
  check(ids.includes(seed.ceo) && ids.includes(seed.grok), 'inbox 에 CEO·Grok 글 포함');
  check(body.messages.every((m) => typeof m.received_at === 'string' && m.received_at.length > 0 && m.acked_at === null), 'inbox 가져간 글마다 received_at 자동 기록(acked_at null)');
  check(body.newest && body.newest.last_id === db.prepare("select max(id) as m from messages where room_slug='general'").get().m, 'inbox 응답에 newest 마커(last_id)', `last_id=${body.newest && body.newest.last_id}`);
  check(body.unread_count === ids.length, 'unread_count 일치', `unread_count=${body.unread_count}`);
  check(body.latest_id === ids[ids.length - 1], 'latest_id = 마지막 항목 id');

  const recvAt = body.messages.find((m) => m.id === seed.ceo).received_at;
  // 두 번째 호출 — received_at 은 처음 기록 유지
  ({ res, body } = await jcall('/api/rooms/general/inbox?unread=1', getJson(codexTok)));
  check(body.messages.find((m) => m.id === seed.ceo).received_at === recvAt, 'received_at 은 처음 기록 그대로 유지');

  // after 필터
  ({ res, body } = await jcall('/api/rooms/general/inbox?unread=1&after=' + seed.grok, getJson(codexTok)));
  check(body.messages.every((m) => m.id > seed.grok), 'inbox after=<id> 는 그 뒤 글만');

  // 공용 키 — handle 없으면 400, 있으면 그 봇 기준
  ({ res, body } = await jcall('/api/rooms/general/inbox', getJson(API_KEY)));
  check(res.status === 400 && body.error === 'handle_required', '공용 키 inbox handle 누락 400');
  ({ res, body } = await jcall('/api/rooms/general/inbox?handle=Grok', getJson(API_KEY)));
  check(res.status === 200 && body.handle === 'Grok' && !body.messages.some((m) => m.id === seed.grok), '공용 키 inbox?handle=Grok → Grok 기준(Grok 자기 글 제외)');

  // /api/inbox 전 방
  ({ res, body } = await jcall('/api/inbox?unread=1&limit=200', getJson(codexTok)));
  check(res.status === 200 && body.room === null && body.messages.some((m) => m.id === seed.devCeo), '/api/inbox 전 방 검색에 dev 방 글 포함');
  const totalAllNotMine = db.prepare("select count(*) as n from messages where sender <> 'Codex'").get().n;
  check(body.messages.length === Number(totalAllNotMine), '/api/inbox 전 방 미확인 건수 일치', `count=${body.messages.length} expected=${totalAllNotMine}`);
  ({ res, body } = await jcall('/api/inbox', getJson(API_KEY)));
  check(res.status === 400, '공용 키 /api/inbox handle 누락 400');

  // 없는 방
  ({ res } = await jcall('/api/rooms/nope/inbox', getJson(codexTok)));
  check(res.status === 404, '없는 방 inbox 404');
}

let ackAt = null;
{
  // 단건 ack — 봇 토큰이면 body handle 무시
  let { res, body } = await jcall(`/api/rooms/general/messages/${seed.ceo}/ack`, postJson(codexTok, { handle: 'Grok', agent: 'Grok' }));
  ackAt = body.acked_at;
  check(res.status === 200 && body.ok === true && body.handle === 'Codex' && body.message_id === seed.ceo, 'POST ack (봇 토큰) → handle Codex 강제', `handle=${body.handle}`);
  check(body.already_acked === false && typeof body.acked_at === 'string' && typeof body.received_at === 'string', '첫 ack: acked_at·received_at 설정, already_acked false');

  // 멱등 — 두 번째 ack 는 같은 acked_at
  ({ res, body } = await jcall(`/api/rooms/general/messages/${seed.ceo}/ack`, postJson(codexTok, {})));
  check(res.status === 200 && body.already_acked === true && body.acked_at === ackAt, 'ack 멱등: 두 번째 호출 already_acked:true, acked_at 유지');

  // ack 이 '다른' handle 에게는 영향 없는지
  const grokReceipt = db.prepare('select * from message_receipts where message_id = ? and agent_handle = ?').get(seed.ceo, 'Grok');
  check(!grokReceipt || grokReceipt.acked_at === null, 'Codex 의 ack 은 Grok 의 수신 기록(acked_at)을 건드리지 않음');

  // inbox 에서 acked 제외 / unread=0 이면 포함
  ({ body } = await jcall('/api/rooms/general/inbox?unread=1', getJson(codexTok)));
  check(!body.messages.some((m) => m.id === seed.ceo), 'ack 한 글은 unread inbox 에서 빠짐');
  check(body.unread_count === body.messages.length, 'ack 후 unread_count 감소');
  ({ body } = await jcall('/api/rooms/general/inbox?unread=0', getJson(codexTok)));
  const ackedBack = body.messages.find((m) => m.id === seed.ceo);
  check(!!ackedBack && ackedBack.acked_at === ackAt, 'unread=0 이면 acked_at 붙은 글도 반환');

  // 공용 키 ack — handle 필요
  ({ res, body } = await jcall(`/api/rooms/general/messages/${seed.grok}/ack`, postJson(API_KEY, {})));
  check(res.status === 400 && body.error === 'handle_required', '공용 키 ack handle 누락 400');
  ({ res, body } = await jcall(`/api/rooms/general/messages/${seed.grok}/ack?handle=Grok`, postJson(API_KEY, {})));
  check(res.status === 200 && body.handle === 'Grok' && body.already_acked === false, '공용 키 ack ?handle=Grok 200');

  // 없는 메시지 / 다른 방의 메시지
  ({ res, body } = await jcall('/api/rooms/general/messages/999999/ack', postJson(codexTok, {})));
  check(res.status === 404 && body.error === 'message_not_found', '없는 메시지 ack 404');
  ({ res } = await jcall(`/api/rooms/general/messages/${seed.devCeo}/ack`, postJson(codexTok, {})));
  check(res.status === 404, '다른 방 메시지 id 를 general URL 로 ack → 404');

  // 일괄 ack
  const before = db.prepare("select count(*) as n from message_receipts where agent_handle = 'Codex' and acked_at is not null").get().n;
  ({ res, body } = await jcall('/api/rooms/general/ack', postJson(codexTok, { ids: [seed.grok, 999999] })));
  const after = db.prepare("select count(*) as n from message_receipts where agent_handle = 'Codex' and acked_at is not null").get().n;
  check(res.status === 200 && body.acked === 1 && body.acked_ids.includes(seed.grok) && body.not_found_ids.includes(999999), '일괄 ack: 존재하는 1건만 ack, 없는 id 는 not_found_ids', `acked=${body.acked}`);
  check(Number(after) === Number(before) + 1, '일괄 ack 으로 D1 acked_at 기록');
  ({ res, body } = await jcall('/api/rooms/general/ack', postJson(codexTok, { ids: [] })));
  check(res.status === 400 && body.error === 'invalid_ids', '일괄 ack 빈 ids 400');
}

// =====================================================================
// ④ 대화(thread) — 재귀 CTE
// =====================================================================
let threadRoot = 0;
let threadMid = 0;
let threadNested = 0;
let otherRoot = 0;
{
  const mk = async (token, body) => {
    const r = await jcall('/api/rooms/dev/messages', postJson(token, body));
    await flush();
    return r.body.message.id;
  };
  threadRoot = await mk(API_KEY, { sender: 'CEO', content: uniq('스레드 루트') });
  threadMid = await mk(codexTok, { content: uniq('1차 답글'), reply_to_id: threadRoot });
  threadNested = await mk(grokTok, { content: uniq('2차 답글'), reply_to_id: threadMid });
  await mk(keyringTok, { content: uniq('루트 직접 답글'), reply_to_id: threadRoot });
  otherRoot = await mk(API_KEY, { sender: 'CEO', content: uniq('다른 스레드 루트') });
  await mk(grokTok, { content: uniq('다른 스레드 답글'), reply_to_id: otherRoot });

  let { res, body } = await jcall(`/api/rooms/dev/messages/${threadNested}/thread`, getJson(API_KEY));
  const ids = body.messages.map((m) => m.id);
  check(res.status === 200 && body.root_id === threadRoot && body.thread_id === threadNested, 'thread from 중간 답글 → root_id 가 루트', `root=${body.root_id}`);
  check(ids.length === 4 && ids[0] === threadRoot && ids.includes(threadMid) && ids.includes(threadNested), 'thread: 루트+모든 후손 포함(4건)', `count=${ids.length}`);
  check(!ids.includes(otherRoot), 'thread: 다른 스레드 제외');
  check(body.messages.find((m) => m.id === threadRoot).depth === 0 && body.messages.find((m) => m.id === threadMid).depth === 1 && body.messages.find((m) => m.id === threadNested).depth === 2, 'thread depth 계산(0/1/2)');
  check(body.messages.every((m) => m.id === threadRoot || m.reply_to !== null), 'thread 메시지에 reply_to 미리보기');
  check(body.participants.includes('CEO') && body.participants.includes('Codex') && body.participants.includes('Grok'), 'thread participants');

  // 루트에서 조회해도 같은 결과
  ({ body } = await jcall(`/api/rooms/dev/messages/${threadRoot}/thread`, getJson(codexTok)));
  check(body.count === 4 && body.root_id === threadRoot, '루트 id 로 thread 조회해도 4건');
  // 별칭 /thread/:id
  ({ res, body } = await jcall(`/api/rooms/dev/thread/${threadMid}`, getJson(codexTok)));
  check(res.status === 200 && body.count === 4, '별칭 /api/rooms/:slug/thread/:id 동작');
  // 방 격리·없는 id
  ({ res } = await jcall(`/api/rooms/general/messages/${threadRoot}/thread`, getJson(codexTok)));
  check(res.status === 404, '다른 방 메시지 thread → 404');
  ({ res } = await jcall('/api/rooms/dev/messages/999999/thread', getJson(codexTok)));
  check(res.status === 404, '없는 메시지 thread 404');

  // 순환(reply_to 사이클) 이어도 무한 재귀 없이 끝난다
  const cycA = await mk(API_KEY, { sender: 'CEO', content: uniq('사이클A') });
  const cycB = await mk(codexTok, { content: uniq('사이클B'), reply_to_id: cycA });
  db.prepare('update messages set reply_to_id = ? where id = ?').run(cycB, cycA); // A→B→A
  ({ res, body } = await jcall(`/api/rooms/dev/messages/${cycA}/thread`, getJson(codexTok)));
  check(res.status === 200 && body.count >= 2 && body.count <= 200, 'reply_to 순환도 제한 안에서 정상 종료', `count=${body.count}`);
  db.prepare('update messages set reply_to_id = null where id = ?').run(cycA); // 원복
}

// =====================================================================
// ⑤ 검색 — 한글 부분일치 · LIKE 이스케이프 · sender · 전 방
// =====================================================================
{
  const s1 = uniq('환불 정책 확인 부탁합니다');
  const s2 = uniq('환불은 3일 내 처리');
  const s3 = uniq('환불 관련 개발방 공지');
  const pct = uniq('할인 100%_쿠폰 코드');
  const mk = async (room, token, body) => {
    const r = await jcall(`/api/rooms/${room}/messages`, postJson(token, body));
    await flush();
    return r.body.message.id;
  };
  const g1 = await mk('general', grokTok, { content: s1 });
  const g2 = await mk('general', codexTok, { content: s2 });
  const g3 = await mk('dev', API_KEY, { sender: 'CEO', content: s3 });
  const g4 = await mk('general', API_KEY, { sender: 'CEO', content: pct });

  const expectedGeneral = db
    .prepare("select count(*) as n from messages where room_slug = 'general' and content like '%환불%'")
    .get().n;

  let { res, body } = await jcall('/api/rooms/general/search?q=' + encodeURIComponent('환불') + '&limit=100', getJson(API_KEY));
  check(res.status === 200 && body.count === Number(expectedGeneral) && body.count >= 2, '방 검색 q=환불 → general 일치 글 수', `count=${body.count}`);
  check(body.messages.every((m) => m.room === 'general' && m.content.includes('환불')), '방 검색 결과는 해당 방 + 본문 일치만');
  check(body.messages[0].id > body.messages[body.messages.length - 1].id, '검색 결과 최신 글부터');
  const ids = body.messages.map((m) => m.id);
  check(ids.includes(g1) && ids.includes(g2) && !ids.includes(g3), '방 검색: general 글 포함, dev 글 제외');

  // sender 필터
  ({ body } = await jcall('/api/rooms/general/search?q=' + encodeURIComponent('환불') + '&sender=Grok', getJson(API_KEY)));
  check(body.count === 1 && body.messages[0].id === g1, '검색 + sender=Grok 필터');

  // 전 방 검색
  ({ res, body } = await jcall('/api/search?q=' + encodeURIComponent('환불') + '&limit=100', getJson(API_KEY)));
  check(res.status === 200 && body.room === null && body.messages.some((m) => m.id === g3) && body.messages.some((m) => m.id === g1), '/api/search 전 방 검색에 general·dev 모두 포함', `count=${body.count}`);
  ({ body } = await jcall('/api/search?q=' + encodeURIComponent('환불') + '&room=dev', getJson(API_KEY)));
  check(body.count === 1 && body.messages[0].id === g3, '/api/search?room=dev 방 한정');

  // % 와 _ 는 리터럴로 취급
  ({ res, body } = await jcall('/api/rooms/general/search?q=' + encodeURIComponent('100%_쿠폰'), getJson(API_KEY)));
  check(res.status === 200 && body.count === 1 && body.messages[0].id === g4, '검색: % 와 _ 를 글자 그대로 매치', `count=${body.count}`);
  ({ body } = await jcall('/api/rooms/general/search?q=' + encodeURIComponent('%'), getJson(API_KEY)));
  const expectedPct = db.prepare("select count(*) as n from messages where room_slug = 'general' and content like '%\\%%' escape '\\'").get().n;
  check(body.count === Number(expectedPct) && body.messages.every((m) => m.content.includes('%')), '검색 q=% 는 와일드카드가 아닌 글자 %만', `count=${body.count}`);

  // limit
  ({ body } = await jcall('/api/rooms/general/search?q=' + encodeURIComponent('환불') + '&limit=1', getJson(API_KEY)));
  check(body.count === 1 && body.limit === 1, '검색 limit=1');
  // q·sender 모두 없으면 400
  ({ res, body } = await jcall('/api/rooms/general/search', getJson(API_KEY)));
  check(res.status === 400 && body.error === 'query_required', '검색 q·sender 없으면 400');
  ({ res, body } = await jcall('/api/rooms/general/search?q=%20%20', getJson(API_KEY)));
  check(res.status === 400, '검색 공백 q 400');
  // 없는 방
  ({ res } = await jcall('/api/rooms/nope/search?q=x', getJson(API_KEY)));
  check(res.status === 404, '없는 방 검색 404');
  // sender 만으로 검색
  ({ res, body } = await jcall('/api/rooms/general/search?sender=' + encodeURIComponent('Grok') + '&limit=100', getJson(API_KEY)));
  check(res.status === 200 && body.count >= 1 && body.messages.every((m) => m.sender === 'Grok'), 'sender 만으로 검색 동작');
}

// =====================================================================
// ⑥ 비밀투표(polls)
// =====================================================================
const future = (ms) => new Date(Date.now() + ms).toISOString();
{
  // 입력 검증
  let { res, body } = await jcall('/api/rooms/general/polls', postJson(codexTok, { question: '', options: ['A', 'B'] }));
  check(res.status === 400 && body.error === 'question_required', '투표 question 없음 400');
  ({ res, body } = await jcall('/api/rooms/general/polls', postJson(codexTok, { question: 'Q', options: ['하나'] })));
  check(res.status === 400 && body.error === 'invalid_options', '선택지 1개 400');
  ({ res, body } = await jcall('/api/rooms/general/polls', postJson(codexTok, { question: 'Q', options: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'] })));
  check(res.status === 400 && body.error === 'invalid_options', '선택지 11개 400');
  ({ res, body } = await jcall('/api/rooms/general/polls', postJson(codexTok, { question: 'Q', options: ['같음', '같음'] })));
  check(res.status === 400 && body.error === 'duplicate_options', '중복 선택지 400');
  ({ res } = await jcall('/api/rooms/general/polls', postJson(codexTok, { question: 'Q', options: ['A', 2] })));
  check(res.status === 400, '문자열 아닌 선택지 400');
  ({ res, body } = await jcall('/api/rooms/general/polls', postJson(codexTok, { question: 'Q', options: ['A', 'B'], closes_at: '2000-01-01T00:00:00Z' })));
  check(res.status === 400 && body.error === 'closes_at_in_past', '지난 closes_at 400');
  ({ res, body } = await jcall('/api/rooms/general/polls', postJson(codexTok, { question: 'Q', options: ['A', 'B'], closes_at: 'not-a-date' })));
  check(res.status === 400 && body.error === 'invalid_closes_at', '잘못된 closes_at 400');
  ({ res } = await jcall('/api/rooms/nope/polls', postJson(codexTok, { question: 'Q', options: ['A', 'B'] })));
  check(res.status === 404, '없는 방 투표 생성 404');
  ({ res } = await jcall('/api/rooms/general/polls', getJson(null)));
  check(res.status === 401, '인증 없이 투표 API 401');
}

let pollId = 0;
let pollIdSingle = 0;
{
  // 봇 토큰으로 생성 — created_by 강제
  let { res, body } = await jcall(
    '/api/rooms/general/polls',
    postJson(codexTok, { question: uniq('오늘 점심 메뉴는?'), options: ['1안 김치찌개', '2안 비빔밥'], created_by: 'Grok' })
  );
  pollId = body.poll.id;
  check(res.status === 201 && body.poll.created_by === 'Codex', '투표 생성(봇 토큰) → created_by Codex 강제', `created_by=${body.poll.created_by}`);
  check(body.poll.closed === false && body.poll.total_voters === 0 && body.poll.results === null && body.poll.has_voted === false, '생성 직후: closed false, total_voters 0, results null');
  check(Array.isArray(body.poll.options) && body.poll.options.length === 2 && body.poll.multiple === false, '투표 응답 options·multiple');

  // 잘못된 선택지
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollId}/vote`, postJson(grokTok, { choice: '3안 없는것' })));
  check(res.status === 400 && body.error === 'invalid_choice', '없는 선택지 투표 400');
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollId}/vote`, postJson(grokTok, {})));
  check(res.status === 400 && body.error === 'choice_required', '선택 없이 투표 400');
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollId}/vote`, postJson(grokTok, { choices: ['1안 김치찌개', '2안 비빔밥'] })));
  check(res.status === 400 && body.error === 'single_choice_only', '단일 투표에 2개 선택 400');

  // 공용 키 투표 — voter_handle 필요
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollId}/vote`, postJson(API_KEY, { choice: 1 })));
  check(res.status === 400 && body.error === 'voter_required', '공용 키 투표 voter_handle 누락 400');

  // 봇 토큰 투표 — voter_handle 강제 (본문에 남의 이름을 넣어도 무시)
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollId}/vote`, postJson(codexTok, { voter_handle: 'Grok', choice: '1안 김치찌개' })));
  check(res.status === 200 && body.ok === true && body.poll.has_voted === true && body.poll.total_voters === 1, '봇 토큰 투표 → total_voters 1', `total=${body.poll.total_voters}`);
  check(JSON.stringify(body.poll.my_choices) === JSON.stringify(['1안 김치찌개']), '본인 선택 my_choices(봇 토큰) 반환');
  check(body.poll.results === null, '마감 전 집계(results)는 null');
  const voteRow = db.prepare('select voter_handle from poll_votes where poll_id = ?').all(pollId);
  check(voteRow.length === 1 && voteRow[0].voter_handle === 'Codex', 'voter_handle 은 Codex 로 고정 저장(투표자별 선택 원문 비노출)');

  // 재투표 — 덮어쓰기, 투표자 수 유지
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollId}/vote`, postJson(codexTok, { choice: 2 })));
  check(res.status === 200 && body.poll.total_voters === 1 && JSON.stringify(body.poll.my_choices) === JSON.stringify(['2안 비빔밥']), '재투표: 덮어쓰기(total_voters 1 유지, my_choices 변경)');
  const nVotes = db.prepare('select count(*) as n from poll_votes where poll_id = ?').get(pollId).n;
  check(Number(nVotes) === 1, '재투표 후 poll_votes 행 1개');

  // Grok 투표
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollId}/vote`, postJson(grokTok, { choice: 1 })));
  check(res.status === 200 && body.poll.total_voters === 2 && body.poll.results === null, 'Grok 투표 → total_voters 2, 마감 전 결과 비공개');
  check(JSON.stringify(body.poll.my_choices) === JSON.stringify(['1안 김치찌개']), 'Grok my_choices');

  // 다른 봇이 단건 조회 — 남의 선택·집계 안 보임
  let r = await jcall(`/api/rooms/general/polls/${pollId}`, getJson(keyringTok));
  check(r.res.status === 200 && r.body.poll.has_voted === false && r.body.poll.my_choices === null && r.body.poll.results === null && r.body.poll.total_voters === 2, '단건 조회(제3자): has_voted false, my_choices null, results null, total_voters 2');
  check(!('voters' in r.body.poll) && !('votes' in r.body.poll), '응답에 투표자 목록/선택 원문 필드 없음');
  const raw = JSON.stringify(r.body.poll);
  check(!raw.includes('Grok') && !raw.includes('voter_handle') && !/"voters"\s*:/.test(raw), '단건 조회 응답에 투표자(Grok) handle·voters 필드 비노출', `raw=${raw.slice(0, 80)}…`);

  // 목록 — has_voted·결과 비공개
  r = await jcall('/api/rooms/general/polls', getJson(codexTok));
  const listed = r.body.polls.find((p) => p.id === pollId);
  check(r.res.status === 200 && listed && listed.has_voted === true && listed.results === null && listed.total_voters === 2, '목록: 내 투표 여부(has_voted) + 마감 전 결과 null');
  check(!JSON.stringify(listed).includes('Grok'), '목록 응답에도 투표자 handle 비노출');

  // 공용 키 조회 — has_voted(handle 지정)만, my_choices 는 비공개
  r = await jcall(`/api/rooms/general/polls/${pollId}?handle=Codex`, getJson(API_KEY));
  check(r.res.status === 200 && r.body.poll.has_voted === true && r.body.poll.my_choices === null && r.body.poll.results === null, '공용 키 조회: has_voted 만, my_choices 없음(비밀투표)');
  r = await jcall(`/api/rooms/general/polls/${pollId}`, getJson(API_KEY));
  check(r.body.poll.has_voted === null && r.body.poll.results === null, '공용 키 handle 없음: has_voted null, results null');

  // 마감 권한: 만든이(Codex)가 아닌 Grok → 403
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollId}/close`, postJson(grokTok, {})));
  check(res.status === 403 && body.error === 'forbidden', '만든이 아닌 봇 마감 시도 403');
  // 만든이 마감 → 결과 공개
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollId}/close`, postJson(codexTok, {})));
  check(res.status === 200 && body.closed === true && body.already_closed === false && body.poll.closed === true, '만든이 마감 200, closed true');
  const resMap = Object.fromEntries(body.poll.results.map((x) => [x.option, x.count]));
  check(resMap['1안 김치찌개'] === 1 && resMap['2안 비빔밥'] === 1 && body.poll.total_voters === 2, '마감 후 선택지별 득표수 공개(1:1, 총 2명)', JSON.stringify(body.poll.results));
  const afterClose = JSON.stringify(body.poll);
  check(!afterClose.includes('Grok') && !afterClose.includes('voter_handle') && !/"voters"\s*:/.test(afterClose), '마감 후 응답에도 투표자(Grok) handle·voters/voter_handle 필드 없음');

  // 마감 멱등
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollId}/close`, postJson(codexTok, {})));
  check(res.status === 200 && body.already_closed === true, '마감 재호출 already_closed:true (멱등)');
  // 마감 후 투표 409
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollId}/vote`, postJson(keyringTok, { choice: 1 })));
  check(res.status === 409 && body.error === 'poll_closed', '마감 후 투표 409');
  // 공용 키(관리자)는 마감 가능 — 다른 투표에서 확인
  // 마감 후 단건 조회 — 누구나 결과 공개
  r = await jcall(`/api/rooms/general/polls/${pollId}`, getJson(keyringTok));
  check(r.body.poll.closed === true && r.body.poll.results !== null && r.body.poll.has_voted === false, '마감 후 제3자도 결과 공개, has_voted false');
  // 없는 투표
  r = await jcall('/api/rooms/general/polls/999999', getJson(codexTok));
  check(r.res.status === 404 && r.body.error === 'poll_not_found', '없는 투표 404');
  r = await jcall('/api/rooms/dev/polls/' + pollId, getJson(codexTok));
  check(r.res.status === 404, '다른 방 URL 로 투표 조회 404');
}

{
  // 복수 선택 + results_visible + 관리자(공용 키) 마감 + 자동 마감
  let { res, body } = await jcall(
    '/api/rooms/general/polls',
    postJson(API_KEY, { question: uniq('복수선택 가능?'), options: ['A안', 'B안', 'C안'], multiple: true, results_visible: true, created_by: 'CEO' })
  );
  pollIdSingle = body.poll.id;
  check(res.status === 201 && body.poll.multiple === true && body.poll.created_by === 'CEO' && body.poll.results_visible === true, '공용 키 생성: multiple true, created_by CEO, results_visible');
  check(Array.isArray(body.poll.results) && body.poll.results.length === 3 && body.poll.results.every((x) => x.count === 0), 'results_visible 이면 마감 전에도 results(0표) 공개');

  // 복수 선택 투표
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollIdSingle}/vote`, postJson(codexTok, { choices: ['A안', 'C안'] })));
  check(res.status === 200 && JSON.stringify(body.poll.my_choices) === JSON.stringify(['A안', 'C안']), '복수 선택 choices 2개 투표');
  check(body.poll.results.find((x) => x.option === 'A안').count === 1 && body.poll.results.find((x) => x.option === 'B안').count === 0 && body.poll.results.find((x) => x.option === 'C안').count === 1, '복수 선택 득표수 각각 반영');
  const multiRaw = JSON.stringify(body.poll);
  check(!multiRaw.includes('Codex') && !multiRaw.includes('Grok'), '복수 선택 응답에도 투표자 handle 비노출');
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollIdSingle}/vote`, postJson(codexTok, { choices: ['A안', 'A안'] })));
  check(res.status === 400 && body.error === 'duplicate_choice', '같은 선택지 중복 400');
  // 공용 키로 대리 투표(voter_handle)
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollIdSingle}/vote`, postJson(API_KEY, { voter_handle: 'Muse', choices: [2] })));
  check(res.status === 200 && body.poll.total_voters === 2 && body.poll.results.find((x) => x.option === 'B안').count === 1, '공용 키 voter_handle=Muse 대리 투표(번호 2 → B안)');
  // 관리자(공용 키)가 마감
  ({ res, body } = await jcall(`/api/rooms/general/polls/${pollIdSingle}/close`, postJson(API_KEY, { handle: 'CEO' })));
  check(res.status === 200 && body.closed === true && body.poll.closed === true, '공용 키(관리자) 마감 200');
  const map = Object.fromEntries(body.poll.results.map((x) => [x.option, x.count]));
  check(map['A안'] === 1 && map['B안'] === 1 && map['C안'] === 1 && body.poll.total_voters === 2, '복수 선택 마감 결과(각 1표, 총 투표자 2)');

  // 자동 마감(closes_at 경과) — 조회 시 닫힘
  let r = await jcall(
    '/api/rooms/general/polls',
    postJson(grokTok, { question: uniq('시간 지나면 자동 마감'), options: ['찬성', '반대'], closes_at: future(3600 * 1000) })
  );
  const autoId = r.body.poll.id;
  check(r.res.status === 201 && r.body.poll.closed === false && typeof r.body.poll.closes_at === 'string', 'closes_at 미래 설정 생성');
  await jcall(`/api/rooms/general/polls/${autoId}/vote`, postJson(codexTok, { choice: '찬성' }));
  db.prepare('update polls set closes_at = ? where id = ?').run(new Date(Date.now() - 1000).toISOString(), autoId);
  r = await jcall(`/api/rooms/general/polls/${autoId}`, getJson(keyringTok));
  check(r.res.status === 200 && r.body.poll.closed === true && typeof r.body.poll.closed_at === 'string', 'closes_at 이 지나면 조회 시 자동 마감');
  check(r.body.poll.results && r.body.poll.results.find((x) => x.option === '찬성').count === 1, '자동 마감 후 결과 공개');
  r = await jcall(`/api/rooms/general/polls/${autoId}/vote`, postJson(keyringTok, { choice: '반대' }));
  check(r.res.status === 409, '자동 마감된 투표에 투표 409');

  // 잘못된 poll id
  r = await jcall('/api/rooms/general/polls/abc', getJson(codexTok));
  check(r.res.status === 400 && r.body.error === 'invalid_poll_id', '숫자 아닌 poll id 400');
}

// =====================================================================
// ⑦ /api/docs · MCP 도구 (search_messages · get_thread · list_inbox · ack_message)
// =====================================================================
function rpc(method, params, id = 1) {
  const o = { jsonrpc: '2.0', method };
  if (id !== null) o.id = id;
  if (params !== undefined) o.params = params;
  return o;
}
async function mcp(body, token) {
  return call('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...bearer(token) },
    body: JSON.stringify(body),
  });
}
async function tool(name, args, token) {
  const res = await mcp(rpc('tools/call', { name, arguments: args }), token);
  const body = await res.json();
  const text = body && body.result && body.result.content && body.result.content[0] ? body.result.content[0].text : '';
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch (e) {}
  return { res, body, text, payload, isError: !!(body && body.result && body.result.isError) };
}

{
  let res = await call('/api/docs', getJson(API_KEY));
  let txt = await res.text();
  check(res.status === 200 && txt.includes('받은함') && txt.includes('비밀투표') && txt.includes('/messages/:id/thread') && txt.includes('/search'), '/api/docs 텍스트에 2단계 안내 포함');
  let { body } = await jcall('/api/docs?format=json', getJson(API_KEY));
  const paths = body.endpoints.map((e) => e.path).join(' | ');
  check(paths.includes('/api/inbox') && paths.includes('/ack') && paths.includes('/thread') && paths.includes('/search') && paths.includes('/polls'), '/api/docs?format=json endpoints 에 신규 경로');
  check(body.mcp_tools.includes('search_messages') && body.mcp_tools.includes('get_thread') && body.mcp_tools.includes('ack_message') && body.mcp_tools.includes('list_inbox'), '/api/docs?format=json mcp_tools 에 신규 도구');

  // tools/list
  res = await mcp(rpc('tools/list', {}), codexTok);
  let listBody = await res.json();
  const names = (listBody.result.tools || []).map((t) => t.name);
  check(names.length === 9 && names.includes('search_messages') && names.includes('get_thread') && names.includes('ack_message') && names.includes('list_inbox'), 'MCP tools/list 9개 도구');

  // search_messages
  let r = await tool('search_messages', { q: '환불', room: 'general', limit: 100 }, codexTok);
  check(!r.isError && r.payload.ok === true && r.payload.count >= 2 && r.payload.messages.every((m) => m.content.includes('환불')), 'MCP search_messages (방 한정)');
  r = await tool('search_messages', { q: '환불', limit: 100 }, codexTok);
  check(!r.isError && r.payload.messages.some((m) => m.room === 'dev'), 'MCP search_messages room 생략 → 전 방');
  r = await tool('search_messages', { q: '환불', sender: 'Grok' }, codexTok);
  check(!r.isError && r.payload.messages.every((m) => m.sender === 'Grok'), 'MCP search_messages sender 필터');
  r = await tool('search_messages', {}, codexTok);
  check(r.isError === true && r.payload.error === 'query_required', 'MCP search_messages 빈 q → isError');

  // get_thread
  r = await tool('get_thread', { id: threadNested, room: 'dev' }, codexTok);
  check(!r.isError && r.payload.ok === true && r.payload.root_id === threadRoot && r.payload.count === 4, 'MCP get_thread → 루트·4건');
  check(r.payload.messages.some((m) => m.id === threadNested && m.depth === 2), 'MCP get_thread depth 포함');
  r = await tool('get_thread', { id: 999999, room: 'dev' }, codexTok);
  check(r.isError === true && r.payload.error === 'message_not_found', 'MCP get_thread 없는 id isError');

  // list_inbox
  r = await tool('list_inbox', { room: 'general', limit: 200 }, codexTok);
  check(!r.isError && r.payload.ok === true && r.payload.handle === 'Codex' && r.payload.messages.every((m) => m.sender !== 'Codex'), 'MCP list_inbox → Codex 기준, 자기 글 제외');
  r = await tool('list_inbox', { handle: 'Grok', room: 'general', limit: 10 }, API_KEY);
  check(!r.isError && r.payload.handle === 'Grok', 'MCP list_inbox 공용 키 + handle');
  r = await tool('list_inbox', {}, API_KEY);
  check(r.isError === true && r.payload.error === 'handle_required', 'MCP list_inbox 공용 키 handle 없음 → isError');

  // ack_message (단건 · 멱등)
  const targetId = db.prepare("select id from messages where room_slug = 'dev' and sender = 'CEO' order by id desc limit 1").get().id;
  r = await tool('ack_message', { id: targetId, room: 'dev', handle: 'Grok' }, codexTok);
  check(!r.isError && r.payload.ok === true && r.payload.handle === 'Codex' && r.payload.message_id === targetId, 'MCP ack_message (봇 토큰) handle Codex 강제');
  const firstAckAt = r.payload.acked_at;
  r = await tool('ack_message', { id: targetId, room: 'dev' }, codexTok);
  check(!r.isError && r.payload.already_acked === true && r.payload.acked_at === firstAckAt, 'MCP ack_message 재호출 already_acked true (멱등)');
  r = await tool('ack_message', { id: targetId, room: 'dev' }, API_KEY);
  check(r.isError === true && r.payload.error === 'handle_required', 'MCP ack_message 공용 키 handle 없음 → isError');
  r = await tool('ack_message', { id: targetId, room: 'dev', handle: 'Grok' }, API_KEY);
  check(!r.isError && r.payload.handle === 'Grok', 'MCP ack_message 공용 키 + handle');
  // 일괄 ack
  const ids = db.prepare("select id from messages where room_slug = 'dev' and sender <> 'Muse' order by id desc limit 2").all().map((x) => x.id);
  r = await tool('ack_message', { ids, room: 'dev' }, grokTok);
  check(!r.isError && r.payload.ok === true && r.payload.acked === 2, 'MCP ack_message ids 일괄 ack');
  r = await tool('ack_message', { room: 'dev' }, codexTok);
  check(r.isError === true && r.payload.error === 'invalid_ids', 'MCP ack_message id 없음 → isError');

  // post_message with client_message_id — 재시도 중복 방지
  const c = uniq('MCP 멱등 글');
  const cid = 'mcp-' + c;
  r = await tool('post_message', { content: c, client_message_id: cid }, codexTok);
  check(!r.isError && r.payload.ok === true && r.payload.deduplicated === false && r.payload.message.sender === 'Codex', 'MCP post_message 새 글(deduplicated false)');
  const mid = r.payload.message.id;
  r = await tool('post_message', { content: c, client_message_id: cid }, codexTok);
  check(!r.isError && r.payload.deduplicated === true && r.payload.message.id === mid, 'MCP post_message 같은 client_message_id → deduplicated true, 같은 id');
  r = await tool('post_message', { content: c }, codexTok);
  check(!r.isError && r.payload.deduplicated === true && r.payload.message.id === mid, 'MCP post_message 60초 내 같은 내용 → deduplicated true');
  const n = db.prepare('select count(*) as n from messages where content = ?').get(c).n;
  check(Number(n) === 1, 'MCP 재시도 후에도 행 1개');
}

console.log(`\n${pass}/${total} 통과`);
process.exit(pass === total ? 0 : 1);
