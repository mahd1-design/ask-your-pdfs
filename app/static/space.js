"use strict";

/*
 * Slow-motion starfield that follows the mouse.
 *
 * Stars drift gently on their own. When the pointer moves, they glide in the
 * same direction — nearer (bigger) stars move more than distant ones, which
 * gives a feeling of depth — and then ease back into their slow drift.
 *
 * window.Space.setEnergy(n): 1 = idle, higher = faster drift and brighter
 * stars (used while PDFs are indexing or an answer is coming).
 */
(() => {
  const canvas = document.getElementById("space");
  const ctx = canvas.getContext("2d");
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  // ---- Tuning ----
  const DRIFT_SPEED = 9;       // px/s of the gentle shared drift (slow motion)
  const FOLLOW = 0.45;         // share of the mouse's speed passed to the nearest stars
  const NEAR_BOOST = 1.2;      // extra push for stars close to the cursor
  const NEAR_RADIUS = 240;     // px
  const CATCH_UP = 2.4;        // how fast stars pick up the mouse's motion (1/s)
  const SETTLE = 0.8;          // how slowly they glide back to drifting (1/s)
  const MAX_SPEED = 700;       // px/s cap
  const BLUR = 0.07;           // motion-trail length in seconds of travel
  const TWO_R2 = 2 * NEAR_RADIUS * NEAR_RADIUS;

  let width = 0, height = 0, stars = [];
  let energy = 1, target = 1, last = performance.now(), time = 0;

  const mouse = { x: -1e4, y: -1e4, lastX: null, lastY: null, accX: 0, accY: 0, vx: 0, vy: 0 };

  function seed() {
    const count = Math.round(Math.min(1600, (width * height) / 1300));
    stars = Array.from({ length: count }, () => {
      const z = 0.15 + Math.random() ** 1.8 * 0.85;  // depth: 1 = nearest
      const a = Math.random() * Math.PI * 2;
      const own = 2 + Math.random() * 6;              // each star's own tiny drift
      return {
        x: Math.random() * width,
        y: Math.random() * height,
        z,
        r: 0.3 + z ** 2.2 * 1.7,
        alpha: 0.2 + z * 0.8,
        ox: Math.cos(a) * own,
        oy: Math.sin(a) * own,
        vx: 0,
        vy: 0,
        phase: Math.random() * Math.PI * 2,
        twinkle: 0.4 + Math.random() * 1.4,
      };
    });
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    seed();
    if (reduceMotion.matches) draw();
  }

  function update(dt) {
    // Mouse velocity from the movement since the last frame, smoothed.
    const rawVx = dt > 0 ? mouse.accX / dt : 0;
    const rawVy = dt > 0 ? mouse.accY / dt : 0;
    mouse.accX = mouse.accY = 0;
    const mk = Math.min(1, dt * 10);
    mouse.vx += (rawVx - mouse.vx) * mk;
    mouse.vy += (rawVy - mouse.vy) * mk;
    const mouseSpeed = Math.hypot(mouse.vx, mouse.vy);

    // Shared drift direction turns very slowly over time.
    const driftAngle = time * 0.015 + 0.6;
    const dx = Math.cos(driftAngle) * DRIFT_SPEED * energy;
    const dy = Math.sin(driftAngle) * DRIFT_SPEED * 0.5 * energy;

    // Quick to follow while the mouse moves, slow to settle when it stops.
    const rate = SETTLE + (CATCH_UP - SETTLE) * Math.min(1, mouseSpeed / 250);
    const k = Math.min(1, rate * dt);
    const margin = 30;

    for (const s of stars) {
      const mx = mouse.x - s.x, my = mouse.y - s.y;
      const near = 1 + NEAR_BOOST * Math.exp(-(mx * mx + my * my) / TWO_R2);
      const follow = FOLLOW * s.z * near;

      const tx = (dx + s.ox) * s.z + mouse.vx * follow;
      const ty = (dy + s.oy) * s.z + mouse.vy * follow;
      s.vx += (tx - s.vx) * k;
      s.vy += (ty - s.vy) * k;

      const sp = Math.hypot(s.vx, s.vy);
      if (sp > MAX_SPEED) { s.vx *= MAX_SPEED / sp; s.vy *= MAX_SPEED / sp; }

      s.x += s.vx * dt;
      s.y += s.vy * dt;

      // Wrap around the edges so the field never empties.
      if (s.x < -margin) s.x += width + margin * 2;
      else if (s.x > width + margin) s.x -= width + margin * 2;
      if (s.y < -margin) s.y += height + margin * 2;
      else if (s.y > height + margin) s.y -= height + margin * 2;
    }
  }

  function draw() {
    ctx.clearRect(0, 0, width, height);
    const animate = !reduceMotion.matches;
    const glow = 0.85 + 0.15 * energy;

    ctx.fillStyle = "#fff";
    ctx.strokeStyle = "#eef1ff";
    ctx.lineCap = "round";

    for (const s of stars) {
      const tw = animate ? 0.7 + 0.3 * Math.sin(time * s.twinkle + s.phase) : 1;
      ctx.globalAlpha = Math.min(1, s.alpha * tw * glow);

      const tailX = s.vx * BLUR, tailY = s.vy * BLUR;
      if (animate && tailX * tailX + tailY * tailY > s.r * s.r * 4) {
        // Moving fast: draw a short motion trail behind the star.
        ctx.lineWidth = s.r * 1.6;
        ctx.beginPath();
        ctx.moveTo(s.x - tailX, s.y - tailY);
        ctx.lineTo(s.x, s.y);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }

  function frame(now) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    time += dt;
    energy += (target - energy) * Math.min(1, dt * 2);
    update(dt);
    draw();
    if (!reduceMotion.matches) requestAnimationFrame(frame);
  }

  window.addEventListener("pointermove", (e) => {
    if (mouse.lastX !== null) {
      mouse.accX += e.clientX - mouse.lastX;
      mouse.accY += e.clientY - mouse.lastY;
    }
    mouse.lastX = mouse.x = e.clientX;
    mouse.lastY = mouse.y = e.clientY;
  }, { passive: true });

  const forget = () => { mouse.lastX = mouse.lastY = null; mouse.x = mouse.y = -1e4; };
  document.documentElement.addEventListener("pointerleave", forget);
  window.addEventListener("blur", forget);
  window.addEventListener("pointerup", (e) => { if (e.pointerType !== "mouse") forget(); });

  window.Space = {
    setEnergy(value) {
      target = value;
      if (reduceMotion.matches) draw();
    },
  };

  window.addEventListener("resize", resize);
  resize();
  requestAnimationFrame(frame);
})();
