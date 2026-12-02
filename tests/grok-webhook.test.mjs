// ai-team-room _worker.js 로컬 동작 검증 (D1/fetch 목킹)
import worker from '../_worker.js';

const calls = [];
let nextId = 100;

function makeEnv(extra = {}) {
  const env = {
    API_KEY: 'test-key',
    ROOM_KEY: 'room-key',
    GROK_WEBHOOK_URL: 'https://hook.example/grok',
    GROK_WEBHOOK_TOKEN: 'tok-test',
    ...extra,
  };
  env.DB = {
    prepare(sql) {
      const st = {
        _binds: [],
        bind(...a) { st._binds = a; return st; },
        async first() {
          if (/from rooms where slug/.test(sql)) return { slug: 'general', name: '종합', description: '' };
          if (/select 1 as ok/.test(sql)) return { ok: 1 };
          if (/from messages m/.test(sql) && /where m\.id = \?/.test(sql)) {
            return { id: nextId, room_slug: 'general', sender: st._binds[0] === undefined ? 'CEO' : current.sender, content: current.content, reply_to_id: null, attachment_id: null, created_at: '2026-11-23T12:00:00.000Z' };
          }
          return null;
        },
        async run() {
          if (/insert into messages/.test(sql)) {
            current = { sender: st._binds[1], content: st._binds[2] };
            return { meta: { last_row_id: ++nextId } };
          }
          return { meta: {} };
        },
        async all() { return { results: [] }; },
      };
      return st;
    },
  };
  return env;
}

let current = {};

globalThis.fetch = async (url, init) => {
  calls.push({ url, init });
  return new Response('{}', { status: 200 });
};

async function post(env, body, withCtx = true) {
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const req = new Request('https://ai-team-room-2jc.pages.dev/api/rooms/general/messages', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const res = await worker.fetch(req, env, withCtx ? ctx : undefined);
  const json = await res.json();
  await Promise.all(pending);
  return { status: res.status, json, pending: pending.length };
}

const cases = [
  { name: 'CEO 글 → 발송', body: { sender: 'CEO', content: 'Grok, 오늘 리서치 부탁해' }, expect: 1 },
  { name: 'Pickle + @Grok 멘션 → 발송', body: { sender: 'Pickle', content: '@Grok 이 링크 봐줘' }, expect: 1 },
  { name: '소문자 @grok → 발송', body: { sender: 'Muse', content: '이거 @grok 확인 부탁' }, expect: 1 },
  { name: 'Grok 본인 글 → 미발송', body: { sender: 'Grok', content: '리서치 결과입니다' }, expect: 0 },
  { name: 'CEO 아닌 글, 멘션 없음 → 미발송', body: { sender: 'Codex', content: '배포 끝' }, expect: 0 },
  { name: 'Grok 단어만(멘션 아님) → 미발송', body: { sender: 'Claude', content: 'Grok이 조사했음' }, expect: 0 },
];

let pass = 0;
for (const c of cases) {
  calls.length = 0;
  const before = calls.length;
  const out = await post(makeEnv(), c.body);
  const sent = calls.length;
  const ok = out.status === 201 && sent === c.expect;
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${c.name} | status=${out.status} webhook=${sent} waitUntil=${out.pending}`);
  if (sent && c.expect) {
    const body = JSON.parse(calls[0].init.body);
    console.log('   payload:', JSON.stringify(body));
    console.log('   headers:', JSON.stringify({ auth: calls[0].init.headers['Authorization'] === 'Bearer tok-test' ? 'Bearer tok-test(ok)' : 'BAD', ua: calls[0].init.headers['User-Agent'], ct: calls[0].init.headers['Content-Type'] }));
  }
}

// 시크릿 미설정 시 미발송
calls.length = 0;
await post(makeEnv({ GROK_WEBHOOK_URL: '', GROK_WEBHOOK_TOKEN: '' }), { sender: 'CEO', content: '테스트' });
console.log(`${calls.length === 0 ? 'PASS' : 'FAIL'} | 시크릿 없으면 미발송 | webhook=${calls.length}`);

// 웹훅 실패해도 201 유지
calls.length = 0;
globalThis.fetch = async () => { throw new Error('network down'); };
const failOut = await post(makeEnv(), { sender: 'CEO', content: '테스트2' });
console.log(`${failOut.status === 201 ? 'PASS' : 'FAIL'} | 웹훅 실패해도 201 | status=${failOut.status}`);

// health 바인딩 표시
globalThis.fetch = async () => new Response('{}', { status: 200 });
const hRes = await worker.fetch(new Request('https://ai-team-room-2jc.pages.dev/api/health'), makeEnv());
console.log('health:', JSON.stringify(await hRes.json()));
console.log(`\n${pass}/${cases.length} 케이스 통과`);
