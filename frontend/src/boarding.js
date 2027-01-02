// One door, one sensor. Whether a bus is in the bay decides what a person going out means:
//   bus there    -> they boarded
//   no bus there -> they left without a bus
// The board already sends the count on every change, and one bus row on arrival (< 15 cm) and one on departure.

const BUS_PRESENT_CM = 15;
// Exits come one at a time, so a sudden drop to 0 is the reset button or a restart, not people leaving.
const RESET_DROP = 3;
export const SEND_ANOTHER_BUS_AT = 4;

export function summariseBoarding(telemetryRows, busRows) {
  const events = [
    ...busRows.map((r) => ({ kind: 0, t: new Date(r.arrived_at).getTime(), count: Number(r.waiting_before_boarding), row: r })),
    ...telemetryRows.map((r) => ({ kind: 1, t: new Date(r.created_at).getTime(), count: Number(r.passenger_count), row: r })),
  ].sort((a, b) => a.t - b.t || a.kind - b.kind || Number(a.row.id) - Number(b.row.id));

  const visits = [];
  const walkouts = []; // { t, people }
  let bus = null;
  let prev = null;

  for (const e of events) {
    const drop = prev === null ? 0 : prev - e.count;
    const isReset = e.count === 0 && drop >= RESET_DROP;
    if (drop > 0 && !isReset) {
      if (bus) bus.boarded += drop;
      else walkouts.push({ t: e.t, people: drop });
    }
    prev = e.count;

    if (e.kind === 0) {
      if (Number(e.row.distance_cm) < BUS_PRESENT_CM) {
        bus = { id: e.row.id, arrivedAt: e.row.arrived_at, waiting: e.count, departedAt: null, boarded: 0, leftBehind: null };
        visits.push(bus);
      } else if (bus) {
        bus.leftBehind = e.count;
        bus.departedAt = e.row.arrived_at;
        bus = null;
      }
    }
  }

  return { current: bus, visits: visits.reverse(), walkouts };
}

export function countWalkouts(walkouts, sinceMs) {
  return walkouts.reduce((sum, w) => (w.t >= sinceMs ? sum + w.people : sum), 0);
}

// A very short stop with nobody boarding is something passing the sensor, not a bus serving the stop.
const MIN_STOP_MS = 3000;
const ms = (iso) => new Date(iso).getTime();
export const isRealStop = (v) => v.boarded > 0 || !v.departedAt || ms(v.departedAt) - ms(v.arrivedAt) >= MIN_STOP_MS;

export function serviceReport(summary, sinceMs) {
  const buses = summary.visits
    .filter((v) => ms(v.arrivedAt) >= sinceMs)
    .filter(isRealStop);
  const finished = buses.filter((v) => v.leftBehind !== null);
  const sum = (key, list) => list.reduce((n, v) => n + v[key], 0);
  const boarded = sum('boarded', buses);
  return {
    buses,
    boarded,
    boardedPerBus: buses.length ? boarded / buses.length : null,
    leftBehind: sum('leftBehind', finished),
    busesLeavingPeople: finished.filter((v) => v.leftBehind > 0).length,
    finishedBuses: finished.length,
    gaveUp: countWalkouts(summary.walkouts, sinceMs),
    minutesBetweenBuses:
      buses.length > 1 ? (ms(buses[0].arrivedAt) - ms(buses[buses.length - 1].arrivedAt)) / 60000 / (buses.length - 1) : null,
  };
}
