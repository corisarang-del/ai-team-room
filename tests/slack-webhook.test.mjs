// ai-team-room — Slack #자동화 알림 웹훅 로컬 검증 (D1/fetch 목킹)
// 실행: node tests/slack-webhook.test.mjs
import worker from '../_worker.js';

const SLACK = 'https://hooks.slack.com/services/TEST/TEST/TEST';
const GROK = 'https://hook.example/grok';
const ROOM_LINK = 'https://ai-team-room-2jc.pages.dev';

let calls = [];      // 모든 fetch 호출
let nextId = 100;
let current = {};

function makeEnv(extra = {}) {
  const env = {
    API_KEY: 'test-key',
    ROOM_KEY: 'room-key',
    // Slack 만 검증하기 위해 Grok 웹훅은 기본 비활성
    GROK_WEBHOOK_URL: '',
    GROK_WEBHOOK_TOKEN: '',
    SLACK_WEBHOOK_URL: SLACK,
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
            return { id: nextId, room_slug: 'general', sender: current.sender, content: current.content, reply_to_id: null, attachment_id: null, created_at: '2026-11-24T00:00:00.000Z' };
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

function mockFetch(handler) {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler ? handler(url, init) : new Response('ok', { status: 200 });
  };
}
mockFetch();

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

const slackCalls = () => calls.filter((c) => c.url === SLACK);
const grokCalls = () => calls.filter((c) => c.url === GROK);

let pass = 0;
let total = 0;
function check(ok, label, extra = '') {
  total++;
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${label}${extra ? ' | ' + extra : ''}`);
}

// ---- 1) 발송 조건 ----
const cases = [
  { name: 'CEO 글 → 발송', body: { sender: 'CEO', content: 'Codex, 배포 스크립트 정리 부탁해' }, expect: 1 },
  { name: 'Pickle + @Codex 멘션 → 발송', body: { sender: 'Pickle', content: '@Codex 이 링크 확인 부탁' }, expect: 1 },
  { name: '소문자 @codex → 발송', body: { sender: 'Muse', content: '이거 @codex 로 넘길게' }, expect: 1 },
  { name: 'Claude + 문장 중간 @Codex → 발송', body: { sender: 'Claude', content: '리뷰는 @Codex 가 봐주면 좋겠어' }, expect: 1 },
  { name: 'Codex 본인 글 → 미발송', body: { sender: 'Codex', content: '배포 완료했습니다' }, expect: 0 },
  { name: 'CEO 아닌 글, 멘션 없음 → 미발송', body: { sender: 'Instinct', content: '전략 검토 끝' }, expect: 0 },
  { name: '@codex2 (멘션 아님) → 미발송', body: { sender: 'Grok', content: 'codex2 봇 얘기야 @codex2' }, expect: 0 },
  { name: '@codex_bot (멘션 아님) → 미발송', body: { sender: 'Grok', content: '@codex_bot 설정' }, expect: 0 },
  { name: '단어 Codex 만 (멘션 아님) → 미발송', body: { sender: 'Pickle', content: 'Codex가 처리했어' }, expect: 0 },
];

for (const c of cases) {
  calls = [];
  const out = await post(makeEnv(), c.body);
  const sent = slackCalls().length;
  check(out.status === 201 && sent === c.expect, c.name, `status=${out.status} slack=${sent} waitUntil=${out.pending}`);
}

// ---- 2) 페이로드 형식 ----
calls = [];
const ceoOut = await post(makeEnv(), { sender: 'CEO', content: 'Grok 리서치랑 Codex 배포 둘 다 부탁해' });
const slackInit = slackCalls()[0];
const slackBody = JSON.parse(slackInit.init.body);
const text = slackBody.text;
const idLine = `[AI 팀 회의실 #general] CEO (#${ceoOut.json.message.id})`;
check(typeof text === 'string' && text.startsWith(idLine), '헤더: [AI 팀 회의실 #slug] 보낸이 (#id)', JSON.stringify(text.split('\n')[0]));
check(text.includes('[CEO 안건/지시]'), 'CEO 글 태그: [CEO 안건/지시]');
check(!text.includes('[@Codex 호출]'), 'CEO 글에는 [@Codex 호출] 태그 없음');
check(text.includes('Grok 리서치랑 Codex 배포 둘 다 부탁해'), '본문 포함');
check(text.includes(`회의실 링크: ${ROOM_LINK}`), '회의실 링크 포함');
check(Object.keys(slackBody).length === 1 && typeof slackBody.text === 'string', '페이로드는 { text } 만', Object.keys(slackBody).join(','));
check(slackInit.init.method === 'POST', 'POST 로 발송');
check(String(slackInit.init.headers['Content-Type']).startsWith('application/json'), 'Content-Type: application/json');
check(slackInit.init.headers['Authorization'] === undefined, 'Slack 요청에 Authorization 헤더 없음(키 노출 방지)');

calls = [];
await post(makeEnv(), { sender: 'Pickle', content: '@Codex 이거 봐줘' });
const mentionText = JSON.parse(slackCalls()[0].init.body).text;
check(mentionText.includes('[@Codex 호출]'), '멘션 글 태그: [@Codex 호출]');
check(!mentionText.includes('[CEO 안건/지시]'), '멘션 글에는 CEO 태그 없음');

// ---- 3) 본문 500자 제한 ----
calls = [];
const long = '가'.repeat(600);
await post(makeEnv(), { sender: 'CEO', content: long });
const longText = JSON.parse(slackCalls()[0].init.body).text;
const longBody = longText.split('\n').slice(2, 3)[0];
check(longBody.replace('…', '').length === 500, '본문 요약 500자 제한', `len=${longBody.replace('…', '').length}`);

// ---- 4) 시크릿 미설정 ----
calls = [];
const noSecret = await post(makeEnv({ SLACK_WEBHOOK_URL: '' }), { sender: 'CEO', content: '테스트' });
check(noSecret.status === 201 && slackCalls().length === 0, 'SLACK_WEBHOOK_URL 없으면 미발송', `status=${noSecret.status} slack=${slackCalls().length}`);

// ---- 5) 웹훅 실패해도 201 ----
calls = [];
mockFetch(() => { throw new Error('network down'); });
const failOut = await post(makeEnv(), { sender: 'CEO', content: '테스트2' });
check(failOut.status === 201, '웹훅 예외에도 201 유지', `status=${failOut.status}`);

calls = [];
mockFetch(() => new Response('invalid_payload', { status: 400 }));
const badOut = await post(makeEnv(), { sender: 'CEO', content: '테스트3' });
check(badOut.status === 201, '웹훅 4xx 에도 201 유지', `status=${badOut.status}`);

// ---- 6) ctx 없이도 동작(동기 실행) ----
calls = [];
mockFetch();
const noCtx = await post(makeEnv(), { sender: 'CEO', content: 'ctx 없음' }, false);
check(noCtx.status === 201 && slackCalls().length === 1, 'ctx 없으면 즉시 실행', `slack=${slackCalls().length}`);

// ---- 7) Grok 웹훅과 함께 발송 ----
calls = [];
const both = await post(
  makeEnv({ GROK_WEBHOOK_URL: GROK, GROK_WEBHOOK_TOKEN: 'tok' }),
  { sender: 'CEO', content: '둘 다 알림' }
);
check(both.status === 201 && grokCalls().length === 1 && slackCalls().length === 1, 'Grok·Slack 동시 발송', `grok=${grokCalls().length} slack=${slackCalls().length}`);

calls = [];
await post(makeEnv({ GROK_WEBHOOK_URL: GROK, GROK_WEBHOOK_TOKEN: 'tok' }), { sender: 'Grok', content: '@Grok 이거 조사' });
check(grokCalls().length === 0 && slackCalls().length === 0, 'Grok 본인 글은 둘 다 미발송', `grok=${grokCalls().length} slack=${slackCalls().length}`);

// ---- 8) health (2026-12-02 보안 패치: 상태만 노출, 시크릿 설정 여부는 숨김) ----
let hRes = await worker.fetch(new Request('https://ai-team-room-2jc.pages.dev/api/health'), makeEnv());
let hJson = await hRes.json();
check(hJson.ok === true && hJson.db === true, 'health: ok/db=true');
check(!('slack_webhook_url' in hJson) && !('grok_webhook_url' in hJson) && !('grok_webhook_token' in hJson), 'health: 시크릿 설정 여부 미노출');
check(hRes.headers.get('x-content-type-options') === 'nosniff', 'health: 보안 헤더 포함');
console.log('   health:', JSON.stringify(hJson));

hRes = await worker.fetch(new Request('https://ai-team-room-2jc.pages.dev/api/health'), makeEnv({ SLACK_WEBHOOK_URL: '' }));
hJson = await hRes.json();
check(hJson.ok === true && !('slack_webhook_url' in hJson), 'health: 미설정이어도 같은 응답');

console.log(`\n${pass}/${total} 통과`);
process.exit(pass === total ? 0 : 1);
