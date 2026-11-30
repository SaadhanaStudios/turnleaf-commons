-- The Workroom database (Neon, database "turnleaf"): what sync-db.mjs and collect.mjs write and the Workroom reads.
-- Applied by hand once (30 Nov 2026). Keep this file in step with any change made in the Neon console.
create table plan_posts (seq text not null, ref text not null, book text not null, platform text not null, label text, at text, caption text, alt text, images jsonb, thumb text, ord int,
  account text, kind text, title text, link text, board text, note text, primary key (seq, ref));
create table posted (seq text not null, ref text not null, at timestamptz, link text, primary key (seq, ref));
create table buffer_loaded (seq text not null, ref text not null, at timestamptz, primary key (seq, ref));
create table paused (seq text primary key, reason text, since timestamptz);
create table runs (id bigserial primary key, at timestamptz not null default now(), job text, ok boolean, posted int, notes jsonb);
create table account_daily (day date not null, seq text not null, platform text, handle text, followers int, posts int, reach int, views int, interactions int, profile_views int, extra jsonb,
  updated_at timestamptz default now(), primary key (day, seq));
create table post_metrics (seq text not null, ref text, link text not null, posted_at timestamptz, views int, reach int, likes int, comments int, shares int, saved int, extra jsonb,
  updated_at timestamptz default now(), primary key (seq, link));
create table post_metrics_daily (day date not null, seq text not null, link text not null, views int, reach int, likes int, comments int, shares int, saved int, primary key (day, seq, link));
create table collector_errors (at timestamptz default now(), source text, message text);
create table meta (key text primary key, value text, updated_at timestamptz default now());
-- One row per sequence: planned, posted (TikTok: loaded into Buffer and past its time), due and not yet posted, next and last times (London).
create view seq_status as with n as (select to_char(now() at time zone 'Europe/London','YYYY-MM-DD HH24:MI') t),
  x as (select p.*, (d.seq is not null or (p.platform = 'TikTok' and b.seq is not null and p.at <= n.t)) done, d.at posted_at, b.seq is not null loaded, n.t
        from plan_posts p cross join n left join posted d on d.seq = p.seq and d.ref = p.ref left join buffer_loaded b on b.seq = p.seq and b.ref = p.ref)
  select seq, min(book) book, min(platform) platform, min(account) account, count(*) total, count(*) filter (where done) posted, count(*) filter (where loaded) in_buffer,
    count(*) filter (where not done and at <= t) due, min(at) filter (where not done) next_at, min(at) start_at, max(at) end_at, max(posted_at) last_posted,
    (select reason from paused z where z.seq = x.seq) paused
  from x group by seq;
