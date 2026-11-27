"use strict";

/*
 * Starfield + light streaks orbiting the prompt box, bent by the mouse.
 *
 * The cursor acts like a small gravity well: nearby streaks and stars are
 * pulled toward it, fast mouse moves drag them along, and the whole field
 * shifts slightly with the pointer (parallax).
 *
 * window.Space.setEnergy(n): 1 = idle, higher = faster, brighter, tighter orbit.
 */
(() => {
  const canvas = document.getElementById("space");
  const ctx = canvas.getContext("2d");
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const BOX_RADIUS = 30;

  // Mouse "gravity" tuning
  const PULL = 0.42;          // how strongly points move toward the cursor (0..1)
  const SIGMA = 170;          // radius of influence, px
  const DRAG = 0.055;         // how far fast mouse motion smears nearby streaks
  const PARALLAX = 0.025;     // field shift with pointer position
  const TWO_SIGMA2 = 2 * SIGMA * SIGMA;

  let width = 0, height = 0, stars = [], streaks = [];
  let energy = 1, target = 1, last = performance.now();

  const mouse = {
    x: 0, y: 0,        // smoothed position
    tx: 0, ty: 0,      // raw target position
    vx: 0, vy: 0,      // smoothed velocity, px/s
    active: 0,         // 0..1 fade when pointer enters/leaves
    targetActive: 0,
    seen: false,
  };

  function seed() {
    const area = width * height;
    stars = Array.from({ length: Math.round(area / 2400) }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      r: 0.25 + Math.random() ** 3 * 1.5,
      a: 0.2 + Math.random() * 0.8,
      phase: Math.random() * Math.PI * 2,
      speed: 0.4 + Math.random() * 1.6,
    }));
    const count = Math.round(Math.min(950, 320 + width * 0.45));
    streaks = Array.from({ length: count }, () => ({
      f: Math.random(),                         // position along the orbit (0..1)
      d: 2 + 280 * Math.random() ** 2.3,        // distance from the box edge
      b: 0.3 + Math.random() * 0.7,             // brightness
      len: 0.5 + Math.random() * 1.3,           // trail length factor
      w: Math.random() < 0.12 ? 1.7 : 1,
    }));
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!mouse.seen) { mouse.x = mouse.tx = width / 2; mouse.y = mouse.ty = height / 2; }
    seed();
    if (reduceMotion.matches) draw(0, 0);
  }

  // Point at arc-length s along a rounded rect (half sizes hw, hh, corner radius r), centred at 0,0.
  function pointOn(s, hw, hh, r) {
    const sx = 2 * (hw - r), sy = 2 * (hh - r), arc = (Math.PI * r) / 2;
    const segs = [sx, arc, sy, arc, sx, arc, sy, arc];
    let i = 0;
    while (i < 7 && s > segs[i]) { s -= segs[i]; i++; }
    const t = segs[i] ? s / segs[i] : 0;
    switch (i) {
      case 0: return [-hw + r + s, -hh];
      case 1: { const a = -Math.PI / 2 + t * Math.PI / 2; return [hw - r + r * Math.cos(a), -hh + r + r * Math.sin(a)]; }
      case 2: return [hw, -hh + r + s];
      case 3: { const a = t * Math.PI / 2; return [hw - r + r * Math.cos(a), hh - r + r * Math.sin(a)]; }
      case 4: return [hw - r - s, hh];
      case 5: { const a = Math.PI / 2 + t * Math.PI / 2; return [-hw + r + r * Math.cos(a), hh - r + r * Math.sin(a)]; }
      case 6: return [-hw, hh - r - s];
      default: { const a = Math.PI + t * Math.PI / 2; return [-hw + r + r * Math.cos(a), -hh + r + r * Math.sin(a)]; }
    }
  }

  // Bend a point toward the cursor (gravity well) and smear it along mouse motion.
  function warp(x, y, strength) {
    if (mouse.active < 0.01) return [x, y];
    const dx = mouse.x - x, dy = mouse.y - y;
    const g = Math.exp(-(dx * dx + dy * dy) / TWO_SIGMA2) * mouse.active * strength;
    return [x + dx * PULL * g + mouse.vx * DRAG * g, y + dy * PULL * g + mouse.vy * DRAG * g];
  }

  function draw(now, dt) {
    ctx.clearRect(0, 0, width, height);
    const interactive = !reduceMotion.matches;
    const px = interactive ? (mouse.x - width / 2) * PARALLAX * mouse.active : 0;
    const py = interactive ? (mouse.y - height / 2) * PARALLAX * mouse.active : 0;

    // Stars: parallax by depth (bigger = closer = moves more), slight lensing near the cursor.
    ctx.fillStyle = "#fff";
    for (const s of stars) {
      const tw = interactive ? 0.65 + 0.35 * Math.sin(now / 1000 * s.speed + s.phase) : 1;
      const depth = s.r / 1.75;
      let x = s.x - px * depth * 1.6, y = s.y - py * depth * 1.6;
      if (interactive) [x, y] = warp(x, y, 0.35);
      ctx.globalAlpha = s.a * tw;
      ctx.beginPath();
      ctx.arc(x, y, s.r, 0, Math.PI * 2);
      ctx.fill();
    }

    // Streaks around the prompt box
    const box = document.getElementById("prompt");
    if (!box) return;
    const rect = box.getBoundingClientRect();
    const cx = rect.left + rect.width / 2 + px * 0.6;
    const cy = rect.top + rect.height / 2 + py * 0.6;
    const hw0 = rect.width / 2, hh0 = rect.height / 2, r0 = Math.min(BOX_RADIUS, hh0);
    const chatting = document.body.classList.contains("chatting");
    const spread = (chatting ? 0.55 : 1) / (1 + 0.45 * (energy - 1));
    const dim = chatting ? 0.55 : 1;
    const mouseSpeed = Math.min(1, Math.hypot(mouse.vx, mouse.vy) / 1500);

    ctx.globalCompositeOperation = "lighter";
    ctx.strokeStyle = "#e9eeff";
    ctx.lineCap = "round";
    for (const p of streaks) {
      const d = p.d * spread;
      const hw = hw0 + d, hh = hh0 + d, r = r0 + d;
      const perim = 4 * (hw - r) + 4 * (hh - r) + 2 * Math.PI * r;
      const speed = (30 + 560 / (1 + d / 16)) * energy * (1 + mouseSpeed * 0.6 * mouse.active);
      p.f = (p.f + (speed * dt) / perim) % 1;

      const head = p.f * perim;
      const trail = Math.min(perim * 0.2, 4 + speed * 0.085 * p.len);
      let [x1, y1] = pointOn(head, hw, hh, r);
      let [xm, ym] = pointOn((head - trail / 2 + perim) % perim, hw, hh, r);
      let [x0, y0] = pointOn((head - trail + perim) % perim, hw, hh, r);
      x1 += cx; y1 += cy; xm += cx; ym += cy; x0 += cx; y0 += cy;

      let glow = 1;
      if (interactive) {
        [x1, y1] = warp(x1, y1, 1);
        [xm, ym] = warp(xm, ym, 1);
        [x0, y0] = warp(x0, y0, 1);
        // Streaks brighten as they get pulled near the cursor.
        const dx = mouse.x - x1, dy = mouse.y - y1;
        glow = 1 + 1.4 * mouse.active * Math.exp(-(dx * dx + dy * dy) / TWO_SIGMA2);
      }

      const fade = Math.max(0, 1 - d / 300) ** 1.6;
      ctx.globalAlpha = Math.min(1, p.b * fade * (0.5 + 0.28 * energy) * dim * glow);
      ctx.lineWidth = p.w;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(xm, ym);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
  }

  function frame(now) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    energy += (target - energy) * Math.min(1, dt * 2.5);

    // Smooth the pointer so the field feels like it has mass.
    const k = Math.min(1, dt * 7);
    const nx = mouse.x + (mouse.tx - mouse.x) * k;
    const ny = mouse.y + (mouse.ty - mouse.y) * k;
    if (dt > 0) {
      const vk = Math.min(1, dt * 6);
      mouse.vx += ((nx - mouse.x) / dt - mouse.vx) * vk;
      mouse.vy += ((ny - mouse.y) / dt - mouse.vy) * vk;
    }
    mouse.x = nx;
    mouse.y = ny;
    mouse.active += (mouse.targetActive - mouse.active) * Math.min(1, dt * 3);

    draw(now, dt);
    if (!reduceMotion.matches) requestAnimationFrame(frame);
  }

  window.addEventListener("pointermove", (e) => {
    if (!mouse.seen) { mouse.x = e.clientX; mouse.y = e.clientY; mouse.seen = true; }
    mouse.tx = e.clientX;
    mouse.ty = e.clientY;
    mouse.targetActive = 1;
  }, { passive: true });
  document.documentElement.addEventListener("pointerleave", () => { mouse.targetActive = 0; });
  window.addEventListener("pointerup", (e) => { if (e.pointerType !== "mouse") mouse.targetActive = 0; });
  window.addEventListener("blur", () => { mouse.targetActive = 0; });

  window.Space = {
    setEnergy(value) {
      target = value;
      if (reduceMotion.matches) draw(0, 0);
    },
  };

  window.addEventListener("resize", resize);
  resize();

  // Static mode: redraw whenever the prompt box moves or resizes.
  const redrawStatic = () => { if (reduceMotion.matches) draw(0, 0); };
  window.addEventListener("load", redrawStatic);
  const promptBox = document.getElementById("prompt");
  if (promptBox && "ResizeObserver" in window) new ResizeObserver(redrawStatic).observe(promptBox);

  requestAnimationFrame(frame);
})();
