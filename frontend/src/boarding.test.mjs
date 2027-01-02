// Run with: node --test src/boarding.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { summariseBoarding, countWalkouts, serviceReport, isRealStop } from './boarding.js';
import { buildInsights } from './insights.js';
import { isStopOffline, isGateClosed } from './stopStatus.js';

let id = 0;
const at = (s) => new Date(Date.UTC(2027, 0, 1, 0, 0, s)).toISOString();
const tel = (s, n) => ({ id: ++id, created_at: at(s), passenger_count: n });
const bus = (s, n, cm) => ({ id: ++id, arrived_at: at(s), waiting_before_boarding: n, distance_cm: cm });
const left = (r) => countWalkouts(r.walkouts, 0);

test('the example: 1 walks away, 7 board, 2 left behind', () => {
  const t = [tel(0, 10), tel(1, 9), ...[8, 7, 6, 5, 4, 3, 2].map((n, i) => tel(11 + i, n))];
  const r = summariseBoarding(t, [bus(10, 9, 3.5), bus(30, 2, 999)]);
  assert.equal(left(r), 1);
  assert.equal(r.visits.length, 1);
  assert.deepEqual([r.visits[0].waiting, r.visits[0].boarded, r.visits[0].leftBehind], [9, 7, 2]);
  assert.equal(r.current, null);
});
test('people arriving while others board are not mixed up', () => {
  const r = summariseBoarding([tel(0, 3), tel(11, 2), tel(12, 3), tel(13, 2)], [bus(10, 3, 4), bus(20, 2, 50)]);
  assert.deepEqual([r.visits[0].boarded, r.visits[0].leftBehind], [2, 2]);
});
test('bus still in the bay', () => {
  const r = summariseBoarding([tel(0, 5), tel(11, 4)], [bus(10, 5, 4)]);
  assert.equal(r.current.boarded, 1);
  assert.equal(r.current.leftBehind, null);
});
test('last exit sent after the departure row still counts as boarded', () => {
  const r = summariseBoarding([tel(0, 5), tel(21, 4)], [bus(10, 5, 4), bus(20, 4, 999)]);
  assert.equal(r.visits[0].boarded, 1);
  assert.equal(left(r), 0);
});
test('reset button is not 10 people leaving', () => {
  const r = summariseBoarding([tel(0, 10), tel(5, 0)], []);
  assert.equal(left(r), 0);
});
test('two buses are kept apart, newest first', () => {
  const r = summariseBoarding([tel(0, 6), tel(11, 5), tel(25, 4), tel(31, 3), tel(32, 2)], [bus(10, 6, 3), bus(20, 5, 99), bus(30, 4, 3), bus(40, 2, 99)]);
  assert.deepEqual(r.visits.map((v) => [v.boarded, v.leftBehind]), [[2, 2], [1, 5]]);
  assert.equal(left(r), 1);
});
test('nothing recorded yet', () => {
  assert.deepEqual(summariseBoarding([], []), { current: null, visits: [], walkouts: [] });
});

test('service report adds up two buses and ignores something passing by', () => {
  const t = [tel(0, 9), tel(5, 8), tel(11, 7), tel(12, 6), tel(13, 5), tel(71, 4), tel(72, 3), tel(73, 2), tel(74, 1), tel(75, 0)];
  const b = [bus(10, 8, 3), bus(20, 5, 99), bus(40, 5, 3), bus(41, 5, 99), bus(70, 5, 3), bus(80, 0, 99)];
  const r = serviceReport(summariseBoarding(t, b), 0);
  assert.equal(r.buses.length, 2);
  assert.deepEqual([r.boarded, r.boardedPerBus, r.leftBehind, r.busesLeavingPeople, r.finishedBuses, r.gaveUp, r.minutesBetweenBuses], [8, 4, 5, 1, 2, 1, 1]);
});
test('service report with no buses', () => {
  const r = serviceReport(summariseBoarding([], []), 0);
  assert.deepEqual([r.buses.length, r.boardedPerBus, r.minutesBetweenBuses], [0, null, null]);
});
test('rush-hour chart uses Malaysia time and ignores live test rows', () => {
  const row = (iso, n, rain, syn) => ({ created_at: iso, passenger_count: n, is_raining: rain, is_synthetic: syn });
  const r = buildInsights([row('2026-12-10T00:00:00Z', 6, false, true), row('2026-12-11T00:00:00Z', 8, true, true), row('2026-12-11T00:30:00Z', 179, false, false)]);
  assert.equal(r.hourly_profile[8].avg_passengers, 7);
  assert.equal(r.hourly_profile[8].is_peak_hour, true);
  assert.deepEqual([r.weather_impact_comparison[0].dry_avg, r.weather_impact_comparison[0].rainy_avg], [6, 8]);
  assert.equal(buildInsights([]), null);
});
test('offline after 30 quiet seconds, gate closes at 10', () => {
  const now = Date.parse('2027-01-02T00:01:00Z');
  assert.equal(isStopOffline('2027-01-02T00:00:45Z', now), false);
  assert.equal(isStopOffline('2027-01-02T00:00:20Z', now), true);
  assert.equal(isStopOffline(undefined, now), false);
  assert.deepEqual([isGateClosed(9, 10), isGateClosed(10, 10)], [false, true]);
});

test('a 0.4 second blip is not a bus, a real stop is', () => {
  const r = summariseBoarding([tel(0, 9)], [bus(10, 9, 3.3), bus(10.4, 9, 999), bus(40, 9, 3), bus(50, 9, 999)]);
  assert.deepEqual(r.visits.map(isRealStop), [true, false]);
});
