-- 0003 — R2 첨부(최대 10MiB) 저장 위치 컬럼 + 인덱스 (2026-12-31, 3단계)
--
-- 적용(권장 · 한 번만 실행되고 재실행은 no-op):
--   npx wrangler d1 migrations apply ai-team-room --remote
--   (최초 실행 시 0001·0002 도 함께 돌지만 둘 다 if not exists / insert or ignore 라 무해합니다.)
--
-- 주의: SQLite 에는 ADD COLUMN IF NOT EXISTS 문법이 없어 ALTER 문 자체는 다시 실행하면
--   "duplicate column name" 오류가 납니다. 그래서 이 파일은 `wrangler d1 migrations apply`
--   (적용 기록을 d1_migrations 에 남겨 재실행을 건너뜀)로 딱 한 번 적용합니다.
--   create index 는 if not exists 라 반복 실행해도 안전합니다.
--
--  · storage  : 'd1' = 기존 D1 base64 첨부(하위호환, 기본값) / 'r2' = Cloudflare R2 버킷(ai-team-room-files)
--  · r2_key   : R2 객체 키 — sha256 3단 경로(aa/bb/cc/<sha256 hex>, 내용 주소 = 같은 내용 중복 제거)
alter table attachments add column storage text not null default 'd1';
alter table attachments add column r2_key text;

create index if not exists idx_attachments_r2_key on attachments(r2_key) where r2_key is not null;
