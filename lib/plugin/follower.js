'use strict';
/*
 * Follow loop (brief: "Control loop (followme)").
 *
 * Data model paths consumed (self vessel, via app.subscriptionmanager.subscribe, as in
 * signalk-nemesis lib/waypoint.js on the same server): navigation.position ({latitude,
 * longitude} degrees), navigation.courseOverGroundTrue (rad), navigation.speedOverGround
 * (m/s). Fix age is measured from receipt, not the delta timestamp.
 *
 * Every tickMs (default 1 s: the GPS fix rate, and as often as the camera should move),
 * per camera, unless following is off, paused by a manual command, or the fix is stale:
 *  1. zone: engine/zones selectZone on the actual position (sticky, priority, hold).
 *  2. aim: engine/aimer on the position predicted ahead along COG/SOG, by the zone's motion
 *     (engine/motion resolveMotion: leadS for deadband and velocity, lookaheadS for paced).
 *     Velocity also aims 1 s further on, for the aim's rate.
 *  3. move, by the zone's motion:
 *     deadband: engine/controller decide (deadband per axis, min interval, optional
 *       waitIdle), then AbsoluteMove at the optional speed. A fixed zone always moves this
 *       way, and re-sends its view every holdS (keepalive) so the camera's scan does not resume.
 *     paced: GetStatus for where the camera is, then engine/motion paced: an AbsoluteMove
 *       every tick with a speed per axis.
 *     velocity: GetStatus, then engine/motion velocity: a ContinuousMove every tick while any
 *       axis moves (each with a 3 s timeout), one Stop when all hold.
 * Outside all zones nothing is sent: the camera's own scan takes over (brief: release,
 * not hold). A velocity move still running is stopped first, there and whenever the loop
 * turns to anything else. Moves for one camera never overlap: a tick is skipped while the previous one
 * is still running, and CameraManager serialises commands anyway.
 *
 * Trace: while opts.trace.enabled() (the plugin's "Enable debug" in the server admin
 * UI), every tick with following on writes one record per camera: the fix, COG, SOG, the
 * predicted target, the zone and any pending change, the motion and its parameters, the aim
 * (method, neighbours, weights, unclamped and clamped PTZ, bearing, range), the camera status
 * when read, and the decision, with any PTZ and speed sent. Units as
 * the wire: radians, metres, m/s, seconds; positions in degrees.
 */

const {selectZone, initialState} = require('../engine/zones');
const {aimZone, AimError} = require('../engine/aimer');
const {decide, predict} = require('../engine/controller');
const {resolveMotion, paced, velocity, panDelta, VELOCITY_TIMEOUT_MS, TILT_SLOW_RATE} = require('../engine/motion');
const {metresPerDegree, bearingRange, pointInPolygon} = require('../engine/geometry');

const PATHS = ['navigation.position', 'navigation.courseOverGroundTrue', 'navigation.speedOverGround'];
const STATUS_POLL_MS = 1000;
const MOTION_STALE_MS = 5000;

class Follower {
    /**
     * @param {object} opts
     * @param {object} opts.app Signal K app (subscriptionmanager, error)
     * @param {import('./store').Store} opts.store
     * @param {import('./cameras').CameraManager} opts.cameras
     * @param {() => number} [opts.now]
     * @param {number} [opts.tickMs]
     * @param {(msg: string) => void} [opts.log]
     * @param {{enabled: () => boolean, write: (record: object) => void}|null} [opts.trace]
     */
    constructor({app, store, cameras, now = Date.now, tickMs = 1000, log = () => {}, trace = null}) {
        this.app = app;
        this.store = store;
        this.cameras = cameras;
        this.now = now;
        this.tickMs = tickMs;
        this.log = log;
        this.trace = trace;
        this.fix = null; // {position, at}
        this.cog = null; // {value, at}
        this.sog = null;
        this.per = new Map(); // cameraId -> per camera state
        this.unsubscribes = [];
        this.timer = null;
    }

    start() {
        if (this.app && this.app.subscriptionmanager) {
            this.app.subscriptionmanager.subscribe(
                {context: 'vessels.self', subscribe: PATHS.map((path) => ({path, policy: 'instant'}))},
                this.unsubscribes,
                (err) => this.log(`subscription error: ${err}`),
                (delta) => this.onDelta(delta)
            );
        }
        this.timer = setInterval(() => this.tick(), this.tickMs);
        if (this.timer.unref) this.timer.unref();
    }

    stop() {
        this.unsubscribes.forEach((f) => f());
        this.unsubscribes = [];
        clearInterval(this.timer);
        this.timer = null;
    }

    /** Take position, COG and SOG from a self delta. Never throws into the server. */
    onDelta(delta) {
        try {
            const at = this.now();
            for (const u of (delta && delta.updates) || []) {
                for (const v of u.values || []) {
                    if (v.path === 'navigation.position') {
                        const p = v.value;
                        if (p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude)) {
                            this.fix = {position: {latitude: p.latitude, longitude: p.longitude}, at};
                        }
                    } else if (v.path === 'navigation.courseOverGroundTrue' && Number.isFinite(v.value)) {
                        this.cog = {value: v.value, at};
                    } else if (v.path === 'navigation.speedOverGround' && Number.isFinite(v.value)) {
                        this.sog = {value: v.value, at};
                    }
                }
            }
        } catch (err) {
            this.log(`delta ignored: ${err.message}`);
        }
    }

    _state(id) {
        let s = this.per.get(id);
        if (!s) {
            s = {
                sel: initialState(),
                last: null,
                status: null,
                statusAt: 0,
                busy: false,
                pausedUntil: 0,
                reason: 'starting',
                zoneId: null,
                want: null,
                error: null,
                sent: 0,
                rec: null,
                // velocity motion: direction per axis last tick, and the velocity last sent
                // (null once stopped)
                vdir: null,
                vel: null,
                // tilt at the slowest velocity: the rate seen in the readback (units/s), and
                // the last tick's tilt {y, at, v, n: ticks in a row at v}
                tiltRate: TILT_SLOW_RATE,
                vtilt: null
            };
            this.per.set(id, s);
        }
        return s;
    }

    /** A manual command (jog, go to, test aim) pauses following on that camera. */
    pause(cameraId, ms = 30000) {
        const s = this._state(cameraId);
        s.pausedUntil = this.now() + ms;
        s.last = null; // the camera is somewhere else now: next follow command always goes out
        // A manual command replaces any velocity move.
        s.vdir = null;
        s.vel = null;
        s.vtilt = null;
    }

    resume(cameraId) {
        this._state(cameraId).pausedUntil = 0;
    }

    /** One pass over all cameras. Resolves when this pass's work is done (tests await it). */
    tick() {
        const jobs = [];
        for (const cam of this.store.state.cameras) {
            const s = this._state(cam.id);
            if (s.busy) continue;
            s.busy = true;
            jobs.push(
                this._tickCamera(cam, s)
                    .catch((err) => this._reason(cam, s, `error: ${err.message || err}`))
                    .finally(() => {
                        s.busy = false;
                    })
            );
        }
        return Promise.all(jobs);
    }

    _reason(cam, s, reason) {
        if (reason !== s.reason && !/^(deadband|interval|moving|velocity (track|catch|hold))$/.test(reason)) {
            this.log(`camera ${cam.id}: ${reason}`);
        }
        s.reason = reason;
        if (s.rec) {
            try {
                this.trace.write({...s.rec, reason});
            } catch (err) {
                this.log(`trace failed: ${err.message}`);
            }
            s.rec = null;
        }
    }

    /**
     * Stop a velocity move still running: the follow loop is about to do something else (off,
     * no fix, outside every zone, another motion type). A ContinuousMove would otherwise run
     * on until its timeout.
     */
    async _halt(cam, s) {
        s.vdir = null;
        s.vtilt = null;
        if (!s.vel) return;
        s.vel = null;
        try {
            await this.cameras.stop(cam);
        } catch (err) {
            this.log(`camera ${cam.id}: stop after velocity move failed: ${err.message || err}`);
        }
    }

    /** The start of a trace record for this tick, or null when tracing is off. */
    _record(cam, now) {
        if (!this.trace || !this.trace.enabled()) return null;
        const age = (m) => (m ? (now - m.at) / 1000 : null);
        return {
            t: new Date(now).toISOString(),
            camera: cam.id,
            fix: this.fix && {...this.fix.position, ageS: age(this.fix)},
            cog: this.cog && {value: this.cog.value, ageS: age(this.cog)},
            sog: this.sog && {value: this.sog.value, ageS: age(this.sog)}
        };
    }

    async _tickCamera(cam, s) {
        const now = this.now();
        const st = this.store.state.settings;
        if (!st.followEnabled) {
            // Off: forget zone and last move, so switching on starts clean (entry hold and all).
            s.last = null;
            s.sel = initialState();
            s.zoneId = null;
            s.want = null;
            await this._halt(cam, s);
            return this._reason(cam, s, 'off');
        }
        s.rec = this._record(cam, now);
        if (now < s.pausedUntil) return this._reason(cam, s, 'paused (manual control)');
        if (!this.fix) return this._reason(cam, s, 'no position yet');
        if (now - this.fix.at > st.staleS * 1000) {
            s.last = null;
            await this._halt(cam, s);
            return this._reason(cam, s, 'position stale');
        }

        const zones = this.store.state.zones.filter((z) => z.cameraId === cam.id);
        const prevZone = s.sel.activeId;
        s.sel = selectZone(s.sel, {position: this.fix.position, zones, holdMs: st.holdS * 1000, now});
        s.zoneId = s.sel.activeId;
        if (s.sel.activeId !== prevZone) {
            s.last = null; // new zone or released: start fresh
            s.vdir = null;
        }
        const zone = zones.find((z) => z.id === s.sel.activeId);
        if (s.rec) {
            const name = (id) => {
                const z = zones.find((q) => q.id === id);
                return z ? z.geometry.refName : null;
            };
            s.rec.zone = zone ? {id: zone.id, name: zone.geometry.refName, mode: zone.mode.type} : null;
            s.rec.pending = s.sel.pending && {
                to: name(s.sel.pending.id),
                forS: (now - s.sel.pending.since) / 1000
            };
        }
        if (!zone) {
            s.want = null;
            await this._halt(cam, s);
            return this._reason(cam, s, s.sel.pending ? 'outside (hold)' : 'outside all zones');
        }

        const motion = resolveMotion(zone.mode.type === 'followme' ? zone.mode.motion : null, st);
        const p = motion.params;
        if (s.rec) s.rec.motion = motion;
        const fresh = (m) => m && now - m.at <= MOTION_STALE_MS;
        const target = predict(
            this.fix.position,
            fresh(this.cog) ? this.cog.value : null,
            fresh(this.sog) ? this.sog.value : null,
            motion.type === 'paced' ? p.lookaheadS : p.leadS,
            metresPerDegree
        );
        const aimAt = (t) =>
            aimZone({
                target: t,
                zone,
                cameraPosition: cam.pose.position,
                samples: this.store.cameraCalibration(zone.cameraId).samples
            });
        let want;
        let next = null;
        try {
            want = aimAt(target);
            // Velocity: the aim 1 s later gives its rate.
            if (motion.type === 'velocity') {
                const later = predict(
                    this.fix.position,
                    fresh(this.cog) ? this.cog.value : null,
                    fresh(this.sog) ? this.sog.value : null,
                    p.leadS + 1,
                    metresPerDegree
                );
                next = aimAt(later);
            }
        } catch (err) {
            if (err instanceof AimError) {
                await this._halt(cam, s);
                return this._reason(cam, s, `cannot aim: ${err.message}`);
            }
            throw err;
        }
        s.want = {x: want.x, y: want.y, zoom: want.zoom};
        if (s.rec) {
            s.rec.target = target;
            s.rec.aim = want;
        }

        if (motion.type === 'velocity') return this._velocity(cam, s, p, now, want, next);
        await this._halt(cam, s);
        if (motion.type === 'paced') return this._paced(cam, s, p, now);

        if (p.waitIdle && now - s.statusAt >= STATUS_POLL_MS) {
            s.status = await this.cameras.status(cam);
            s.statusAt = now;
        }
        const d = decide({
            want: s.want,
            last: s.last,
            status: p.waitIdle ? s.status : null,
            now,
            settings: {
                // Half a tick of slack: timer jitter must not make a 1 s interval at a 1 s
                // tick skip every other tick. The interval is effectively whole ticks.
                minIntervalMs: p.minIntervalS * 1000 - this.tickMs / 2,
                panDeadband: p.panDeadband,
                tiltDeadband: p.tiltDeadband,
                zoomDeadband: p.zoomDeadband,
                waitIdle: p.waitIdle,
                idleTimeoutMs: 10000,
                // Fixed zone: re-send the view every hold time (at least 1 s) so the camera's
                // own scan does not take over while the boat stays in the zone.
                keepaliveMs: zone.mode.type === 'fixed' ? Math.max(st.holdS, 1) * 1000 : 0
            }
        });
        if (s.rec) {
            s.rec.last = s.last && {...s.last.ptz, ageS: (now - s.last.at) / 1000};
            s.rec.status = p.waitIdle ? s.status : undefined;
            s.rec.send = d.send;
        }
        if (d.send) {
            await this.cameras.move(cam, {mode: 'absolute', ...d.send, speed: p.speed});
            s.last = {ptz: d.send, at: now};
            s.sent++;
        }
        this._reason(cam, s, d.reason);
    }

    /**
     * Paced: re-target every tick. Where the camera is comes from GetStatus (about 140 ms on
     * the Phase 0 camera, motion probe); if that fails or has no position, from the last
     * target sent, which the previous speed was chosen to reach.
     */
    async _paced(cam, s, params, now) {
        let from = null;
        try {
            s.status = await this.cameras.status(cam);
            s.statusAt = now;
            if (Number.isFinite(s.status.x) && Number.isFinite(s.status.y)) from = {x: s.status.x, y: s.status.y};
        } catch (err) {
            s.status = null;
            this.log(`camera ${cam.id}: status for paced move failed: ${err.message || err}`);
        }
        if (!from && s.last) from = {x: s.last.ptz.x, y: s.last.ptz.y};
        const d = paced({
            want: s.want,
            from,
            lastZoom: s.last ? s.last.ptz.zoom : null,
            params,
            table: cam.speedTable
        });
        if (s.rec) {
            s.rec.last = s.last && {...s.last.ptz, ageS: (now - s.last.at) / 1000};
            s.rec.status = s.status;
            s.rec.send = d.send;
            s.rec.speed = d.speed;
            s.rec.rate = d.rate;
        }
        await this.cameras.move(cam, {mode: 'absolute', ...d.send, speed: d.speed});
        s.last = {ptz: d.send, at: now};
        s.sent++;
        this._reason(cam, s, d.reason);
    }

    /**
     * Velocity: a ContinuousMove every tick from where the camera is (GetStatus) toward the aim,
     * at the aim's own rate (from the aim 1 s later) where the camera can go that slowly, else
     * across the deadzone at its slowest (engine/motion velocity). Without a status read the
     * camera is stopped: there is no position to steer from.
     */
    async _velocity(cam, s, params, now, want, next) {
        let from = null;
        try {
            s.status = await this.cameras.status(cam);
            s.statusAt = now;
            const q = s.status;
            if (Number.isFinite(q.x) && Number.isFinite(q.y) && Number.isFinite(q.zoom))
                from = {x: q.x, y: q.y, zoom: q.zoom};
        } catch (err) {
            s.status = null;
            this.log(`camera ${cam.id}: status for velocity move failed: ${err.message || err}`);
        }
        if (s.rec) s.rec.status = s.status;
        if (!from) {
            await this._halt(cam, s);
            return this._reason(cam, s, 'velocity: no camera position');
        }
        const rate = {x: panDelta(want.x, next.x), y: next.y - want.y};
        // Learn the tilt rate at the slowest velocity over a full tick at it: the command
        // before last was the same, so it was moving the whole time.
        const vt = s.vtilt;
        if (vt && vt.n >= 2 && vt.v !== 0 && now > vt.at) {
            const seen = Math.abs(from.y - vt.y) / ((now - vt.at) / 1000);
            if (seen > 0) s.tiltRate = Math.min(0.05, Math.max(0.0001, (s.tiltRate + seen) / 2));
        }
        const d = velocity({
            want: s.want,
            rate,
            from,
            dir: s.vdir,
            panPerRadian: want.panPerRadian,
            params,
            tiltRate: s.tiltRate,
            tickS: this.tickMs / 1000
        });
        const tv = d.mode.y === 'catch' ? d.send.y : 0;
        s.vtilt = {y: from.y, at: now, v: tv, n: vt && vt.v === tv ? vt.n + 1 : 1};
        if (s.rec) {
            s.rec.rate = rate;
            s.rec.velocity = d;
            s.rec.tiltRate = s.tiltRate;
        }
        s.vdir = d.dir;
        const moving = d.send.x !== 0 || d.send.y !== 0 || d.send.zoom !== 0;
        if (moving) {
            await this.cameras.move(cam, {mode: 'continuous', ...d.send, timeoutMs: VELOCITY_TIMEOUT_MS});
            s.vel = d.send;
            s.last = {ptz: {...s.want}, at: now};
            s.sent++;
        } else if (s.vel) {
            s.vel = null;
            await this.cameras.stop(cam);
            s.last = {ptz: {...s.want}, at: now};
            s.sent++;
        }
        this._reason(cam, s, d.reason);
    }

    /**
     * Snapshot for the webapp (and diagnosis). Wire units SI: radians, metres, m/s, seconds.
     * Per camera: what the loop decided last tick, the zone and any pending change with the
     * hold time left, the zones the fix is in right now, bearing and range from the camera.
     */
    status() {
        const now = this.now();
        const st = this.store.state.settings;
        const age = (m) => (m ? (now - m.at) / 1000 : null);
        const zoneInfo = (z) =>
            z
                ? {
                      id: z.id,
                      name: z.geometry.refName,
                      mode: z.mode.type,
                      motion: z.mode.type === 'followme' ? resolveMotion(z.mode.motion, st).type : null,
                      priority: z.priority
                  }
                : null;
        return {
            enabled: st.followEnabled,
            holdS: st.holdS,
            leadS: st.leadS,
            staleS: st.staleS,
            fix: this.fix && {...this.fix.position, ageS: age(this.fix)},
            cog: this.cog && {value: this.cog.value, ageS: age(this.cog)},
            sog: this.sog && {value: this.sog.value, ageS: age(this.sog)},
            cameras: Object.fromEntries(
                this.store.state.cameras.map((cam) => {
                    const s = this._state(cam.id);
                    const zones = this.store.state.zones.filter((z) => z.cameraId === cam.id);
                    const pos = cam.pose.position;
                    const fix = this.fix && this.fix.position;
                    const p = s.sel.pending;
                    return [
                        cam.id,
                        {
                            reason: s.reason,
                            zone: zoneInfo(zones.find((z) => z.id === s.zoneId)),
                            pending: p && {
                                to: p.id ? zoneInfo(zones.find((z) => z.id === p.id)) : null,
                                remainingS: Math.max(0, st.holdS - (now - p.since) / 1000)
                            },
                            inZones: fix
                                ? zones
                                      .filter((z) => z.geometry && pointInPolygon(fix, z.geometry.polygon))
                                      .map(zoneInfo)
                                : [],
                            ...(pos && fix ? bearingRange(pos, fix) : {bearing: null, range: null}),
                            want: s.want,
                            last: s.last && {...s.last.ptz, ageS: (now - s.last.at) / 1000},
                            velocity: s.vel,
                            sent: s.sent,
                            pausedS: Math.max(0, (s.pausedUntil - now) / 1000)
                        }
                    ];
                })
            )
        };
    }
}

module.exports = {Follower, PATHS};
