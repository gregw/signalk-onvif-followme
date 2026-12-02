'use strict';
/*
 * ONVIF Follow Me configuration webapp. Plain JS, no framework.
 *
 * Talks to:
 *  - the plugin REST API at /plugins/signalk-onvif-followme (lib/plugin/routes.js)
 *  - the Signal K resources API at /signalk/v2/api/resources/{waypoints,regions}, read
 *    directly so we do not reimplement resource listing (brief: "Endpoints").
 *
 * Wire units are SI (radians, metres); degrees appear only here, at the display edge.
 * The live view is a component with start/stop/setCamera, so a stream view can replace
 * the 4 fps snapshot view without touching capture logic (brief: deferred decision 1).
 */

(function () {
    const API = '/plugins/signalk-onvif-followme';
    const RES = '/signalk/v2/api/resources';
    const $ = (sel) => document.querySelector(sel);
    const deg = (r) => (r * 180) / Math.PI;
    const fmtBearing = (r) => (r === null || r === undefined ? '-' : deg(r).toFixed(1).padStart(5, '0') + '°');
    const fmtRange = (m) =>
        m === null || m === undefined ? '-' : m < 10000 ? `${m.toFixed(0)} m` : `${(m / 1000).toFixed(2)} km`;
    const fmtDeg = (r) => (r === null || r === undefined ? '-' : deg(r).toFixed(2) + '°');
    const fmtN = (v, d = 3) => (v === null || v === undefined ? '-' : Number(v).toFixed(d));
    const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

    const state = {
        cameras: [],
        zones: [],
        settings: {holdS: 5},
        waypoints: {},
        regions: {},
        samples: [],
        cameraId: null,
        // Paced and velocity defaults and deadband parameter names, from GET /state (engine/motion.js).
        motionDefaults: {paced: {}, velocity: {}, deadband: []}
    };
    // Editing a camera not saved yet (New camera): the form is blank and its id editable.
    let newCamera = false;

    // ---- HTTP

    class ApiError extends Error {
        constructor(status, message) {
            super(message);
            this.status = status;
        }
    }

    async function api(method, path, body) {
        const r = await fetch(path.startsWith(RES) ? path : API + path, {
            method,
            credentials: 'same-origin',
            headers: body ? {'Content-Type': 'application/json'} : {},
            body: body ? JSON.stringify(body) : undefined
        });
        if (r.status === 401 || r.status === 403) {
            $('#login').hidden = false;
            setConn('not authorised', 'bad');
            throw new ApiError(r.status, 'not authorised');
        }
        const ct = r.headers.get('content-type') || '';
        const data = ct.includes('json') ? await r.json() : null;
        if (!r.ok) throw new ApiError(r.status, (data && (data.error || data.message)) || `HTTP ${r.status}`);
        return data;
    }

    function setConn(text, cls) {
        const c = $('#conn');
        c.textContent = text;
        c.className = 'pill ' + (cls || '');
    }

    function showError(err) {
        const e = $('#error');
        if (!err) {
            e.hidden = true;
            return;
        }
        e.textContent = err.message || String(err);
        e.hidden = false;
    }

    function msg(sel, text, cls) {
        const m = $(sel);
        m.textContent = text || '';
        m.className = 'msg ' + (cls || '');
    }

    // Resources come back as an object keyed by id from signalk-server 2.33.0 providers.
    // TODO(verify): confirm against a live listResources response; arrays are tolerated too.
    function keyed(data) {
        if (Array.isArray(data)) return Object.fromEntries(data.map((r, i) => [r.id || String(i), r]));
        return data && typeof data === 'object' ? data : {};
    }

    async function loadResources() {
        const [w, r] = await Promise.all([
            api('GET', RES + '/waypoints').catch(() => ({})),
            api('GET', RES + '/regions').catch(() => ({}))
        ]);
        state.waypoints = keyed(w);
        state.regions = keyed(r);
    }

    const wpPos = (w) => {
        const c = w && w.feature && w.feature.geometry && w.feature.geometry.coordinates;
        return Array.isArray(c) ? {latitude: c[1], longitude: c[0]} : null;
    };
    /**
     * Re-read one waypoint from Signal K: it may have been moved in Freeboard since the list
     * was loaded. Updates the cached copy; falls back to it if the read fails.
     */
    async function freshWaypoint(id) {
        try {
            const w = await api('GET', `${RES}/waypoints/${encodeURIComponent(id)}`);
            if (w && w.feature) state.waypoints[id] = {...state.waypoints[id], ...w};
        } catch (err) {
            if (err.status === 401) throw err;
        }
        return state.waypoints[id];
    }

    const byName = (coll) => Object.entries(coll).sort((a, b) => (a[1].name || a[0]).localeCompare(b[1].name || b[0]));

    function fillSelect(sel, entries, {blank, selected} = {}) {
        const s = typeof sel === 'string' ? $(sel) : sel;
        s.innerHTML = '';
        if (blank !== undefined) s.append(new Option(blank, ''));
        for (const [value, label] of entries) s.append(new Option(label, value));
        if (selected !== undefined && selected !== null) s.value = selected;
    }

    // ---- Live view (swappable)

    /**
     * 4 fps snapshot view: polls the plugin's snapshot proxy, one request at a time.
     * The period runs from the start of each request, so a slow camera lowers the rate
     * rather than stacking requests. 1 frame per 5 s while the tab is hidden.
     */
    function snapshotView(container, {periodMs = 250} = {}) {
        const img = new Image();
        img.alt = 'camera view';
        let cameraId = null;
        let running = false;
        let timer = null;
        let startedAt = 0;
        const next = () => {
            clearTimeout(timer);
            if (!running || !cameraId) return;
            const wait = document.hidden ? 5000 : Math.max(0, periodMs - (Date.now() - startedAt));
            timer = setTimeout(load, wait);
        };
        function load() {
            if (!running || !cameraId) return;
            startedAt = Date.now();
            img.src = `${API}/camera/${encodeURIComponent(cameraId)}/snapshot?t=${startedAt}`;
        }
        img.onload = () => {
            container.classList.remove('stale');
            next();
        };
        img.onerror = () => {
            container.classList.add('stale');
            next();
        };
        return {
            setCamera(id) {
                cameraId = id;
                container.innerHTML = '';
                if (id) container.append(img);
                else container.innerHTML = '<div class="placeholder">No camera configured</div>';
                if (running) load();
            },
            start() {
                running = true;
                load();
            },
            stop() {
                running = false;
                clearTimeout(timer);
            }
        };
    }

    const view = snapshotView($('#view'));

    // Cross hairs over the view, for centring a waypoint before capture. The choice is a
    // per-browser convenience, so localStorage (which may be unavailable) is fine.
    (function crosshair() {
        const box = $('#crosshairToggle');
        try {
            box.checked = localStorage.getItem('onvif-followme.crosshair') !== 'off';
        } catch {
            // keep the default
        }
        const apply = () => $('.viewwrap').classList.toggle('no-crosshair', !box.checked);
        box.addEventListener('change', () => {
            apply();
            try {
                localStorage.setItem('onvif-followme.crosshair', box.checked ? 'on' : 'off');
            } catch {
                // not persisted; fine
            }
        });
        apply();
    })();

    // ---- Status poll

    let lastStatus = null;
    let statusTimer = null;
    async function pollStatus() {
        clearTimeout(statusTimer);
        if (state.cameraId) {
            try {
                lastStatus = await api('GET', `/camera/${encodeURIComponent(state.cameraId)}/status`);
                $('#status').textContent =
                    `pan ${fmtN(lastStatus.x)}  tilt ${fmtN(lastStatus.y)}  zoom ${fmtN(lastStatus.zoom)}  ` +
                    (lastStatus.moveStatus || '');
                syncZoomSlider();
                setConn('camera connected', 'ok');
            } catch (err) {
                if (err.status !== 401) {
                    $('#status').textContent = `status: ${err.message}`;
                    setConn('camera error', 'bad');
                }
            }
        }
        statusTimer = setTimeout(pollStatus, document.hidden ? 5000 : 1000);
    }

    // ---- Jog: hold to move. Re-sent every second with a 1.5 s camera-side timeout, so a lost
    // release (closed tab, dropped network) stops the camera by itself.

    let jogTimer = null;
    let jogVec = null;
    const speed = () => Number($('#speed').value);

    function sendJog() {
        if (!jogVec || !state.cameraId) return;
        api('POST', `/camera/${encodeURIComponent(state.cameraId)}/move`, {
            mode: 'continuous',
            ...jogVec,
            timeoutMs: 1500
        }).catch(showError);
    }
    function startJog(v) {
        if (!state.cameraId) return;
        jogVec = v;
        sendJog();
        clearInterval(jogTimer);
        jogTimer = setInterval(sendJog, 1000);
    }
    function endJog() {
        if (!jogVec) return;
        jogVec = null;
        clearInterval(jogTimer);
        stopCamera();
    }
    function stopCamera() {
        if (state.cameraId) api('POST', `/camera/${encodeURIComponent(state.cameraId)}/stop`).catch(showError);
    }

    function bindHold(btn, vecFn) {
        btn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            btn.setPointerCapture(e.pointerId);
            startJog(vecFn());
        });
        for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) btn.addEventListener(ev, endJog);
        btn.addEventListener('contextmenu', (e) => e.preventDefault());
    }

    document.querySelectorAll('[data-jog]').forEach((b) => {
        const [x, y] = b.dataset.jog.split(',').map(Number);
        bindHold(b, () => ({x: x * speed(), y: y * speed(), zoom: 0}));
    });

    // Zoom slider: absolute zoom in the camera's [0, 1] space, keeping the current pan/tilt.
    // While dragging, sends at most every 300 ms plus once on release (moves are serialised
    // per camera in the plugin, so this cannot flood it). It follows the camera's reported
    // zoom, except for 3 s after the user touches it, so it does not jump back mid-zoom.
    const zoomSlider = $('#zoom');
    let zoomUserUntil = 0;
    let zoomSentAt = 0;
    let zoomTimer = null;
    function sendZoom() {
        clearTimeout(zoomTimer);
        if (!state.cameraId || !lastStatus || lastStatus.x === null || lastStatus.y === null) return;
        zoomSentAt = Date.now();
        const body = {mode: 'absolute', x: lastStatus.x, y: lastStatus.y, zoom: Number(zoomSlider.value)};
        api('POST', `/camera/${encodeURIComponent(state.cameraId)}/move`, body).catch(showError);
    }
    zoomSlider.addEventListener('input', () => {
        zoomUserUntil = Date.now() + 3000;
        $('#zoomVal').textContent = Number(zoomSlider.value).toFixed(3);
        const wait = 300 - (Date.now() - zoomSentAt);
        clearTimeout(zoomTimer);
        if (wait <= 0) sendZoom();
        else zoomTimer = setTimeout(sendZoom, wait);
    });
    zoomSlider.addEventListener('change', () => {
        zoomUserUntil = Date.now() + 3000;
        sendZoom();
    });
    function syncZoomSlider() {
        const z = lastStatus && lastStatus.zoom;
        zoomSlider.disabled = z === null || z === undefined;
        if (zoomSlider.disabled || Date.now() < zoomUserUntil) return;
        zoomSlider.value = z;
        $('#zoomVal').textContent = Number(z).toFixed(3);
    }
    $('#stopBtn').addEventListener('click', () => {
        endJog();
        stopCamera();
    });
    $('#speed').addEventListener('input', () => ($('#speedVal').textContent = speed().toFixed(2)));
    window.addEventListener('blur', endJog);

    $('#absForm').addEventListener('submit', (e) => {
        e.preventDefault();
        if (!state.cameraId) return;
        const f = e.target;
        const body = {mode: 'absolute', x: Number(f.x.value), y: Number(f.y.value), zoom: Number(f.zoom.value)};
        api('POST', `/camera/${encodeURIComponent(state.cameraId)}/move`, body).then(() => showError(null), showError);
    });
    $('#hereBtn').addEventListener('click', () => {
        if (!lastStatus) return;
        const f = $('#absForm');
        f.x.value = lastStatus.x;
        f.y.value = lastStatus.y;
        f.zoom.value = lastStatus.zoom;
    });

    // ---- Camera (collapsed to a one line summary once configured)

    function camera() {
        return state.cameras.find((c) => c.id === state.cameraId) || null;
    }
    const cameraName = (id) => {
        const c = state.cameras.find((x) => x.id === id);
        return c ? c.name || c.id : id;
    };

    // The camera shown (view, jog, calibration, live status). Remembered per browser.
    const CAMERA_KEY = 'onvif-followme.camera';

    function renderCameraPick() {
        fillSelect(
            '#cameraSelect',
            state.cameras.map((c) => [c.id, c.name || c.id]),
            {selected: state.cameraId}
        );
        $('#cameraPick').hidden = state.cameras.length < 2;
    }

    function selectCamera(id) {
        endJog();
        state.cameraId = id;
        newCamera = false;
        try {
            if (id) localStorage.setItem(CAMERA_KEY, id);
        } catch {
            // not remembered; fine
        }
        lastStatus = null;
        $('#status').textContent = 'pan - tilt - zoom -';
        view.setCamera(id);
        renderCameraPick();
        renderCamera();
        renderZones();
        renderCalibration();
        updateWpInfo();
        pollStatus();
        pollFollow();
    }

    $('#cameraSelect').addEventListener('change', (e) => selectCamera(e.target.value));

    /** First camera id of the form cameraN not taken. */
    function freeCameraId() {
        for (let n = state.cameras.length + 1; ; n++) {
            if (!state.cameras.some((c) => c.id === `camera${n}`)) return `camera${n}`;
        }
    }

    function renderCamera() {
        const f = $('#cameraForm');
        const c = newCamera ? null : camera();
        fillSelect(
            f.poseWaypoint,
            byName(state.waypoints).map(([id, w]) => [id, w.name || id]),
            {blank: '(type below)', selected: c && c.pose.waypointId}
        );
        renderCameraSummary();
        $('#deleteCameraBtn').disabled = !c;
        $('#newCameraBtn').disabled = newCamera || !state.cameras.length;
        if (!c) {
            $('#cameraDetails').open = true;
            f.password.placeholder = '';
            if (newCamera) {
                f.reset();
                f.id.value = freeCameraId();
            }
            f.id.readOnly = false;
            return;
        }
        f.id.value = c.id;
        f.id.readOnly = true;
        f.name.value = c.name || '';
        f.hostname.value = c.conn.hostname;
        f.port.value = c.conn.port;
        f.username.value = c.conn.username || '';
        f.password.value = '';
        f.password.placeholder = c.conn.passwordSet ? '(unchanged)' : '';
        const p = c.pose.position;
        f.latitude.value = p ? p.latitude : '';
        f.longitude.value = p ? p.longitude : '';
        f.height.value = p ? p.height : 0;
    }

    function renderCameraSummary() {
        if (newCamera) return ($('#cameraSummary').textContent = 'Camera: new');
        const c = camera();
        if (!c) return ($('#cameraSummary').textContent = 'Camera: not configured');
        const p = c.pose.position;
        const where = p ? `${p.latitude.toFixed(5)}, ${p.longitude.toFixed(5)}, ${p.height} m` : 'position not set';
        const n = state.cameras.length;
        const which = n > 1 ? `  (${state.cameras.indexOf(c) + 1} of ${n} cameras)` : '';
        $('#cameraSummary').textContent =
            `Camera: ${c.name || c.id}  ${c.conn.hostname}:${c.conn.port}  ${where}${which}`;
    }

    $('#cameraForm').poseWaypoint.addEventListener('change', (e) => {
        const p = wpPos(state.waypoints[e.target.value]);
        if (!p) return;
        const f = $('#cameraForm');
        f.latitude.value = p.latitude;
        f.longitude.value = p.longitude;
    });

    function cameraBody(f) {
        const num = (v) => (v === '' ? null : Number(v));
        const lat = num(f.latitude.value);
        const lon = num(f.longitude.value);
        return {
            name: f.name.value,
            conn: {
                hostname: f.hostname.value.trim(),
                port: Number(f.port.value || 80),
                username: f.username.value,
                password: f.password.value
            },
            pose: {
                type: 'fixed',
                waypointId: f.poseWaypoint.value || undefined,
                position:
                    lat === null || lon === null
                        ? null
                        : {latitude: lat, longitude: lon, height: num(f.height.value) || 0}
            }
        };
    }

    async function saveCamera() {
        const f = $('#cameraForm');
        const id = f.id.value.trim();
        const saved = await api('PUT', `/cameras/${encodeURIComponent(id)}`, cameraBody(f));
        const i = state.cameras.findIndex((c) => c.id === id);
        if (newCamera && i >= 0) throw new Error(`There is already a camera ${id}: choose another id.`);
        if (i >= 0) state.cameras[i] = saved;
        else state.cameras.push(saved);
        if (id === state.cameraId && !newCamera) {
            renderCameraPick();
            renderCamera();
        } else selectCamera(id);
        return saved;
    }

    $('#cameraForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            await saveCamera();
            msg('#cameraMsg', 'Saved.', 'ok');
            renderZones();
            renderCalibration();
        } catch (err) {
            msg('#cameraMsg', err.message, 'bad');
        }
    });

    $('#newCameraBtn').addEventListener('click', () => {
        endJog();
        newCamera = true;
        renderCamera();
        msg('#cameraMsg', 'New camera: fill in its details and Save.');
    });

    $('#deleteCameraBtn').addEventListener('click', async () => {
        const c = camera();
        if (!c || !confirm(`Delete camera "${c.name || c.id}" and its calibration?`)) return;
        try {
            await api('DELETE', `/cameras/${encodeURIComponent(c.id)}`);
        } catch (err) {
            return msg(
                '#cameraMsg',
                err.status === 409 ? `${err.message}: move or delete its zones first.` : err.message,
                'bad'
            );
        }
        state.cameras = state.cameras.filter((x) => x.id !== c.id);
        msg('#cameraMsg', `Deleted ${c.name || c.id}.`, 'ok');
        selectCamera(state.cameras.length ? state.cameras[0].id : null);
    });

    $('#testBtn').addEventListener('click', async () => {
        msg('#cameraMsg', 'Connecting...');
        try {
            if (!state.cameraId || newCamera) await saveCamera();
            const t = await api('POST', `/cameras/${encodeURIComponent(state.cameraId)}/test`);
            const d = t.device;
            msg(
                '#cameraMsg',
                `Connected: ${d.manufacturer} ${d.model}, firmware ${d.firmwareVersion}, profile ${t.profileToken}`,
                'ok'
            );
        } catch (err) {
            msg('#cameraMsg', err.message, 'bad');
        }
    });

    // ---- Zones (a table; edits save immediately)

    /** A zone is named by its region (name snapshotted when the region was assigned). */
    const zoneName = (z) => (z && z.geometry && z.geometry.refName) || '(no region)';
    const fmtPtz = (v) => (v ? `${fmtN(v.x)}, ${fmtN(v.y)}, ${fmtN(v.zoom)}` : 'not set');
    /** All zones, by camera (in camera order) then priority. */
    const cameraOrder = (id) => state.cameras.findIndex((c) => c.id === id);
    const allZones = () =>
        [...state.zones].sort((a, b) => cameraOrder(a.cameraId) - cameraOrder(b.cameraId) || a.priority - b.priority);
    // Zones whose motion settings row is open, kept across re-renders.
    const motionOpen = new Set();

    /** Create an element: `dataset` and hyphenated keys (aria-*) become attributes, the rest properties. */
    function el(tag, props = {}, ...kids) {
        const e = document.createElement(tag);
        for (const [k, v] of Object.entries(props)) {
            if (k === 'dataset') Object.assign(e.dataset, v);
            else if (k.includes('-')) e.setAttribute(k, v);
            else e[k] = v;
        }
        e.append(...kids);
        return e;
    }

    function storeZone(z) {
        const i = state.zones.findIndex((x) => x.id === z.id);
        if (i >= 0) state.zones[i] = z;
        else state.zones.push(z);
        renderZones();
        renderCalibration();
    }

    /**
     * Save one zone's settings. The stored polygon is left as it is (geometry omitted); only
     * the Update button re-copies it from the region.
     */
    async function saveZone(z, changes, done = `Saved ${zoneName(z)}.`) {
        const body = {
            cameraId: z.cameraId,
            priority: z.priority,
            mode: {type: z.mode.type},
            ...changes
        };
        try {
            storeZone(await api('PUT', `/zones/${z.id}`, body));
            msg('#zoneMsg', done, 'ok');
        } catch (err) {
            msg('#zoneMsg', err.message, 'bad');
            renderZones();
        }
    }

    const regionGeometry = (id, r) => ({
        frame: 'absolute',
        ref: id,
        refName: r.name || id,
        polygon: r.feature.geometry
    });

    const COLS = 5;

    /** Mode select value: 'fixed', or a follow zone's motion type. */
    const modeValue = (z) => (z.mode.type === 'fixed' ? 'fixed' : (z.mode.motion && z.mode.motion.type) || 'deadband');
    /** Zone mode body for a mode select value. Changing motion type starts from its defaults. */
    const modeBody = (v) =>
        v === 'fixed' ? {type: 'fixed'} : {type: 'followme', motion: v === 'deadband' ? null : {type: v}};
    function modeSelect(label) {
        const sel = el('select', {'aria-label': label});
        sel.append(
            new Option('Deadband', 'deadband'),
            new Option('Paced', 'paced'),
            new Option('Velocity', 'velocity'),
            new Option('Fixed', 'fixed')
        );
        return sel;
    }

    const PACED_FIELDS = [
        ['lookaheadS', 'Look ahead, s', 'Aim this far ahead and set each speed to get there in this time'],
        ['maxSpeed', 'Max speed', 'Fastest speed (0..1) used to catch up'],
        ['zoomDeadband', 'Zoom deadband', 'Zoom changes smaller than this are held, to avoid zoom and focus hunting'],
        ['zoomSpeed', 'Zoom speed', 'Speed (0..1) for zoom changes']
    ];
    // [key, label, title, scale]: the input shows value x scale (deadzone: radians on the wire,
    // degrees here).
    const DEG = 180 / Math.PI;
    const VELOCITY_FIELDS = [
        ['leadS', 'Lead, s', 'Aim where the boat will be this far ahead'],
        [
            'deadzone',
            'Deadzone, deg',
            'When the boat is too slow for the camera to follow smoothly, the camera holds until the boat is this far past centre, then moves until this far ahead of it',
            DEG
        ],
        [
            'catchRate',
            'Catch, deg/s',
            'Slower than this the camera does not pan with the boat: it moves at this rate to the deadzone ahead, then holds. 0 is the camera\u2019s slowest, which steps visibly',
            DEG
        ],
        ['correctionS', 'Correction, s', 'A lag closes at lag / this per second'],
        ['tiltDeadband', 'Tilt deadband', 'Tilt holds within this of the aim'],
        ['zoomDeadband', 'Zoom deadband', 'Zoom changes smaller than this are held'],
        ['zoomVelocity', 'Zoom velocity', 'ContinuousMove velocity (0..1) for zoom changes']
    ];
    const DEADBAND_FIELDS = [
        ['leadS', 'Lead, s', 'Aim where the boat will be this far ahead'],
        ['minIntervalS', 'Min interval, s', 'Minimum time between camera moves'],
        ['panDeadband', 'Pan deadband', 'Pan changes smaller than this are not sent (1 unit is about 180 degrees)'],
        ['tiltDeadband', 'Tilt deadband', 'Tilt changes smaller than this are not sent'],
        ['zoomDeadband', 'Zoom deadband', 'Zoom changes smaller than this are held'],
        ['speed', 'Move speed', 'AbsoluteMove speed 0..1']
    ];

    /** A follow zone's motion parameters: blank fields take the default, shown greyed in. */
    function motionRow(z) {
        const motion = z.mode.motion || {type: 'deadband'};
        const typed = motion.type === 'paced' || motion.type === 'velocity';
        const fields = {paced: PACED_FIELDS, velocity: VELOCITY_FIELDS}[motion.type] || DEADBAND_FIELDS;
        const scaleOf = Object.fromEntries(fields.map(([k, , , sc]) => [k, sc || 1]));
        const shown = (k, v) => String(+(v * scaleOf[k]).toPrecision(6));
        const dflt = (k) => {
            const v = typed ? state.motionDefaults[motion.type][k] : state.settings[k];
            return v === null || v === undefined ? 'camera' : shown(k, v);
        };
        const box = el('div', {className: 'motion-params'});
        const inputs = {};
        for (const [k, label, title] of fields) {
            const input = el('input', {
                type: 'number',
                step: 'any',
                name: k,
                placeholder: dflt(k),
                className: 'narrow'
            });
            input.value = motion[k] === undefined || motion[k] === null ? '' : shown(k, motion[k]);
            input.onchange = () => {
                const m = {type: motion.type};
                for (const [key, i] of Object.entries(inputs))
                    if (i.value !== '') m[key] = Number(i.value) / scaleOf[key];
                saveZone(z, {mode: {type: 'followme', motion: m}}, `Saved motion for ${zoneName(z)}.`);
            };
            inputs[k] = input;
            box.append(el('label', {title}, `${label} `, input));
        }
        box.append(
            el('span', {
                className: 'hint small',
                textContent:
                    {
                        paced: 'Paced: a move every second, at the speed that keeps up with the boat.',
                        velocity:
                            'Velocity: the camera pans continuously with the boat; when the boat is too far away for that, it holds and moves slowly across the deadzone. For distant zones.'
                    }[motion.type] ||
                    'Deadband: a move when the aim drifts past a deadband. Blank uses Follow defaults.'
            })
        );
        return el('tr', {className: 'motion-row', dataset: {motionFor: z.id}}, el('td', {colSpan: COLS}, box));
    }

    function renderZones() {
        const tbody = $('#zones tbody');
        tbody.innerHTML = '';
        // One camera: no camera column.
        $('#zones').classList.toggle('one-camera', state.cameras.length < 2);
        const zones = allZones();
        if (!state.cameras.length)
            tbody.append(
                el('tr', {}, el('td', {colSpan: COLS, className: 'hint', textContent: 'Save a camera first.'}))
            );
        else if (!zones.length)
            tbody.append(el('tr', {}, el('td', {colSpan: COLS, className: 'hint', textContent: 'No zones yet.'})));
        for (const z of zones) {
            const gone = !state.regions[z.geometry.ref];
            const name = el('td', {textContent: zoneName(z) + (gone ? ' (region deleted)' : '')});

            const cam = el('select', {'aria-label': 'camera'});
            for (const c of state.cameras) cam.append(new Option(c.name || c.id, c.id));
            cam.value = z.cameraId;
            cam.onchange = () => saveZone(z, {cameraId: cam.value});

            // Mode and motion in one select; beside it the mode's own controls: motion settings
            // for a follow zone, the stored view for a fixed one.
            const mode = modeSelect('mode');
            mode.value = modeValue(z);
            mode.onchange = () => saveZone(z, {mode: modeBody(mode.value)});
            const modeCell = el('td', {className: 'mode-cell'}, mode);
            if (z.mode.type === 'followme') {
                const open = motionOpen.has(z.id);
                const gear = el('button', {
                    type: 'button',
                    textContent: '\u2699',
                    title: 'Motion settings',
                    className: 'gear' + (open ? ' on' : ''),
                    'aria-label': 'motion settings',
                    'aria-expanded': String(open)
                });
                gear.onclick = () => {
                    if (motionOpen.has(z.id)) motionOpen.delete(z.id);
                    else motionOpen.add(z.id);
                    renderZones();
                };
                modeCell.append(gear);
            } else {
                const set = el('button', {type: 'button', textContent: 'Set', title: 'Use the current camera view'});
                set.onclick = async () => {
                    try {
                        storeZone(await api('POST', `/zones/${z.id}/view`));
                        msg('#zoneMsg', `View set for ${zoneName(z)}.`, 'ok');
                    } catch (err) {
                        msg('#zoneMsg', err.message, 'bad');
                    }
                };
                const go = el('button', {
                    type: 'button',
                    textContent: 'Go',
                    title: 'Go to this view',
                    disabled: !z.mode.ptz
                });
                go.onclick = () =>
                    api('POST', `/zones/${z.id}/view/goto`).catch((err) => msg('#zoneMsg', err.message, 'bad'));
                modeCell.classList.add('view-cell');
                modeCell.title = `view: ${fmtPtz(z.mode.ptz)}`;
                modeCell.append(set, go);
            }

            const prio = el('input', {
                type: 'number',
                step: 1,
                value: z.priority,
                className: 'narrow',
                'aria-label': 'priority'
            });
            prio.onchange = () => saveZone(z, {priority: Number(prio.value)});

            // Update: re-read the region from Signal K and copy its polygon and name in.
            // Highlighted when the cached region differs from the zone's copy.
            const actions = el('td', {className: 'actions'});
            if (!gone) {
                const r = state.regions[z.geometry.ref];
                const stale =
                    (r.name || z.geometry.ref) !== z.geometry.refName ||
                    JSON.stringify(r.feature.geometry) !== JSON.stringify(z.geometry.polygon);
                const upd = el('button', {
                    type: 'button',
                    textContent: '\u27F3',
                    'aria-label': 'update from region',
                    className: stale ? 'stale' : '',
                    title: stale
                        ? 'The region has been edited since this zone copied it: copy it again'
                        : 'Copy the region polygon and name again from Signal K'
                });
                upd.onclick = () => updateZoneFromRegion(z);
                actions.append(upd);
            }

            const del = el('button', {type: 'button', textContent: '\u2715', title: 'Delete zone', className: 'del'});
            del.onclick = async () => {
                if (!confirm(`Delete zone "${zoneName(z)}"?`)) return;
                try {
                    await api('DELETE', `/zones/${z.id}`);
                    state.zones = state.zones.filter((x) => x.id !== z.id);
                    renderZones();
                    renderCalibration();
                } catch (err) {
                    msg('#zoneMsg', err.message, 'bad');
                }
            };

            actions.append(del);
            tbody.append(
                el(
                    'tr',
                    {dataset: {zone: z.id}},
                    name,
                    el('td', {className: 'cam-col'}, cam),
                    modeCell,
                    el('td', {}, prio),
                    actions
                )
            );
            if (z.mode.type === 'followme' && motionOpen.has(z.id)) tbody.append(motionRow(z));
        }

        // Add row: the camera shown by default, and only regions that camera has no zone for.
        const addCam = $('#zoneAdd [name=camera]');
        fillSelect(
            addCam,
            state.cameras.map((c) => [c.id, c.name || c.id]),
            {selected: state.cameras.some((c) => c.id === addCam.value) ? addCam.value : state.cameraId}
        );
        renderAddRegions();
        $('#holdS').value = state.settings.holdS;
    }

    function renderAddRegions() {
        const cameraId = $('#zoneAdd [name=camera]').value;
        const used = new Set(state.zones.filter((z) => z.cameraId === cameraId).map((z) => z.geometry.ref));
        const free = byName(state.regions).filter(([id]) => !used.has(id));
        fillSelect(
            $('#zoneAdd [name=region]'),
            free.map(([id, r]) => [id, r.name || id]),
            {blank: free.length ? '(choose a region)' : '(all regions used)'}
        );
        $('#zoneAddBtn').disabled = !cameraId || !free.length;
    }
    $('#zoneAdd [name=camera]').addEventListener('change', renderAddRegions);

    async function updateZoneFromRegion(z) {
        let r;
        try {
            r = await api('GET', `${RES}/regions/${encodeURIComponent(z.geometry.ref)}`);
        } catch (err) {
            if (err.status === 404) {
                delete state.regions[z.geometry.ref];
                renderZones();
                return msg('#zoneMsg', `Region ${zoneName(z)} no longer exists; the zone keeps its copy.`, 'bad');
            }
            return msg('#zoneMsg', err.message, 'bad');
        }
        state.regions[z.geometry.ref] = r;
        const g = regionGeometry(z.geometry.ref, r);
        const changed =
            g.refName !== z.geometry.refName || JSON.stringify(g.polygon) !== JSON.stringify(z.geometry.polygon);
        await saveZone(
            z,
            {geometry: g},
            changed ? `Updated ${g.refName} from its region.` : `${g.refName} already matches its region.`
        );
    }

    $('#zoneAddBtn').addEventListener('click', async () => {
        const id = $('#zoneAdd [name=region]').value;
        const region = state.regions[id];
        if (!region) return msg('#zoneMsg', 'Choose a region for the zone.', 'bad');
        try {
            const z = await api('POST', '/zones', {
                cameraId: $('#zoneAdd [name=camera]').value,
                mode: modeBody($('#zoneAdd [name=mode]').value),
                geometry: regionGeometry(id, region)
            });
            storeZone(z);
            msg('#zoneMsg', `Added ${zoneName(z)}.`, 'ok');
        } catch (err) {
            msg('#zoneMsg', err.message, 'bad');
        }
    });

    $('#settingsBtn').addEventListener('click', async () => {
        try {
            state.settings = await api('PUT', '/settings', {holdS: Number($('#holdS').value)});
            msg('#zoneMsg', 'Hold saved.', 'ok');
        } catch (err) {
            msg('#zoneMsg', err.message, 'bad');
        }
    });

    // ---- Follow: switch, live status, tuning

    let followState = null;
    const TUNING = ['leadS', 'minIntervalS', 'panDeadband', 'tiltDeadband', 'zoomDeadband', 'speed', 'staleS'];

    function renderFollow() {
        $('#followToggle').checked = !!state.settings.followEnabled;
        const f = $('#tuningForm');
        for (const k of TUNING) f[k].value = state.settings[k] === null ? '' : state.settings[k];
        f.waitIdle.checked = !!state.settings.waitIdle;
    }

    async function putSettings(body, sel) {
        try {
            state.settings = await api('PUT', '/settings', body);
            renderFollow();
            return true;
        } catch (err) {
            msg(sel, err.message, 'bad');
            renderFollow();
            return false;
        }
    }

    $('#followToggle').addEventListener('change', async (e) => {
        await putSettings({followEnabled: e.target.checked}, '#tuningMsg');
        pollFollow();
    });

    $('#tuningForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = e.target;
        const body = {waitIdle: f.waitIdle.checked};
        for (const k of TUNING) body[k] = f[k].value === '' ? null : Number(f[k].value);
        if (await putSettings(body, '#tuningMsg')) msg('#tuningMsg', 'Tuning saved.', 'ok');
    });

    $('#resumeBtn').addEventListener('click', async () => {
        if (!state.cameraId) return;
        await api('POST', `/follow/${encodeURIComponent(state.cameraId)}/resume`).catch(showError);
        pollFollow();
    });

    let followTimer = null;
    async function pollFollow() {
        clearTimeout(followTimer);
        try {
            followState = await api('GET', '/follow');
            const c = state.cameraId && followState.cameras[state.cameraId];
            let text = 'off';
            if (followState.enabled && c) {
                if (c.zone) {
                    const lastMove = c.last ? `, last ${c.last.ageS.toFixed(1)} s ago` : '';
                    text = `following ${c.zone.name} (${zoneKind(c.zone)}): ${c.reason}, ${c.sent} moves${lastMove}`;
                } else text = c.reason;
                if (c.pausedS > 0) text = `paused (manual control) ${Math.ceil(c.pausedS)} s`;
                if (c.pending) text += `; changing to ${c.pending.to ? c.pending.to.name : 'none'}`;
            }
            const who = state.cameras.length > 1 && state.cameraId ? ` ${cameraName(state.cameraId)}` : '';
            $('#followStatus').textContent = `Follow${who}: ${text}`;
            $('#resumeBtn').hidden = !(c && c.pausedS > 0);
            // Every camera's active zone is highlighted.
            const active = new Set(
                Object.values(followState.cameras)
                    .filter((x) => x.zone)
                    .map((x) => x.zone.id)
            );
            document.querySelectorAll('#zones tbody tr[data-zone]').forEach((tr) => {
                tr.classList.toggle('active', active.has(tr.dataset.zone));
            });
        } catch (err) {
            if (err.status !== 401) $('#followStatus').textContent = `Follow: ${err.message}`;
        }
        followTimer = setTimeout(pollFollow, document.hidden ? 5000 : 1000);
    }

    // ---- Follow live pop-up: the loop's view of the boat, zone and camera, twice a second

    const knots = (ms) => ms * 1.943844;
    /** 'fixed', or 'follow' with its motion: 'follow, paced'. */
    const zoneKind = (z) => (z.mode === 'fixed' ? 'fixed' : `follow, ${z.motion || 'deadband'}`);
    let liveTimer = null;

    /** Plain words for what the loop is doing (or why not). */
    function explain(f, c) {
        if (!f.enabled) return ['bad', 'Following is off. Press Start following.'];
        if (!c) return ['bad', 'No camera configured.'];
        if (c.pausedS > 0) return ['bad', `Paused by manual control for ${Math.ceil(c.pausedS)} s more.`];
        const r = c.reason;
        if (r === 'no position yet') return ['bad', 'No position received for this vessel (navigation.position).'];
        if (r === 'position stale') return ['bad', `Position is stale: nothing for over ${f.staleS} s.`];
        if (r === 'outside (hold)') {
            const to = c.pending && c.pending.to ? c.pending.to.name : 'a zone';
            return ['', `Entering ${to}: waiting out the ${f.holdS} s hold.`];
        }
        if (r === 'outside all zones') return ['', 'Boat is outside all zones: camera released to its own scan.'];
        if (r.startsWith('cannot aim')) return ['bad', r.replace('cannot aim: ', 'Cannot aim: ') + '.'];
        if (r.startsWith('error')) return ['bad', `Camera ${r}.`];
        if (c.zone) {
            const what = c.zone.mode === 'fixed' ? 'holding the fixed view' : 'following the boat';
            const why =
                {
                    move: 'moving',
                    deadband: 'within deadband',
                    interval: 'waiting min interval',
                    moving: 'waiting for idle',
                    first: 'first move',
                    keepalive: 'refreshing the view',
                    paced: 'moving with the boat',
                    'velocity track': 'moving with the boat',
                    'velocity catch': 'moving at the catch rate to the deadzone ahead',
                    'velocity hold': 'holding inside the deadzone'
                }[r] || r;
            return ['ok', `In ${c.zone.name}: ${what} (${why}).`];
        }
        return ['', r];
    }

    function renderLive(f) {
        const c = state.cameraId ? f.cameras[state.cameraId] : null;
        const [cls, text] = explain(f, c);
        const h = $('#liveHeadline');
        h.textContent = text;
        h.className = 'headline ' + cls;
        $('#liveToggle').textContent = f.enabled ? 'Stop following' : 'Start following';
        $('#liveToggle').className = f.enabled ? '' : 'primary';
        $('#liveResume').hidden = !(c && c.pausedS > 0);
        const fix = f.fix;
        $('#lvPos').textContent = fix ? `${fix.latitude.toFixed(5)}, ${fix.longitude.toFixed(5)}` : 'none';
        $('#lvAge').textContent = fix ? `${fix.ageS.toFixed(1)} s` : '-';
        $('#lvCogSog').textContent =
            (f.cog ? `${fmtBearing(f.cog.value)}` : '-') +
            ' / ' +
            (f.sog ? `${knots(f.sog.value).toFixed(1)} kn` : '-') +
            (f.leadS ? `  (aiming ${f.leadS} s ahead)` : '');
        $('#lvBrg').textContent =
            c && c.range !== null ? `bearing ${fmtBearing(c.bearing)}  range ${fmtRange(c.range)}` : '-';
        $('#lvIn').textContent =
            c && c.inZones.length ? c.inZones.map((z) => `${z.name} (p${z.priority})`).join(', ') : 'none';
        $('#lvZone').textContent = c && c.zone ? `${c.zone.name} (${zoneKind(c.zone)}, p${c.zone.priority})` : 'none';
        $('#lvPending').textContent =
            c && c.pending
                ? `to ${c.pending.to ? c.pending.to.name : 'none (release)'} in ${c.pending.remainingS.toFixed(1)} s`
                : 'no';
        $('#lvReason').textContent = c ? `${c.reason}, ${c.sent} moves sent` : '-';
        const ptz = (v) => (v ? `pan ${fmtN(v.x)}  tilt ${fmtN(v.y)}  zoom ${fmtN(v.zoom)}` : '-');
        $('#lvWant').textContent = c ? ptz(c.want) : '-';
        $('#lvLast').textContent =
            c && c.velocity
                ? `velocity pan ${fmtN(c.velocity.x, 4)}  tilt ${fmtN(c.velocity.y, 4)}  zoom ${fmtN(c.velocity.zoom, 4)}`
                : c && c.last
                  ? `${ptz(c.last)}  ${c.last.ageS.toFixed(1)} s ago`
                  : '-';
        $('#lvCam').textContent = lastStatus ? `${ptz(lastStatus)}  ${lastStatus.moveStatus || ''}` : '-';
    }

    async function pollLive() {
        clearTimeout(liveTimer);
        if (!$('#liveDlg').open) return;
        try {
            renderLive(await api('GET', '/follow'));
        } catch (err) {
            $('#liveHeadline').textContent = err.message;
        }
        liveTimer = setTimeout(pollLive, 500);
    }

    $('#liveBtn').addEventListener('click', () => {
        $('#liveTitle').textContent =
            state.cameras.length > 1 && state.cameraId ? `Follow live: ${cameraName(state.cameraId)}` : 'Follow live';
        $('#liveDlg').showModal();
        pollLive();
    });
    $('#liveClose').addEventListener('click', () => $('#liveDlg').close());
    $('#liveDlg').addEventListener('close', () => clearTimeout(liveTimer));
    $('#liveToggle').addEventListener('click', async () => {
        await putSettings({followEnabled: !state.settings.followEnabled}, '#tuningMsg');
        pollLive();
        pollFollow();
    });
    $('#liveResume').addEventListener('click', async () => {
        if (state.cameraId) await api('POST', `/follow/${encodeURIComponent(state.cameraId)}/resume`).catch(showError);
        pollLive();
    });

    // ---- Export / import of zones and calibration (import replaces)

    $('#exportBtn').href = `${API}/export`;

    $('#importBtn').addEventListener('click', () => $('#importFile').click());
    $('#importFile').addEventListener('change', async (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        let data;
        try {
            data = JSON.parse(await file.text());
        } catch {
            return msg('#zoneMsg', `${file.name} is not JSON.`, 'bad');
        }
        const count = (d) =>
            (d.version === 1 ? '' : `${plural((d.cameras || []).length, 'camera')}, settings, `) +
            `${plural((d.zones || []).length, 'zone')} and ` +
            plural(
                (d.calibrations || []).reduce((n, c) => n + ((c && c.samples) || []).length, 0),
                'calibration sample'
            );
        let now = {cameras: state.cameras, zones: state.zones, calibrations: []};
        try {
            now = await api('GET', '/export');
        } catch {
            // counts only; carry on
        }
        if (data.version === 1) now = {...now, version: 1};
        const what = data.version === 1 ? '' : ' (camera passwords are kept)';
        if (!confirm(`Replace ${count(now)} with ${count(data)} from ${file.name}${what}?`)) return;
        try {
            const r = await api('POST', '/import', data);
            await reloadState();
            const cams = r.cameras !== undefined ? `${plural(r.cameras, 'camera')}, ` : '';
            const pw = r.needPassword && r.needPassword.length;
            msg(
                '#zoneMsg',
                `Imported ${cams}${plural(r.zones, 'zone')} and ${plural(r.samples, 'sample')} from ${file.name}.` +
                    (pw ? ` Set the password for camera ${r.needPassword.join(', ')} in the camera settings.` : ''),
                pw ? 'bad' : 'ok'
            );
            if (pw) $('#cameraDetails').open = true;
        } catch (err) {
            msg('#zoneMsg', err.message, 'bad');
        }
    });

    async function reloadState() {
        const s = await api('GET', '/state');
        state.cameras = s.cameras;
        state.zones = s.zones;
        state.settings = s.settings;
        if (s.motion) state.motionDefaults = s.motion;
        renderFollow();
        selectCamera(state.cameras.some((c) => c.id === state.cameraId) ? state.cameraId : initialCamera());
    }

    /** The camera this browser showed last, else the first. */
    function initialCamera() {
        let id = null;
        try {
            id = localStorage.getItem(CAMERA_KEY);
        } catch {
            // none remembered
        }
        if (state.cameras.some((c) => c.id === id)) return id;
        return state.cameras.length ? state.cameras[0].id : null;
    }

    // ---- Calibration
    // The set being captured into: the camera's, used by all its zones.

    function calTarget() {
        const c = camera();
        return c && c.calibrationId ? {id: c.calibrationId} : null;
    }

    function renderWaypointSelect() {
        const f = $('#calForm');
        const prev = f.waypoint.value;
        const options = byName(state.waypoints).map(([id, w]) => [id, w.name || id]);
        fillSelect(f.waypoint, options, {blank: '(choose a waypoint)', selected: prev});
        updateWpInfo();
    }

    // ---- Test aim: what the camera would do with the boat at a waypoint

    async function testAim() {
        const id = $('#calForm').waypoint.value;
        if (!state.cameraId) return;
        if (!id) return msg('#aimMsg', 'Choose a waypoint.', 'bad');
        msg('#aimMsg', 'Aiming...');
        try {
            const w = await freshWaypoint(id);
            const p = wpPos(w);
            if (!p) return msg('#aimMsg', 'Waypoint has no position.', 'bad');
            const r = await api('POST', `/cameras/${encodeURIComponent(state.cameraId)}/aim-test`, p);
            const where = `bearing ${fmtBearing(r.bearing)}  range ${fmtRange(r.range)}`;
            if (!r.zone) {
                msg(
                    '#aimMsg',
                    `${w.name || id}: outside all zones, the camera would be released (not moved). ${where}`
                );
                return;
            }
            const o = r.outside || {};
            const flags = [o.pan && 'pan', o.tilt && 'tilt', o.zoom && 'zoom'].filter(Boolean);
            const from = r.neighbours && r.neighbours.length ? `  from ${r.neighbours.join(', ')}` : '';
            msg(
                '#aimMsg',
                `${w.name || id}: zone ${r.zone.name} (${r.zone.mode === 'fixed' ? 'fixed' : 'follow'})  ` +
                    `pan ${fmtN(r.ptz.x)} tilt ${fmtN(r.ptz.y)} zoom ${fmtN(r.ptz.zoom)}  ${where}${from}` +
                    (flags.length ? `  (${flags.join(', ')} extrapolated beyond the nearest samples)` : ''),
                flags.length ? 'bad' : 'ok'
            );
        } catch (err) {
            msg('#aimMsg', `${err.message}`, 'bad');
        }
    }

    $('#aimBtn').addEventListener('click', testAim);

    /** A waypoint already captured: the same id, or the same name (samples are one per name). */
    function isSampleWaypoint(id) {
        const name = ((state.waypoints[id] && state.waypoints[id].name) || '').trim();
        return state.samples.some((s) => s.waypointId === id || (name && (s.name || '').trim() === name));
    }

    // Test is the obvious next step for a waypoint that is not a calibration point.
    function updateAimBtn() {
        const id = $('#calForm').waypoint.value;
        $('#aimBtn').classList.toggle('primary', !!id && !isSampleWaypoint(id));
    }

    const zoneNames = (ids) =>
        ids
            .map((id) => state.zones.find((z) => z.id === id))
            .filter(Boolean)
            .map(zoneName)
            .join(', ') || 'none';

    async function updateWpInfo() {
        const f = $('#calForm');
        const w = state.waypoints[f.waypoint.value];
        updateAimBtn();
        const p = wpPos(w);
        if (!p) return ($('#wpInfo').textContent = '');
        const q = new URLSearchParams({latitude: p.latitude, longitude: p.longitude});
        if (state.cameraId) q.set('cameraId', state.cameraId);
        try {
            const g = await api('GET', `/geometry?${q}`);
            $('#wpInfo').textContent =
                `bearing ${fmtBearing(g.bearing)}  range ${fmtRange(g.range)}  ` +
                `down ${fmtDeg(g.depression)}  zones: ${zoneNames(g.zones)}`;
        } catch (err) {
            $('#wpInfo').textContent = err.message;
        }
    }

    $('#calForm').waypoint.addEventListener('change', updateWpInfo);
    $('#refreshWpBtn').addEventListener('click', async () => {
        await loadResources();
        renderWaypointSelect();
        renderCamera();
        renderZones();
    });

    $('#calForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = e.target;
        const id = f.waypoint.value;
        const t = calTarget();
        if (!t) return msg('#calMsg', 'Save a camera first.', 'bad');
        if (!id) return msg('#calMsg', 'Choose a waypoint.', 'bad');
        try {
            const p = wpPos(await freshWaypoint(id));
            if (!p) return msg('#calMsg', 'Waypoint has no position.', 'bad');
            const s = await api('POST', `/calibration/${t.id}`, {
                waypointId: id,
                name: state.waypoints[id].name,
                latitude: p.latitude,
                longitude: p.longitude
            });
            const warn = s.moveStatus && /MOVING/.test(s.moveStatus) ? ' (camera was still moving)' : '';
            const again = s.replaced ? ', replacing the previous capture' : '';
            msg(
                '#calMsg',
                `Captured ${s.name || id}: pan ${fmtN(s.ptz.x)} tilt ${fmtN(s.ptz.y)} zoom ${fmtN(s.ptz.zoom)}${again}${warn}`,
                warn ? 'bad' : 'ok'
            );
            renderCalibration();
        } catch (err) {
            msg('#calMsg', err.message, 'bad');
        }
    });

    /**
     * Select the waypoint a sample was captured at, for easy recalibration: the same id if it
     * still exists, else one with the same name (samples are one per name). Else unchanged.
     * @returns {string|null} the waypoint id selected
     */
    function selectSampleWaypoint(s) {
        const name = (s.name || '').trim();
        let id = s.waypointId && state.waypoints[s.waypointId] ? s.waypointId : null;
        if (!id && name) id = Object.keys(state.waypoints).find((k) => (state.waypoints[k].name || '').trim() === name);
        if (!id) return null;
        $('#calForm').waypoint.value = id;
        updateWpInfo();
        return id;
    }

    const SAMPLE_ROWS = 10;

    /** Limit the samples table to SAMPLE_ROWS rows, scrolling the rest. */
    function fitSampleRows() {
        const wrap = $('#samplesWrap');
        const rows = $('#samples tbody').rows;
        if (rows.length <= SAMPLE_ROWS) return (wrap.style.maxHeight = '');
        if (!wrap.offsetHeight) return (wrap.style.maxHeight = ''); // not laid out (hidden)
        // Down to the top of the first hidden row, including the table's margin and header.
        const top = rows[SAMPLE_ROWS].getBoundingClientRect().top - wrap.getBoundingClientRect().top;
        wrap.style.maxHeight = `${top + wrap.scrollTop}px`;
    }

    window.addEventListener('resize', fitSampleRows);

    /**
     * Mount moved: offset every sample and fixed view of the camera so this sample matches
     * where the camera points now. The result message carries an Undo button.
     */
    async function shiftAll(t, s) {
        const ok = confirm(
            `Shift all samples and fixed views of this camera?\n\n` +
                `Use this after the mount has moved: Go to ${s.name || 'the sample'}, jog the camera back onto ` +
                `its landmark, then Shift.`
        );
        if (!ok) return;
        let r;
        try {
            r = await api('POST', `/calibration/${t.id}/${s.id}/shift`);
        } catch (err) {
            return msg('#calMsg', err.message, 'bad');
        }
        await afterShift(t, r, 'Shifted');
    }

    async function afterShift(t, r, verb) {
        try {
            state.zones = (await api('GET', '/state')).zones;
            renderZones();
        } catch (err) {
            showError(err);
        }
        await renderCalibration();
        // Pan degrees from 180 per pan unit: the calibration estimate, not a camera fact.
        msg(
            '#calMsg',
            `${verb} ${plural(r.samples, 'sample')} and ${plural(r.fixedViews, 'fixed view')} by pan ${fmtN(r.dx, 4)} ` +
                `(about ${(r.dx * 180).toFixed(2)}°), tilt ${fmtN(r.dy, 4)}. `,
            'ok'
        );
        if (verb !== 'Shifted') return;
        const undo = el('button', {type: 'button', textContent: 'Undo'});
        undo.onclick = async () => {
            try {
                const back = await api('POST', `/calibration/${t.id}/shift`, {dx: -r.dx, dy: -r.dy});
                await afterShift(t, back, 'Undid shift:');
            } catch (err) {
                msg('#calMsg', err.message, 'bad');
            }
        };
        $('#calMsg').append(undo);
    }

    async function renderCalibration() {
        const tbody = $('#samples tbody');
        const t = calTarget();
        $('#captureBtn').disabled = !t;
        if (!t) {
            state.samples = [];
            updateAimBtn();
            tbody.innerHTML = '<tr><td colspan="7" class="hint">Save a camera first.</td></tr>';
            return;
        }
        let cal;
        try {
            cal = await api('GET', `/calibration/${t.id}`);
        } catch (err) {
            return msg('#calMsg', err.message, 'bad');
        }
        state.samples = cal.samples;
        updateAimBtn();
        tbody.innerHTML = '';
        if (!cal.samples.length) tbody.innerHTML = '<tr><td colspan="7" class="hint">No samples yet.</td></tr>';
        // Sorted by bearing so a monotonic pan(bearing) is visible at a glance.
        const rows = [...cal.samples].sort((a, b) => (a.bearing ?? 0) - (b.bearing ?? 0));
        for (const s of rows) {
            const tr = el('tr', {title: `down ${fmtDeg(s.depression)}, zones: ${zoneNames(s.zones)}`});
            const cells = [
                s.name || s.waypointId || '',
                fmtBearing(s.bearing),
                fmtRange(s.range),
                fmtN(s.ptz.x),
                fmtN(s.ptz.y),
                fmtN(s.ptz.zoom)
            ];
            for (const c of cells) tr.append(el('td', {textContent: c}));
            const go = el('button', {type: 'button', textContent: 'Go', title: 'Go to this sample\u2019s view'});
            go.onclick = () => {
                selectSampleWaypoint(s);
                api('POST', `/calibration/${t.id}/${s.id}/goto`).catch(showError);
            };
            const del = el('button', {type: 'button', textContent: '\u2715', title: 'Delete sample', className: 'del'});
            del.onclick = async () => {
                if (!confirm(`Delete sample ${s.name || ''}?`)) return;
                await api('DELETE', `/calibration/${t.id}/${s.id}`).catch(showError);
                renderCalibration();
            };
            // Capture again here: select the sample's waypoint, then the same as Capture above.
            const cap = el('button', {
                type: 'button',
                textContent: 'Capture',
                title: 'Store where the camera is looking now for this waypoint (as Capture above)'
            });
            cap.onclick = () => {
                if (!selectSampleWaypoint(s))
                    return msg('#calMsg', `No waypoint ${s.name || s.waypointId || ''} to capture.`, 'bad');
                $('#calForm').requestSubmit();
            };
            const shift = el('button', {
                type: 'button',
                textContent: 'Shift',
                className: 'shift',
                title: 'The camera mount has moved: with the camera back on this sample’s landmark, shift every sample and fixed view by the same offset'
            });
            shift.onclick = () => shiftAll(t, s);
            tr.append(el('td', {className: 'actions'}, go, cap, shift, del));
            tbody.append(tr);
        }
        fitSampleRows();
        if (!cal.cameraPosition) msg('#calMsg', 'Set the camera position to see bearing and range.', 'bad');
    }

    // ---- Start

    async function init() {
        try {
            const s = await api('GET', '/state');
            state.cameras = s.cameras;
            state.zones = s.zones;
            state.settings = s.settings;
            if (s.motion) state.motionDefaults = s.motion;
            state.cameraId = initialCamera();
            setConn(state.cameraId ? 'connecting' : 'no camera', '');
        } catch (err) {
            if (err.status !== 401 && err.status !== 403) showError(err);
            return;
        }
        await loadResources();
        renderCameraPick();
        renderCamera();
        renderZones();
        renderWaypointSelect();
        renderCalibration();
        renderFollow();
        view.setCamera(state.cameraId);
        view.start();
        pollStatus();
        pollFollow();
    }

    init();
})();
