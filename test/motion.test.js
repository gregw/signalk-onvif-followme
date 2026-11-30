'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../lib/engine/motion');

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} vs ${b}`);
const SETTINGS = {
    leadS: 2,
    minIntervalS: 1,
    panDeadband: 0.003,
    tiltDeadband: 0.003,
    zoomDeadband: 0.02,
    speed: null,
    waitIdle: false,
    holdS: 5
};
const checkSetting = (k, v) => (typeof v === 'number' && v >= 0 && v <= 60 ? null : 'bad');

test('speedFor: worked values through the measured table', () => {
    near(m.speedFor(0.0104), 0.01, 1e-12, 'table entry');
    near(m.speedFor(0.0343), 0.03, 1e-12, 'table entry');
    // Halfway in rate between 0.0104 and 0.0343 is halfway in speed.
    near(m.speedFor((0.0104 + 0.0343) / 2), 0.02, 1e-12, 'interpolated');
    // Below the first entry: through the origin.
    near(m.speedFor(0.00085), 0.0015, 1e-12, 'below first');
    near(m.speedFor(-0.0104), 0.01, 1e-12, 'sign ignored');
    assert.equal(m.speedFor(5), 1, 'beyond the table: fastest');
    near(
        m.speedFor(0.5, [
            [0.5, 1],
            [1, 2]
        ]),
        0.25,
        1e-12,
        'custom table, origin segment'
    );
});

test('checkSpeedTable', () => {
    assert.equal(m.checkSpeedTable(m.DEFAULT_SPEED_TABLE), null);
    assert.match(m.checkSpeedTable([[0.1, 0.1]]), /two/);
    assert.match(
        m.checkSpeedTable([
            [0.1, 0.1],
            [0.05, 0.2]
        ]),
        /increase/
    );
    assert.match(
        m.checkSpeedTable([
            [0.1, 0.1],
            [2, 0.2]
        ]),
        /speed 0..1/
    );
    assert.match(
        m.checkSpeedTable([
            [0.1, 0.1],
            ['a', 0.2]
        ]),
        /\[speed, rate\]/
    );
});

test('checkMotion: absent, deadband overrides, paced, refusals', () => {
    assert.deepEqual(m.checkMotion(undefined, checkSetting), {motion: null, error: null});
    assert.deepEqual(m.checkMotion({type: 'deadband', panDeadband: 0.006, speed: null}, checkSetting), {
        motion: {type: 'deadband', panDeadband: 0.006},
        error: null
    });
    assert.deepEqual(m.checkMotion({type: 'paced', lookaheadS: 3}, checkSetting), {
        motion: {type: 'paced', lookaheadS: 3},
        error: null
    });
    assert.match(m.checkMotion({type: 'paced', panDeadband: 0.1}, checkSetting).error, /not a paced parameter/);
    assert.match(m.checkMotion({type: 'deadband', lookaheadS: 2}, checkSetting).error, /not a deadband parameter/);
    assert.match(m.checkMotion({type: 'paced', lookaheadS: 0.1}, checkSetting).error, /lookaheadS must be 0.5..10/);
    assert.match(m.checkMotion({type: 'deadband', leadS: 99}, checkSetting).error, /leadS bad/);
    assert.match(m.checkMotion({type: 'warp'}, checkSetting).error, /not supported/);
    assert.match(m.checkMotion('fast', checkSetting).error, /object/);
});

test('resolveMotion: defaults from the global settings or PACED', () => {
    assert.deepEqual(m.resolveMotion(null, SETTINGS), {
        type: 'deadband',
        params: {
            leadS: 2,
            minIntervalS: 1,
            panDeadband: 0.003,
            tiltDeadband: 0.003,
            zoomDeadband: 0.02,
            speed: null,
            waitIdle: false
        }
    });
    assert.equal(m.resolveMotion({type: 'deadband', panDeadband: 0.01}, SETTINGS).params.panDeadband, 0.01);
    assert.deepEqual(m.resolveMotion({type: 'paced', maxSpeed: 0.3}, SETTINGS), {
        type: 'paced',
        params: {lookaheadS: 2, maxSpeed: 0.3, zoomDeadband: 0.02, zoomSpeed: 1}
    });
});

test('panDelta: shortest way round the +-1 seam', () => {
    near(m.panDelta(0.2, 0.5), 0.3, 1e-12, 'plain');
    near(m.panDelta(0.95, -0.95), 0.1, 1e-12, 'across the seam forwards');
    near(m.panDelta(-0.95, 0.95), -0.1, 1e-12, 'across the seam backwards');
});

test('paced: a worked tick', () => {
    const params = m.resolveMotion({type: 'paced'}, SETTINGS).params;
    // Boat 0.0208 units ahead in pan over 2 s lookahead: 0.0104 units/s, speed 0.01. Tilt 0.0686
    // units in 2 s: 0.0343 units/s, speed 0.03.
    const d = m.paced({
        want: {x: 0.5208, y: 0.8686, zoom: 0.51},
        from: {x: 0.5, y: 0.8},
        lastZoom: 0.5,
        params
    });
    assert.equal(d.reason, 'paced');
    near(d.rate.x, 0.0104, 1e-12, 'pan rate');
    near(d.speed.x, 0.01, 1e-9, 'pan speed');
    near(d.speed.y, 0.03, 1e-9, 'tilt speed');
    assert.equal(d.speed.zoom, 1);
    assert.deepEqual(d.send, {x: 0.5208, y: 0.8686, zoom: 0.5}, 'zoom within its deadband holds');
    // Zoom past its deadband moves; a far target is capped at maxSpeed; a still one at MIN_SPEED.
    const far = m.paced({
        want: {x: -0.9, y: 0.8, zoom: 0.6},
        from: {x: 0.5, y: 0.8},
        lastZoom: 0.5,
        params: {...params, maxSpeed: 0.3}
    });
    assert.equal(far.send.zoom, 0.6);
    assert.equal(far.speed.x, 0.3, 'capped');
    assert.equal(far.speed.y, m.MIN_SPEED, 'no tilt change');
    // Across the seam: 0.98 to -0.98 is 0.04 units, not 1.96.
    near(
        m.paced({want: {x: -0.98, y: 0, zoom: 0}, from: {x: 0.98, y: 0}, lastZoom: 0, params}).rate.x,
        0.02,
        1e-12,
        'seam'
    );
});

test('paced: first move goes at maxSpeed', () => {
    const params = {...m.resolveMotion({type: 'paced'}, SETTINGS).params, maxSpeed: 0.5};
    const d = m.paced({want: {x: 0.1, y: 0.2, zoom: 0.3}, from: null, lastZoom: null, params});
    assert.equal(d.reason, 'first');
    assert.deepEqual(d.speed, {x: 0.5, y: 0.5, zoom: 1});
    assert.deepEqual(d.send, {x: 0.1, y: 0.2, zoom: 0.3});
});

test('continuousGain: the measured points, interpolated between, held beyond', () => {
    assert.equal(m.continuousGain(0.25), 0.067);
    assert.equal(m.continuousGain(1), 0.0161);
    near(m.continuousGain(0.9), (0.0208 + 0.0161) / 2, 1e-12, 'halfway 0.8..1');
    assert.equal(m.continuousGain(0.1), 0.067);
    assert.equal(m.continuousGain(NaN), 0.067);
});

test('velocityAxis: track above the floor, catch and hold below it', () => {
    const base = {deadzone: 0.00028, correctionS: 5, gain: 0.0161};
    // Above the floor: v is the needed rate over the gain.
    let a = m.velocityAxis({...base, e: 0, rate: 0.001, dir: 0});
    assert.equal(a.mode, 'track');
    near(a.v, 0.001 / 0.0161, 1e-12, 'track v');
    // Correction: a lag of 0.0005 adds 0.0001 units/s.
    near(m.velocityAxis({...base, e: 0.0005, rate: 0.001, dir: 1}).v, 0.0011 / 0.0161, 1e-12, 'with correction');
    // The jackson case, 0.00022 units/s, below the 0.00028 floor.
    const slowest = 0.00028 / 0.0161;
    a = m.velocityAxis({...base, e: 0.0002, rate: 0.00022, dir: 0});
    assert.deepEqual(a, {v: 0, dir: 0, mode: 'hold'}, 'inside the deadzone: hold');
    a = m.velocityAxis({...base, e: 0.00029, rate: 0.00022, dir: 0});
    assert.equal(a.mode, 'catch', 'deadzone behind: move');
    near(a.v, slowest, 1e-12, 'at the slowest rate');
    a = m.velocityAxis({...base, e: -0.0002, rate: 0.00022, dir: 1});
    assert.equal(a.mode, 'catch', 'ahead, but not yet by the deadzone: carry on');
    a = m.velocityAxis({...base, e: -0.0003, rate: 0.00022, dir: 1});
    assert.deepEqual(a, {v: 0, dir: 0, mode: 'hold'}, 'deadzone ahead: hold');
    a = m.velocityAxis({...base, e: -0.0003, rate: 0.00022, dir: 0});
    assert.equal(a.mode, 'hold', 'ahead of an aim coming back toward the camera: wait for it');
    a = m.velocityAxis({...base, e: -0.0003, rate: 0, dir: 0});
    assert.equal(a.mode, 'catch', 'a stationary aim off by the deadzone: move to it');
    assert.equal(a.dir, -1);
    a = m.velocityAxis({...base, e: -0.0001, rate: 0, dir: -1});
    assert.equal(a.mode, 'catch', 'moving down, a stationary aim still below');
    a = m.velocityAxis({...base, e: 0.00001, rate: 0, dir: -1});
    assert.equal(a.mode, 'hold', 'reached a stationary aim: hold there, not deadzone past it');
    // Never below the slowest velocity that moves at all.
    near(m.velocityAxis({...base, e: 0, rate: 0.00029, dir: 0, gain: 0.067}).v, 0.005, 1e-12, 'min v');
});

test('velocity: deadzone from the calibration slope, pan across the seam, zoom on and off', () => {
    const params = m.resolveMotion({type: 'velocity'}, SETTINGS).params;
    assert.deepEqual(params, {
        leadS: 1,
        deadzone: (0.05 * Math.PI) / 180,
        catchRate: (0.15 * Math.PI) / 180,
        correctionS: 5,
        tiltDeadband: 0.002,
        zoomDeadband: 0.02,
        zoomVelocity: 0.05
    });
    const r = m.velocity({
        want: {x: -0.9999, y: 0.5, zoom: 1},
        rate: {x: 0.001, y: 0},
        from: {x: 0.9999, y: 0.5, zoom: 1},
        dir: null,
        panPerRadian: 1 / Math.PI,
        params
    });
    // 0.05 degrees at 180 degrees per unit.
    near(r.deadzone, 0.05 / 180, 1e-12, 'deadzone in pan units');
    near(r.error.x, 0.0002, 1e-12, 'pan error across the seam');
    near(r.send.x, (0.001 + 0.0002 / 5) / 0.0161, 1e-12, 'pan v');
    assert.equal(r.send.y, 0);
    assert.equal(r.send.zoom, 0);
    assert.equal(r.reason, 'velocity track');

    const z = (wantZoom, fromZoom, dz) =>
        m.velocity({
            want: {x: 0, y: 0, zoom: wantZoom},
            rate: {x: 0, y: 0},
            from: {x: 0, y: 0, zoom: fromZoom},
            dir: {x: 0, y: 0, zoom: dz},
            panPerRadian: 1 / Math.PI,
            params
        });
    assert.equal(z(0.83, 0.8, 0).send.zoom, 0.05, 'past the zoom deadband: zoom in');
    assert.equal(z(0.81, 0.8, 1).send.zoom, 0.05, 'still more than a quarter of it to go');
    assert.equal(z(0.804, 0.8, 1).send.zoom, 0, 'within a quarter: stop');
    assert.equal(z(0.79, 0.8, 1).send.zoom, 0, 'past the aim: stop');
    assert.equal(z(0.81, 0.8, 0).send.zoom, 0, 'inside the deadband: hold');
    const still = z(0.8, 0.8, 0);
    assert.equal(still.reason, 'velocity hold');
    // A negative calibration slope (pan decreasing with bearing) gives the same deadzone.
    const neg = m.velocity({
        want: {x: 0, y: 0, zoom: 0},
        rate: {x: 0, y: 0},
        from: {x: 0, y: 0, zoom: 0},
        dir: null,
        panPerRadian: -1 / Math.PI,
        params
    });
    near(neg.deadzone, 0.05 / 180, 1e-12, 'abs slope');
});

test('checkMotion: velocity parameters', () => {
    assert.deepEqual(m.checkMotion({type: 'velocity', deadzone: 0.002, leadS: 0}, checkSetting), {
        motion: {type: 'velocity', deadzone: 0.002, leadS: 0},
        error: null
    });
    assert.match(m.checkMotion({type: 'velocity', deadzone: 1}, checkSetting).error, /deadzone must be 0..0.0349/);
    assert.match(m.checkMotion({type: 'velocity', lookaheadS: 2}, checkSetting).error, /not a velocity parameter/);
});

test('velocityAxis: below catchRate, catch at it (not the floor) and hold', () => {
    const base = {deadzone: 0.0003, correctionS: 5, gain: 0.0161, catchRate: 0.0009};
    // Aim moving 0.0005/s: above the floor but below the catch rate, so not tracked.
    let a = m.velocityAxis({...base, e: 0.0004, rate: 0.0005, dir: 0});
    assert.equal(a.mode, 'catch');
    near(a.v, 0.0009 / 0.0161, 1e-12, 'at the catch rate');
    a = m.velocityAxis({...base, e: 0.0002, rate: 0.0005, dir: 0});
    assert.equal(a.mode, 'hold', 'inside the deadzone');
    a = m.velocityAxis({...base, e: -0.0002, rate: 0.0005, dir: 1});
    assert.equal(a.mode, 'catch', 'not yet deadzone ahead');
    a = m.velocityAxis({...base, e: -0.00031, rate: 0.0005, dir: 1});
    assert.equal(a.mode, 'hold', 'deadzone ahead: hold');
    a = m.velocityAxis({...base, e: 0.0001, rate: 0.001, dir: 0});
    assert.equal(a.mode, 'track', 'faster than the catch rate: tracked');
    // catchRate below the floor: the floor.
    a = m.velocityAxis({...base, catchRate: 0, e: 0.0004, rate: 0.0001, dir: 0});
    near(a.v, m.CONTINUOUS_FLOOR_RATE / 0.0161, 1e-12, 'at the floor');
});

test('velocityTilt: whole ticks, stop before overshooting by more than half a tick, no hunting', () => {
    const base = {deadband: 0.002, rate: 0, slowV: 0.0174, slowRate: 0.0023, tickS: 1};
    // The 2026-11-30 log: tilt 0.0013 off, inside the deadband: hold.
    assert.equal(m.velocityTilt({...base, e: -0.0013, dir: 0}).mode, 'hold');
    // Past the deadband but less than a tick's movement (0.0023): hold, a tick would overshoot more.
    assert.equal(m.velocityTilt({...base, e: -0.0021, dir: 0}).mode, 'hold');
    let a = m.velocityTilt({...base, e: -0.0024, dir: 0});
    assert.deepEqual(a, {v: -0.0174, dir: -1, mode: 'catch'});
    // One tick later 0.0001 short: less than half a tick, stop.
    assert.equal(m.velocityTilt({...base, e: -0.0001, dir: -1}).mode, 'hold');
    // Still more than half a tick to go: carry on.
    assert.equal(m.velocityTilt({...base, e: -0.0015, dir: -1}).mode, 'catch');
    // Overshot by up to half a tick: below the start threshold, so it holds (no hunting).
    assert.equal(m.velocityTilt({...base, e: 0.00115, dir: 0}).mode, 'hold');
    // A deadband bigger than a tick's movement is the threshold.
    assert.equal(m.velocityTilt({...base, slowRate: 0.001, e: 0.0019, dir: 0}).mode, 'hold');
    assert.equal(m.velocityTilt({...base, slowRate: 0.001, e: 0.0021, dir: 0}).mode, 'catch');
    // An aim tilting faster than the slowest rate is tracked in proportion.
    a = m.velocityTilt({...base, rate: 0.0046, e: 0, dir: 0});
    assert.equal(a.mode, 'track');
    near(a.v, 0.0348, 1e-12, 'twice the slowest rate: twice slowV');
});
