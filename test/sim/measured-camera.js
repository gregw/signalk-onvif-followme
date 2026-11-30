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

function measuredCamera(fake, {quantum = 0} = {}) {
    const adapter = Object.create(fake);
    const q = (v) => (quantum ? Math.round(v / quantum) * quantum : v);
    adapter.continuousMove = async (v, timeoutMs) => {
        const s = await fake.getStatus();
        const g = continuousGain(s.zoom);
        const rate = (u) =>
            Math.abs(u) < DEAD_V ? 0 : Math.sign(u) * Math.max(CONTINUOUS_FLOOR_RATE, g * Math.abs(u));
        // The plain fake moves at v units/s for a ContinuousMove velocity v.
        return fake.continuousMove({x: rate(v.x), y: rate(v.y), zoom: v.zoom}, timeoutMs);
    };
    adapter.getStatus = async () => {
        const s = await fake.getStatus();
        return {...s, x: q(s.x), y: q(s.y)};
    };
    return adapter;
}

module.exports = {measuredCamera};
