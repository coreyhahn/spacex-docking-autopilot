# Design

How the autopilot works, what the game exposes, and why the gains are tuned the way they are.

## Game internals (reverse-engineered)

All of these are global variables on `window` inside the simulator page.

### State

| Variable | Type | Meaning |
|---|---|---|
| `camera.position.{x,y,z}` | `THREE.Vector3` | Dragon position. The ISS docking port is at `(0, 0, -150)`. |
| `camera.rotation.{x,y,z}` | `THREE.Euler` (radians) | `x` = pitch, `y` = yaw, `z` = roll |
| `targetRotation{X,Y,Z}` | `number` (radians) | Accumulator that the render loop interpolates the camera rotation toward |
| `rateRotation{X,Y,Z}` | `number` | Rotation-rate counter. HUD display = value / 10 °/s |
| `motionVector.{x,y,z}` | `THREE.Vector3` | World-space translation velocity |
| `translationPulseSize` | `number` | `0.001` m/s per translation impulse |
| `rotationPulseSize` | `number` | `0.5` degrees per rotation impulse |
| `isGameOver` | `boolean` | `true` after a successful dock or fail |

### Control functions

All are global, all are impulse-based (each call = one discrete thruster pulse). There is **no drag** — momentum persists until counter-thrusted.

**Rotation:**
- `rollLeft()`  /  `rollRight()`  — modifies `targetRotationZ` ± `rotationPulseSize`, modifies `rateRotationZ` ± 1
- `pitchUp()`   /  `pitchDown()`   — same pattern on the X axis
- `yawLeft()`   /  `yawRight()`    — same pattern on the Y axis

**Translation (camera-relative):**
- `translateForward()` / `translateBackward()` — ± along camera-local Z
- `translateUp()`      / `translateDown()`     — ± along camera-local Y
- `translateLeft()`    / `translateRight()`    — ± along camera-local X

Translation impulses are rotated by the camera quaternion before being added to `motionVector`. This is why the controller has to zero rotation before doing precise translation — otherwise lateral corrections leak into the approach axis.

### Verified sign conventions

These are not what you'd guess from the function names — they were checked empirically.

| Call | Effect on target/rate | Effect on displayed angle |
|---|---|---|
| `rollRight()`  | `targetRotationZ += pulse`, `rateRotationZ += 1` | roll **decreases** toward 0 |
| `pitchUp()`    | `targetRotationX -= pulse`, `rateRotationX -= 1` | pitch **increases** |
| `yawRight()`   | `targetRotationY += pulse`, `rateRotationY += 1` | yaw **decreases** |
| `translateForward()` | `motionVector += camera.quaternion · (0,0,-pulse)` | range **decreases** |

### Synthetic events don't work

The game checks `event.isTrusted` on its DOM event handlers. Dispatching `MouseEvent`/`PointerEvent` from JS is rejected. Real mouse clicks work; calling the global control functions directly works.

### Success criteria (empirical)

The game checks all of these at the moment of contact:

- All three rotation angles have magnitude `< 0.2°`.
- Both lateral position offsets (X, Y) have magnitude `< 0.2 m`.
- Approach rate is negative (i.e. actually approaching) and `|rate| < ~0.2 m/s`.

If any of those is violated, the FAIL overlay lists the failing category (`ROTATION`, `POSITION`, or `SPEED`).

## Architecture

Single file, no dependencies, runs entirely inside the page context.

```
┌─────────────────────────────────────────────────┐
│                  autopilot.js                    │
│                                                  │
│  readState()   → reads camera/globals + HUD     │
│  pd()          → proportional + derivative      │
│  apply()       → fires N impulses on +fn/-fn    │
│  runControl()  → 6-DOF control per tick         │
│  getPhase()    → ROTATE / ALIGN / APPROACH / FINAL │
│  loop()        → requestAnimationFrame driver   │
└─────────────────────────────────────────────────┘
```

## Control algorithm

For each axis the controller produces an integer impulse count:

```
impulses = round( Kp · error + Kd · rate )
```

clamped to `[-max, max]`, then dispatched as `|impulses|` calls to either the positive or negative direction function.

### Phase state machine

Phases are selected each tick from the current state; there are no latching transitions, so an earlier phase can re-engage if a constraint slips.

| Phase | Active when | Behavior |
|---|---|---|
| **ROTATE** | any `|angle|` > 1.0° | Drives roll/pitch/yaw to zero. Skips translation entirely while the angles are unusable. |
| **ALIGN** | rotation ok, lateral offset > 1 m | Zeros X/Y offset. Keeps rotation held with lower gains. |
| **APPROACH** | range > 5 m | Holds rotation and lateral; closes range at the speed scheduled by `SPEED_PROFILE`. |
| **FINAL** | range ≤ 5 m | High Kp on rotation and lateral so sub-threshold errors trigger corrections. Approach-rate target read from the game's own RATE display. Stall protection ensures non-zero approach motion at contact. |

### Why FINAL needs such high gains

The discrete impulse size is `0.5°` per rotation pulse and `0.001 m/s` per translation pulse. With low Kp, the PD output rounds to 0 for errors smaller than its quantization step, and the spacecraft sits there with `~0.35°` of error and `~0.3 m` of offset — both above the `0.2` success threshold.

In FINAL the controller switches to `Kp_rot = 3.5` and `Kp_lat = 5.0`, which make 0.15°/0.15m errors round up to 1 impulse. The system oscillates symmetrically around zero, and contact happens during one of the in-band moments.

### Close-range stall protection

Without intervention, the speed PD over-brakes near contact: by the time the rate is being measured at the dock, it has dropped through the target speed to ~0 and the game's SPEED check fails. The fix is a small monotonic override at `range < 1.5 m`:

```
if (game_rate < 0.03) cmd = max(cmd, 1)
if (game_rate < 0.01) cmd = max(cmd, 2)
if (game_rate <  0  ) cmd = max(cmd, 3)
```

The override only ratchets `cmd` upward, so the regular PD still handles braking when we're above target speed.

### Speed profile

`SPEED_PROFILE` is a list of `[min_range_m, target_speed]` tiers, walked top-down. The first row whose `min_range_m` is less than the current range wins.

| Range (m) | Target (m/s) | Why |
|---|---|---|
| > 100 | 0.80 | Bulk cruise — fastest tier within safe limits |
| 50–100 | 0.40 | Begin slowing before approach |
| 20–50 | 0.18 | Below the 0.2 m/s safety threshold |
| 5–20 | 0.10 | Setup for FINAL |
| 2–5 | 0.07 | Settling speed before contact |
| 0–2 | 0.06 | Contact speed — high enough to satisfy the SPEED check, low enough to be safe |

## Tuning history

What it took to get from "spacecraft flies away from the ISS" to reliable docking:

- **Sign correctness.** Roll uses `+roll` in the PD input, pitch uses `-pitch`, yaw uses `+yaw` — the empirical convention table above is the source. Synthetic event experiments were a dead end; only calling the game's control functions directly works.
- **Impulse-rate sanity.** Early versions called controls 80+ times per second, which let the rotation rate run away. `CONTROL_INTERVAL = 8` (≈ 7.5 ticks/sec) with `maxImpulses ≤ 4` keeps the system inside what the game's interpolator can absorb.
- **Never mutate `translationPulseSize`.** Globally bumping it for faster approach also speed-boosted the lateral correction code, causing massive Z-axis drift. Keep the pulse size at the default; achieve "faster" via more impulses, not bigger impulses.
- **FINAL-phase gain bump.** Lower-Kp configs settled at ~0.35° / ~0.3 m and failed the green-numbers check. Cranking Kp at `range < 5 m` produces in-band oscillation that crosses the success window.
- **Approach-rate source switch.** Far from the dock, the smoothed range delta is a fine rate estimate. Inside ~5 m it lags too much — the autopilot switches to reading the game's own RATE display to drive the speed PD.
- **Stall protection.** Even with the gain bump, the PD brakes through zero in the last meter. The monotonic forward override at `range < 1.5 m` keeps the spacecraft actually moving at contact.

## Edge cases

- **Gimbal lock.** Game uses Euler angles. We always target zero rotation, so the singularity at ±90° pitch is never approached.
- **Translation coupling.** Translation is camera-relative, so during ROTATE we don't translate at all. During later phases we run a low-gain rotation hold to keep the lateral controller working in a stable frame.
- **Overshoot.** If gains are too aggressive, the system oscillates. The CONFIG knobs are at the top of `autopilot.js` for easy adjustment.

## Deployment

The autopilot is shipped three ways (see [README](../README.md)): a bookmarklet, a Tampermonkey userscript, and the raw script for DevTools console use. All three load the same code.
