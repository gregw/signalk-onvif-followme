'use strict';
/*
 * The fake camera (fake-camera.js) with ContinuousMove pan and tilt as measured on the Phase 0
 * camera (wiki/phase0.md, "Slow pan probe"): no motion below v 0.004, at least 0.00028 units/s,
 * otherwise gain(zoom) x v (engine/motion CONTINUOUS_GAIN). Optionally a readback quantised to
 * `quantum` units. Zoom moves at v units/s as in the plain fake. Command latency is not
 * modelled.
 */

const {continuousGain, CONTINUOUS_FLOOR_RATE} = require('../../lib/engine/motion');

const DEAD_V = 0.004;

/**
 * The Phase 0 camera's ContinuousMove as measured: nothing below v 0.004, then at least the
 * floor rate, else gain x v. tiltGain (units/s per v) overrides the pan gain for tilt: the
 * real camera tilts about 9 times faster at zoom 1 (TILT_SLOW_RATE).
 */
function measuredCamera(fake, {quantum = 0, tiltGain = null} = {}) {
    const adapter = Object.create(fake);
    const q = (v) => (quantum ? Math.round(v / quantum) * quantum : v);
    adapter.continuousMove = async (v, timeoutMs) => {
        const s = await fake.getStatus();
        const g = continuousGain(s.zoom);
        const rate = (u, gain = g) =>
            Math.abs(u) < DEAD_V ? 0 : Math.sign(u) * Math.max(CONTINUOUS_FLOOR_RATE, gain * Math.abs(u));
        // The plain fake moves at v units/s for a ContinuousMove velocity v.
        return fake.continuousMove({x: rate(v.x), y: rate(v.y, tiltGain ?? g), zoom: v.zoom}, timeoutMs);
    };
    adapter.getStatus = async () => {
        const s = await fake.getStatus();
        return {...s, x: q(s.x), y: q(s.y)};
    };
    return adapter;
}

module.exports = {measuredCamera};
