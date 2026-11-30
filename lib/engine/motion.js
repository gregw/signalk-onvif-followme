'use strict';
/*
 * How a followme zone moves the camera toward the aim (wiki/decisions.md, "Motion"). Pure: no
 * Signal K or ONVIF imports.
 *
 * A zone's mode.motion is {type, ...params}; a parameter it leaves out takes the default:
 *  - deadband: the original loop (engine/controller decide). Aims leadS ahead and sends an
 *    AbsoluteMove when an axis drifts past its deadband, at most every minIntervalS, at one
 *    speed for all axes. Defaults are the global settings of the same names.
 *  - paced: an AbsoluteMove every tick to where the boat will be lookaheadS ahead, each axis
 *    at the speed that gets there in lookaheadS. The next tick re-targets before the camera
 *    arrives, so the camera moves continuously and changes speed only as the boat's bearing
 *    rate changes; a lag of e closes at e / lookaheadS per second. Defaults: PACED.
 *  - velocity: ContinuousMove, for the far field (wiki/decisions.md, "Far field motion"). Each
 *    axis runs at the aim's own rate plus a correction of error / correctionS. Where that is
 *    below the slowest rate the camera does, the axis alternates: hold until the camera is
 *    `deadzone` (an angle, so it scales with distance) behind the aim, then move at the
 *    slowest rate until it is `deadzone` ahead. Defaults: VELOCITY.
 *
 * Speeds are in the ONVIF generic speed space 0..1; rates in normalised position units per
 * second. A camera's speed table maps one to the other (motion probe, wiki/phase0.md).
 */

/** Deadband parameters: each defaults to the global setting of the same name. */
const DEADBAND_PARAMS = ['leadS', 'minIntervalS', 'panDeadband', 'tiltDeadband', 'zoomDeadband', 'speed', 'waitIdle'];

const num =
    (lo, hi, unit = '') =>
    (v) =>
        typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi
            ? null
            : `must be ${lo}..${hi}${unit && ' ' + unit}`;

/** Paced parameters: [default, check]. */
const PACED = {
    lookaheadS: [2, num(0.5, 10, 's')],
    maxSpeed: [1, num(0.001, 1)],
    zoomDeadband: [0.02, num(0, 1)],
    // TODO(verify): AbsoluteMove zoom speed against zoom rate was not measured (motion probe
    // measured pan only); 1 is the fastest.
    zoomSpeed: [1, num(0.001, 1)]
};

/**
 * AbsoluteMove pan speed to rate, measured by tools/motion-probe.js on the Phase 0 camera at
 * zoom 0.25 and 0.8 (identical: AbsoluteMove speed does not depend on zoom), reports
 * 2026-10-25T21-31-31-267Z-motion and 2026-10-25T21-42-45-928Z-motion. The 1.0 entry is the
 * clean fit at zoom 0.8; between 0.1 and 1 the line is interpolated (0.3 was too fast to fit:
 * at least 0.21). Tilt uses the same table: TODO(verify) tilt AbsoluteMove rates (only
 * ContinuousMove tilt was measured, and it matched pan).
 * @type {[number, number][]} [speed, units/s], increasing
 */
const DEFAULT_SPEED_TABLE = [
    [0, 0],
    [0.003, 0.0017],
    [0.01, 0.0104],
    [0.03, 0.0343],
    [0.1, 0.119],
    [1, 0.447]
];

/** Velocity parameters: [default, check]. deadzone is radians (SI); the webapp shows degrees. */
const VELOCITY = {
    leadS: [1, num(0, 10, 's')],
    deadzone: [(0.05 * Math.PI) / 180, num(0, (2 * Math.PI) / 180, 'rad')],
    // Below this pan rate the camera does not follow the boat's own rate: it moves at this
    // rate to deadzone ahead, then holds. The camera visibly steps at its slowest rate
    // (Greg, 2026-12-01), so the default is three times that floor at Jackson's calibration.
    // 0 means the camera's slowest. TODO(verify): the slowest rate that pans smoothly.
    catchRate: [(0.15 * Math.PI) / 180, num(0, (5 * Math.PI) / 180, 'rad/s')],
    correctionS: [5, num(1, 60, 's')],
    tiltDeadband: [0.002, num(0, 0.1)],
    zoomDeadband: [0.02, num(0, 1)],
    zoomVelocity: [0.05, num(0.001, 1)]
};

/**
 * ContinuousMove pan rate per unit velocity (units/s) against zoom, measured by
 * tools/motion-probe.js: 0.067 at zoom 0.25 (2026-10-25T21-31-31-267Z), 0.0208 at zoom 0.8
 * (2026-10-25T21-42-45-928Z, at v=1), 0.0161 at zoom 1 (2026-11-30T02-10-30-363Z, v 0.03 to
 * 0.1). Interpolated between, held beyond. Pan only: tilt is far faster at zoom 1
 * (TILT_SLOW_RATE).
 * @type {[number, number][]} [zoom, gain], zoom increasing
 */
const CONTINUOUS_GAIN = [
    [0.25, 0.067],
    [0.8, 0.0208],
    [1, 0.0161]
];
/**
 * The slowest ContinuousMove: at zoom 1, v 0.003 does not move, v 0.004 to 0.02 all give
 * 0.00028 units/s (2026-11-30T02-10-30-363Z). TODO(verify): the floor and dead zone at other
 * zooms; the follower uses these at every zoom.
 */
const CONTINUOUS_FLOOR_RATE = 0.00028;
/**
 * Tilt rate (units/s) at the slowest velocity, before the follower has measured it from the
 * readback. At zoom 1 a v of 0.0174 tilted about 0.0021 then 0.0025 per 1 s tick (follow debug
 * log 2026-11-30T20:53:50Z, camera ptz1925): about 9 times the pan floor, so tilt cannot use the
 * pan gain. TODO(verify): a tilt slow curve on the motion probe, and other zooms.
 */
const TILT_SLOW_RATE = 0.0023;
const CONTINUOUS_MIN_V = 0.005;
/** A velocity command stops the camera by itself after this, so a lost tick cannot leave it moving. */
const VELOCITY_TIMEOUT_MS = 3000;

/** ContinuousMove gain (units/s per unit velocity) at a zoom. */
function continuousGain(zoom, table = CONTINUOUS_GAIN) {
    if (!Number.isFinite(zoom) || zoom <= table[0][0]) return table[0][1];
    for (let i = 1; i < table.length; i++) {
        const [z1, g1] = table[i];
        if (zoom <= z1) {
            const [z0, g0] = table[i - 1];
            return g0 + ((zoom - z0) * (g1 - g0)) / (z1 - z0);
        }
    }
    return table[table.length - 1][1];
}

/** The slowest velocity that moves the camera: the pan floor through the gain. */
const slowestV = (gain) => Math.min(1, Math.max(CONTINUOUS_MIN_V, CONTINUOUS_FLOOR_RATE / gain));

/**
 * One axis of the velocity motion.
 * @param {object} p
 * @param {number} p.e aim minus where the camera is (units; pan already wrapped)
 * @param {number} p.rate the aim's own rate (units/s)
 * @param {number} p.deadzone units
 * @param {number} p.dir direction the axis was moving last tick: 1, -1, or 0 holding
 * @param {number} p.correctionS
 * @param {number} p.gain units/s per unit velocity
 * @param {number} [p.catchRate] units/s: below it, catch at it and hold; never below the
 *   camera's slowest
 * @returns {{v: number, dir: number, mode: 'track'|'catch'|'hold'}} velocity to send; mode:
 *   track = at the needed rate, catch = at catchRate across the deadzone, hold
 */
function velocityAxis({e, rate, deadzone, dir, correctionS, gain, catchRate = 0}) {
    const q = rate + e / correctionS;
    const slowRate = Math.max(CONTINUOUS_FLOOR_RATE, catchRate);
    if (Math.abs(q) >= slowRate) {
        const d = Math.sign(q);
        return {v: d * Math.min(1, Math.max(CONTINUOUS_MIN_V, Math.abs(q) / gain)), dir: d, mode: 'track'};
    }
    const slowest = Math.min(1, Math.max(slowestV(gain), slowRate / gain));
    if (dir !== 0) {
        // Moving at the catch rate: carry on until deadzone ahead of an aim moving the same
        // way, so it takes a while to come back through; an aim standing still or coming the
        // other way only needs reaching (else the hold would end at once, and hunt).
        const stopAt = dir * rate > 0 ? -deadzone : 0;
        if (dir * e > stopAt) return {v: dir * slowest, dir, mode: 'catch'};
        return {v: 0, dir: 0, mode: 'hold'};
    }
    // Holding: move once deadzone behind. An aim coming back toward the camera (e against
    // its rate) is waited for; a large error is tracked above, through the correction.
    if (Math.abs(e) > deadzone && e * rate >= 0) {
        const d = Math.sign(e);
        return {v: d * slowest, dir: d, mode: 'catch'};
    }
    return {v: 0, dir: 0, mode: 'hold'};
}

/**
 * The tilt axis of the velocity motion. Tilt is far faster than pan at the slowest velocity,
 * so a 1 s tick can carry it past the aim; it moves in whole ticks instead. It starts once
 * the error is past the deadband and past one tick's movement, and stops when another tick
 * would overshoot by more than it leaves short. The overshoot is then at most half a tick's
 * movement, below the start threshold, so it never hunts. An aim that tilts faster than the
 * slowest rate is tracked in proportion (TODO(verify): tilt rate is proportional to velocity
 * above the slowest).
 * @param {object} p
 * @param {number} p.e aim minus where the camera is (units)
 * @param {number} p.rate the aim's tilt rate (units/s)
 * @param {number} p.deadband units
 * @param {number} p.dir direction last tick: 1, -1, or 0 holding
 * @param {number} p.slowV the slowest velocity sent
 * @param {number} p.slowRate tilt rate at slowV (units/s)
 * @param {number} p.tickS seconds between ticks
 * @returns {{v: number, dir: number, mode: 'track'|'catch'|'hold'}}
 */
function velocityTilt({e, rate, deadband, dir, slowV, slowRate, tickS}) {
    const step = slowRate * tickS;
    if (Math.abs(rate) > slowRate) {
        const q = rate + e / tickS / 4;
        const d = Math.sign(q);
        return {v: d * Math.min(1, (slowV * Math.abs(q)) / slowRate), dir: d, mode: 'track'};
    }
    if (dir !== 0 && dir * e > step / 2) return {v: dir * slowV, dir, mode: 'catch'};
    if (dir === 0 && Math.abs(e) > Math.max(deadband, step)) {
        const d = Math.sign(e);
        return {v: d * slowV, dir: d, mode: 'catch'};
    }
    return {v: 0, dir: 0, mode: 'hold'};
}

/**
 * One velocity tick.
 * @param {object} p
 * @param {{x: number, y: number, zoom: number}} p.want aim at the boat leadS ahead
 * @param {{x: number, y: number}} p.rate the aim's rate per axis (units/s; pan wrapped)
 * @param {{x: number, y: number, zoom: number}} p.from where the camera is (status)
 * @param {{x: number, y: number, zoom: number}|null} p.dir last tick's direction per axis
 * @param {number|null} p.panPerRadian calibration slope, pan units per radian of bearing
 * @param {object} p.params resolved velocity parameters
 * @param {number} [p.tiltRate] tilt rate at the slowest velocity (units/s), as measured
 * @param {number} [p.tickS] seconds between ticks
 * @returns {{send: {x: number, y: number, zoom: number}, dir: {x: number, y: number, zoom: number},
 *   mode: {x: string, y: string, zoom: string}, error: {x: number, y: number, zoom: number},
 *   deadzone: number, reason: string}} send is a ContinuousMove velocity; all zero = stop
 */
function velocity({want, rate, from, dir, panPerRadian, params, tiltRate = TILT_SLOW_RATE, tickS = 1}) {
    const last = dir || {x: 0, y: 0, zoom: 0};
    // The deadzone is an angle; in pan units through the calibration slope. Without one
    // (fewer samples than a slope needs), 180 degrees per unit: TODO(verify) per camera.
    const perRad = Number.isFinite(panPerRadian) && panPerRadian !== 0 ? Math.abs(panPerRadian) : 1 / Math.PI;
    const deadzone = params.deadzone * perRad;
    const gain = continuousGain(from.zoom);
    const error = {x: panDelta(from.x, want.x), y: want.y - from.y, zoom: want.zoom - from.zoom};
    const x = velocityAxis({
        e: error.x,
        rate: rate.x,
        deadzone,
        dir: last.x,
        correctionS: params.correctionS,
        gain,
        catchRate: (params.catchRate || 0) * perRad
    });
    const y = velocityTilt({
        e: error.y,
        rate: rate.y,
        deadband: params.tiltDeadband,
        dir: last.y,
        slowV: slowestV(gain),
        slowRate: tiltRate,
        tickS
    });
    // Zoom: start past zoomDeadband, stop within a quarter of it or once past the aim.
    let zd = 0;
    if (last.zoom !== 0 && last.zoom * error.zoom > params.zoomDeadband / 4) zd = last.zoom;
    else if (last.zoom === 0 && Math.abs(error.zoom) > params.zoomDeadband) zd = Math.sign(error.zoom);
    const send = {x: x.v, y: y.v, zoom: zd * params.zoomVelocity};
    const moving = send.x !== 0 || send.y !== 0 || send.zoom !== 0;
    return {
        send,
        dir: {x: x.dir, y: y.dir, zoom: zd},
        mode: {x: x.mode, y: y.mode, zoom: zd ? 'zoom' : 'hold'},
        error,
        deadzone,
        reason: moving ? `velocity ${x.mode}` : 'velocity hold'
    };
}

/** The lowest speed sent: ONVIF speed 0 is not a slow move. */
const MIN_SPEED = 0.001;

/**
 * Check a speed table: at least two [speed, rate] pairs, both increasing, speeds in [0, 1].
 * @returns {string|null} error
 */
function checkSpeedTable(t) {
    if (!Array.isArray(t) || t.length < 2) return 'must be at least two [speed, rate] pairs';
    for (let i = 0; i < t.length; i++) {
        const p = t[i];
        if (!Array.isArray(p) || p.length !== 2 || !p.every((v) => typeof v === 'number' && Number.isFinite(v)))
            return `entry ${i} must be [speed, rate]`;
        if (p[0] < 0 || p[0] > 1 || p[1] < 0) return `entry ${i}: speed 0..1, rate >= 0`;
        if (i && (p[0] <= t[i - 1][0] || p[1] <= t[i - 1][1])) return `entry ${i}: speed and rate must increase`;
    }
    return null;
}

/**
 * The speed that moves at `rate` units/s: piecewise linear through the table, through the
 * origin below its first entry, and its last speed above its last rate.
 */
function speedFor(rate, table = DEFAULT_SPEED_TABLE) {
    const r = Math.abs(rate);
    let prev = [0, 0];
    for (const p of table) {
        if (r <= p[1]) return p[1] === prev[1] ? p[0] : prev[0] + ((r - prev[1]) * (p[0] - prev[0])) / (p[1] - prev[1]);
        prev = p;
    }
    return table[table.length - 1][0];
}

/**
 * Check a zone's motion object. Deadband overrides are checked by `checkSetting` (the global
 * settings' checks); paced ones by PACED. Unknown keys are refused, not ignored.
 * @param {object|null|undefined} m
 * @param {(key: string, value: any) => string|null} checkSetting
 * @returns {{motion: object|null, error: string|null}} the motion to store (null: deadband,
 *   all defaults) or an error
 */
function checkMotion(m, checkSetting) {
    if (m === undefined || m === null) return {motion: null, error: null};
    if (typeof m !== 'object') return {motion: null, error: 'motion must be an object'};
    const {type, ...params} = m;
    const out = {type};
    if (type === 'deadband') {
        for (const [k, v] of Object.entries(params)) {
            if (!DEADBAND_PARAMS.includes(k)) return {motion: null, error: `motion.${k} is not a deadband parameter`};
            if (v === undefined || v === null) continue;
            const err = checkSetting(k, v);
            if (err) return {motion: null, error: `motion.${k} ${err}`};
            out[k] = v;
        }
        return {motion: out, error: null};
    }
    const typed = {paced: PACED, velocity: VELOCITY}[type];
    if (typed) {
        for (const [k, v] of Object.entries(params)) {
            if (!typed[k]) return {motion: null, error: `motion.${k} is not a ${type} parameter`};
            if (v === undefined || v === null) continue;
            const err = typed[k][1](v);
            if (err) return {motion: null, error: `motion.${k} ${err}`};
            out[k] = v;
        }
        return {motion: out, error: null};
    }
    return {motion: null, error: `motion.type '${type}' not supported`};
}

/**
 * A zone's motion with every parameter filled in.
 * @param {object|null|undefined} motion zone's mode.motion
 * @param {object} settings global settings (deadband defaults)
 * @returns {{type: string, params: object}}
 */
function resolveMotion(motion, settings) {
    const type = (motion && motion.type) || 'deadband';
    const given = motion || {};
    const params = {};
    const typed = {paced: PACED, velocity: VELOCITY}[type];
    if (typed) {
        for (const [k, [d]] of Object.entries(typed)) params[k] = given[k] ?? d;
    } else {
        for (const k of DEADBAND_PARAMS) params[k] = given[k] ?? settings[k];
    }
    return {type, params};
}

/** Signed shortest pan difference b - a, pan wrapping over [-1, 1]. */
function panDelta(a, b) {
    let d = (b - a) % 2;
    if (d > 1) d -= 2;
    if (d < -1) d += 2;
    return d;
}

/**
 * One paced tick.
 * @param {object} p
 * @param {{x: number, y: number, zoom: number}} p.want aim at the boat lookaheadS ahead
 * @param {{x: number, y: number}|null} p.from where the camera is (status), else where it was
 *   last sent; null: unknown (first move), go at maxSpeed
 * @param {number|null} p.lastZoom zoom last sent, null if none
 * @param {object} p.params resolved paced parameters
 * @param {[number, number][]} [p.table] the camera's speed table
 * @returns {{send: {x: number, y: number, zoom: number}, speed: {x: number, y: number, zoom: number}, rate: {x: number, y: number}|null, reason: string}}
 */
function paced({want, from, lastZoom, params, table = DEFAULT_SPEED_TABLE}) {
    const zoom =
        lastZoom !== null && lastZoom !== undefined && Math.abs(want.zoom - lastZoom) <= params.zoomDeadband
            ? lastZoom
            : want.zoom;
    const send = {x: want.x, y: want.y, zoom};
    if (!from) {
        const s = params.maxSpeed;
        return {send, speed: {x: s, y: s, zoom: params.zoomSpeed}, rate: null, reason: 'first'};
    }
    const rate = {
        x: Math.abs(panDelta(from.x, want.x)) / params.lookaheadS,
        y: Math.abs(want.y - from.y) / params.lookaheadS
    };
    const sp = (r) => Math.min(params.maxSpeed, Math.max(MIN_SPEED, speedFor(r, table)));
    return {send, speed: {x: sp(rate.x), y: sp(rate.y), zoom: params.zoomSpeed}, rate, reason: 'paced'};
}

module.exports = {
    DEADBAND_PARAMS,
    PACED,
    VELOCITY,
    CONTINUOUS_GAIN,
    CONTINUOUS_FLOOR_RATE,
    TILT_SLOW_RATE,
    velocityTilt,
    slowestV,
    CONTINUOUS_MIN_V,
    VELOCITY_TIMEOUT_MS,
    continuousGain,
    velocityAxis,
    velocity,
    DEFAULT_SPEED_TABLE,
    MIN_SPEED,
    checkSpeedTable,
    checkMotion,
    resolveMotion,
    speedFor,
    panDelta,
    paced
};
