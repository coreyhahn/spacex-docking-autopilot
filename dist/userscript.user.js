// ==UserScript==
// @name         SpaceX ISS Docking Autopilot
// @namespace    https://github.com/coreyhahn/spacex-docking-autopilot
// @version      1.0.0
// @description  Autonomously docks Crew Dragon with the ISS in the SpaceX docking simulator
// @author       Corey Hahn
// @match        https://iss-sim.spacex.com/*
// @match        https://iss-sim.spacex.com/
// @grant        none
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

// Waits for the game to be ready (BEGIN dismissed, isGameOver==false), then runs the autopilot.

(function userscriptBoot() {
  'use strict';
  function ready() {
    return typeof window.camera === 'object'
        && typeof window.isGameOver === 'boolean'
        && window.isGameOver === false
        && typeof window.rollRight === 'function';
  }
  function go() {
    if (!ready()) { setTimeout(go, 1000); return; }
  (function () {
    'use strict';

    if (window._autopilotRunning) {
      console.log('[autopilot] Already running. Call stopAutopilot() first.');
      return;
    }

    // ----- Tunable configuration --------------------------------------------

    // Target approach speed (m/s) by range tier. Lower entries take precedence.
    // Each [min_range_m, target_speed] means: if range > min_range_m, target this speed.
    // Game requires |rate| < 0.2 m/s and approach (not recede) at contact.
    const SPEED_PROFILE = [
      [100, 0.80],
      [ 50, 0.40],
      [ 20, 0.18],
      [  5, 0.10],
      [  2, 0.07],
      [  0, 0.06],
    ];

    // Run the PD controller every Nth animation frame.
    // 60fps / 8 ≈ 7.5 control ticks/sec. Lower = more responsive but jitterier.
    const CONTROL_INTERVAL = 8;

    // ISS docking port position in the game's THREE.js scene.
    const ISS_POS = new THREE.Vector3(0, 0, -150);

    // ----- Internal state ---------------------------------------------------

    const DEG = 180 / Math.PI;
    let frameCount = 0;
    let rafId = null;
    let startTime = Date.now();
    let overlay = null;
    let lastPhase = '';
    let prevRange = null;
    let prevTime = null;
    let smoothRate = 0;

    // ----- State reading ----------------------------------------------------

    // Verified empirically (see docs/DESIGN.md):
    //   rollRight()  → roll DECREASES   (positive rateRotationZ = roll decreasing)
    //   pitchUp()    → pitch INCREASES  (negative rateRotationX = pitch increasing)
    //   yawRight()   → yaw DECREASES    (positive rateRotationY = yaw decreasing)
    //   translateForward() → camera-local -Z → moves toward ISS
    function readState() {
      const pos = camera.position, rot = camera.rotation;
      const dx = pos.x, dy = pos.y, dz = pos.z - ISS_POS.z;
      const range = Math.sqrt(dx * dx + dy * dy + dz * dz);

      // Smoothed approach rate from actual range delta (positive = approaching).
      const now = performance.now();
      if (prevRange !== null && prevTime !== null) {
        const dt = (now - prevTime) / 1000;
        if (dt > 0.01) {
          const instant = (prevRange - range) / dt;
          smoothRate = smoothRate * 0.7 + instant * 0.3;
        }
      }
      prevRange = range;
      prevTime = now;

      return {
        roll: rot.z * DEG,
        pitch: rot.x * DEG,
        yaw: rot.y * DEG,
        rollRate: rateRotationZ / 10,
        pitchRate: rateRotationX / 10,
        yawRate: rateRotationY / 10,
        dx, dy, range,
        approachRate: smoothRate,
        motionX: motionVector.x,
        motionY: motionVector.y,
        maxAngle: Math.max(Math.abs(rot.z * DEG), Math.abs(rot.x * DEG), Math.abs(rot.y * DEG)),
        maxOffset: Math.max(Math.abs(dx), Math.abs(dy)),
      };
    }

    // Read the game's own RATE display (m/s). Game sign convention: negative = approaching.
    // We flip to match our internal convention (positive = approaching).
    function readGameRate() {
      const t = document.querySelector('#rate .rate')?.textContent?.trim();
      if (!t) return 0;
      const v = parseFloat(t);
      return isNaN(v) ? 0 : -v;
    }

    // ----- PD controller ----------------------------------------------------

    // Returns a rounded integer in [-max, max]: number of impulses to apply this tick.
    function pd(error, rate, kp, kd, max) {
      return Math.round(Math.max(-max, Math.min(max, kp * error + kd * rate)));
    }

    // Apply |count| impulses using posFn if count>0, negFn if count<0.
    function apply(count, posFn, negFn) {
      if (count === 0) return;
      const n = Math.abs(count);
      const fn = count > 0 ? posFn : negFn;
      for (let i = 0; i < n; i++) fn();
    }

    function targetSpeed(range) {
      for (let i = 0; i < SPEED_PROFILE.length; i++) {
        if (range > SPEED_PROFILE[i][0]) return SPEED_PROFILE[i][1];
      }
      return SPEED_PROFILE[SPEED_PROFILE.length - 1][1];
    }

    function getPhase(s) {
      if (isGameOver) return 'DOCKED';
      if (s.maxAngle > 1.0) return 'ROTATE';
      if (s.maxOffset > 1.0) return 'ALIGN';
      if (s.range > 5) return 'APPROACH';
      return 'FINAL';
    }

    function runControl(s) {
      const near      = s.range < 20;
      const final     = s.range < 5;
      const veryClose = s.range < 1.5;

      // --- Rotation (always active) ---
      // FINAL phase uses high Kp so 0.15° error triggers a correction.
      // Pulse size is 0.5° per impulse, so Kp must be ≥ ~3.3 to reliably correct sub-degree errors.
      const rKp = final ? 3.5  : (near ? 0.35 : 0.45);
      const rKd = final ? -12.0 : (near ? -5.0 : -4.0);
      apply(pd( s.roll,   s.rollRate,    rKp, rKd, 1), rollRight, rollLeft);
      apply(pd(-s.pitch, -s.pitchRate,   rKp, rKd, 1), pitchUp,   pitchDown);
      apply(pd( s.yaw,    s.yawRate,     rKp, rKd, 1), yawRight,  yawLeft);

      // Don't translate until rotation is reasonable — translation is camera-relative.
      if (s.maxAngle > 5.0) return;

      // --- Lateral position (X/Y offset to docking axis) ---
      // FINAL phase uses high Kp so 0.15m error triggers a correction (mirrors rotation trick).
      const tKp = final ? 5.0   : (near ? 1.0  : 1.5);
      const tKd = final ? -60.0 : (near ? -15.0 : -20.0);
      apply(pd(-s.dx, s.motionX, tKp, tKd, 2), translateRight, translateLeft);
      apply(pd(-s.dy, s.motionY, tKp, tKd, 2), translateUp,    translateDown);

      // --- Approach speed (Z axis) ---
      // Use the game's own RATE display at close range — it's authoritative.
      const gameRate = readGameRate();
      const effectiveRate = final ? gameRate : s.approachRate;
      const target = targetSpeed(s.range);
      const speedErr = target - effectiveRate;
      const aMax = near ? 2 : 4;
      let cmd = pd(speedErr, 0, 50, 0, aMax);

      // Close-range stall protection: ensure we're actually moving toward the dock at contact.
      // The game's SPEED check fails if rate is ~0 or positive at impact.
      if (veryClose) {
        if (gameRate < 0.03) cmd = Math.max(cmd, 1);
        if (gameRate < 0.01) cmd = Math.max(cmd, 2);
        if (gameRate < 0)    cmd = Math.max(cmd, 3);
      }
      apply(cmd, translateForward, translateBackward);
    }

    // ----- HUD overlay ------------------------------------------------------

    function createOverlay() {
      const d = document.createElement('div');
      d.id = 'autopilot-overlay';
      d.style.cssText =
        'position:fixed;top:8px;left:50%;transform:translateX(-50%);' +
        'background:rgba(0,0,0,0.85);color:#0f0;font-family:monospace;font-size:13px;' +
        'padding:10px 16px;border-radius:6px;z-index:99999;border:1px solid #0f0;' +
        'min-width:380px;';
      document.body.appendChild(d);
      return d;
    }

    function renderOverlay(s, phase) {
      if (!overlay) return;
      const el = ((Date.now() - startTime) / 1000).toFixed(1);
      const tgt = targetSpeed(s.range).toFixed(3);
      const gameRate = document.querySelector('#rate .rate')?.textContent?.trim() || '?';
      overlay.innerHTML =
        '<div style="text-align:center;margin-bottom:4px;color:#0f0;font-size:15px;font-weight:bold;">' +
          'AUTOPILOT: ' + phase + '</div>' +
        '<div>Roll: ' + s.roll.toFixed(2) + '  Pitch: ' + s.pitch.toFixed(2) +
          '  Yaw: ' + s.yaw.toFixed(2) + '</div>' +
        '<div>X: ' + s.dx.toFixed(2) + 'm  Y: ' + s.dy.toFixed(2) + 'm</div>' +
        '<div>Range: ' + s.range.toFixed(1) + 'm  Spd: ' + s.approachRate.toFixed(3) +
          ' / ' + tgt + ' m/s</div>' +
        '<div>Game RATE: ' + gameRate + '  Time: ' + el + 's</div>';
    }

    function renderDocked(elapsed, success) {
      if (!overlay) return;
      const color = success ? '#0f0' : '#fa0';
      const label = success ? 'DOCKED!' : 'CONTACT';
      overlay.innerHTML =
        '<div style="text-align:center;color:' + color + ';font-size:16px;font-weight:bold;">' +
          label + ' ' + elapsed.toFixed(1) + 's</div>';
    }

    // ----- Main loop --------------------------------------------------------

    function loop() {
      frameCount++;
      const s = readState();
      const phase = getPhase(s);

      if (phase !== lastPhase) {
        console.log('[autopilot] ' + phase + ' range:' + s.range.toFixed(1) +
          ' roll:' + s.roll.toFixed(2) + ' pitch:' + s.pitch.toFixed(2) +
          ' yaw:' + s.yaw.toFixed(2));
        lastPhase = phase;
      }

      if (phase === 'DOCKED') {
        const elapsed = (Date.now() - startTime) / 1000;
        const succEl = document.getElementById('success');
        const success = !!(succEl && getComputedStyle(succEl).visibility === 'visible');
        console.log('[autopilot] CONTACT @ ' + elapsed.toFixed(1) +
          's success=' + success +
          ' rate=' + readGameRate().toFixed(4) +
          ' angles=(' + s.roll.toFixed(3) + ', ' + s.pitch.toFixed(3) + ', ' + s.yaw.toFixed(3) + ')' +
          ' offset=(' + s.dx.toFixed(3) + ', ' + s.dy.toFixed(3) + ')');
        renderDocked(elapsed, success);
        window._autopilotRunning = false;
        return;
      }

      if (frameCount % CONTROL_INTERVAL === 0) runControl(s);
      if (frameCount % 15 === 0) renderOverlay(s, phase);

      rafId = requestAnimationFrame(loop);
    }

    // ----- Boot -------------------------------------------------------------

    window._autopilotRunning = true;
    overlay = createOverlay();
    startTime = Date.now();
    rafId = requestAnimationFrame(loop);
    console.log('[autopilot] Started');

    window.stopAutopilot = function () {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = null;
      window._autopilotRunning = false;
      if (overlay) { overlay.remove(); overlay = null; }
      console.log('[autopilot] Stopped');
    };
  })();
  }
  go();
})();
