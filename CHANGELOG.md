# Changelog

Notable changes to signalk-onvif-followme. Versions follow [semver](https://semver.org/); prereleases (`-dev.N`) are published under the npm `dev` tag.

## 0.5.0 (2026-12-11)

- Follow: a Velocity motion for distant zones. On the Phase 0 camera an AbsoluteMove cannot pan slower than about 0.3 deg/s and ignores target changes under about 0.1 degree, so paced follow on a boat several kilometres away panned in visible jumps. Velocity uses ContinuousMove at the boat's own rate where the camera can go that slowly, and otherwise holds, then pans at its slowest across an angular deadzone (default 0.05 degrees, shown in degrees in the zone's motion settings). Each command stops the camera by itself after 3 s, and the loop stops it when it leaves the zone.
- Follow, velocity: a catch rate (default 0.15 deg/s). Slower than that, the camera no longer creeps at its slowest rate, which steps visibly: it moves at the catch rate to the deadzone ahead of the boat, holds while the boat crosses the frame, and repeats.
- Follow, velocity: tilt no longer hunts. The camera tilts about 9 times faster than it pans at the slowest velocity, so tilt now moves in whole ticks and stops before it would overshoot by more than half a tick. The rate is learned from the camera's readback.
- Calibration: each sample row has Go, Capture and Shift. Capture selects the sample's waypoint and captures as the Capture button above does.
- Calibration: Shift, for when the camera mount moves. Go to a sample, jog the camera back onto its landmark, then Shift on that sample: the difference is added to the pan and tilt of every sample and fixed zone view of that camera (pan wrapped across the seam, zoom unchanged). The message has an Undo. A mount that leans sideways gives a tilt error that changes with pan, which one offset cannot correct.
- Camera tools: `tools/motion-probe.js` slow pan tests (slow-abs, slow-chain, slow-cont, slow-curve): AbsoluteMove and ContinuousMove below the speeds probed before, with readback steps, holds and IDLE.

## 0.4.0 (2026-10-26)

- Camera tools: `tools/motion-probe.js` measures how the camera moves (ContinuousMove speed curves, resend and speed change smoothness, zoom during pan, AbsoluteMove speed and chaining).
- agsh backend: a ContinuousMove that omits pan/tilt or zoom leaves it out of the request instead of sending 0.
- Follow: each follow zone chooses its motion. Deadband is the original loop, now with optional per-zone parameters. Paced moves with the boat every second, each axis at the speed that keeps up, so the camera pans smoothly instead of pan, pause, pan. Speeds come from a per-camera speed table, defaulting to the motion probe's measurements.
- Webapp: several cameras. A camera picker, New camera and Delete camera, and a Camera column on zones; the same region can have a zone on each camera.
- Webapp: the zone's Mode select is Deadband, Paced or Fixed, with a gear button for a follow zone's motion settings. Follow tuning is now Follow defaults.

## 0.3.0 (2026-10-24)

- Calibration: pan and tilt inside a triangle always use the view angle weights again. 0.2.2 fell back to chart weights for them near the camera, which put pan up to 40 degrees off; only zoom falls back now.
- Debug log: with the plugin's "Enable debug" on, the follow loop logs one `aim` record per camera per tick: fix, COG, SOG, target, zone, the aim (method, neighbours, weights, unclamped and clamped PTZ) and what was sent.

## 0.2.2 (2026-10-21)

- README shows the plugin logo.
- Calibration: aiming inside a triangle with a corner near the camera no longer extrapolates beyond its corners (zoom could go to 0, below all three).

## 0.2.1 (2026-10-20)

- New plugin icon: a yacht in an SLR focusing screen.
- README: status from first use, install instructions, camera tools and a screenshot.

## 0.2.0 (2026-10-19)

Calibration rework.

- Calibration: one waypoint selector, with Capture and Test beside it.
- Calibration: aiming at a target interpolates within the smallest triangle of samples that contains it.
- Calibration: Test shows as active for a waypoint that is not a sample.
- Calibration: the samples table scrolls past 10 rows and keeps its header in view.
- Removed per zone calibration sets (the Own checkbox). Calibration is per camera.

## 0.1.1 (2026-10-18)

Development release.

- Follow loop ticks every 1 s instead of every 250 ms.

## 0.1.0 (2026-10-17)

First development release.

- Signal K plugin with a configuration webapp.
- ONVIF PTZ camera adapter, and a PTZ capability probe tool.
- Webapp: camera snapshot view at 4 fps with cross hairs, a zoom slider, and Go to with full precision PTZ values.
- Zones: named by their region, with priority, fixed mode, switching hysteresis and a hold time. Fixed zones re-send their view every hold time.
- Calibration per camera, one sample per waypoint name. Test aims the camera at any waypoint.
- Follow loop aims the camera at own vessel while it is in a zone. Follow stays on across plugin restarts.
- Follow live pop-up in the webapp.
- Export and import of all configuration except camera passwords.
