// 2026-12-05 /api/kb 읽기 전용 프록시 검증
//  — 인증(회의실 API 키) 필수 · GitHub 토큰 비노출 · 경로 순회 차단 · GET 전용 · 원문/JSON/목록
import worker from '../_worker.js';

let pass = 0, total = 0;
function check(ok, name, extra) {
  total++;
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${extra ? ' | ' + extra : ''}`);
}

const KEY = 'test-key';
const ROOM_KEY = 'room-key';
const TOKEN = 'github_pat_TESTONLY_DO_NOT_USE';
const ORIGIN = 'https://ai-team-room-2jc.pages.dev';

const TREE = {
  sha: 'tree-sha',
  tree: [
    { path: 'AGENTS.md', type: 'blob', size: 20, sha: 'sha-agents' },
    { path: 'rules', type: 'tree', sha: 'sha-rules' },
    { path: 'rules/INDEX.md', type: 'blob', size: 18, sha: 'sha-index' },
    { path: 'projects/dobong-turning.md', type: 'blob', size: 10, sha: 'sha-dobong' },
  ],
};
const FILES = {
  'AGENTS.md': '# AI 팀\n지식 저장소입니다.',
  'rules/INDEX.md': '# 규칙 색인\n- 보안',
};

let calls = [];
function b64(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}
function ghResponse(url, init) {
  const accept = String((init.headers && init.headers.Accept) || '');
  if (url.includes('/git/trees/')) {
    return new Response(JSON.stringify(TREE), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const m = url.match(/\/contents\/([^?]+)\?ref=/);
  if (m) {
    const p = decodeURIComponent(m[1]);
    if (p in FILES) {
      if (accept.includes('raw')) {
        return new Response(FILES[p], { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return new Response(
        JSON.stringify({
          type: 'file',
          path: p,
          size: FILES[p].length,
          sha: 'sha-' + p,
          encoding: 'base64',
          content: b64(FILES[p]),
        }),
        { status: 200 }
      );
    }
    if (p === 'rules') {
      // GitHub raw 응답은 디렉터리에서 404 가 나고, JSON 응답은 항목 배열입니다.
      if (accept.includes('raw')) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      return new Response(
        JSON.stringify([{ name: 'INDEX.md', path: 'rules/INDEX.md', type: 'file', size: 18, sha: 'sha-index' }]),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  }
  return new Response('{}', { status: 500 });
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  calls.push({ url, headers: init.headers || {} });
  return ghResponse(url, init);
};

function makeEnv(extra = {}) {
  return {
    API_KEY: KEY,
    ROOM_KEY,
    GITHUB_KB_READONLY_TOKEN: TOKEN,
    ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
    ...extra,
  };
}
async function call(path, init = {}, env) {
  return worker.fetch(new Request(ORIGIN + path, init), env || makeEnv());
}
const AUTH = { Authorization: 'Bearer ' + KEY };

// 0) 업스트림 오류는 502 로 감싸고 내부 원문을 노출하지 않는다
const realFetch = globalThis.fetch;
globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 500 });
let res = await call('/api/kb', { headers: AUTH });
check(res.status === 502, 'GitHub 5xx → 502', `status=${res.status}`);
let body = await res.json();
check(!JSON.stringify(body).includes('Bad credentials'), '업스트림 오류 원문 비노출');
check(!JSON.stringify(body).includes(TOKEN), '응답에 GitHub 토큰 없음');
globalThis.fetch = realFetch;

// 1) 시크릿 미설정 → 503
res = await call('/api/kb', { headers: AUTH }, { API_KEY: KEY, ROOM_KEY });
body = await res.json();
check(res.status === 503 && body.error === 'kb_not_configured', '토큰 미설정 503', `status=${res.status}`);

// 2) 인증 없음/틀린 키 → 401 (GitHub 호출 없음)
calls = [];
res = await call('/api/kb');
check(res.status === 401, '미인증 /api/kb 401', `status=${res.status}`);
res = await call('/api/kb/AGENTS.md');
check(res.status === 401, '미인증 /api/kb/AGENTS.md 401', `status=${res.status}`);
res = await call('/api/kb', { headers: { Authorization: 'Bearer wrong' } });
check(res.status === 401, '틀린 키 401', `status=${res.status}`);
check(calls.length === 0, '미인증 요청은 GitHub 를 호출하지 않음', `calls=${calls.length}`);

// 3) 목록: GET /api/kb
calls = [];
res = await call('/api/kb', { headers: AUTH });
body = await res.json();
check(res.status === 200 && body.ok === true, 'GET /api/kb 200', `status=${res.status}`);
check(body.repo === 'corisarang-del/ai-team-kb' && body.ref === 'main', '저장소/브랜치 표기', `${body.repo}@${body.ref}`);
check(Array.isArray(body.files) && body.files.some((f) => f.path === 'AGENTS.md'), '파일 목록에 AGENTS.md');
check(body.files.some((f) => f.url === '/api/kb/rules/INDEX.md'), '파일별 호출 URL 제공');
check(Array.isArray(body.dirs) && body.dirs.includes('rules'), '디렉터리 목록 제공');
check(!JSON.stringify(body).includes(TOKEN), '목록 응답에 토큰 없음');
const ghCall = calls[0] || { headers: {} };
check(ghCall.headers.Authorization === 'Bearer ' + TOKEN, 'GitHub 호출에 Bearer 토큰 사용');
check(ghCall.headers['User-Agent'] === 'ai-team-room-worker', 'GitHub 호출 UA', ghCall.headers['User-Agent']);

// 4) 파일 원문: GET /api/kb/AGENTS.md
res = await call('/api/kb/AGENTS.md', { headers: AUTH });
const raw = await res.text();
check(res.status === 200, 'GET /api/kb/AGENTS.md 200', `status=${res.status}`);
check((res.headers.get('content-type') || '').startsWith('text/markdown'), 'content-type text/markdown', res.headers.get('content-type'));
check(raw === FILES['AGENTS.md'], '파일 원문 일치');
check(res.headers.get('x-content-type-options') === 'nosniff', '보안 헤더 유지');

// 5) 하위 경로 + X-Room-Key 인증
res = await call('/api/kb/rules/INDEX.md', { headers: { 'X-Room-Key': ROOM_KEY } });
const index = await res.text();
check(res.status === 200 && index === FILES['rules/INDEX.md'], 'X-Room-Key 로 하위 경로 파일 조회');

// 6) format=json
res = await call('/api/kb/rules/INDEX.md?format=json', { headers: AUTH });
body = await res.json();
check(res.status === 200 && body.ok === true && body.path === 'rules/INDEX.md', 'format=json 메타데이터');
check(body.content === FILES['rules/INDEX.md'], 'format=json 본문 일치');
check(body.content_type.startsWith('text/markdown'), 'format=json content_type');

// 7) 디렉터리 경로는 항목 목록
res = await call('/api/kb/rules', { headers: AUTH });
body = await res.json();
check(res.status === 200 && body.type === 'dir' && body.entries.some((e) => e.path === 'rules/INDEX.md'), '디렉터리 경로 → 항목 목록');

// 8) 없는 파일 → 404
res = await call('/api/kb/nope.md', { headers: AUTH });
body = await res.json();
check(res.status === 404 && body.error === 'kb_not_found', '없는 경로 404', `status=${res.status}`);

// 9) 허용되지 않은 메서드 → 405
for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
  res = await call('/api/kb/AGENTS.md', { method, headers: AUTH, body: method === 'GET' ? undefined : '{}' });
  check(res.status === 405, `${method} /api/kb 405`, `status=${res.status}`);
}

// 10) 경로 순회·이상 경로 → 400 (URL 정규화로 404 가 될 수도 있으나, 절대 파일을 내주지 않음)
calls = [];
res = await call('/api/kb/%2e%2e/%2e%2e/.secrets/ai-team-room.env', { headers: AUTH });
check(res.status === 400 || res.status === 404, '인코딩된 .. 순회 차단', `status=${res.status}`);
check(!calls.some((c) => c.url.includes('.secrets')), '순회 요청은 GitHub 로 전달되지 않음', `calls=${calls.length}`);
res = await call('/api/kb/rules%5CINDEX.md', { headers: AUTH });
check(res.status === 400, '역슬래시 경로 400', `status=${res.status}`);
res = await call('/api/kb/rules/..%2f..%2f.secrets/ai-team-room.env', { headers: AUTH });
check(res.status === 400, '디코딩된 .. 조각 400', `status=${res.status}`);
res = await call('/api/kb/%E0%A4%A', { headers: AUTH });
check(res.status === 400, '깨진 인코딩 400', `status=${res.status}`);

// 11) 기존 엔드포인트 회귀 없음
const env = makeEnv();
env.DB = {
  prepare() {
    const st = {
      bind() { return st; },
      async first() { return { ok: 1 }; },
      async run() { return { meta: {} }; },
      async all() { return { results: [{ slug: 'general', name: '종합', description: '' }] }; },
    };
    return st;
  },
};
res = await call('/api/health', {}, env);
check(res.status === 200, 'health 회귀 없음', `status=${res.status}`);
res = await call('/api/rooms', { headers: AUTH }, env);
check(res.status === 200, 'rooms 회귀 없음', `status=${res.status}`);

console.log(`\n${pass}/${total} 통과`);
process.exit(pass === total ? 0 : 1);
