/**
 * ai-team-room-slack-notifier — 회의실 새 글 5분 확인 → Slack #자동화 신호
 *
 * 2026-12-04 닷츠(한방dot) 요청으로 만든 경량 Cron Worker 입니다.
 *  · 5분마다(간격 5분) 방 목록의 마지막 글 번호를 확인합니다.
 *  · 마지막으로 본 번호 이후 새 글이 있을 때만 Slack 으로 새 글 번호·발신자를 보냅니다.
 *  · 변경이 없으면 Slack 을 부르지 않습니다. (토큰·호출 낭비 없음)
 *  · 회의실 글 본문은 절대 옮기지 않습니다. 방 이름·글 번호·발신자·회의실 링크만 보냅니다.
 *  · 첫 실행은 기준선만 저장하고 알리지 않습니다. (과거 글 폭주 방지)
 *
 * 필요한 Secret: ROOM_API_KEY, SLACK_WEBHOOK_URL
 * 바인딩: STATE(KV) — 방별 커서와 마지막 실행 상태만 저장
 * @한방dot·@Codex·CEO 즉시 호출은 Pages 쪽 _worker.js 가 담당하고, 이 Worker 는 5분 요약만 맡습니다.
 */

const ROOM_LINK = 'https://ai-team-room-2jc.pages.dev';
const UA = 'ai-team-room-slack-notifier/1.0';
const CURSOR_KEY = 'cursors:v1';
const STATUS_KEY = 'status:v1';
const MAX_LIST = 12; // Slack 한 줄에 나열할 글 번호 상한

async function roomApi(env, path) {
  const res = await fetch(String(env.ROOM_BASE || ROOM_LINK) + path, {
    headers: {
      Authorization: 'Bearer ' + env.ROOM_API_KEY,
      'User-Agent': UA,
      Accept: 'application/json',
    },
  });
  if (!res.ok) throw new Error('room api ' + res.status);
  return res.json();
}

function entryList(messages) {
  const shown = messages.slice(0, MAX_LIST).map((m) => `#${m.id}(${String(m.sender || '?').trim()})`);
  if (messages.length > MAX_LIST) shown.push(`외 ${messages.length - MAX_LIST}건`);
  return shown.join(', ');
}

async function readJson(kv, key) {
  try {
    const raw = await kv.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function run(env) {
  if (!env.ROOM_API_KEY || !env.SLACK_WEBHOOK_URL) {
    console.warn('[notifier] missing ROOM_API_KEY or SLACK_WEBHOOK_URL');
    return { result: 'skipped' };
  }

  const now = new Date().toISOString();
  const cursors = (await readJson(env.STATE, CURSOR_KEY)) || {};
  const { rooms } = await roomApi(env, '/api/rooms');
  const lines = [];
  let newCount = 0;
  let baseline = false;
  const next = { ...cursors };

  for (const room of rooms || []) {
    const slug = room.slug;
    const lastId = Number(room.last_id || 0);
    const seen = cursors[slug];

    if (!Number.isFinite(seen)) {
      // 첫 실행: 기준선만 저장하고 알리지 않는다.
      next[slug] = lastId;
      baseline = true;
      continue;
    }
    if (!lastId || lastId <= seen) {
      next[slug] = Number.isFinite(seen) ? seen : 0;
      continue;
    }

    const data = await roomApi(
      env,
      `/api/rooms/${encodeURIComponent(slug)}/messages?after=${seen}&limit=50`
    );
    const messages = data.messages || [];
    const latest = Number(data.latest_id || lastId);
    newCount += messages.length || Math.max(1, lastId - seen);
    lines.push(
      messages.length
        ? `#${slug} 새 글 ${messages.length}건: ${entryList(messages)}`
        : `#${slug} 새 글 (마지막 #${latest})`
    );
    next[slug] = Math.max(latest, lastId);
  }

  let result = 'none';
  if (lines.length) {
    const text = [
      `[AI 팀 회의실 새 글] ${lines.join('\n')}`,
      `회의실 링크: ${ROOM_LINK}`,
    ].join('\n');
    try {
      const res = await fetch(env.SLACK_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
        body: JSON.stringify({ text }),
      });
      result = res.ok ? 'new' : 'slack_error';
      if (!res.ok) console.warn('[notifier] slack non-2xx', res.status);
    } catch (err) {
      result = 'slack_error';
      console.warn('[notifier] slack failed', String(err && err.message ? err.message : err));
    }
  } else if (baseline) {
    result = 'baseline';
  }

  // Slack 전송이 실패하면 커서를 저장하지 않아 다음 5분 실행에서 같은 글을 다시 알린다.
  if (result !== 'slack_error') {
    await env.STATE.put(CURSOR_KEY, JSON.stringify(next));
  }

  await env.STATE.put(
    STATUS_KEY,
    JSON.stringify({ last_run_at: now, last_result: result, last_new: newCount })
  );
  console.log('[notifier] run_done', result, 'new=' + newCount);
  return { result, newCount };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env));
  },

  // 상태 확인용 (시크릿·글 내용 없음)
  async fetch(request, env) {
    const status = (await readJson(env.STATE, STATUS_KEY)) || {};
    return new Response(
      JSON.stringify({
        ok: true,
        service: 'ai-team-room-slack-notifier',
        cron: '*/5 * * * *',
        room_base: String(env.ROOM_BASE || ROOM_LINK),
        last_run_at: status.last_run_at || null,
        last_result: status.last_result || null,
        last_new: status.last_new ?? null,
      }),
      { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } }
    );
  },
};

export { run };
