-- ============================================================================
-- CampusFlow (CPC357) — Supabase PostgreSQL Schema & Realtime Setup
-- Paste this entire file into: Supabase Dashboard -> SQL Editor -> New Query -> Run
-- ============================================================================

-- 1. Telemetry Logs (Live ESP32-S3 stream + 14-Day Synthetic Baseline)
create table if not exists public.telemetry_logs (
    id bigserial primary key,
    created_at timestamptz not null default now(),
    stop_id text not null default 'USM_DK_STOP_1',
    passenger_count integer not null check (passenger_count >= 0),
    crowd_level text not null,
    temperature_c double precision not null,
    humidity_pct double precision not null,
    rain_adc integer not null,
    is_raining boolean not null default false,
    is_synthetic boolean not null default false
);

-- 2. Shuttle Bus Arrival Events
create table if not exists public.bus_arrivals (
    id bigserial primary key,
    arrived_at timestamptz not null default now(),
    stop_id text not null default 'USM_DK_STOP_1',
    waiting_before_boarding integer not null default 0,
    distance_cm double precision not null
);

-- 3. Predictive Crowding & Weather-Surge Alerts
create table if not exists public.alerts (
    id bigserial primary key,
    created_at timestamptz not null default now(),
    alert_type text not null,
    severity text not null,
    message text not null,
    active boolean not null default true
);

-- Helpful Indexes for Fast Dashboard & Analytics Queries
create index if not exists idx_telemetry_created_at on public.telemetry_logs (created_at desc);
create index if not exists idx_telemetry_is_synthetic on public.telemetry_logs (is_synthetic, created_at desc);
create index if not exists idx_bus_arrivals_arrived_at on public.bus_arrivals (arrived_at desc);
create index if not exists idx_alerts_active on public.alerts (active, created_at desc);

-- Allow Read Access to React Frontend (Anon Key) & Full Access via Backend API/Service Key
alter table public.telemetry_logs enable row level security;
alter table public.bus_arrivals enable row level security;
alter table public.alerts enable row level security;

drop policy if exists "Allow public read telemetry_logs" on public.telemetry_logs;
create policy "Allow public read telemetry_logs" on public.telemetry_logs for select using (true);

drop policy if exists "Allow public insert telemetry_logs" on public.telemetry_logs;
create policy "Allow public insert telemetry_logs" on public.telemetry_logs for insert with check (true);

drop policy if exists "Allow public read bus_arrivals" on public.bus_arrivals;
create policy "Allow public read bus_arrivals" on public.bus_arrivals for select using (true);

drop policy if exists "Allow public insert bus_arrivals" on public.bus_arrivals;
create policy "Allow public insert bus_arrivals" on public.bus_arrivals for insert with check (true);

drop policy if exists "Allow public read alerts" on public.alerts;
create policy "Allow public read alerts" on public.alerts for select using (true);

drop policy if exists "Allow public write alerts" on public.alerts;
create policy "Allow public write alerts" on public.alerts for all using (true) with check (true);

-- Enable Supabase Realtime WebSockets on all 3 tables (ignore error if already added)
do $$
begin
  begin
    alter publication supabase_realtime add table public.telemetry_logs;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.bus_arrivals;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.alerts;
  exception when duplicate_object then null;
  end;
end $$;
