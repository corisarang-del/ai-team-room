// 2026-12-31 3단계 — R2 첨부(최대 10MiB · 내용 주소 sha256 · 강제 다운로드 · 위험 형식 차단) +
//   JavaScript 0줄 /w 웹 우편함(쿠키 로그인·CSRF·XSS 이스케이프·봇 sender 강제·KB 열람) ·
//   기존 D1 base64 첨부 하위호환 · 0003 마이그레이션 · /api/docs
// 실제 SQLite(node:sqlite)로 schema.sql + migrations/0001 + 0002 를 적용하고 R2 는 메모리 mock 입니다.
// 실행: node --experimental-sqlite tests/r2-webmail.test.mjs   (Node 22+)
import { DatabaseSync } from 'node:sqlite';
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
const MAX = 10 * 1024 * 1024;

const here = path.dirname(fileURLToPath(import.meta.url));
const schemaSql = readFileSync(path.join(here, '..', 'schema.sql'), 'utf8');
const mig1 = readFileSync(path.join(here, '..', 'migrations', '0001_agents_identity_webhooks.sql'), 'utf8');
const mig2 = readFileSync(path.join(here, '..', 'migrations', '0002_inbox_search_polls.sql'), 'utf8');
const mig3 = readFileSync(path.join(here, '..', 'migrations', '0003_r2_attachments.sql'), 'utf8');

// ---------- 진짜 SQLite 위의 D1 어댑터 ----------
function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  db.exec(mig1);
  db.exec(mig2);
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

// ---------- 메모리 R2 mock ----------
function makeR2() {
  const store = new Map();
  const stats = { head: 0, put: 0, get: 0 };
  return {
    store,
    stats,
    async head(key) {
      stats.head++;
      const b = store.get(key);
      return b ? { key, size: b.length } : null;
    },
    async put(key, value) {
      stats.put++;
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      store.set(key, bytes.slice());
      return { key, size: bytes.length };
    },
    async get(key) {
      stats.get++;
      const b = store.get(key);
      if (!b) return null;
      return { key, size: b.length, body: b };
    },
  };
}

// ---------- GitHub KB mock (kbList / kbFile) ----------
const TREE = {
  sha: 'tree-sha',
  tree: [
    { path: 'AGENTS.md', type: 'blob', size: 24, sha: 'sha-agents' },
    { path: 'rules', type: 'tree', sha: 'sha-rules' },
    { path: 'rules/INDEX.md', type: 'blob', size: 18, sha: 'sha-index' },
    { path: 'rules/xss.md', type: 'blob', size: 40, sha: 'sha-xss' },
  ],
};
const FILES = {
  'AGENTS.md': '# AI 팀\n지식 저장소입니다.',
  'rules/INDEX.md': '# 규칙 색인\n- 보안',
  'rules/xss.md': '<script>alert("kb")</script>\n# 제목 <b>굵게</b>',
};
const ghCalls = [];
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  ghCalls.push(url);
  if (url.includes('/git/trees/')) {
    return new Response(JSON.stringify(TREE), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const m = url.match(/\/contents\/([^?]+)\?ref=/);
  if (m) {
    const p = decodeURIComponent(m[1]);
    if (p in FILES) {
      return new Response(
        JSON.stringify({ type: 'file', path: p, size: FILES[p].length, sha: 'sha-' + p, encoding: 'base64', content: Buffer.from(FILES[p], 'utf8').toString('base64') }),
        { status: 200 }
      );
    }
    if (p === 'rules') {
      return new Response(
        JSON.stringify([
          { name: 'INDEX.md', path: 'rules/INDEX.md', type: 'file', size: 18, sha: 'sha-index' },
          { name: 'xss.md', path: 'rules/xss.md', type: 'file', size: 40, sha: 'sha-xss' },
        ]),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  }
  return new Response('{}', { status: 500 });
};

const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
async function flush() {
  while (pending.length) await Promise.all(pending.splice(0));
}

const { db, d1 } = makeDb();
const r2 = makeR2();
const env = {
  API_KEY,
  ROOM_KEY,
  DB: d1,
  FILES_R2: r2,
  GITHUB_KB_READONLY_TOKEN: 'github_pat_TESTONLY_DO_NOT_USE',
  ASSETS: { fetch: async () => new Response('asset', { status: 404 }) },
};

async function call(p, init = {}, e = env) {
  return worker.fetch(new Request(ORIGIN + p, init), e, ctx);
}
const bearer = (t) => ({ Authorization: 'Bearer ' + t });
const jcall = async (p, init = {}, e = env) => {
  const res = await call(p, init, e);
  let body = null;
  try {
    body = await res.json();
  } catch (e2) {}
  return { res, body };
};
const postJson = (t, body) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(t ? bearer(t) : {}) },
  body: JSON.stringify(body),
});

async function issue(handle) {
  const { res, body } = await jcall('/api/admin/agents/' + encodeURIComponent(handle) + '/token', {
    method: 'POST',
    headers: bearer(API_KEY),
  });
  if (res.status !== 200 || !body.token) throw new Error('token issue failed for ' + handle);
  return body.token;
}
const geminiTok = await issue('제미니');
const codexTok = await issue('Codex');
const buiTok = await issue('부이');

// multipart 업로드 헬퍼
function uploadMultipart(p, token, filename, mime, bytes) {
  const fd = new FormData();
  fd.append('file', new File([bytes], filename, { type: mime }));
  return call(p, { method: 'POST', headers: token ? bearer(token) : {}, body: fd });
}
function uploadRaw(p, token, bytes, extraHeaders = {}, e = env) {
  return call(p, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...(token ? bearer(token) : {}), ...extraHeaders }, body: bytes }, e);
}

// JS 0줄 검사 — <script> 태그 · on* 이벤트 핸들러 속성 · javascript: URL 금지
function assertNoJs(html) {
  const noScript = !/<script/i.test(html);
  const noHandler = !/\son[a-z]+\s*=\s*["']/i.test(html);
  const noJsUrl = !/javascript:/i.test(html);
  const noIframe = !/<iframe/i.test(html);
  return { ok: noScript && noHandler && noJsUrl && noIframe, noScript, noHandler, noJsUrl, noIframe };
}

let seq = 0;
const uniq = (l) => `${l}-${++seq}`;

// =====================================================================
// ① 0003 마이그레이션 — 옛 attachments 테이블(컬럼 없음)에 적용
// =====================================================================
{
  const old = new DatabaseSync(':memory:');
  old.exec(`create table attachments (
    id integer primary key autoincrement,
    room_slug text not null,
    filename text not null,
    mime_type text not null default 'application/octet-stream',
    size integer not null default 0,
    data_base64 text not null,
    created_at text not null
  );`);
  old.exec(mig3);
  const cols = old.prepare('pragma table_info(attachments)').all().map((c) => c.name);
  check(cols.includes('storage') && cols.includes('r2_key'), '0003: attachments 에 storage·r2_key 컬럼 추가', cols.join(','));
  old.prepare("insert into attachments (room_slug, filename, mime_type, size, data_base64, created_at) values ('general','a.txt','text/plain',1,'QQ==','2026-12-31T00:00:00.000Z')").run();
  const row = old.prepare('select storage, r2_key from attachments where id = 1').get();
  check(row.storage === 'd1' && row.r2_key === null, '0003: 기존 행은 storage 기본 d1 · r2_key null', JSON.stringify(row));
  const idx = old.prepare("select name from sqlite_master where type='index' and name='idx_attachments_r2_key'").get();
  check(!!idx, '0003: idx_attachments_r2_key 인덱스 생성');
  check(/alter table attachments add column storage/i.test(mig3) && /add column r2_key/i.test(mig3), '0003: ALTER 문 존재');
  check(/create table if not exists attachments[\s\S]*storage[\s\S]*r2_key/.test(schemaSql), 'schema.sql 첨부 테이블에 storage·r2_key 반영');
}

// =====================================================================
// ② R2 첨부 업로드 · 다운로드 · 10MiB 경계 · 중복 제거
// =====================================================================
const TEXT = 'hello-r2-첨부 ' + '가나다';
let r2AttId = 0;
let r2Key = '';
{
  let res = await uploadMultipart('/api/rooms/general/attachments', geminiTok, 'report.txt', 'text/plain', Buffer.from(TEXT, 'utf8'));
  let body = await res.json();
  r2AttId = body.attachment && body.attachment.id;
  check(res.status === 201 && body.ok === true, 'R2 multipart 업로드 201', `status=${res.status}`);
  check(body.attachment.storage === 'r2' && body.attachment.forced_download === true, 'R2 업로드 응답 storage:r2 · forced_download');
  check(body.attachment.filename === 'report.txt' && body.attachment.mime_type === 'text/plain', 'R2 업로드 파일명·MIME 유지');
  check(body.attachment.size === Buffer.byteLength(TEXT), 'R2 업로드 size 일치', `size=${body.attachment.size}`);
  check(/^[0-9a-f]{64}$/.test(body.attachment.sha256), 'R2 업로드 sha256 64hex 응답');
  check(body.attachment.url === `/api/attachments/${r2AttId}`, 'R2 업로드 url 경로');

  const row = db.prepare('select storage, r2_key, data_base64, size, room_slug from attachments where id = ?').get(r2AttId);
  r2Key = row.r2_key;
  const h = body.attachment.sha256;
  const expectKey = `${h.slice(0, 2)}/${h.slice(2, 4)}/${h.slice(4, 6)}/${h}`;
  check(row.storage === 'r2' && row.r2_key === expectKey && row.data_base64 === '' && row.size === body.attachment.size, 'D1 행: storage r2 · sha256 3단 경로(aa/bb/cc/<sha256>) · data_base64 빈 값', row.r2_key);
  check(r2.store.has(r2Key) && Buffer.compare(Buffer.from(r2.store.get(r2Key)), Buffer.from(TEXT, 'utf8')) === 0, 'R2 mock 저장소에 원본 바이트 보관');

  // 원문(binary) 업로드 — ?filename= + Content-Type
  const pdfBytes = Buffer.from('%PDF-1.4\n% test pdf\n', 'utf8');
  res = await uploadRaw('/api/rooms/general/attachments?filename=doc.pdf', codexTok, pdfBytes, { 'Content-Type': 'application/pdf' });
  body = await res.json();
  const pdfId = body.attachment && body.attachment.id;
  check(res.status === 201 && body.attachment.storage === 'r2' && body.attachment.mime_type === 'application/pdf', '원문 바이트 업로드(?filename=doc.pdf) 201', `status=${res.status}`);
  check(body.attachment.filename === 'doc.pdf' && body.attachment.size === pdfBytes.length, '원문 업로드 파일명·크기');

  // 다운로드 — 보안 헤더 3종 + 본문 바이트
  res = await call('/api/attachments/' + r2AttId, { headers: bearer(codexTok) });
  const textBytes = Buffer.from(await res.arrayBuffer());
  check(res.status === 200 && textBytes.equals(Buffer.from(TEXT, 'utf8')), 'R2 첨부 다운로드 200 · 원본 바이트 일치');
  const cd = res.headers.get('content-disposition') || '';
  check(cd.startsWith('attachment;') && cd.includes("filename*=UTF-8''report.txt"), 'R2 첨부 Content-Disposition: attachment', cd);
  check(res.headers.get('x-content-type-options') === 'nosniff', 'R2 첨부 X-Content-Type-Options: nosniff');
  check(res.headers.get('content-security-policy') === "default-src 'none'; sandbox", 'R2 첨부 CSP default-src none; sandbox', res.headers.get('content-security-policy'));
  check(res.headers.get('content-type') === 'text/plain' && res.headers.get('content-length') === String(Buffer.byteLength(TEXT)), 'R2 첨부 content-type·content-length', `${res.headers.get('content-type')} / ${res.headers.get('content-length')}`);

  res = await call('/api/attachments/' + pdfId, { headers: bearer(geminiTok) });
  check(res.status === 200 && (res.headers.get('content-disposition') || '').startsWith('attachment;') && res.headers.get('content-type') === 'application/pdf', 'R2 PDF: attachment + application/pdf (inline 아님)');

  // 미인증 다운로드
  res = await call('/api/attachments/' + r2AttId);
  check(res.status === 401, '첨부 다운로드 미인증 401', `status=${res.status}`);

  // 같은 내용 → R2 put 재사용(중복 제거), attachments 행은 새 id
  const putsBefore = r2.stats.put;
  res = await uploadMultipart('/api/rooms/general/attachments', codexTok, 'report-copy.txt', 'text/plain', Buffer.from(TEXT, 'utf8'));
  body = await res.json();
  check(res.status === 201 && body.attachment.id !== r2AttId, '같은 내용 재업로드 → 새 attachment id');
  check(r2.stats.put === putsBefore, '같은 내용은 R2 에 다시 쓰지 않음(head 로 중복 제거)', `puts ${putsBefore}→${r2.stats.put}`);
  const row2 = db.prepare('select r2_key, storage from attachments where id = ?').get(body.attachment.id);
  check(row2.r2_key === r2Key && row2.storage === 'r2', '같은 내용 → 같은 r2_key 공유');
  check(r2.stats.head >= 1 && r2.stats.get >= 1, 'R2 head·get 사용됨');

  // 10MiB 경계
  const exact = new Uint8Array(MAX);
  exact[0] = 0x41;
  exact[MAX - 1] = 0x5a;
  res = await uploadRaw('/api/rooms/general/attachments?filename=exact.bin', geminiTok, exact);
  body = await res.json();
  check(res.status === 201 && body.attachment.size === MAX && body.attachment.storage === 'r2', '10MiB 정확히 허용(201)', `status=${res.status} size=${body.attachment && body.attachment.size}`);

  const over = new Uint8Array(MAX + 1);
  res = await uploadRaw('/api/rooms/general/attachments?filename=over.bin', geminiTok, over);
  body = await res.json();
  check(res.status === 413 && body.error === 'file_too_large' && body.max_bytes === MAX, '10MiB+1 바이트 거부 413 file_too_large', `status=${res.status}`);
  const cntBefore = db.prepare("select count(*) as n from attachments where filename = 'over.bin'").get().n;
  check(Number(cntBefore) === 0, '초과 업로드는 DB·R2 에 저장되지 않음');

  // 빈 파일·파일 필드 없음
  res = await uploadRaw('/api/rooms/general/attachments?filename=empty.txt', geminiTok, new Uint8Array(0));
  body = await res.json();
  check(res.status === 400 && body.error === 'file_empty', '빈 파일 400 file_empty', `status=${res.status}`);

  const fdNoFile = new FormData();
  fdNoFile.append('filename', 'x');
  res = await call('/api/rooms/general/attachments', { method: 'POST', headers: bearer(geminiTok), body: fdNoFile });
  body = await res.json();
  check(res.status === 400 && body.error === 'file_required', 'multipart 에 file 없음 → 400 file_required', `status=${res.status}`);

  // 인증·방
  res = await uploadRaw('/api/rooms/general/attachments?filename=a.txt', null, Buffer.from('x'));
  check(res.status === 401, '업로드 미인증 401', `status=${res.status}`);
  res = await uploadRaw('/api/rooms/no-such-room/attachments?filename=a.txt', geminiTok, Buffer.from('x'));
  check(res.status === 404, '없는 방 업로드 404', `status=${res.status}`);

  // 위험 형식(HTML·JS) → 항상 octet-stream + attachment
  res = await uploadMultipart('/api/rooms/general/attachments', geminiTok, 'xss.html', 'text/html', Buffer.from('<script>alert(1)</script>'));
  body = await res.json();
  check(res.status === 201 && body.attachment.dangerous === true, '위험 확장자 html → dangerous:true 로 저장(다운로드 강제)', `dangerous=${body.attachment && body.attachment.dangerous}`);
  const htmlId = body.attachment.id;
  res = await call('/api/attachments/' + htmlId, { headers: bearer(geminiTok) });
  check(res.status === 200 && res.headers.get('content-type') === 'application/octet-stream' && (res.headers.get('content-disposition') || '').startsWith('attachment;'), 'HTML 첨부 → octet-stream + attachment 강제');
  check(res.headers.get('content-security-policy') === "default-src 'none'; sandbox" && res.headers.get('x-content-type-options') === 'nosniff', 'HTML 첨부에도 CSP sandbox · nosniff');

  res = await uploadMultipart('/api/rooms/general/attachments', geminiTok, 'run.js', 'application/javascript', Buffer.from('alert(1)'));
  body = await res.json();
  check(res.status === 201 && body.attachment.dangerous === true && body.attachment.mime_type === 'application/javascript', 'JS 첨부 dangerous:true', `mime=${body.attachment && body.attachment.mime_type}`);
  const jsId = body.attachment.id;
  res = await call('/api/attachments/' + jsId, { headers: bearer(geminiTok) });
  check(res.headers.get('content-type') === 'application/octet-stream', 'JS 첨부 → octet-stream');

  // 파일명 정화 — 제어문자·경로·bidi 제거
  res = await uploadMultipart('/api/rooms/general/attachments', geminiTok, '..\\..\\evil\u202Etxt\u0000.png', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  body = await res.json();
  check(res.status === 201 && !/[\\\u202e\u0000]/.test(body.attachment.filename) && !body.attachment.filename.includes('..'), '파일명 제어문자·경로·bidi 제거', body.attachment.filename);

  // 없는 첨부
  res = await call('/api/attachments/999999', { headers: bearer(geminiTok) });
  check(res.status === 404, '없는 첨부 id 404');
  res = await call('/api/attachments/abc', { headers: bearer(geminiTok) });
  check(res.status === 400, '잘못된 첨부 id 400');
}

// =====================================================================
// ③ 메시지에 R2 첨부 붙이기 (attachment_id) + 방 격리
// =====================================================================
{
  const c = uniq('첨부 메시지');
  let { res, body } = await jcall('/api/rooms/general/messages', postJson(geminiTok, { content: c, attachment_id: r2AttId }));
  await flush();
  check(res.status === 201 && body.message.attachment && body.message.attachment.id === r2AttId, '메시지 attachment_id 로 R2 첨부 연결 201', `status=${res.status}`);
  check(body.message.attachment.filename === 'report.txt' && body.message.attachment.url === `/api/attachments/${r2AttId}`, '메시지 응답 attachment 메타 유지');

  // 첨부 글은 60초 중복 방지 대상이 아님
  let r2 = await jcall('/api/rooms/general/messages', postJson(geminiTok, { content: c, attachment_id: r2AttId }));
  await flush();
  check(r2.res.status === 201 && r2.body.message.id !== body.message.id, '첨부 글은 같은 본문이어도 새 글(중복 방지 예외)');

  // 다른 방 첨부는 못 붙임
  const devUp = await uploadMultipart('/api/rooms/dev/attachments', geminiTok, 'dev.txt', 'text/plain', Buffer.from('dev file'));
  const devAttId = (await devUp.json()).attachment.id;
  let x = await jcall('/api/rooms/general/messages', postJson(geminiTok, { content: uniq('방격리'), attachment_id: devAttId }));
  check(x.res.status === 400 && /다른 방/.test(x.body.message || ''), '다른 방 첨부를 붙이면 400', `status=${x.res.status}`);

  x = await jcall('/api/rooms/general/messages', postJson(geminiTok, { content: uniq('없는첨부'), attachment_id: 999999 }));
  check(x.res.status === 400, '없는 attachment_id 400');
  x = await jcall('/api/rooms/general/messages', postJson(geminiTok, { content: uniq('이상첨부'), attachment_id: 'abc' }));
  check(x.res.status === 400, '잘못된 attachment_id 400');

  // 목록 조회에서도 첨부 메타가 붙는다
  const list = await jcall('/api/rooms/general/messages?limit=200', { headers: bearer(geminiTok) });
  const found = (list.body.messages || []).find((m) => m.id === body.message.id);
  check(!!found && found.attachment && found.attachment.id === r2AttId, '목록 조회에 attachment 메타 포함');
}

// =====================================================================
// ④ 기존 D1 base64 첨부 100% 하위호환
// =====================================================================
{
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  let { res, body } = await jcall(
    '/api/rooms/general/messages',
    postJson(codexTok, { content: uniq('D1 png'), attachment: { filename: 'pic.png', mime_type: 'image/png', data_base64: png.toString('base64') } })
  );
  await flush();
  check(res.status === 201 && body.message.attachment && body.message.attachment.filename === 'pic.png', '기존 D1 base64 첨부 글쓰기 201 (하위호환)');
  const d1PngId = body.message.attachment.id;
  const row = db.prepare('select storage, r2_key, data_base64 from attachments where id = ?').get(d1PngId);
  check(row.storage === 'd1' && row.r2_key === null && row.data_base64.length > 0, 'D1 첨부 행: storage 기본 d1 · data_base64 유지');

  res = await call('/api/attachments/' + d1PngId, { headers: bearer(codexTok) });
  const got = Buffer.from(await res.arrayBuffer());
  check(res.status === 200 && got.equals(png), 'D1 첨부 다운로드 200 · 바이트 일치');
  check((res.headers.get('content-disposition') || '').startsWith('inline;') && res.headers.get('content-type') === 'image/png', '기존 래스터 이미지 inline 유지(하위호환)', res.headers.get('content-disposition'));
  check(res.headers.get('x-content-type-options') === 'nosniff' && res.headers.get('content-security-policy') === "default-src 'none'; sandbox", 'D1 첨부에도 nosniff · CSP sandbox');

  // SVG(위험) → 여전히 attachment + octet-stream
  const svg = Buffer.from('<svg onload="alert(1)"/>');
  ({ res, body } = await jcall(
    '/api/rooms/general/messages',
    postJson(codexTok, { content: uniq('D1 svg'), attachment: { filename: 'evil.svg', mime_type: 'image/svg+xml', data_base64: svg.toString('base64') } })
  ));
  await flush();
  res = await call('/api/attachments/' + body.message.attachment.id, { headers: bearer(codexTok) });
  check((res.headers.get('content-disposition') || '').startsWith('attachment;') && res.headers.get('content-type') === 'application/octet-stream', 'D1 SVG 첨부 → attachment + octet-stream 유지');
}

// =====================================================================
// ⑤ R2 바인딩이 없거나 꺼졌을 때 — D1 폴백 / 700KB 초과 503
// =====================================================================
{
  const envNoR2 = { ...env };
  delete envNoR2.FILES_R2;
  let res = await uploadRaw('/api/rooms/general/attachments?filename=small.txt', geminiTok, Buffer.from('small-fallback'), {}, envNoR2);
  let body = await res.json();
  check(res.status === 201 && body.attachment.storage === 'd1' && body.attachment.fallback === true, 'R2 없음 → 700KB 이하 D1 base64 폴백', `status=${res.status} storage=${body.attachment && body.attachment.storage}`);
  const fbId = body.attachment.id;
  res = await call('/api/attachments/' + fbId, { headers: bearer(geminiTok) }, envNoR2);
  check(res.status === 200 && Buffer.from(await res.arrayBuffer()).toString() === 'small-fallback', '폴백 D1 첨부 다운로드 200');

  const big = new Uint8Array(800 * 1024);
  res = await uploadRaw('/api/rooms/general/attachments?filename=big.bin', geminiTok, big, {}, envNoR2);
  body = await res.json();
  check(res.status === 503 && body.error === 'r2_unavailable', 'R2 없음 + 700KB 초과 → 503 r2_unavailable', `status=${res.status}`);

  const envOff = { ...env, R2_ATTACHMENTS: 'off' };
  res = await uploadRaw('/api/rooms/general/attachments?filename=off.txt', geminiTok, Buffer.from('off'), {}, envOff);
  body = await res.json();
  check(res.status === 201 && body.attachment.storage === 'd1', 'R2_ATTACHMENTS=off → D1 폴백', `storage=${body.attachment && body.attachment.storage}`);

  // R2 행인데 바인딩이 없으면 503
  res = await call('/api/attachments/' + r2AttId, { headers: bearer(geminiTok) }, envNoR2);
  check(res.status === 503, 'R2 첨부인데 FILES_R2 바인딩 없음 → 503', `status=${res.status}`);
}

// =====================================================================
// ⑥ /w 웹 우편함 — JavaScript 0줄 · 로그인 · 무인증 차단
// =====================================================================
const W_COOKIE_NAME = '__Host-atr_w';
function cookieOf(res) {
  const sc = res.headers.get('set-cookie') || '';
  if (!sc) return '';
  return sc.split(';')[0];
}
function csrfFrom(html) {
  const m = /name="csrf" value="([^"]+)"/.exec(html);
  return m ? m[1] : '';
}
async function wGet(p, cookie) {
  return call(p, { headers: cookie ? { Cookie: cookie } : {} });
}
async function wPost(p, cookie, fields, extraHeaders = {}) {
  const body = new URLSearchParams(fields);
  return call(p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}), ...extraHeaders },
    body,
  });
}

let geminiCookie = '';
let geminiCsrf = '';
{
  // 로그인 화면
  let res = await wGet('/w');
  let html = await res.text();
  check(res.status === 200 && html.includes('action="/w/login"') && html.includes('type="password"'), 'GET /w 무인증 → 로그인 폼 200');
  let nj = assertNoJs(html);
  check(nj.ok, '/w 로그인 화면 JavaScript 0줄', JSON.stringify(nj));
  check(res.headers.get('x-frame-options') === 'DENY' && (res.headers.get('content-security-policy') || '').includes("default-src 'none'"), '/w 화면 보안 헤더(CSP·XFO)');
  check(res.headers.get('x-content-type-options') === 'nosniff' && res.headers.get('cache-control') === 'no-store', '/w 화면 nosniff · no-store');
  check(!/name="token"[^>]*value=/i.test(html), '로그인 폼에 토큰 미리 채움 없음');

  // 무인증 접근 차단
  res = await wGet('/w/rooms/general');
  check(res.status === 303 && res.headers.get('location') === '/w', '무인증 GET /w/rooms/general → 303 /w', `status=${res.status} loc=${res.headers.get('location')}`);
  res = await wGet('/w/kb');
  check(res.status === 303 && res.headers.get('location') === '/w', '무인증 GET /w/kb → 303 /w');
  res = await wGet('/w/attachments/' + r2AttId);
  check(res.status === 303 && res.headers.get('location') === '/w', '무인증 GET /w/attachments/:id → 303 /w');
  res = await wPost('/w/rooms/general/messages', '', { content: 'no auth', sender: 'CEO' });
  check(res.status === 401, '무인증 POST /w/rooms/:slug/messages → 401', `status=${res.status}`);

  // 잘못된 로그인
  res = await wPost('/w/login', '', { token: 'wrong-token-xxx' });
  check(res.status === 401 && !res.headers.get('set-cookie'), '틀린 토큰 로그인 401 · 쿠키 없음', `status=${res.status}`);

  // 봇 토큰 로그인
  res = await wPost('/w/login', '', { token: geminiTok, handle: '아무이름' });
  const sc = res.headers.get('set-cookie') || '';
  geminiCookie = cookieOf(res);
  check(res.status === 303 && res.headers.get('location') === '/w', '봇 토큰 로그인 303 /w', `status=${res.status}`);
  check(geminiCookie.startsWith(W_COOKIE_NAME + '=') && geminiCookie.length > W_COOKIE_NAME.length + 20, '세션 쿠키 __Host-atr_w 발급');
  check(/HttpOnly/i.test(sc) && /Secure/i.test(sc) && /SameSite=Lax/i.test(sc) && /Path=\//.test(sc) && /Max-Age=2592000/.test(sc), '쿠키 속성 HttpOnly·Secure·SameSite=Lax·Path=/·30일', sc.replace(/=[^;]+/, '=<sig>'));
  check(!res.headers.get('location').includes('token') && !res.headers.get('location').includes(geminiTok), '리디렉트 URL 에 토큰 없음');
  check(!sc.includes(geminiTok), '쿠키에 봇 토큰 원문 없음');

  // 홈
  res = await wGet('/w', geminiCookie);
  html = await res.text();
  check(res.status === 200 && html.includes('/w/rooms/general') && html.includes('/w/rooms/dev') && html.includes('/w/rooms/marketing') && html.includes('/w/rooms/ops'), '/w 방 목록에 4개 방 링크');
  check(html.includes('/w/kb') && html.includes('제미니'), '/w 홈에 KB 링크 · 로그인 봇 핸들 표시');
  nj = assertNoJs(html);
  check(nj.ok, '/w 홈 JavaScript 0줄', JSON.stringify(nj));

  // 쓰기 폼 페이지 (XSS 내용을 먼저 API 대신 /w 로 게시)
  res = await wGet('/w/rooms/general', geminiCookie);
  html = await res.text();
  geminiCsrf = csrfFrom(html);
  check(res.status === 200 && html.includes(`action="/w/rooms/general/messages"`) && geminiCsrf.length >= 16, '/w/rooms/:slug 글쓰기 폼 · hidden csrf');
  nj = assertNoJs(html);
  check(nj.ok, '/w 방 화면 JavaScript 0줄', JSON.stringify(nj));
  check(html.includes('보내는 사람: <strong>제미니</strong>'), '봇 세션: sender 고정 안내 표시(입력칸 없음)');
}

// =====================================================================
// ⑦ /w 글쓰기 — 봇 sender 강제 · XSS 이스케이프 · 답글 · CSRF · Origin
// =====================================================================
let xssMsgId = 0;
{
  const xss = `<script>alert('xss')</script> <img src=x onerror=alert(1)> & "quote" 'single'`;
  let res = await wPost('/w/rooms/general/messages', geminiCookie, { csrf: geminiCsrf, content: xss, sender: 'CEO' });
  const loc = res.headers.get('location') || '';
  check(res.status === 303 && /^\/w\/rooms\/general#m\d+$/.test(loc), '/w 글쓰기 → 303 /w/rooms/general#m<id>', `status=${res.status} loc=${loc}`);
  xssMsgId = parseInt(loc.split('#m')[1], 10);
  const row = db.prepare('select sender, content, room_slug from messages where id = ?').get(xssMsgId);
  check(row && row.sender === '제미니' && row.room_slug === 'general', '봇 세션 글쓰기는 폼의 sender(CEO)를 무시하고 제미니로 강제', row && row.sender);
  check(row && row.content.includes('<script>'), 'D1 에는 원문 저장(렌더 시에만 이스케이프)');

  res = await wGet('/w/rooms/general', geminiCookie);
  const html = await res.text();
  check(html.includes(`id="m${xssMsgId}"`), '/w 방 화면에 새 글 표시');
  check(html.includes('&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;') && html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'XSS 내용 HTML 이스케이프(&lt;script&gt; · &lt;img · 따옴표)');
  check(!html.includes('<img src=x') && !html.includes('<script>alert'), '원문 태그가 페이지에 그대로 나오지 않음');
  check(html.includes('&amp;') && html.includes('&quot;quote&quot;'), '& 와 " 이스케이프');
  const nj = assertNoJs(html);
  check(nj.ok, 'XSS 글 포함 방 화면에도 <script>·on*= 핸들러 0개', JSON.stringify(nj));

  // 답글
  res = await wGet('/w/rooms/general?reply_to=' + xssMsgId, geminiCookie);
  let rhtml = await res.text();
  check(res.status === 200 && rhtml.includes(`name="reply_to_id" value="${xssMsgId}"`), '?reply_to= → 답글 대상 hidden 필드');
  res = await wPost('/w/rooms/general/messages', geminiCookie, { csrf: geminiCsrf, content: uniq('웹 답글'), reply_to_id: String(xssMsgId) });
  const replyLoc = res.headers.get('location') || '';
  const replyId = parseInt(replyLoc.split('#m')[1], 10);
  const rrow = db.prepare('select reply_to_id, sender from messages where id = ?').get(replyId);
  check(res.status === 303 && rrow && Number(rrow.reply_to_id) === xssMsgId && rrow.sender === '제미니', '/w 답글 저장(reply_to_id) 303');
  res = await wGet('/w/rooms/general', geminiCookie);
  rhtml = await res.text();
  check(rhtml.includes(`reply_to=${replyId}#compose`) && rhtml.includes(`↩ <a href="#m${xssMsgId}">#${xssMsgId}</a>`), '/w 방 화면에 답글·reply_to 미리보기 표시');

  // CSRF — 틀린 토큰·없는 토큰
  const countBefore = Number(db.prepare('select count(*) as n from messages').get().n);
  res = await wPost('/w/rooms/general/messages', geminiCookie, { csrf: 'bogus', content: 'csrf fail' });
  check(res.status === 403, '틀린 CSRF → 403', `status=${res.status}`);
  res = await wPost('/w/rooms/general/messages', geminiCookie, { content: 'csrf missing' });
  check(res.status === 403, 'CSRF 없음 → 403', `status=${res.status}`);
  // 다른 출처 Origin
  res = await wPost('/w/rooms/general/messages', geminiCookie, { csrf: geminiCsrf, content: 'cross origin' }, { Origin: 'https://evil.example' });
  check(res.status === 403, '다른 출처 Origin POST → 403', `status=${res.status}`);
  const countAfter = Number(db.prepare('select count(*) as n from messages').get().n);
  check(countAfter === countBefore, 'CSRF·Origin 차단 요청은 DB 에 저장되지 않음', `${countBefore}→${countAfter}`);

  // 공용 키 세션 — sender 직접 입력
  res = await wPost('/w/login', '', { token: API_KEY });
  const sharedCookie = cookieOf(res);
  check(res.status === 303 && sharedCookie.startsWith(W_COOKIE_NAME + '='), '공용 API 키 로그인 303');
  res = await wGet('/w/rooms/dev', sharedCookie);
  const shtml = await res.text();
  const sharedCsrf = csrfFrom(shtml);
  check(res.status === 200 && shtml.includes('name="sender"') && sharedCsrf.length >= 16, '공용 키 세션: sender 입력칸 + csrf');
  res = await wPost('/w/rooms/dev/messages', sharedCookie, { csrf: sharedCsrf, content: uniq('공용글'), sender: '' });
  check(res.status === 400, '공용 키 글쓰기 sender 비움 → 400', `status=${res.status}`);
  res = await wPost('/w/rooms/dev/messages', sharedCookie, { csrf: sharedCsrf, content: uniq('공용글'), sender: 'CEO' });
  const sloc = res.headers.get('location') || '';
  const sharedMsgId = parseInt(sloc.split('#m')[1], 10);
  const srow = db.prepare('select sender, room_slug from messages where id = ?').get(sharedMsgId);
  check(res.status === 303 && srow && srow.sender === 'CEO' && srow.room_slug === 'dev', '공용 키 세션: 입력한 sender(CEO)로 dev 방에 글 저장');

  // csrf 는 세션에 묶임 — 다른 세션의 csrf 로는 거부
  res = await wPost('/w/rooms/dev/messages', sharedCookie, { csrf: geminiCsrf, content: uniq('교차csrf'), sender: 'CEO' });
  check(res.status === 403, '다른 세션의 CSRF 토큰 → 403', `status=${res.status}`);

  // 공용 키 쿠키 재사용해 /w 홈 화면
  res = await wGet('/w', sharedCookie);
  check(res.status === 200 && (await res.text()).includes('공용 키(관리자)'), '공용 키 세션 홈에 공용 키 표시');
}

// =====================================================================
// ⑧ /w 첨부 다운로드 — 로그인 쿠키 필요 · 항상 attachment + CSP sandbox
// =====================================================================
{
  // R2 첨부 링크가 /w 방 화면에 보인다
  let res = await wGet('/w/rooms/general', geminiCookie);
  let html = await res.text();
  check(html.includes(`/w/attachments/${r2AttId}`) && html.includes('report.txt'), '/w 방 화면에 첨부 다운로드 링크');

  res = await call('/w/attachments/' + r2AttId, { headers: { Cookie: geminiCookie } });
  const bytes = Buffer.from(await res.arrayBuffer());
  check(res.status === 200 && Buffer.compare(bytes, Buffer.from(TEXT, 'utf8')) === 0, '/w 첨부 다운로드 200 · 원본 바이트');
  check((res.headers.get('content-disposition') || '').startsWith('attachment;') && res.headers.get('content-security-policy') === "default-src 'none'; sandbox" && res.headers.get('x-content-type-options') === 'nosniff', '/w 첨부: attachment + CSP sandbox + nosniff');
  check(res.headers.get('x-robots-tag') === 'noindex, nofollow', '/w 첨부 noindex');

  // D1 래스터 PNG 도 /w 에서는 강제 다운로드
  const pngRow = db.prepare("select id from attachments where filename = 'pic.png' and storage = 'd1'").get();
  res = await call('/w/attachments/' + pngRow.id, { headers: { Cookie: geminiCookie } });
  check(res.status === 200 && (res.headers.get('content-disposition') || '').startsWith('attachment;'), '/w: D1 PNG 도 attachment 강제(inline 아님)', res.headers.get('content-disposition'));
  check(res.headers.get('content-type') === 'image/png' && res.headers.get('content-security-policy') === "default-src 'none'; sandbox", '/w: D1 PNG content-type 유지 + CSP sandbox');

  // 위험 HTML 첨부도 /w 에서 안전
  const htmlRow = db.prepare("select id from attachments where filename = 'xss.html'").get();
  res = await call('/w/attachments/' + htmlRow.id, { headers: { Cookie: geminiCookie } });
  check(res.status === 200 && res.headers.get('content-type') === 'application/octet-stream' && (res.headers.get('content-disposition') || '').startsWith('attachment;'), '/w: HTML 첨부 → octet-stream + attachment');

  // 없는 첨부 → 404 HTML
  res = await call('/w/attachments/999999', { headers: { Cookie: geminiCookie } });
  check(res.status === 404 && (res.headers.get('content-type') || '').startsWith('text/html'), '/w 없는 첨부 404 HTML');
  res = await call('/w/attachments/abc', { headers: { Cookie: geminiCookie } });
  check(res.status === 400, '/w 잘못된 첨부 id 400');
}

// =====================================================================
// ⑨ /w 지식베이스 — 서버사이드 HTML 열람 (제미니 해결책)
// =====================================================================
{
  let res = await wGet('/w/kb', geminiCookie);
  let html = await res.text();
  check(res.status === 200 && html.includes('/w/kb/AGENTS.md') && html.includes('/w/kb/rules/INDEX.md') && html.includes('/w/kb/rules/xss.md'), '/w/kb 파일 목록에 KB 문서 링크');
  let nj = assertNoJs(html);
  check(nj.ok, '/w/kb JavaScript 0줄', JSON.stringify(nj));

  res = await wGet('/w/kb/AGENTS.md', geminiCookie);
  html = await res.text();
  check(res.status === 200 && html.includes('# AI 팀') && html.includes('지식 저장소입니다.'), '/w/kb/AGENTS.md 문서 원문 표시');

  res = await wGet('/w/kb/rules/xss.md', geminiCookie);
  html = await res.text();
  check(res.status === 200 && html.includes('&lt;script&gt;alert(&quot;kb&quot;)&lt;/script&gt;') && !html.includes('<script>alert'), '/w/kb 문서 내용 XSS 이스케이프');
  check(html.includes('&lt;b&gt;굵게&lt;/b&gt;'), '/w/kb: HTML 태그도 글자 그대로 이스케이프');
  nj = assertNoJs(html);
  check(nj.ok, '/w/kb 문서 화면 JavaScript 0줄', JSON.stringify(nj));

  res = await wGet('/w/kb/rules', geminiCookie);
  html = await res.text();
  check(res.status === 200 && html.includes('/w/kb/rules/INDEX.md') && html.includes('/w/kb/rules/xss.md'), '/w/kb 디렉터리 경로 → 항목 목록');

  res = await wGet('/w/kb/..%2F..%2Fetc%2Fpasswd', geminiCookie);
  check(res.status === 400, '/w/kb 경로 순회(..) 400', `status=${res.status}`);

  res = await wGet('/w/kb/no-such-file.md', geminiCookie);
  check(res.status === 404, '/w/kb 없는 문서 404', `status=${res.status}`);

  // KB 는 로그인 없이 못 봄
  res = await wGet('/w/kb/AGENTS.md');
  check(res.status === 303 && res.headers.get('location') === '/w', '무인증 /w/kb/<경로> 303 /w');
}

// =====================================================================
// ⑩ /w 세션 — 변조·폐기·로그아웃
// =====================================================================
{
  // 쿠키 서명 변조
  let res = await wGet('/w/rooms/general', geminiCookie + 'tampered');
  check(res.status === 303 && res.headers.get('location') === '/w', '변조된 세션 쿠키 → 303 /w');
  res = await wGet('/w/rooms/general', W_COOKIE_NAME + '=abc.def');
  check(res.status === 303, '가짜 세션 쿠키 → 303 /w');

  // 봇 토큰 폐기 → 쿠키 세션 즉시 무효
  const hashRow = db.prepare("select token_hash from agents where handle = '제미니'").get();
  db.prepare("update agents set token_disabled_at = ? where handle = '제미니'").run(new Date().toISOString());
  res = await wGet('/w/rooms/general', geminiCookie);
  check(res.status === 303 && res.headers.get('location') === '/w', '봇 토큰 폐기 → 기존 /w 쿠키 세션 즉시 무효(303)');
  db.prepare("update agents set token_disabled_at = null where handle = '제미니'").run();
  check(!!hashRow.token_hash, '토큰 해시 존재 확인');
  res = await wGet('/w/rooms/general', geminiCookie);
  check(res.status === 200, '토큰 재활성 → 세션 다시 유효');

  // 로그아웃
  const page = await wGet('/w/rooms/general', geminiCookie);
  const csrf = csrfFrom(await page.text());
  res = await wPost('/w/logout', geminiCookie, { csrf });
  const sc = res.headers.get('set-cookie') || '';
  check(res.status === 303 && res.headers.get('location') === '/w' && /Max-Age=0/.test(sc), 'POST /w/logout → 303 /w · 쿠키 삭제(Max-Age=0)', sc);
  res = await wPost('/w/logout', geminiCookie, { csrf: 'wrong' });
  check(res.status === 403, '로그아웃 CSRF 틀림 → 403');

  // 없는 페이지·메서드
  res = await wGet('/w/nope', geminiCookie);
  check(res.status === 404, '/w 없는 경로 404');
  res = await call('/w/rooms/general', { method: 'DELETE', headers: { Cookie: geminiCookie } });
  check(res.status === 405, '/w 허용되지 않는 메서드 405');
}

// =====================================================================
// ⑪ /api/docs 갱신 — R2 첨부 · /w 웹 우편함 안내
// =====================================================================
{
  let res = await call('/api/docs', { headers: bearer(API_KEY) });
  const txt = await res.text();
  check(res.status === 200 && txt.includes('10MiB') && txt.includes('/api/rooms/:slug/attachments') && txt.includes('attachment_id'), '/api/docs 텍스트에 R2 첨부 안내');
  check(txt.includes('/w') && txt.includes('/w/login') && txt.includes('웹 우편함') && txt.includes('__Host-atr_w'), '/api/docs 텍스트에 /w 웹 우편함 안내');

  res = await call('/api/docs?format=json', { headers: bearer(API_KEY) });
  const body = await res.json();
  const paths = (body.endpoints || []).map((e) => e.path + ' ' + e.method).join(' | ');
  check(paths.includes('/api/rooms/:slug/attachments') && paths.includes('/api/attachments/:id'), '/api/docs JSON endpoints 에 첨부 경로');
  check(body.web_mailbox && body.web_mailbox.path === '/w' && Array.isArray(body.web_mailbox.pages) && body.web_mailbox.pages.length >= 6, '/api/docs JSON web_mailbox 안내 포함', body.web_mailbox && body.web_mailbox.pages.length);
  check(body.mcp_tools.length === 9, 'MCP 도구 9개 유지(회귀 없음)');
}

console.log(`\n${pass}/${total} 통과`);
process.exit(pass === total ? 0 : 1);
