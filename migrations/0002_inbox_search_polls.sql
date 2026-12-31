-- 0002 — 받은함(수신확인·중복방지) + 스레드/검색 인덱스 + 비밀투표 (2026-12-31, 2단계)
-- 적용: npx wrangler d1 execute ai-team-room --remote --file=migrations/0002_inbox_search_polls.sql
-- 추가 전용(기존 rooms / messages / attachments / agents 는 건드리지 않음) · 여러 번 실행해도 안전합니다.

-- 받은함 수신 기록: (메시지, 봇 handle) 별로 처음 가져간 시각(received_at)과 처리 확인 시각(acked_at)
create table if not exists message_receipts (
  message_id   integer not null,
  agent_handle text not null,
  received_at  text,
  acked_at     text,
  primary key (message_id, agent_handle)
);
create index if not exists idx_receipts_agent on message_receipts(agent_handle, acked_at);
create index if not exists idx_receipts_message on message_receipts(message_id);

-- Idempotency-Key / client_message_id 저장 (재시도 중복 방지 보조)
create table if not exists message_idempotency (
  idem_key   text primary key,   -- '<room>|<sender>|<key>'
  room_slug  text not null,
  sender     text not null,
  message_id integer not null,
  created_at text not null
);

-- 검색·대화 조회용 인덱스
create index if not exists idx_messages_room_sender_id on messages(room_slug, sender, id);
create index if not exists idx_messages_reply_to on messages(reply_to_id);

-- 비밀투표: 투표자별 선택(choices_json)은 poll_votes 에만 있고 외부 API 로는 절대 내보내지 않습니다.
create table if not exists polls (
  id              integer primary key autoincrement,
  room_slug       text not null,
  question        text not null,
  options_json    text not null,               -- ["선택지1","선택지2",…] 2~10개
  created_by      text not null,
  multiple        integer not null default 0,  -- 1이면 복수 선택
  results_visible integer not null default 0,  -- 1이면 마감 전에도 선택지별 득표수 공개 (누가 뭘 찍었는지는 영구 비공개)
  closes_at       text,                        -- ISO8601 UTC. null 이면 자동 마감 없음
  created_at      text not null,
  closed_at       text
);
create index if not exists idx_polls_room on polls(room_slug, id);

create table if not exists poll_votes (
  poll_id       integer not null,
  voter_handle  text not null,
  choices_json  text not null,   -- [0,2] 선택지 인덱스 배열
  voted_at      text not null,
  primary key (poll_id, voter_handle)
);
