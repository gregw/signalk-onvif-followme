'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Store} = require('../lib/plugin/store');
const {CameraManager} = require('../lib/plugin/cameras');
const {Follower} = require('../lib/plugin/follower');
const {fakeCamera} = require('./sim/fake-camera');
const g = require('../lib/engine/geometry');
const {wrapPan} = require('../lib/engine/calibration');
const {measuredCamera} = require('./sim/measured-camera');

const TICK = 1000;
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} vs ${b}`);
const CAM = {latitude: -27.35, longitude: 153.25, height: 30};
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;
function at(bearingDeg, range) {
    const k = g.metresPerDegree(CAM.latitude);
    return {
        latitude: CAM.latitude + (range * Math.cos(rad(bearingDeg))) / k.lat,
        longitude: CAM.longitude + (range * Math.sin(rad(bearingDeg))) / k.lon
    };
}
// Synthetic camera, as in calibration.test.js.
function truePtz(p) {
    const {bearing, range} = g.bearingRange(CAM, p);
    return {
        x: wrapPan((deg(bearing) - 200) / 180),
        y: -deg(g.depression(CAM.height, range)) / 45,
        zoom: Math.min(1, range / 3000)
    };
}
function ring(points) {
    const c = points.map((p) => [p.longitude, p.latitude]);
    return {type: 'Polygon', coordinates: [[...c, c[0]]]};
}

async function setup(t, {wrap = null, ...opts} = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'follow-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    let now = 1_000_000;
    const clock = () => now;
    const store = new Store(dir, {now: clock}).load();
    const cam = await store.putCamera('c1', {conn: {hostname: 'h'}, pose: {position: CAM}});
    for (const p of [at(160, 400), at(190, 1200), at(220, 800), at(250, 2000)]) {
        await store.addSample(cam.calibrationId, {latitude: p.latitude, longitude: p.longitude}, truePtz(p));
    }
    // Follow zone: a wedge 150..260 degrees, 300..2500 m. Fixed zone: close in, 300..450 m, 190..210.
    const wedge = [at(150, 300), at(150, 2500), at(205, 2600), at(260, 2500), at(260, 300)];
    await store.createZone({
        cameraId: 'c1',
        priority: 2,
        geometry: {ref: 'r-f', refName: 'Wedge', polygon: ring(wedge)}
    });
    const fixed = await store.createZone({
        cameraId: 'c1',
        priority: 1,
        mode: {type: 'fixed'},
        geometry: {
            ref: 'r-x',
            refName: 'Close',
            polygon: ring([at(190, 300), at(190, 450), at(210, 450), at(210, 300)])
        }
    });
    await store.setFixedView(fixed.id, {x: 0.05, y: -0.5, zoom: 0});

    const fakes = [];
    const cameras = new CameraManager({
        createAdapter: () => {
            const f = fakeCamera('honest', {clock});
            fakes.push(f.adapter);
            return wrap ? wrap(f.adapter) : f.adapter;
        },
        now: clock
    });
    let deliver = null;
    const app = {
        subscriptionmanager: {
            subscribe: (cmd, unsubs, onErr, onDelta) => {
                assert.equal(cmd.context, 'vessels.self');
                assert.deepEqual(
                    cmd.subscribe.map((s) => s.path),
                    ['navigation.position', 'navigation.courseOverGroundTrue', 'navigation.speedOverGround']
                );
                deliver = onDelta;
                unsubs.push(() => (deliver = null));
            }
        }
    };
    const follower = new Follower({app, store, cameras, now: clock, tickMs: TICK, ...opts});
    follower.start();
    t.after(() => follower.stop());
    const fix = (p, cog = null, sog = null) => {
        const values = [{path: 'navigation.position', value: p}];
        if (cog !== null) values.push({path: 'navigation.courseOverGroundTrue', value: cog});
        if (sog !== null) values.push({path: 'navigation.speedOverGround', value: sog});
        deliver({context: 'vessels.urn:x', updates: [{values}]});
    };
    // Advance the clock a tick at a time, awaiting each tick.
    const run = async (ms, each) => {
        for (let t0 = 0; t0 < ms; t0 += TICK) {
            now += TICK;
            if (each) each(now);
            await follower.tick();
        }
    };
    const moves = () => fakes.flatMap((a) => a.calls.filter((c) => c[0] === 'absoluteMove').map((c) => c[1]));
    return {store, follower, fix, run, moves, clock, setNow: (v) => (now = v), fixed, fakes};
}

test('off by default: nothing moves', async (t) => {
    const {follower, fix, run, moves} = await setup(t);
    fix(at(200, 1000));
    await run(3000);
    assert.equal(moves().length, 0);
    assert.equal(follower.status().cameras.c1.reason, 'off');
    assert.equal(follower.status().cameras.c1.zone, null);
});

test('follows a moving boat: hold on entry, at most one move per interval, aims at the boat', async (t) => {
    const {store, follower, fix, run, moves} = await setup(t);
    await store.putSettings({followEnabled: true, leadS: 0});
    // Boat at 5 m/s along the 1000 m arc from 170 to 240 degrees (1000 m arc ~ 17.5 m per degree).
    let b = 170;
    const step = () => {
        b += ((5 / 17.45) * TICK) / 1000; // per tick
        fix(at(b, 1000));
    };
    await run(4500, step);
    assert.equal(moves().length, 0, 'inside the hold time');
    const st = follower.status().cameras.c1;
    assert.equal(st.zone, null);
    assert.equal(st.reason, 'outside (hold)');
    assert.equal(st.pending.to.name, 'Wedge');
    assert.ok(st.pending.remainingS > 0 && st.pending.remainingS <= 1, `hold left ${st.pending.remainingS}`);
    assert.deepEqual(
        st.inZones.map((z) => z.name),
        ['Wedge']
    );
    assert.ok(Math.abs(st.range - 1000) < 1, `range ${st.range}`);
    await run(30000, step);
    const ms = moves();
    // 5 m/s at 1000 m is 0.29 deg/s, 0.0016 pan units/s: the 0.003 deadband is crossed about
    // every 1.9 s, so at a 1 s tick the camera moves every 2 s, in ~0.6 deg steps.
    assert.ok(ms.length >= 13 && ms.length <= 17, `one move per 2 s: ${ms.length}`);
    for (let i = 1; i < ms.length; i++) {
        const step = Math.abs(ms[i].x - ms[i - 1].x);
        assert.ok(step > 0.003 && step < 0.005, `pan step ${step}`);
    }
    const last = ms[ms.length - 1];
    const want = truePtz(at(b, 1000));
    assert.ok(Math.abs(last.x - want.x) < 0.01, `pan ${last.x} vs ${want.x}`);
    assert.ok(Math.abs(last.y - want.y) < 0.005, `tilt ${last.y} vs ${want.y}`);
    // Constant range: zoom never changes after the first move (deadband).
    assert.equal(new Set(ms.map((m) => m.zoom)).size, 1);
});

test('a timer firing slightly early does not skip a 1 s move', async (t) => {
    const {store, fix, moves, follower, setNow, clock} = await setup(t);
    await store.putSettings({followEnabled: true, leadS: 0, holdS: 0, minIntervalS: 1});
    // A fast pan (2 deg per tick, well past the deadband) on ticks 999 ms apart.
    for (let i = 0; i < 6; i++) {
        setNow(clock() + 999);
        fix(at(180 + 2 * i, 1000));
        await follower.tick();
    }
    assert.equal(moves().length, 6);
});

test('lead: aims ahead along COG/SOG', async (t) => {
    const {store, fix, run, moves} = await setup(t);
    await store.putSettings({followEnabled: true, leadS: 4, holdS: 0});
    const p = at(200, 1000);
    // Heading 290 true at 5 m/s: 20 m ahead.
    fix(p, rad(290), 5);
    await run(TICK);
    const ahead = g.metresPerDegree(p.latitude);
    const q = {
        latitude: p.latitude + (20 * Math.cos(rad(290))) / ahead.lat,
        longitude: p.longitude + (20 * Math.sin(rad(290))) / ahead.lon
    };
    assert.ok(Math.abs(moves()[0].x - truePtz(q).x) < 0.002, `${moves()[0].x} vs ${truePtz(q).x}`);
});

test('fixed zone: its view, then the same view again every hold time', async (t) => {
    const {store, follower, fix, run, moves} = await setup(t);
    await store.putSettings({followEnabled: true, holdS: 2, leadS: 0});
    const view = {x: 0.05, y: -0.5, zoom: 0};
    // Entry hold 2 s, first move, then keepalive every 2 s while the boat moves about inside.
    let i = 0;
    await run(9000, () => fix(at(195 + (i++ % 8), 380)));
    const ms = moves();
    assert.ok(ms.length >= 3 && ms.length <= 4, `view then keepalives: ${ms.length}`);
    for (const m of ms) assert.deepEqual(m, view);
    assert.match(follower.status().cameras.c1.reason, /keepalive|deadband/);
});

test('leaving all zones releases after the hold; stale position stops; manual pause blocks', async (t) => {
    const {store, follower, fix, run, moves} = await setup(t);
    await store.putSettings({followEnabled: true, holdS: 2, leadS: 0, staleS: 3});
    fix(at(200, 1000));
    await run(2500);
    assert.ok(moves().length >= 1);
    // Outside: during the hold the zone stays active (still following), then it releases
    // and nothing more is sent.
    fix(at(100, 1000));
    await run(1000);
    assert.equal(follower.status().cameras.c1.zone.name, 'Wedge');
    assert.equal(follower.status().cameras.c1.pending.to, null, 'release pending');
    assert.deepEqual(follower.status().cameras.c1.inZones, []);
    await run(1500);
    assert.equal(follower.status().cameras.c1.reason, 'outside all zones');
    assert.equal(follower.status().cameras.c1.zone, null);
    const released = moves().length;
    await run(3000, () => fix(at(100, 1000)));
    assert.equal(moves().length, released, 'nothing sent once released');
    // Back in, then the fixes stop: stale.
    fix(at(220, 1500));
    await run(4000);
    assert.equal(follower.status().cameras.c1.reason, 'position stale');
    // Manual pause.
    fix(at(220, 1500));
    follower.pause('c1', 5000);
    const m = moves().length;
    await run(2000, () => fix(at(225, 1500)));
    assert.equal(moves().length, m);
    assert.match(follower.status().cameras.c1.reason, /paused/);
    follower.resume('c1');
    await run(500, () => fix(at(225, 1500)));
    assert.equal(moves().length, m + 1);
});

test('bad deltas are ignored, never thrown', async (t) => {
    const {follower, fix} = await setup(t);
    follower.onDelta(null);
    follower.onDelta({updates: [{values: [{path: 'navigation.position', value: {latitude: 'x'}}]}]});
    assert.equal(follower.fix, null);
    fix(at(200, 1000));
    assert.ok(follower.fix);
});

test('trace: one record per camera per tick while enabled, with the aim and what was sent', async (t) => {
    let on = true;
    const records = [];
    const trace = {enabled: () => on, write: (r) => records.push(r)};
    const {store, fix, run, moves} = await setup(t, {trace});
    await run(2000);
    assert.equal(records.length, 0, 'nothing while following is off');

    await store.putSettings({followEnabled: true, leadS: 0, holdS: 0});
    const p = at(200, 1000);
    fix(p, rad(290), 5);
    await run(TICK);
    assert.equal(records.length, 1);
    const r = records[0];
    assert.equal(r.camera, 'c1');
    assert.equal(r.reason, 'first');
    assert.deepEqual(r.fix, {...p, ageS: 1});
    assert.deepEqual(r.cog, {value: rad(290), ageS: 1});
    assert.deepEqual(r.zone.name, 'Wedge');
    assert.equal(r.pending, null);
    assert.deepEqual(r.target, p, 'no lead');
    assert.equal(r.aim.method, 'triangle');
    assert.equal(r.aim.neighbours.length, 3);
    assert.equal(r.aim.weights.view.length, 3);
    assert.ok(Math.abs(r.aim.range - 1000) < 1);
    assert.deepEqual(r.send, moves()[0]);
    assert.equal(r.last, null);
    assert.ok(!Number.isNaN(Date.parse(r.t)));

    await run(TICK);
    assert.equal(records[1].reason, 'deadband');
    assert.equal(records[1].send, null);
    assert.deepEqual(records[1].last, {...moves()[0], ageS: 1});

    // Outside every zone: still a record, with no zone and no aim.
    fix(at(90, 1000));
    await run(TICK);
    const out = records[2];
    assert.equal(out.zone, null);
    assert.equal(out.aim, undefined);
    assert.equal(out.reason, 'outside all zones');

    on = false;
    await run(3000);
    assert.equal(records.length, 3, 'nothing once disabled');
});

/** The wedge zone of setup() switched to paced, on a camera whose speed table matches the fake. */
async function pacedSetup(t, motion = {}) {
    const ctx = await setup(t);
    const {store} = ctx;
    const c1 = store.camera('c1');
    await store.putCamera('c1', {
        ...c1,
        speedTable: [
            [0.001, 0.001],
            [1, 1]
        ]
    });
    const wedge = store.state.zones.find((z) => z.geometry.refName === 'Wedge');
    await store.putZone(wedge.id, {cameraId: 'c1', mode: {type: 'followme', motion: {type: 'paced', ...motion}}});
    await store.putSettings({followEnabled: true, holdS: 0});
    return ctx;
}

test('paced zone: a move every tick, speed per axis from the rate, camera stays on the boat', async (t) => {
    const {follower, fix, run, fakes} = await pacedSetup(t);
    // 5 m/s along the 1000 m arc, as in the deadband test: 0.0016 pan units/s.
    let b = 170;
    const rad1000 = (5 / 1000) * (180 / Math.PI); // degrees per second
    const step = () => {
        b += (rad1000 * TICK) / 1000;
        fix(at(b, 1000), rad(b + 90), 5);
    };
    await run(30000, step);
    const absMoves = fakes[0].calls.filter((c) => c[0] === 'absoluteMove');
    assert.equal(absMoves.length, 30, 'one move per tick, no deadband pauses');
    for (const c of absMoves)
        assert.ok(c[2] && c[2].x > 0 && c[2].x <= 1 && c[2].zoom === 1, `speed ${JSON.stringify(c[2])}`);
    // Steady state: the pan speed is the boat's bearing rate (the fake's speed is its rate).
    const steady = absMoves.slice(10).map((c) => c[2].x);
    const want = rad1000 / 180;
    for (const sp of steady) near(sp, want, want * 0.15, 'pan speed tracks the bearing rate');
    // The camera itself (fake position) is on the boat, give or take one tick of travel.
    const st = await fakes[0].getStatus();
    const boat = truePtz(at(b, 1000));
    near(st.x, boat.x, 0.002, 'pan on the boat');
    near(st.y, boat.y, 0.002, 'tilt on the boat');
    assert.equal(follower.status().cameras.c1.reason, 'paced');
    assert.equal(follower.status().cameras.c1.zone.motion, 'paced');
});

test('paced zone: status failure falls back to the last target; trace shows the motion', async (t) => {
    const records = [];
    const ctx = await setup(t, {trace: {enabled: () => true, write: (r) => records.push(r)}});
    const {store, follower, fix, run, fakes} = ctx;
    const wedge = store.state.zones.find((z) => z.geometry.refName === 'Wedge');
    await store.putZone(wedge.id, {cameraId: 'c1', mode: {type: 'followme', motion: {type: 'paced', lookaheadS: 4}}});
    await store.putSettings({followEnabled: true, holdS: 0});
    fix(at(200, 1000));
    await run(TICK);
    const first = records.at(-1);
    assert.equal(first.reason, 'paced', 'status read: rate from where the camera is');
    assert.deepEqual(first.motion, {
        type: 'paced',
        params: {lookaheadS: 4, maxSpeed: 1, zoomDeadband: 0.02, zoomSpeed: 1}
    });
    assert.ok(first.status && Number.isFinite(first.status.x));
    assert.ok(first.speed && first.rate);

    follower.cameras.status = async () => {
        throw new Error('timeout');
    };
    fix(at(201, 1000));
    await run(TICK);
    const r = records.at(-1);
    assert.equal(r.reason, 'paced');
    assert.equal(r.status, null);
    // From the last target: 1 degree of bearing (1/180 units) over 4 s.
    near(r.rate.x, 1 / 180 / 4, 1e-4, 'rate from the last target');
    assert.equal(fakes[0].calls.filter((c) => c[0] === 'absoluteMove').length, 2);
});

test('a deadband zone takes its own parameters over the global settings', async (t) => {
    const {store, fix, run, moves} = await setup(t);
    const wedge = store.state.zones.find((z) => z.geometry.refName === 'Wedge');
    // A huge zone pan deadband: after the first move, a 3 degree shift is held.
    await store.putZone(wedge.id, {
        cameraId: 'c1',
        mode: {type: 'followme', motion: {type: 'deadband', panDeadband: 0.1, leadS: 0}}
    });
    await store.putSettings({followEnabled: true, holdS: 0, panDeadband: 0.003});
    fix(at(200, 1000));
    await run(TICK);
    fix(at(203, 1000));
    await run(3000);
    assert.equal(moves().length, 1, 'held by the zone deadband, not the global one');
});

/** The wedge zone of setup() switched to velocity, on a camera with the measured ContinuousMove. */
async function velocitySetup(t, motion = {}, opts = {}) {
    const ctx = await setup(t, {wrap: (a) => measuredCamera(a), ...opts});
    const {store} = ctx;
    const wedge = store.state.zones.find((z) => z.geometry.refName === 'Wedge');
    await store.putZone(wedge.id, {cameraId: 'c1', mode: {type: 'followme', motion: {type: 'velocity', ...motion}}});
    await store.putSettings({followEnabled: true, holdS: 0});
    return ctx;
}

/** A boat on the arc at `range` m moving `sog` m/s clockwise from bearing b0; returns step(). */
function arcBoat(fix, range, sog, b0) {
    let b = b0;
    const degPerS = (sog / range) * (180 / Math.PI);
    return {
        step: () => {
            b += (degPerS * TICK) / 1000;
            fix(at(b, range), rad(b + 90), sog);
        },
        bearing: () => b
    };
}

test('velocity zone, boat slower than the camera can pan: holds and slow moves across the deadzone', async (t) => {
    const {follower, fix, run, fakes} = await velocitySetup(t, {catchRate: 0});
    // 2000 m, 1.38 m/s: 0.00069 rad/s, 0.00022 pan units/s (the jackson log's rate), below the
    // 0.00028 floor. Deadzone 0.05 degrees = 0.00028 units here (180 degrees per unit).
    const boat = arcBoat(fix, 2000, 1.38, 200);
    const reasons = [];
    const errors = [];
    await run(30000, boat.step); // settle: catch up and zoom from wherever the fake starts
    for (let i = 0; i < 120; i++) {
        await run(TICK, boat.step);
        reasons.push(follower.status().cameras.c1.reason);
        const st = await fakes[0].getStatus();
        errors.push(truePtz(at(boat.bearing(), 2000)).x - st.x);
    }
    const calls = fakes[0].calls.map((c) => c[0]);
    assert.ok(!calls.includes('absoluteMove'), 'velocity never sends AbsoluteMove');
    for (const c of fakes[0].calls.filter((q) => q[0] === 'continuousMove')) assert.equal(c[2], 3000, 'timeout');
    // Lead 1 s: the aim is 0.00022 ahead of the boat, inside one deadzone.
    const worst = Math.max(...errors.map(Math.abs));
    assert.ok(worst < 0.0008, `pan stays within the deadzone band of the boat: worst ${worst}`);
    const mean = errors.reduce((a, b) => a + b, 0) / errors.length;
    assert.ok(Math.abs(mean) < 0.0004, `no drift: mean error ${mean}`);
    assert.ok(reasons.includes('velocity hold') && reasons.includes('velocity catch'), 'holds and moves');
    // Few long cycles, not a hitch every tick: count hold starts.
    let cycles = 0;
    for (let i = 1; i < reasons.length; i++)
        if (reasons[i] === 'velocity hold' && reasons[i - 1] !== 'velocity hold') cycles++;
    assert.ok(cycles >= 4 && cycles <= 15, `hold/move cycles in 120 s: ${cycles}`);
    const moving = reasons.filter((r) => r !== 'velocity hold').length / reasons.length;
    // At the floor 0.00028 against 0.00022: moving about 79% of the time.
    near(moving, 0.79, 0.12, 'share of time moving');
    assert.equal(follower.status().cameras.c1.zone.motion, 'velocity');
});

test('velocity zone, boat fast enough: tracks continuously; leaving the zone stops the camera', async (t) => {
    const {follower, fix, run, fakes} = await velocitySetup(t);
    // 1000 m, 5 m/s: 0.0016 pan units/s.
    const boat = arcBoat(fix, 1000, 5, 200);
    await run(30000, boat.step);
    const before = fakes[0].calls.length;
    const errors = [];
    for (let i = 0; i < 30; i++) {
        await run(TICK, boat.step);
        assert.equal(follower.status().cameras.c1.reason, 'velocity track');
        const st = await fakes[0].getStatus();
        errors.push(Math.abs(truePtz(at(boat.bearing(), 1000)).x - st.x));
    }
    // Lead 1 s: the camera runs about 0.0016 ahead of the boat; within 0.003.
    assert.ok(Math.max(...errors) < 0.003, `on the boat: ${Math.max(...errors)}`);
    const later = fakes[0].calls.slice(before).map((c) => c[0]);
    assert.ok(!later.includes('stop'), 'no stops while tracking');
    assert.equal(later.filter((c) => c === 'continuousMove').length, 30, 'a ContinuousMove every tick');
    assert.ok(follower.status().cameras.c1.velocity.x > 0);

    // Out of every zone (beyond 2600 m): one Stop, then nothing.
    fix(at(200, 4000));
    await run(TICK);
    assert.equal(fakes[0].calls.at(-1)[0], 'stop');
    const n = fakes[0].calls.length;
    await run(3 * TICK);
    assert.equal(fakes[0].calls.length, n, 'nothing more outside');
    assert.equal(follower.status().cameras.c1.velocity, null);
});

test('velocity zone: no camera position stops the camera; switching to paced stops it too', async (t) => {
    const records = [];
    const {store, follower, fix, run, fakes} = await velocitySetup(
        t,
        {},
        {trace: {enabled: () => true, write: (r) => records.push(r)}}
    );
    const boat = arcBoat(fix, 1000, 5, 200);
    await run(5000, boat.step);
    assert.equal(fakes[0].calls.at(-1)[0], 'continuousMove');
    assert.ok(records.at(-1).velocity && records.at(-1).rate, 'trace has the velocity decision');
    const real = follower.cameras.status.bind(follower.cameras);
    follower.cameras.status = async () => {
        throw new Error('timeout');
    };
    await run(TICK, boat.step);
    assert.equal(follower.status().cameras.c1.reason, 'velocity: no camera position');
    assert.equal(fakes[0].calls.at(-1)[0], 'stop');
    follower.cameras.status = real;
    await run(TICK, boat.step);
    assert.equal(fakes[0].calls.at(-1)[0], 'continuousMove', 'resumes');

    const wedge = store.state.zones.find((z) => z.geometry.refName === 'Wedge');
    await store.putZone(wedge.id, {cameraId: 'c1', mode: {type: 'followme', motion: {type: 'paced'}}});
    await run(TICK, boat.step);
    const last = fakes[0].calls.slice(-3).map((c) => c[0]);
    assert.ok(last.includes('stop') && last.at(-1) === 'absoluteMove', `stop, then paced: ${last}`);
});

test('velocity zone, catch rate: short quick moves ahead of the boat, long holds', async (t) => {
    const {follower, fix, run, fakes} = await velocitySetup(t, {deadzone: (0.2 * Math.PI) / 180});
    // As above, 0.00022 pan units/s; catch 0.15 deg/s = 0.00083 units/s at 180 degrees per unit.
    const boat = arcBoat(fix, 2000, 1.38, 200);
    const reasons = [];
    const errors = [];
    await run(30000, boat.step);
    const settled = fakes[0].calls.length;
    for (let i = 0; i < 120; i++) {
        await run(TICK, boat.step);
        reasons.push(follower.status().cameras.c1.reason);
        const st = await fakes[0].getStatus();
        errors.push(truePtz(at(boat.bearing(), 2000)).x - st.x);
    }
    // The fake records the rate it moves at (units/s).
    const sent = fakes[0].calls
        .slice(settled)
        .filter((q) => q[0] === 'continuousMove')
        .map((q) => Math.abs(q[1].x));
    for (const r of sent.filter((r) => r > 0)) assert.ok(r >= 0.0008, `pans at the catch rate: ${r}`);
    const moving = reasons.filter((r) => r !== 'velocity hold').length / reasons.length;
    // 0.00022 / 0.00083: moving about 27% of the time.
    near(moving, 0.27, 0.1, 'share of time moving');
    // Deadzone 0.2 degrees = 0.0011 units: the boat stays within about that of the camera.
    const worst = Math.max(...errors.map(Math.abs));
    assert.ok(worst < 0.0011 + 0.0009, `within the deadzone and a tick: worst ${worst}`);
    let cycles = 0;
    for (let i = 1; i < reasons.length; i++)
        if (reasons[i] === 'velocity hold' && reasons[i - 1] !== 'velocity hold') cycles++;
    // A cycle: hold while the boat crosses 2 deadzones (0.0022 units at 0.00022/s, 10 s), then
    // catch 0.0022 at 0.00083 - 0.00022 (about 4 s, in whole ticks): about 15 s.
    assert.ok(cycles >= 6 && cycles <= 10, `hold/move cycles in 120 s: ${cycles}`);
});

test('velocity zone, tilt 9 times faster than pan: corrects in a tick or two without hunting', async (t) => {
    // The jackson log (zoom 1) tilted about 9 times the pan gain; here the zoom is 0.65, pan gain
    // about 0.03. At 0.3 the previous tilt (pan gain, correction tracking) hunts; checked.
    const tiltGain = 0.3;
    const {follower, fix, run, fakes} = await velocitySetup(t, {}, {wrap: (a) => measuredCamera(a, {tiltGain})});
    const boat = arcBoat(fix, 2000, 1.38, 200);
    await run(30000, boat.step);
    // Knock the tilt off by 0.004, as if it had drifted: it must come back and stay.
    const st0 = await fakes[0].getStatus();
    await fakes[0].absoluteMove({x: st0.x, y: st0.y + 0.004, zoom: st0.zoom});
    const tiltDirs = [];
    const ys = [];
    for (let i = 0; i < 40; i++) {
        await run(TICK, boat.step);
        tiltDirs.push(Math.sign(follower.status().cameras.c1.velocity?.y || 0));
        ys.push((await fakes[0].getStatus()).y - truePtz(at(boat.bearing(), 2000)).y);
    }
    let reversals = 0;
    let lastDir = 0;
    for (const d of tiltDirs.filter((d) => d !== 0)) {
        if (lastDir && d !== lastDir) reversals++;
        lastDir = d;
    }
    assert.equal(reversals, 0, `tilt never reverses: ${tiltDirs.join(',')}`);
    const end = ys.slice(-20).map(Math.abs);
    assert.ok(Math.max(...end) < 0.0025, `tilt settles within the deadband and half a tick: ${Math.max(...end)}`);
    assert.ok(follower.status().cameras.c1.zone.motion === 'velocity');
});
