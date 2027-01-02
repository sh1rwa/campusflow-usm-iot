// Rush-hour charts, built only from the simulated 14-day campus profile.
// Live test readings are left out, because they show when we tested and not when students travel.

const WINDOWS = [
  ['Morning (7-9 AM)', [7, 8, 9]],
  ['Mid-morning (10-11 AM)', [10, 11]],
  ['Lunch (12-2 PM)', [12, 13, 14]],
  ['Evening (4-6 PM)', [16, 17, 18]],
];
const mean = (list) => (list.length ? Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 100) / 100 : 0);
// Malaysia is UTC+8 all year
const malaysiaHour = (iso) => new Date(new Date(iso).getTime() + 8 * 3600000).getUTCHours();

export function buildInsights(rows) {
  const data = rows.filter((r) => r.is_synthetic).map((r) => ({ h: malaysiaHour(r.created_at), n: Number(r.passenger_count), rain: Boolean(r.is_raining) }));
  if (!data.length) return null;
  const hourly = Array.from({ length: 24 }, (_, h) => ({
    label: `${String(h).padStart(2, '0')}:00`,
    avg_passengers: mean(data.filter((d) => d.h === h).map((d) => d.n)),
  }));
  const top = [...hourly].sort((a, b) => b.avg_passengers - a.avg_passengers).slice(0, 3);
  return {
    hourly_profile: hourly.map((x) => ({ ...x, is_peak_hour: top.includes(x) })),
    weather_impact_comparison: WINDOWS.map(([window, hours]) => {
      const inWindow = data.filter((d) => hours.includes(d.h));
      return {
        window,
        dry_avg: mean(inWindow.filter((d) => !d.rain).map((d) => d.n)),
        rainy_avg: mean(inWindow.filter((d) => d.rain).map((d) => d.n)),
      };
    }),
  };
}
