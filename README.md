# spacex-docking-autopilot

Autonomously docks Crew Dragon with the ISS in the [SpaceX ISS Docking Simulator](https://iss-sim.spacex.com/), a browser game that mirrors the actual manual flight controls NASA astronauts train on.

The autopilot is a single `~250` line JavaScript file with no dependencies. It runs entirely in the browser and successfully docks in about 10–15 minutes — from both the standard starting state and from randomized initial positions and rotations.

<!-- TODO: drop a docking demo GIF here -->

## How to use

Pick one. All three load the same script.

### Option 1 — Bookmarklet (no install)

1. Copy the contents of [`dist/bookmarklet.txt`](dist/bookmarklet.txt).
2. Create a new bookmark in your browser. Paste the contents as the URL.
3. Visit https://iss-sim.spacex.com/, click **BEGIN**, then click the bookmark.

### Option 2 — Userscript (auto-trigger)

1. Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. Install [`dist/userscript.user.js`](dist/userscript.user.js).
3. Visit https://iss-sim.spacex.com/ and click **BEGIN**. The autopilot starts automatically.

### Option 3 — DevTools console

1. Visit https://iss-sim.spacex.com/ and click **BEGIN**.
2. Open DevTools, paste the contents of [`autopilot.js`](autopilot.js) into the Console.

To abort and return to manual control, run `stopAutopilot()` in the console.

## How it works

The game exposes its full simulation state and control surface as global variables (`camera.position`, `motionVector`, `rollRight()`, `translateForward()`, etc.). The autopilot is a closed-loop PD controller over those globals.

```
┌────────────┐    state    ┌──────────┐    impulses    ┌────────────┐
│ Three.js   │ ──────────► │ PD ctrl  │ ─────────────► │ Game thrust│
│ scene      │             │ (6-DOF)  │                │ functions  │
└────────────┘             └──────────┘                └────────────┘
       ▲                                                       │
       └───────────────────  game updates ─────────────────────┘
```

State machine over four phases driven by current range and error:

| Phase    | Trigger              | What it does                                |
|----------|----------------------|---------------------------------------------|
| ROTATE   | Any angle > 1°       | Zeros roll/pitch/yaw (translation is camera-relative, so this comes first) |
| ALIGN    | X/Y offset > 1 m     | Drives lateral offset to zero               |
| APPROACH | Range > 5 m          | Holds rotation/lateral, closes range at a speed scheduled by `SPEED_PROFILE` |
| FINAL    | Range ≤ 5 m          | Cranks up gains so sub-degree / sub-meter errors trigger corrections, with stall protection to ensure approach motion at contact |

The PD output per axis is `round(Kp·error + Kd·rate)`, clamped to a per-tick impulse cap. Each impulse is one thruster pulse (`rollRight()` etc.) — same primitive a human player taps.

See [`docs/DESIGN.md`](docs/DESIGN.md) for the full design, game-internals notes, and tuning rationale.

## Tuning

The two tuning knobs near the top of `autopilot.js`:

- `SPEED_PROFILE` — `[range_m, target_m/s]` tiers. Smaller targets = slower, safer docking; bigger = faster but riskier overshoot.
- `CONTROL_INTERVAL` — how often the PD controller fires (in animation frames). Lower = more responsive but jitterier.

PD gains live inline near each control block, with comments explaining what each phase needs.

## Limitations

- Tested in current Chrome and Firefox. The script assumes the game exposes the same globals it does today.
- The autopilot adds a small HUD overlay at the top of the screen with phase, errors, and elapsed time. Drag the page if it covers something you want to see.

## Disclaimer

Not affiliated with SpaceX. The SpaceX ISS Docking Simulator and all game assets are © SpaceX — this repo only contains the autopilot script that drives the publicly accessible browser game in your own browser.

## License

[MIT](LICENSE)
