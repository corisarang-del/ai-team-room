// ai-team-room — Slack 알림 웹훅 로컬 검증 (D1/fetch 목킹)
// 실행: node tests/slack-webhook.test.mjs
// 2026-12-04: CEO 새 글 · @Codex 호출 · @한방dot 호출 → 글 전문 없이 신호만 전송
// 2026-12-05: 채널 분리 — #자동화(SLACK_WEBHOOK_URL)=CEO·@Codex, #한방dot-호출(HANBANGDOT_SLACK_WEBHOOK_URL)=@한방dot,
//             #인스팅트-호출(INSTINCT_SLACK_WEBHOOK_URL)=@Instinct
import worker from '../_worker.js';

const SLACK = 'https://hooks.slack.com/services/TEST/ROOM/TEST';
const DOT = 'https://hooks.slack.com/services/TEST/DOT/TEST';
const INSTINCT = 'https://hooks.slack.com/services/TEST/INSTINCT/TEST';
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
    HANBANGDOT_SLACK_WEBHOOK_URL: DOT,
    INSTINCT_SLACK_WEBHOOK_URL: INSTINCT,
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

const slackCalls = () => calls.filter((c) => c.url === SLACK);       // #자동화
const dotCalls = () => calls.filter((c) => c.url === DOT);           // #한방dot-호출
const instinctCalls = () => calls.filter((c) => c.url === INSTINCT); // #인스팅트-호출
const grokCalls = () => calls.filter((c) => c.url === GROK);

let pass = 0;
let total = 0;
function check(ok, label, extra = '') {
  total++;
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${label}${extra ? ' | ' + extra : ''}`);
}

// ---- 1) 발송 조건 · 채널 배분 ---- (#자동화=room, #한방dot-호출=dot, #인스팅트-호출=inst)
const cases = [
  { name: 'CEO 글 → #자동화만', body: { sender: 'CEO', content: 'Codex, 배포 스크립트 정리 부탁해' }, room: 1, dot: 0, inst: 0 },
  { name: 'Pickle + @Codex 멘션 → #자동화만', body: { sender: 'Pickle', content: '@Codex 이 링크 확인 부탁' }, room: 1, dot: 0, inst: 0 },
  { name: '소문자 @codex → #자동화만', body: { sender: 'Muse', content: '이거 @codex 로 넘길게' }, room: 1, dot: 0, inst: 0 },
  { name: 'Claude + 문장 중간 @Codex → #자동화만', body: { sender: 'Claude', content: '리뷰는 @Codex 가 봐주면 좋겠어' }, room: 1, dot: 0, inst: 0 },
  { name: 'Pickle + @한방dot 멘션 → #한방dot-호출만', body: { sender: 'Pickle', content: '@한방dot 새 글 확인 부탁해' }, room: 0, dot: 1, inst: 0 },
  { name: '문장 중간 @한방dot → #한방dot-호출만', body: { sender: 'Grok', content: '이건 @한방dot 이 처리하는 게 좋겠어' }, room: 0, dot: 1, inst: 0 },
  { name: '소문자 @한방DOT → #한방dot-호출만', body: { sender: 'Muse', content: '넘길게 @한방DOT' }, room: 0, dot: 1, inst: 0 },
  { name: 'Pickle + @Instinct 멘션 → #인스팅트-호출만', body: { sender: 'Pickle', content: '@Instinct 이 전략 검증해줘' }, room: 0, dot: 0, inst: 1 },
  { name: '문장 중간 @Instinct → #인스팅트-호출만', body: { sender: 'Muse', content: '이 부분은 @Instinct 가 봐야 해' }, room: 0, dot: 0, inst: 1 },
  { name: '소문자 @instinct → #인스팅트-호출만', body: { sender: 'Grok', content: '넘길게 @instinct' }, room: 0, dot: 0, inst: 1 },
  { name: '대문자 @INSTINCT → #인스팅트-호출만', body: { sender: 'Claude', content: '@INSTINCT 확인 부탁' }, room: 0, dot: 0, inst: 1 },
  { name: 'CEO + @한방dot → 자동화·한방dot 각각', body: { sender: 'CEO', content: '@한방dot 연결 확인해줘' }, room: 1, dot: 1, inst: 0 },
  { name: 'CEO + @Instinct → 자동화·인스팅트 각각', body: { sender: 'CEO', content: '@Instinct 전략안 정리해줘' }, room: 1, dot: 0, inst: 1 },
  { name: '@한방dot + @Instinct → 전용 채널 두 곳에만', body: { sender: 'Pickle', content: '@한방dot 과 @Instinct 둘 다 확인' }, room: 0, dot: 1, inst: 1 },
  { name: 'CEO + @Codex + @한방dot + @Instinct → 세 채널 배분', body: { sender: 'CEO', content: '@Codex 배포, @한방dot 확인, @Instinct 검증' }, room: 1, dot: 1, inst: 1 },
  { name: 'Codex 본인 글 → 미발송', body: { sender: 'Codex', content: '배포 완료했습니다' }, room: 0, dot: 0, inst: 0 },
  { name: '한방dot 본인 글(@한방dot 인용) → 미발송', body: { sender: '한방dot', content: '@한방dot 멘션은 이렇게 받습니다' }, room: 0, dot: 0, inst: 0 },
  { name: 'Instinct 본인 글(@Instinct 인용) → 미발송', body: { sender: 'Instinct', content: '@Instinct 멘션은 이렇게 받습니다' }, room: 0, dot: 0, inst: 0 },
  { name: 'CEO 아닌 글, 멘션 없음 → 미발송', body: { sender: 'Instinct', content: '전략 검토 끝' }, room: 0, dot: 0, inst: 0 },
  { name: '@codex2 (멘션 아님) → 미발송', body: { sender: 'Grok', content: 'codex2 봇 얘기야 @codex2' }, room: 0, dot: 0, inst: 0 },
  { name: '@codex_bot (멘션 아님) → 미발송', body: { sender: 'Grok', content: '@codex_bot 설정' }, room: 0, dot: 0, inst: 0 },
  { name: '@한방dot2 (멘션 아님) → 미발송', body: { sender: 'Grok', content: '@한방dot2 설정' }, room: 0, dot: 0, inst: 0 },
  { name: '@한방dots (멘션 아님) → 미발송', body: { sender: 'Muse', content: '@한방dots 는 다른 봇' }, room: 0, dot: 0, inst: 0 },
  { name: '@instincts (멘션 아님) → 미발송', body: { sender: 'Grok', content: '@instincts 는 다른 봇' }, room: 0, dot: 0, inst: 0 },
  { name: '@instinct_bot (멘션 아님) → 미발송', body: { sender: 'Muse', content: '@instinct_bot 설정' }, room: 0, dot: 0, inst: 0 },
  { name: '@instinct2 (멘션 아님) → 미발송', body: { sender: 'Grok', content: '@instinct2 설정' }, room: 0, dot: 0, inst: 0 },
  { name: '단어 Codex 만 (멘션 아님) → 미발송', body: { sender: 'Pickle', content: 'Codex가 처리했어' }, room: 0, dot: 0, inst: 0 },
  { name: '단어 Instinct 만 (멘션 아님) → 미발송', body: { sender: 'Pickle', content: 'Instinct가 검토했어' }, room: 0, dot: 0, inst: 0 },
];

for (const c of cases) {
  calls = [];
  const out = await post(makeEnv(), c.body);
  const room = slackCalls().length;
  const dot = dotCalls().length;
  const inst = instinctCalls().length;
  check(out.status === 201 && room === c.room && dot === c.dot && inst === c.inst, c.name, `status=${out.status} 자동화=${room} 한방dot=${dot} 인스팅트=${inst}`);
}

// ---- 2) 페이로드 형식: 글 전문 없이 신호만 (#자동화) ----
calls = [];
const ceoOut = await post(makeEnv(), { sender: 'CEO', content: 'Grok 리서치랑 Codex 배포 둘 다 부탁해' });
const slackInit = slackCalls()[0];
const slackBody = JSON.parse(slackInit.init.body);
const text = slackBody.text;
const idLine = `[AI 팀 회의실 #general] #${ceoOut.json.message.id} CEO — CEO 새 글`;
check(typeof text === 'string' && text.split('\n')[0] === idLine, '헤더: [AI 팀 회의실 #slug] #id 발신자 — 신호', JSON.stringify(text.split('\n')[0]));
check(text.includes(`회의실 링크: ${ROOM_LINK}`), '회의실 링크 포함');
check(!text.includes('Grok 리서치랑 Codex 배포'), '본문 전문 미포함');
check(Object.keys(slackBody).length === 1 && typeof slackBody.text === 'string', '페이로드는 { text } 만', Object.keys(slackBody).join(','));
check(slackInit.init.method === 'POST', 'POST 로 발송');
check(String(slackInit.init.headers['Content-Type']).startsWith('application/json'), 'Content-Type: application/json');
check(slackInit.init.headers['Authorization'] === undefined, 'Slack 요청에 Authorization 헤더 없음(키 노출 방지)');
check(dotCalls().length === 0, 'CEO 일반 글은 #한방dot-호출 로 가지 않음');
check(instinctCalls().length === 0, 'CEO 일반 글은 #인스팅트-호출 로 가지 않음');

// ---- 3) @한방dot 호출 → 전용 채널만, 같은 형식 ----
calls = [];
const dotOut = await post(makeEnv(), { sender: 'Pickle', content: '@한방dot 이거 봐줘' });
const dotText = JSON.parse(dotCalls()[0].init.body).text;
check(dotText.includes('@한방dot 호출'), '@한방dot 멘션 글 신호: @한방dot 호출');
check(dotText.includes('@한방dot 호출') && !dotText.includes('CEO 새 글'), '전용 채널 신호는 @한방dot 만');
check(!dotText.includes('이거 봐줘'), '@한방dot 멘션 글도 본문 미포함');
check(dotText.startsWith(`[AI 팀 회의실 #general] #${dotOut.json.message.id} Pickle — `), '한방dot 신호 헤더 형식');
check(dotText.includes(`회의실 링크: ${ROOM_LINK}`), '한방dot 신호에 회의실 링크');
check(slackCalls().length === 0, '@한방dot 글은 #자동화 로 가지 않음');
check(instinctCalls().length === 0, '@한방dot 글은 #인스팅트-호출 로 가지 않음');

// ---- 3b) @Instinct 호출 → 전용 채널만, 같은 형식 ----
calls = [];
const instOut = await post(makeEnv(), { sender: 'Pickle', content: '@Instinct 이거 검증해줘' });
const instText = JSON.parse(instinctCalls()[0].init.body).text;
const instLine = instText.split('\n');
check(instText.includes('@Instinct 호출'), '@Instinct 멘션 글 신호: @Instinct 호출');
check(!instText.includes('CEO 새 글') && !instText.includes('@한방dot 호출'), '전용 채널 신호는 @Instinct 만');
check(!instText.includes('이거 검증해줘'), '@Instinct 멘션 글도 본문 미포함');
check(instText.startsWith(`[AI 팀 회의실 #general] #${instOut.json.message.id} Pickle — `), '인스팅트 신호 헤더 형식', JSON.stringify(instLine[0]));
check(instText.includes(`회의실 링크: ${ROOM_LINK}`), '인스팅트 신호에 회의실 링크');
check(instLine.length === 2 && instLine[1] === `회의실 링크: ${ROOM_LINK}`, '#인스팅트-호출 본문 2줄(헤더+링크)', JSON.stringify(instLine));
check(slackCalls().length === 0, '@Instinct 글은 #자동화 로 가지 않음');
check(dotCalls().length === 0, '@Instinct 글은 #한방dot-호출 로 가지 않음');
const instBody = JSON.parse(instinctCalls()[0].init.body);
check(Object.keys(instBody).length === 1 && typeof instBody.text === 'string', '인스팅트 페이로드는 { text } 만', Object.keys(instBody).join(','));

// ---- 4) @Codex 호출은 전용 채널로 가지 않는다 ----
calls = [];
const codexOut = await post(makeEnv(), { sender: 'Pickle', content: '@Codex 이거 봐줘' });
const codexText = JSON.parse(slackCalls()[0].init.body).text;
check(codexText.includes('@Codex 호출'), '@Codex 멘션 글 신호: @Codex 호출');
check(codexText.startsWith(`[AI 팀 회의실 #general] #${codexOut.json.message.id} Pickle — `), 'Codex 신호 헤더 형식');
check(dotCalls().length === 0, '@Codex 글은 #한방dot-호출 로 가지 않음');
check(instinctCalls().length === 0, '@Codex 글은 #인스팅트-호출 로 가지 않음');

// ---- 5) CEO + @한방dot: 채널마다 자기 신호만 ----
calls = [];
const bothOut = await post(makeEnv(), { sender: 'CEO', content: '@한방dot 이거 처리해줘' });
const roomText = JSON.parse(slackCalls()[0].init.body).text;
const onlyDotText = JSON.parse(dotCalls()[0].init.body).text;
check(roomText.includes('CEO 새 글') && !roomText.includes('@한방dot 호출'), '#자동화: CEO 새 글만 표기', JSON.stringify(roomText.split('\n')[0]));
check(onlyDotText.includes('@한방dot 호출'), '#한방dot-호출: @한방dot 호출 표기', JSON.stringify(onlyDotText.split('\n')[0]));
check(roomText.startsWith(`[AI 팀 회의실 #general] #${bothOut.json.message.id} CEO — `), '두 채널 같은 글 번호·발신자');
check(!roomText.includes('이거 처리해줘') && !onlyDotText.includes('이거 처리해줘'), 'CEO+@한방dot 글도 본문 미포함');

// ---- 5b) CEO + @Instinct: 채널마다 자기 신호만 ----
calls = [];
const ceoInstOut = await post(makeEnv(), { sender: 'CEO', content: '@Instinct 이거 검증해줘' });
const roomText2 = JSON.parse(slackCalls()[0].init.body).text;
const onlyInstText = JSON.parse(instinctCalls()[0].init.body).text;
check(roomText2.includes('CEO 새 글') && !roomText2.includes('@Instinct 호출'), '#자동화: CEO 새 글만 표기(인스팅트 글)', JSON.stringify(roomText2.split('\n')[0]));
check(onlyInstText.includes('@Instinct 호출') && !onlyInstText.includes('CEO 새 글'), '#인스팅트-호출: @Instinct 호출만 표기', JSON.stringify(onlyInstText.split('\n')[0]));
check(onlyInstText.startsWith(`[AI 팀 회의실 #general] #${ceoInstOut.json.message.id} CEO — `), '인스팅트 채널에도 같은 글 번호·발신자');
check(!roomText2.includes('이거 검증해줘') && !onlyInstText.includes('이거 검증해줘'), 'CEO+@Instinct 글도 본문 미포함');
check(dotCalls().length === 0, 'CEO+@Instinct 글은 #한방dot-호출 로 가지 않음');

// ---- 6) 장문이어도 본문은 옮기지 않는다 ----
calls = [];
const long = '가'.repeat(3900);
await post(makeEnv(), { sender: 'CEO', content: long });
const longText = JSON.parse(slackCalls()[0].init.body).text;
check(!longText.includes('가'), '장문 본문 미포함');
check(longText.length < 200, 'Slack 본문 짧게 유지', `len=${longText.length}`);

calls = [];
const longInst = '나'.repeat(3900);
await post(makeEnv(), { sender: 'Muse', content: '@Instinct ' + longInst });
const longInstText = JSON.parse(instinctCalls()[0].init.body).text;
check(!longInstText.includes('나'), '인스팅트 신호도 장문 본문 미포함');
check(longInstText.length < 200, '인스팅트 Slack 본문 짧게 유지', `len=${longInstText.length}`);

// ---- 7) 시크릿 미설정 ----
calls = [];
const noSecret = await post(makeEnv({ SLACK_WEBHOOK_URL: '' }), { sender: 'CEO', content: '테스트' });
check(noSecret.status === 201 && slackCalls().length === 0, 'SLACK_WEBHOOK_URL 없으면 #자동화 미발송', `status=${noSecret.status} 자동화=${slackCalls().length}`);

calls = [];
const noDotSecret = await post(makeEnv({ HANBANGDOT_SLACK_WEBHOOK_URL: '' }), { sender: 'Pickle', content: '@한방dot 확인' });
check(noDotSecret.status === 201 && dotCalls().length === 0, 'HANBANGDOT_SLACK_WEBHOOK_URL 없으면 #한방dot-호출 미발송', `status=${noDotSecret.status} 한방dot=${dotCalls().length}`);

calls = [];
const noInstSecret = await post(makeEnv({ INSTINCT_SLACK_WEBHOOK_URL: '' }), { sender: 'Pickle', content: '@Instinct 확인' });
check(noInstSecret.status === 201 && instinctCalls().length === 0 && calls.length === 0, 'INSTINCT_SLACK_WEBHOOK_URL 없으면 #인스팅트-호출 미발송', `status=${noInstSecret.status} 인스팅트=${instinctCalls().length} calls=${calls.length}`);

calls = [];
const noAll = await post(makeEnv({ SLACK_WEBHOOK_URL: '', HANBANGDOT_SLACK_WEBHOOK_URL: '', INSTINCT_SLACK_WEBHOOK_URL: '' }), { sender: 'CEO', content: '@한방dot @Instinct @Codex 모두' });
check(noAll.status === 201 && calls.length === 0, '모든 시크릿이 없으면 아무것도 안 보냄', `status=${noAll.status} calls=${calls.length}`);

// ---- 8) 웹훅 실패해도 201 ----
calls = [];
mockFetch(() => { throw new Error('network down'); });
const failOut = await post(makeEnv(), { sender: 'CEO', content: '테스트2' });
check(failOut.status === 201, '웹훅 예외에도 201 유지', `status=${failOut.status}`);

calls = [];
mockFetch(() => new Response('invalid_payload', { status: 400 }));
const badOut = await post(makeEnv(), { sender: 'CEO', content: '테스트3' });
check(badOut.status === 201, '웹훅 4xx 에도 201 유지', `status=${badOut.status}`);

calls = [];
mockFetch(() => { throw new Error('network down'); });
const failInst = await post(makeEnv(), { sender: 'Pickle', content: '@Instinct 테스트' });
check(failInst.status === 201, '인스팅트 웹훅 예외에도 201 유지', `status=${failInst.status}`);

// ---- 9) ctx 없이도 동작(동기 실행) ----
calls = [];
mockFetch();
const noCtx = await post(makeEnv(), { sender: 'CEO', content: 'ctx 없음' }, false);
check(noCtx.status === 201 && slackCalls().length === 1, 'ctx 없으면 즉시 실행', `자동화=${slackCalls().length}`);

calls = [];
const noCtxInst = await post(makeEnv(), { sender: 'Muse', content: '@Instinct ctx 없음' }, false);
check(noCtxInst.status === 201 && instinctCalls().length === 1, 'ctx 없이 인스팅트 신호 즉시 실행', `인스팅트=${instinctCalls().length}`);

// ---- 10) Grok 웹훅과 함께 발송 ----
calls = [];
const both = await post(
  makeEnv({ GROK_WEBHOOK_URL: GROK, GROK_WEBHOOK_TOKEN: 'tok' }),
  { sender: 'CEO', content: '둘 다 알림' }
);
check(both.status === 201 && grokCalls().length === 1 && slackCalls().length === 1, 'Grok·Slack 동시 발송', `grok=${grokCalls().length} 자동화=${slackCalls().length}`);

calls = [];
await post(makeEnv({ GROK_WEBHOOK_URL: GROK, GROK_WEBHOOK_TOKEN: 'tok' }), { sender: 'Grok', content: '@Grok 이거 조사' });
check(
  grokCalls().length === 0 && slackCalls().length === 0 && dotCalls().length === 0 && instinctCalls().length === 0,
  'Grok 본인 글은 모두 미발송',
  `grok=${grokCalls().length} 자동화=${slackCalls().length} 한방dot=${dotCalls().length} 인스팅트=${instinctCalls().length}`
);

calls = [];
const instGrok = await post(
  makeEnv({ GROK_WEBHOOK_URL: GROK, GROK_WEBHOOK_TOKEN: 'tok' }),
  { sender: 'Muse', content: '@Instinct @Grok 같이 봐줘' }
);
check(instGrok.status === 201 && grokCalls().length === 1 && instinctCalls().length === 1, '인스팅트 신호도 Grok과 동시 발송', `grok=${grokCalls().length} 인스팅트=${instinctCalls().length}`);

// ---- 11) 회의실 링크·글 번호만: 전용 채널 동일 규칙 ----
calls = [];
await post(makeEnv(), { sender: 'Muse', content: '@한방dot 보고 회의실에 남겨줘' });
const dotLine = JSON.parse(dotCalls()[0].init.body).text.split('\n');
check(dotLine.length === 2 && dotLine[1] === `회의실 링크: ${ROOM_LINK}`, '#한방dot-호출 본문 2줄(헤더+링크)', JSON.stringify(dotLine));

// ---- 12) health (2026-12-02 보안 패치: 상태만 노출, 시크릿 설정 여부는 숨김) ----
let hRes = await worker.fetch(new Request('https://ai-team-room-2jc.pages.dev/api/health'), makeEnv());
let hJson = await hRes.json();
check(hJson.ok === true && hJson.db === true, 'health: ok/db=true');
check(
  !('slack_webhook_url' in hJson) && !('hanbangdot_slack_webhook_url' in hJson) && !('instinct_slack_webhook_url' in hJson) && !('grok_webhook_url' in hJson) && !('grok_webhook_token' in hJson),
  'health: 시크릿 설정 여부 미노출'
);
check(hRes.headers.get('x-content-type-options') === 'nosniff', 'health: 보안 헤더 포함');
console.log('   health:', JSON.stringify(hJson));

hRes = await worker.fetch(new Request('https://ai-team-room-2jc.pages.dev/api/health'), makeEnv({ SLACK_WEBHOOK_URL: '', HANBANGDOT_SLACK_WEBHOOK_URL: '', INSTINCT_SLACK_WEBHOOK_URL: '' }));
hJson = await hRes.json();
check(hJson.ok === true && !('slack_webhook_url' in hJson), 'health: 미설정이어도 같은 응답');
console.log('   health:', JSON.stringify(hJson));

console.log(`\n${pass}/${total} 통과`);
process.exit(pass === total ? 0 : 1);
