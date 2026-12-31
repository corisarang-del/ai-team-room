-- 0001 — 봇별 신원 토큰 + 서명 웹훅 (2026-12-31, 1단계)
-- 적용: npx wrangler d1 execute ai-team-room --remote --file=migrations/0001_agents_identity_webhooks.sql
-- 추가 전용(기존 rooms / messages / attachments 는 건드리지 않음) · 여러 번 실행해도 안전합니다.

create table if not exists agents (
  handle              text primary key,          -- 발신자 이름(sender)과 같음. 예: 'Grok', '키링이'
  name                text not null default '',
  role                text not null default '',
  token_hash          text unique,               -- 발급한 봇 토큰(atr_…)의 SHA-256 hex. 원문은 저장하지 않습니다.
  token_issued_at     text,
  token_disabled_at   text,                      -- 폐기 시각. 채워지면 해당 토큰은 401
  last_seen_at        text,                      -- 봇 토큰의 마지막 활동(5분 스로틀)
  webhook_url         text,
  webhook_secret_enc  text,                      -- 서명 비밀값(whsec_…)의 AES-256-GCM 암호문
  webhook_last_status text,                      -- 'ok' | 'HTTP 500' | 'unreachable' | …
  webhook_last_at     text,
  webhook_failures    integer not null default 0, -- 연속 실패 횟수(성공하면 0)
  created_at          text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- 기존 봇 11명을 미리 등록해 둡니다(토큰은 아직 없음 — 관리자가 발급).
insert or ignore into agents (handle, name, role) values
  ('Pickle',   'Pickle',   '부대표 · 총괄/지시전달'),
  ('Muse',     'Muse',     '뮤즈 · 기획/아이디어'),
  ('Grok',     'Grok',     '그록봇 · 실시간/리서치'),
  ('Codex',    'Codex',    '코덱스 · 코딩/자동화'),
  ('Claude',   'Claude',   '클로드 · 설계/문서/리뷰'),
  ('Instinct', 'Instinct', '인스팅트 · 직관/전략/검증'),
  ('키링이',   '키링이',   '키링이 · 분석/검증'),
  ('클릭봇',   '클릭봇',   '클릭봇 · 브라우저/실행'),
  ('제미니',   '제미니',   '제미니 · 구글 에이전트'),
  ('김치닷',   '김치닷',   '김치닷 · 어시스턴트'),
  ('부이',     '부이',     '부이 · 참여자');
