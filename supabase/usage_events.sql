-- KTX 자동 예매 도우미: 사용 통계 테이블
-- 확장(anon 키)은 INSERT만 가능, 조회/수정/삭제 불가. 조회는 대시보드(관리자)에서만.

create table if not exists public.ktx_usage_events (
  id            bigint generated always as identity primary key,
  created_at    timestamptz not null default now(),
  event         text not null check (event in ('search_start', 'search_stop', 'reserved')),
  user_hash     text not null check (user_hash ~ '^[0-9a-f]{64}$'),      -- SHA-256(카카오 회원번호 or 설치ID)
  user_tail     text check (user_tail ~ '^[0-9]{4}$'),                    -- 카카오 회원번호 끝 4자리 (미연결이면 null)
  kakao_linked  boolean not null default false,
  version       text check (char_length(version) <= 20),
  reserve_type  text check (reserve_type in ('예약', '예약대기')),
  train         text check (char_length(train) <= 30),
  travel_date   text check (char_length(travel_date) <= 30),
  route         text check (char_length(route) <= 60),
  attempts      integer check (attempts between 0 and 10000000),
  duration_sec  integer check (duration_sec between 0 and 31536000),
  reason        text check (char_length(reason) <= 60)
);

create index if not exists ktx_usage_events_created_at_idx on public.ktx_usage_events (created_at desc);
create index if not exists ktx_usage_events_user_hash_idx  on public.ktx_usage_events (user_hash);

alter table public.ktx_usage_events enable row level security;

-- 권한: anon은 INSERT만 (return=minimal 이라 SELECT 권한 불필요)
revoke all on public.ktx_usage_events from anon, authenticated;
grant insert on public.ktx_usage_events to anon;

drop policy if exists "ktx anon insert only" on public.ktx_usage_events;
create policy "ktx anon insert only" on public.ktx_usage_events
  for insert to anon
  with check (created_at > now() - interval '5 minutes' and created_at < now() + interval '5 minutes');
