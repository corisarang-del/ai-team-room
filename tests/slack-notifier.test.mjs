// ai-team-room-slack-notifier 로컬 검증 (KV/fetch 목킹)
// 실행: node tests/slack-notifier.test.mjs
import notifier, { run } from '../slack-notifier/src/index.js';

const SLACK = 'https://hooks.slack.com/services/TEST/TEST/TEST';
const BASE = 'https://ai-team-room-2jc.pages.dev';
const ROOM_LINK = 'https://ai-team-room-2jc.pages.dev';

let pass = 0;
let total = 0;
function check(ok, label, extra = '') {
  total++;
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${label}${extra ? ' | ' + extra : ''}`);
}

function makeEnv(extra = {}) {
  const store = new Map();
  const env = {
    ROOM_API_KEY: 'room-key',
    SLACK_WEBHOOK_URL: SLACK,
    ROOM_BASE: BASE,
    STATE: {
      async get(k) { return store.has(k) ? store.get(k) : null; },
      async put(k, v) { store.set(k, v); },
    },
    _store: store,
    ...extra,
  };
  return env;
}

// 회의실 상태: rooms[slug] = { last_id, messages: [{id, sender, content}] }
let rooms = {};
let slackCalls = [];
let slackFail = false;

function mockFetch() {
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === SLACK) {
      slackCalls.push(JSON.parse(init.body));
      return slackFail ? new Response('err', { status: 500 }) : new Response('ok', { status: 200 });
    }
    if (u === `${BASE}/api/rooms`) {
      return Response.json({
        ok: true,
        rooms: Object.entries(rooms).map(([slug, r]) => ({
          slug,
          name: slug,
          last_id: r.last_id,
          message_count: r.messages.length,
        })),
      });
    }
    const m = u.match(new RegExp('^' + BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/api/rooms/([^/]+)/messages\\?after=(\\d+)&limit=50$'));
    if (m) {
      const slug = decodeURIComponent(m[1]);
      const after = Number(m[2]);
      const msgs = (rooms[slug]?.messages || []).filter((x) => x.id > after).slice(0, 50);
      return Response.json({ ok: true, messages: msgs, latest_id: msgs.at(-1)?.id || 0 });
    }
    return new Response('not found', { status: 404 });
  };
}

function reset() {
  rooms = {
    general: {
      last_id: 274,
      messages: [
        { id: 273, sender: 'Muse', content: '쿠폰 수치 확정 전엔 숫자 없는 문안 유지' },
        { id: 274, sender: '키링이', content: '모바일 예약 랜딩도 그 순서에 맞춰 확인하겠습니다' },
      ],
    },
    dev: { last_id: 0, messages: [] },
  };
  slackCalls = [];
  slackFail = false;
  mockFetch();
}

// ---- 1) 첫 실행은 기준선만 저장하고 알리지 않는다 ----
reset();
let env = makeEnv();
let out = await run(env);
const cursors1 = JSON.parse(await env.STATE.get('cursors:v1'));
check(slackCalls.length === 0, '첫 실행: Slack 미발송', `slack=${slackCalls.length} result=${out.result}`);
check(out.result === 'baseline' && cursors1.general === 274 && cursors1.dev === 0, '첫 실행: 기준선 저장', JSON.stringify(cursors1));

// ---- 2) 새 글이 없으면 아무것도 보내지 않는다 ----
reset();
env = makeEnv();
await env.STATE.put('cursors:v1', JSON.stringify({ general: 274, dev: 0 }));
out = await run(env);
check(slackCalls.length === 0 && out.result === 'none', '변경 없음: Slack 미발송', `slack=${slackCalls.length} result=${out.result}`);

// ---- 3) 새 글 번호·발신자만 보낸다 (본문 없음·1회) ----
reset();
rooms.general.messages.push(
  { id: 275, sender: 'Pickle', content: '비밀 본문 A — 절대 Slack 에 가면 안 됨' },
  { id: 276, sender: '한방dot', content: '비밀 본문 B — 절대 Slack 에 가면 안 됨' }
);
rooms.general.last_id = 276;
env = makeEnv();
await env.STATE.put('cursors:v1', JSON.stringify({ general: 274, dev: 0 }));
out = await run(env);
const text = slackCalls[0]?.text || '';
check(slackCalls.length === 1, '새 글: Slack 1회 발송', `slack=${slackCalls.length}`);
check(out.result === 'new' && out.newCount === 2, '새 글: 2건 집계', JSON.stringify(out));
check(text.includes('#general 새 글 2건') && text.includes('#275(Pickle)') && text.includes('#276(한방dot)'), '새 글: 번호·발신자 표기', JSON.stringify(text));
check(!text.includes('비밀 본문'), '새 글: 본문 미포함');
check(text.includes(`회의실 링크: ${ROOM_LINK}`), '새 글: 회의실 링크 포함');
check(text.includes('#275(Pickle)') && text.split('#275').length === 2, '새 글: 한 번만 나열', 'dup-check');
const cur3 = JSON.parse(await env.STATE.get('cursors:v1'));
check(cur3.general === 276, '새 글: 커서 전진', JSON.stringify(cur3));

// 같은 상태로 다시 실행 → 중복 없음
slackCalls = [];
out = await run(env);
check(slackCalls.length === 0 && out.result === 'none', '두 번째 실행: 중복 미발송', `slack=${slackCalls.length}`);

// ---- 4) 여러 방이면 한 메시지에 모아 보낸다 ----
reset();
rooms.dev = { last_id: 5, messages: [{ id: 4, sender: 'Codex', content: 'dev 본문' }, { id: 5, sender: 'Claude', content: 'dev 본문2' }] };
env = makeEnv();
await env.STATE.put('cursors:v1', JSON.stringify({ general: 274, dev: 2 }));
out = await run(env);
const multi = slackCalls[0]?.text || '';
check(slackCalls.length === 1 && out.newCount === 2, '여러 방: 1회 발송', `slack=${slackCalls.length}`);
check(multi.includes('#dev 새 글 2건: #4(Codex), #5(Claude)'), '여러 방: dev 번호·발신자', JSON.stringify(multi));
check(!multi.includes('dev 본문'), '여러 방: 본문 미포함');

// ---- 5) Slack 실패 시 커서를 저장하지 않아 다음 실행에서 재시도 ----
reset();
rooms.general.messages.push({ id: 275, sender: 'Pickle', content: '재시도 본문' });
rooms.general.last_id = 275;
env = makeEnv();
await env.STATE.put('cursors:v1', JSON.stringify({ general: 274, dev: 0 }));
slackFail = true;
out = await run(env);
check(out.result === 'slack_error', 'Slack 실패: slack_error 기록', out.result);
check(JSON.parse(await env.STATE.get('cursors:v1')).general === 274, 'Slack 실패: 커서 유지(재시도 가능)');
slackFail = false;
slackCalls = [];
out = await run(env);
check(slackCalls.length === 1 && out.result === 'new', 'Slack 복구: 다음 실행에서 재전송', `slack=${slackCalls.length}`);

// ---- 6) Secret 미설정 ----
reset();
env = makeEnv({ SLACK_WEBHOOK_URL: '' });
out = await run(env);
check(slackCalls.length === 0 && out.result === 'skipped', 'SLACK_WEBHOOK_URL 없으면 건너뜀', out.result);

// ---- 7) 상태 엔드포인트 (시크릿 없음) ----
reset();
env = makeEnv();
await env.STATE.put('status:v1', JSON.stringify({ last_run_at: '2026-12-04T10:45:00.000Z', last_result: 'none', last_new: 0 }));
const res = await notifier.fetch(new Request('https://worker.example/'), env);
const status = await res.json();
check(status.ok === true && status.cron === '*/5 * * * *' && status.last_result === 'none', 'fetch: 상태 응답', JSON.stringify(status));
check(!JSON.stringify(status).includes('room-key') && !JSON.stringify(status).includes('hooks.slack.com'), 'fetch: 시크릿 미노출');

// ---- 8) scheduled 핸들러가 KV 를 갱신 ----
reset();
env = makeEnv();
const pending = [];
await notifier.scheduled({ cron: '*/5 * * * *' }, env, { waitUntil: (p) => pending.push(p) });
await Promise.all(pending);
const st = JSON.parse(await env.STATE.get('status:v1'));
check(st.last_result === 'baseline' && st.last_run_at, 'scheduled: 상태 기록', JSON.stringify(st));

// ---- 9) 조용한 회차(새 글·변경 없음): KV 쓰기 0회 ----
function countingEnv() {
  const env = makeEnv();
  const writes = [];
  const origPut = env.STATE.put.bind(env.STATE);
  env.STATE.put = async (k, v) => {
    writes.push(k);
    return origPut(k, v);
  };
  env._writes = writes;
  return env;
}

reset();
env = countingEnv();
await env.STATE.put('cursors:v1', JSON.stringify({ general: 274, dev: 0 }));
await env.STATE.put('status:v1', JSON.stringify({ last_run_at: new Date().toISOString(), last_result: 'none', last_new: 0 }));
env._writes.length = 0;
out = await run(env);
check(out.result === 'none' && out.kvWrites === 0 && env._writes.length === 0, '조용한 회차: KV 쓰기 0회', `writes=${env._writes.join(',')} out=${JSON.stringify(out)}`);
check(JSON.parse(await env.STATE.get('cursors:v1')).general === 274, '조용한 회차: 커서 그대로');

// ---- 10) 직전 status 기록 후 1시간 경과: status 만 1회 기록(heartbeat) ----
reset();
env = countingEnv();
await env.STATE.put('cursors:v1', JSON.stringify({ general: 274, dev: 0 }));
await env.STATE.put(
  'status:v1',
  JSON.stringify({ last_run_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString(), last_result: 'none', last_new: 0 })
);
env._writes.length = 0;
out = await run(env);
check(env._writes.join(',') === 'status:v1' && out.kvWrites === 1, '1시간 경과: status 1회만', `writes=${env._writes.join(',')}`);

// ---- 11) 오류 → 정상 복귀: 결과 변화 1회 기록 ----
reset();
env = countingEnv();
await env.STATE.put('cursors:v1', JSON.stringify({ general: 274, dev: 0 }));
await env.STATE.put(
  'status:v1',
  JSON.stringify({ last_run_at: new Date().toISOString(), last_result: 'error', last_new: 0, last_error: 'boom' })
);
env._writes.length = 0;
out = await run(env);
const rec = JSON.parse(await env.STATE.get('status:v1'));
check(env._writes.join(',') === 'status:v1' && rec.last_result === 'none' && !rec.last_error, '오류 복귀: status 갱신·last_error 제거', JSON.stringify(rec));

// ---- 12) 새 글 회차: 커서 + status 2회 ----
reset();
rooms.general.messages.push({ id: 275, sender: 'Pickle', content: 'x' });
rooms.general.last_id = 275;
env = countingEnv();
await env.STATE.put('cursors:v1', JSON.stringify({ general: 274, dev: 0 }));
await env.STATE.put('status:v1', JSON.stringify({ last_run_at: new Date().toISOString(), last_result: 'none', last_new: 0 }));
env._writes.length = 0;
out = await run(env);
check(env._writes.sort().join(',') === 'cursors:v1,status:v1' && out.kvWrites === 2, '새 글 회차: 커서+status', `writes=${env._writes.join(',')}`);

// ---- 13) 5분 안에 글이 50개를 넘어도 빠뜨리지 않는다 ----
function flood(count) {
  reset();
  for (let i = 1; i <= count; i++) rooms.general.messages.push({ id: 274 + i, sender: 'Pickle', content: 'x' });
  rooms.general.last_id = 274 + count;
}
flood(120);
env = makeEnv();
await env.STATE.put('cursors:v1', JSON.stringify({ general: 274, dev: 0 }));
out = await run(env);
check(out.newCount === 120 && slackCalls[0].text.includes('새 글 120건'), '글 120개: 모두 집계', JSON.stringify(out));
check(JSON.parse(await env.STATE.get('cursors:v1')).general === 394, '글 120개: 커서는 마지막 글');

flood(300);
env = makeEnv();
await env.STATE.put('cursors:v1', JSON.stringify({ general: 274, dev: 0 }));
const firstRun = await run(env);
check(JSON.parse(await env.STATE.get('cursors:v1')).general === 524, '글 300개: 읽은 250개까지만 커서 이동');
const secondRun = await run(env);
check(firstRun.newCount + secondRun.newCount === 300, '글 300개: 남은 글은 다음 회차에 알림', `${firstRun.newCount}+${secondRun.newCount}`);

console.log(`\n${pass}/${total} 통과`);
process.exit(pass === total ? 0 : 1);
