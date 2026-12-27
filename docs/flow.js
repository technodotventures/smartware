// The memory diagram and its central mark share a clock and stop together off screen.
const root = document.getElementById("flow");
const toggle = document.getElementById("motion");
let paused = false;
const motion = matchMedia("(prefers-reduced-motion: reduce)");
const NS = "http://www.w3.org/2000/svg";

function el(tag, a, p) {
  const e = document.createElementNS(NS, tag);
  for (const k in a) e.setAttribute(k, a[k]);
  if (p) p.appendChild(e);
  return e;
}
function txt(s, a, p) {
  const e = el("text", a, p);
  e.textContent = s;
  return e;
}
function clamp(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
function ease(u) {
  return u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
}
const C = {
  night: "#071316",
  ink: "#0E2125",
  deep: "#1D3135",
  deep2: "#2A4146",
  haze: "#8DAAB0",
  frost: "#F0F4F5",
  sig: "#FA502E",
  tint: "#FDB4A5",
  mint: "#9ED9C7",
  grid: "#0F2226",
};

const MEM = [
  { src: "SLACK", t: 'Maya: "I moved to Lisbon"' },
  { src: "SALESFORCE", t: "Acme upgraded to Pro", logo: "salesforce" },
  { src: "SLACK DM", t: "HR: salary review", lock: 1 },
  { src: "NOTION", t: "Q3 roadmap v4", logo: "notion" },
  { src: "GITHUB", t: "deploy #482 passed", logo: "github" },
  { src: "GMAIL", t: "Invoice terms: net 30", logo: "gmail" },
];
const BACK = ["AGENT B · CURSOR", "APP C · SUPPORT DESK", "APP D · YOUR SAAS"];
const OUT = [
  { pill: "CURRENT", t: "Maya lives in Lisbon", m: "slack · 12 May" },
  { pill: "SUPERSEDED", t: "Maya lived in Paris", m: "valid until Apr", old: 1 },
  { pill: "CURRENT", t: "Acme is on the Pro plan", m: "salesforce · today" },
];

const LOOP = 10000,
  P1 = 3600,
  P2 = 5000,
  FADE = 9300;
const host = document.createElement("div");
host.className = "flow-svg";
root.appendChild(host);
const markEl = document.createElement("div");
markEl.className = "flow-mark";
root.appendChild(markEl);
let mode = "",
  L,
  R = {};

function layout(m) {
  if (m === "wide")
    return {
      W: 1200,
      H: 500,
      fs: 1,
      steps: [
        { x: 48, y: 34, a: "start" },
        { x: 650, y: 34, a: "middle" },
        { x: 820, y: 34, a: "start" },
      ],
      card: { x: 48, y: 60, w: 400, h: 340 },
      icon: { x: 68, y: 80, s: 40 },
      lab: { x: 122, y: 94 },
      ttl: { x: 122, y: 114, s: 16 },
      rows: {
        x: 68,
        y: 140,
        w: 340,
        h: 34,
        g: 42,
        tag: 38,
        tx: 128,
        s: 13,
        ts: 10.5,
        lx: 10,
        ls: 20,
      },
      back: { dx: 16, dy: 22, s: 10.5 },
      core: { x: 650, y: 240, r: 72, ring: 90 },
      logs: { y: 80, g: 22, s: 12 },
      cyc: { s: 10.5 },
      pan: { x: 820, y: 92, w: 332, h: 292 },
      pt: { x: 840, y: 128, s: 15 },
      pq: { y: 152, s: 11.5 },
      out: {
        x: 840,
        y: 172,
        w: 292,
        h: 42,
        g: 50,
        pw: 86,
        ph: 17,
        ps: 9.5,
        tx: 106,
        s: 12.5,
        ms: 10,
      },
      bud: { y: 340, bar: 352, bh: 6, s: 10.5 },
      deny: { x: 798, y: 424, lx: 816, ly: 428, a: "start", s: 11 },
      inMode: "side",
      outMode: "side",
    };
  return {
    W: 560,
    H: 1330,
    fs: 1.3,
    steps: [
      { x: 24, y: 40, a: "start" },
      { x: 24, y: 600, a: "start" },
      { x: 24, y: 968, a: "start" },
    ],
    card: { x: 24, y: 64, w: 440, h: 404 },
    icon: { x: 42, y: 84, s: 48 },
    lab: { x: 104, y: 102 },
    ttl: { x: 104, y: 128, s: 20 },
    rows: {
      x: 42,
      y: 152,
      w: 380,
      h: 42,
      g: 50,
      tag: 46,
      tx: 142,
      s: 15,
      ts: 12.5,
      lx: 12,
      ls: 26,
    },
    back: { dx: 16, dy: 24, s: 13 },
    core: { x: 280, y: 714, r: 72, ring: 90 },
    logs: { y: 872, g: 26, s: 14.5 },
    cyc: { s: 13 },
    pan: { x: 24, y: 992, w: 512, h: 320 },
    pt: { x: 44, y: 1032, s: 19 },
    pq: { y: 1060, s: 14 },
    out: { x: 44, y: 1080, w: 472, h: 52, g: 60, pw: 118, ph: 22, ps: 12, tx: 144, s: 16, ms: 13 },
    bud: { y: 1280, bar: 1292, bh: 8, s: 13 },
    deny: { x: 466, y: 714, lx: 466, ly: 752, a: "middle", s: 13 },
    inMode: "down",
    outMode: "down",
  };
}

function build() {
  const pe = root.parentElement || root,
    cs = getComputedStyle(pe),
    cw = pe.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const m = cw < 860 ? "tall" : "wide";
  if (m === mode) return;
  mode = m;
  L = layout(m);
  root.classList.toggle("tall", m === "tall");
  host.replaceChildren();
  R = { rows: [], outs: [], pk: [], steps: [] };
  root.style.aspectRatio = L.W + " / " + L.H;
  const s = el("svg", { viewBox: "0 0 " + L.W + " " + L.H, width: "100%", height: "100%" }, host);
  const defs = el("defs", {}, s),
    pat = el("pattern", { id: "fgrid", width: 24, height: 24, patternUnits: "userSpaceOnUse" }, defs);
  el("path", { d: "M24 0H0V24", fill: "none", stroke: C.grid, "stroke-width": 1 }, pat);
  el("rect", { x: 0, y: 0, width: L.W, height: L.H, fill: "url(#fgrid)" }, s);
  const c = L.core;

  // step labels: the whole story in three words
  const STEP = [
    ["01", "REMEMBER", "from any agent or app"],
    ["02", "RESOLVE", "current and permitted"],
    ["03", "RECALL", "fits the window"],
  ];
  STEP.forEach((st, j) => {
    const p = L.steps[j],
      t = el("text", { x: p.x, y: p.y, "text-anchor": p.a, class: "f-step", "font-size": 11 * L.fs }, s);
    const n = el("tspan", { fill: C.haze }, t);
    n.textContent = st[0] + "  ";
    const v = el("tspan", { fill: C.frost, "font-weight": 600 }, t);
    v.textContent = st[1];
    const d = el("tspan", { fill: C.haze }, t);
    d.textContent = "  ·  " + st[2];
    R.steps.push({ n, v });
  });

  // wires sit under everything
  const wires = el("g", {}, s);
  function radial(a, d) {
    return [c.x + Math.cos(a) * d, c.y + Math.sin(a) * d];
  }
  let nIn = 0;
  function inPath(sx, sy, tall, deg) {
    let a = Math.atan2(sy - c.y, sx - c.x),
      k1 = [sx + 120, sy],
      k2;
    if (tall) {
      a = ((-62 + nIn * 5) * Math.PI) / 180;
      nIn++;
      k1 = [536, sy + 30];
    } else if (deg) {
      a = (deg * Math.PI) / 180;
    }
    const e = radial(a, c.r);
    k2 = radial(a, c.r + (tall ? 110 : 110));
    return "M" + sx + " " + sy + "C" + k1[0] + " " + k1[1] + " " + k2[0] + " " + k2[1] + " " + e[0] + " " + e[1];
  }
  function outPath(tx, ty, tall, deg) {
    const a = deg
        ? (deg * Math.PI) / 180
        : tall
          ? ((tx < c.x ? 155 : 25) * Math.PI) / 180
          : Math.atan2(ty - c.y, tx - c.x),
      b = radial(a, c.r),
      k1 = radial(a, c.r + 60);
    const k2 = tall ? [tx, ty - 80] : [tx - 70, ty];
    return "M" + b[0] + " " + b[1] + "C" + k1[0] + " " + k1[1] + " " + k2[0] + " " + k2[1] + " " + tx + " " + ty;
  }
  function tile(x, y, sz, key, p) {
    // light tile so every brand keeps its own colours on the dark stage
    el("rect", { x, y, width: sz, height: sz, rx: 3, fill: C.frost }, p);
    const pad = sz * 0.16;
    el(
      "image",
      {
        href: `marks/${key}.png`,
        x: x + pad,
        y: y + pad,
        width: sz - pad * 2,
        height: sz - pad * 2,
        preserveAspectRatio: "xMidYMid meet",
      },
      p,
    );
  }
  function wire(d, col, dash, op) {
    return el(
      "path",
      {
        d,
        fill: "none",
        stroke: col,
        "stroke-width": 1.2,
        "stroke-dasharray": dash || "none",
        opacity: op,
      },
      wires,
    );
  }

  // back cards: more agents and apps, same memory
  const cd = L.card,
    b = L.back;
  for (let k = BACK.length; k >= 1; k--) {
    const bx = cd.x + b.dx * k,
      by = cd.y + b.dy * k;
    el(
      "rect",
      {
        x: bx,
        y: by,
        width: cd.w,
        height: cd.h,
        fill: C.night,
        stroke: C.deep2,
        "stroke-width": 1.2,
      },
      s,
    );
    const bl = BACK[k - 1],
      bt = b.dy * 0.68;
    if (k === 1) {
      tile(bx + 12, by + cd.h - b.dy / 2 - bt / 2, bt, "cursor", s);
    }
    txt(
      bl,
      {
        x: bx + (k === 1 ? 18 + bt : 18),
        y: by + cd.h - 7,
        fill: C.haze,
        "font-size": b.s,
        class: "f-mono",
        opacity: 0.85,
      },
      s,
    );
  }
  el(
    "rect",
    {
      x: cd.x,
      y: cd.y,
      width: cd.w,
      height: cd.h,
      fill: C.night,
      stroke: C.haze,
      "stroke-width": 1.2,
      opacity: 1,
    },
    s,
  );
  const ic = L.icon;
  el(
    "rect",
    {
      x: ic.x,
      y: ic.y,
      width: ic.s,
      height: ic.s,
      fill: "none",
      stroke: C.haze,
      "stroke-width": 1.2,
    },
    s,
  );
  const cs2 = ic.s * 0.6;
  el(
    "image",
    {
      href: "marks/claude.png",
      x: ic.x + (ic.s - cs2) / 2,
      y: ic.y + (ic.s - cs2) / 2,
      width: cs2,
      height: cs2,
    },
    s,
  );
  txt("AGENT A", { x: L.lab.x, y: L.lab.y, fill: C.haze, "font-size": 10.5 * L.fs, class: "f-step" }, s);
  txt(
    "CLAUDE CODE",
    {
      x: L.ttl.x,
      y: L.ttl.y,
      fill: C.frost,
      "font-size": L.ttl.s,
      class: "f-step",
      "font-weight": 600,
    },
    s,
  );

  // memory rows and their wires
  const r = L.rows,
    tall = mode === "tall";
  MEM.forEach((mm, j) => {
    const y = r.y + j * r.g,
      g = el("g", {}, s);
    const box = el(
      "rect",
      {
        x: r.x,
        y: y,
        width: r.w,
        height: r.h,
        fill: C.night,
        stroke: C.deep2,
        "stroke-width": 1.2,
      },
      g,
    );
    if (mm.logo) tile(r.x + r.lx, y + (r.h - r.ls) / 2, r.ls, mm.logo, g);
    txt(
      mm.src,
      {
        x: r.x + r.tag,
        y: y + r.h / 2 + r.ts * 0.36,
        fill: mm.lock ? C.tint : C.haze,
        "font-size": r.ts,
        class: "f-step",
      },
      g,
    );
    txt(
      mm.t,
      {
        x: r.x + r.tx,
        y: y + r.h / 2 + r.s * 0.36,
        fill: C.frost,
        "font-size": r.s,
        class: "f-mono",
      },
      g,
    );
    if (mm.lock) {
      // pixel padlock
      const lx = r.x + r.w - 22 * L.fs,
        ly = y + r.h / 2 - 6 * L.fs,
        u = 2 * L.fs;
      el(
        "path",
        {
          d:
            "M" +
            (lx + u) +
            " " +
            (ly + u * 3) +
            "v-" +
            u * 1.5 +
            "a" +
            u * 1.5 +
            " " +
            u * 1.5 +
            " 0 0 1 " +
            u * 3 +
            " 0v" +
            u * 1.5,
          fill: "none",
          stroke: C.tint,
          "stroke-width": 1.4,
        },
        g,
      );
      el("rect", { x: lx, y: ly + u * 3, width: u * 5, height: u * 3, fill: C.tint }, g);
    }
    const sx = r.x + r.w,
      sy = y + r.h / 2,
      p = wire(inPath(sx, sy, tall), C.haze, "2 4", 0.55);
    R.rows.push({ box, path: p, t0: 200 + j * 470, lock: mm.lock });
  });
  for (let k = 1; k <= BACK.length; k++) {
    const tx = cd.x + b.dx * k + cd.w,
      ty = cd.y + b.dy * k + cd.h - b.dy / 2;
    const bp = wire(inPath(tx, ty, tall), C.haze, "2 4", 0.35);
    R.pk.push({ path: bp, t0: 420 + (k - 1) * 900, d: 1250, col: C.haze, sz: 7 });
    R.pk.push({ path: bp, t0: 2050 + (k - 1) * 500, d: 1250, col: C.haze, sz: 7 });
  }
  R.rows.forEach((rw) => {
    R.pk.push({
      path: rw.path,
      t0: rw.t0,
      d: 1150,
      col: rw.lock ? C.tint : C.haze,
      sz: 8,
      row: rw,
    });
  });

  // output wires to the context pack
  const o = L.out,
    pn = L.pan;
  OUT.forEach((oo, j) => {
    let y = o.y + j * o.g,
      tx2,
      ty2;
    if (mode === "wide") {
      tx2 = pn.x;
      ty2 = y + o.h / 2;
    } else {
      tx2 = pn.x + pn.w * (j === 1 ? 0.8 : 0.2);
      ty2 = pn.y;
    }
    const p = tall && j === 2 ? R.pk[R.pk.length - 2].path : wire(outPath(tx2, ty2, tall), C.sig, "none", 0.55);
    R.pk.push({ path: p, t0: P2 + 80 + j * 560, d: 720, col: C.sig, sz: 9, out: j });
  });
  // the one that never reaches the agent
  const dn = L.deny,
    dp = wire(
      mode === "wide" ? outPath(dn.x, dn.y, false) : "M" + (c.x + c.r) + " " + c.y + "L" + (dn.x - 10) + " " + dn.y,
      C.tint,
      "2 4",
      0.45,
    );
  R.pk.push({ path: dp, t0: P2 + 700, d: 620, col: C.tint, sz: 8 });
  R.deny = el("g", { opacity: 0 }, s);
  const xs = 7 * L.fs;
  el(
    "path",
    {
      d:
        "M" +
        (dn.x - xs) +
        " " +
        (dn.y - xs) +
        "L" +
        (dn.x + xs) +
        " " +
        (dn.y + xs) +
        "M" +
        (dn.x + xs) +
        " " +
        (dn.y - xs) +
        "L" +
        (dn.x - xs) +
        " " +
        (dn.y + xs),
      stroke: C.tint,
      "stroke-width": 2.4,
    },
    R.deny,
  );
  txt(
    "WITHHELD · HR ONLY",
    { x: dn.lx, y: dn.ly, "text-anchor": dn.a, fill: C.tint, "font-size": dn.s, class: "f-step" },
    R.deny,
  );

  // core: the self-refining mark, an orbit for the loop, a log of what it decided
  R.ring = el("circle", { cx: c.x, cy: c.y, r: c.r, fill: C.ink, stroke: C.sig, "stroke-width": 1.5 }, s);
  el(
    "circle",
    {
      cx: c.x,
      cy: c.y,
      r: c.ring,
      fill: "none",
      stroke: C.deep2,
      "stroke-width": 1.2,
      "stroke-dasharray": "3 5",
    },
    s,
  );
  R.orbit = el("rect", { width: 7, height: 7, fill: C.sig }, s);
  R.logs = [
    [
      txt(
        "",
        {
          x: c.x,
          y: L.logs.y,
          "text-anchor": "middle",
          "font-size": L.logs.s,
          class: "f-mono",
          fill: C.haze,
        },
        s,
      ),
      "supersede",
      "Paris → Lisbon",
    ],
    [
      txt(
        "",
        {
          x: c.x,
          y: L.logs.y + L.logs.g,
          "text-anchor": "middle",
          "font-size": L.logs.s,
          class: "f-mono",
          fill: C.haze,
        },
        s,
      ),
      "withhold",
      "hr only ≠ Sam",
    ],
  ];
  R.logs.forEach((lg) => {
    const a = el("tspan", { fill: C.haze }, lg[0]);
    a.textContent = lg[1] + "  ";
    const z = el("tspan", { fill: C.frost }, lg[0]);
    z.textContent = lg[2];
  });
  // desktop: label rides the top of the orbit (wires arrive low); mobile: the bottom
  const top = mode === "wide",
    ar = top ? c.ring + 7 : c.ring + L.cyc.s + 4;
  el(
    "path",
    {
      id: "forb",
      d: "M" + (c.x - ar) + " " + c.y + "A" + ar + " " + ar + " 0 0 " + (top ? 1 : 0) + " " + (c.x + ar) + " " + c.y,
      fill: "none",
    },
    defs,
  );
  const cy2 = el("text", { "font-size": L.cyc.s, class: "f-step" }, s),
    tp = el("textPath", { href: "#forb", startOffset: "50%", "text-anchor": "middle" }, cy2);
  const c1 = el("tspan", { fill: C.sig }, tp);
  c1.textContent = "SELF-IMPROVING";
  const c2 = el("tspan", { fill: C.haze }, tp);
  c2.textContent = " · CYCLE 14";

  // context pack
  el(
    "rect",
    {
      x: pn.x,
      y: pn.y,
      width: pn.w,
      height: pn.h,
      fill: C.night,
      stroke: C.sig,
      "stroke-width": 1.2,
    },
    s,
  );
  el("rect", { x: pn.x, y: pn.y, width: pn.w, height: 6 * L.fs, fill: C.sig, opacity: 0.9 }, s);
  txt(
    "CONTEXT PACK",
    {
      x: L.pt.x,
      y: L.pt.y,
      fill: C.frost,
      "font-size": L.pt.s,
      class: "f-step",
      "font-weight": 600,
    },
    s,
  );
  const q = txt("", { x: L.pt.x, y: L.pq.y, "font-size": L.pq.s, class: "f-mono" }, s);
  const q1 = el("tspan", { fill: C.sig }, q);
  q1.textContent = "recall";
  const q2 = el("tspan", { fill: C.frost }, q);
  q2.textContent = '("Brief me on Maya")';
  const q3 = el("tspan", { fill: C.haze }, q);
  q3.textContent = " · for Sam";
  OUT.forEach((oo, j) => {
    const y = o.y + j * o.g,
      g = el("g", { opacity: 0 }, s);
    el(
      "rect",
      {
        x: o.x,
        y,
        width: o.w,
        height: o.h,
        fill: oo.old ? "none" : C.ink,
        stroke: C.deep2,
        "stroke-width": 1.2,
      },
      g,
    );
    const py = y + (o.h - o.ph) / 2;
    el(
      "rect",
      {
        x: o.x + 10,
        y: py,
        width: o.pw,
        height: o.ph,
        fill: "none",
        stroke: oo.old ? C.haze : C.mint,
        "stroke-width": 1,
      },
      g,
    );
    txt(
      oo.pill,
      {
        x: o.x + 10 + o.pw / 2,
        y: py + o.ph / 2 + o.ps * 0.36,
        "text-anchor": "middle",
        fill: oo.old ? C.haze : C.mint,
        "font-size": o.ps,
        class: "f-step",
      },
      g,
    );
    const ty3 = y + o.h / 2 - o.s * 0.1;
    txt(oo.t, { x: o.x + o.tx, y: ty3, fill: oo.old ? C.haze : C.frost, "font-size": o.s, class: "f-mono" }, g);
    txt(
      oo.m,
      {
        x: o.x + o.tx,
        y: ty3 + o.ms * 1.35,
        fill: C.haze,
        "font-size": o.ms,
        class: "f-mono",
        opacity: 0.8,
      },
      g,
    );
    let st = null;
    if (oo.old) {
      st = el(
        "line",
        {
          x1: o.x + o.tx - 2,
          y1: ty3 - o.s * 0.32,
          x2: o.x + o.tx - 2,
          y2: ty3 - o.s * 0.32,
          stroke: C.tint,
          "stroke-width": 1.4,
        },
        g,
      );
    }
    R.outs.push({
      g,
      strike: st,
      x0: o.x + o.tx - 2,
      len: oo.t.length * o.s * 0.6 + 4,
      arr: P2 + 80 + j * 560 + 720,
    });
  });
  const bd = L.bud,
    bw = pn.w - (L.pt.x - pn.x) * 2;
  R.tok = txt("", { x: L.pt.x, y: bd.y, fill: C.haze, "font-size": bd.s, class: "f-step" }, s);
  txt(
    "3 CITATIONS",
    {
      x: L.pt.x + bw,
      y: bd.y,
      "text-anchor": "end",
      fill: C.haze,
      "font-size": bd.s,
      class: "f-step",
    },
    s,
  );
  el("rect", { x: L.pt.x, y: bd.bar, width: bw, height: bd.bh, fill: C.deep }, s);
  R.bar = el("rect", { x: L.pt.x, y: bd.bar, width: 0, height: bd.bh, fill: C.sig }, s);
  R.bw = bw;

  // packets on top
  R.pk.forEach((p) => {
    p.len = p.path.getTotalLength();
    p.el = el("rect", { width: p.sz, height: p.sz, fill: p.col, opacity: 0 }, s);
  });

  // the mark sits inside the core, positioned in % so it scales with the svg
  const ms = c.r * 1.15;
  markEl.style.left = ((c.x - ms / 2) / L.W) * 100 + "%";
  markEl.style.top = ((c.y - ms / 2) / L.H) * 100 + "%";
  markEl.style.width = (ms / L.W) * 100 + "%";
  markEl.style.height = (ms / L.H) * 100 + "%";
}

function render(now) {
  const reduce = motion.matches || paused;
  let lt = reduce ? 9000 : now % LOOP,
    fade = reduce ? 1 : 1 - clamp((lt - FADE) / 600),
    ph = lt < P1 ? 0 : lt < P2 ? 1 : 2,
    c = L.core,
    hit = 0;
  R.steps.forEach((st, j) => {
    const on = j === ph || reduce;
    st.v.setAttribute("fill", on ? C.sig : C.frost);
    st.n.setAttribute("fill", on ? C.sig : C.haze);
  });
  R.pk.forEach((p) => {
    const u = (lt - p.t0) / p.d;
    if (reduce || u < 0 || u > 1) {
      p.el.setAttribute("opacity", 0);
    } else {
      const pt = p.path.getPointAtLength(ease(u) * p.len);
      p.el.setAttribute("x", pt.x - p.sz / 2);
      p.el.setAttribute("y", pt.y - p.sz / 2);
      p.el.setAttribute("opacity", u > 0.94 ? (1 - u) / 0.06 : 1);
    }
    const since = lt - (p.t0 + p.d);
    if (p.out === undefined && since >= 0 && since < 320) hit = Math.max(hit, 1 - since / 320);
  });
  R.rows.forEach((rw) => {
    const a = lt - rw.t0,
      on = !reduce && a > -80 && a < 520;
    rw.box.setAttribute("stroke", on ? (rw.lock ? C.tint : C.frost) : C.deep2);
    rw.box.setAttribute("fill", on ? C.ink : C.night);
  });
  R.ring.setAttribute("stroke-width", 1.5 + hit * 2.5);
  const oa = (now / 4200) * Math.PI * 2 - Math.PI / 2;
  R.orbit.setAttribute("x", c.x + Math.cos(oa) * c.ring - 3.5);
  R.orbit.setAttribute("y", c.y + Math.sin(oa) * c.ring - 3.5);
  R.logs.forEach((lg, j) => {
    lg[0].setAttribute("opacity", reduce ? 1 : clamp((lt - (P1 + 250 + j * 600)) / 300) * fade);
  });
  R.outs.forEach((ob) => {
    const a = reduce ? 1 : clamp((lt - ob.arr) / 280) * fade;
    ob.g.setAttribute("opacity", a);
    ob.g.setAttribute("transform", "translate(0," + (1 - clamp((lt - ob.arr) / 280)) * 6 * (reduce ? 0 : 1) + ")");
    if (ob.strike) {
      const w = reduce ? 1 : clamp((lt - ob.arr - 260) / 420);
      ob.strike.setAttribute("x2", ob.x0 + w * ob.len);
    }
  });
  const bf = reduce ? 1 : ease(clamp((lt - (P2 + 300)) / 2100)) * fade;
  R.bar.setAttribute("width", bf * 0.832 * R.bw);
  R.tok.textContent = Math.round(bf * 1248).toLocaleString("en-AU") + " / 1,500 TOKENS";
  R.deny.setAttribute("opacity", reduce ? 1 : clamp((lt - (P2 + 1320)) / 200) * fade);
}

function createMark(hero) {
  const cv = document.createElement("canvas");
  hero.appendChild(cv);
  let ctx = cv.getContext("2d"),
    N = 32,
    W = 0,
    px = 0;
  const SIG = "#FA502E",
    SIGc = [250, 80, 46],
    TINTc = [253, 180, 165];
  const RECTS = [
      [2, 0, 6, 2],
      [0, 2, 2, 1],
      [2, 3, 4, 2],
      [6, 5, 2, 1],
      [0, 6, 6, 2],
    ],
    T = new Uint8Array(N * N);
  RECTS.forEach((r) => {
    for (let y = r[1] * 4; y < (r[1] + r[3]) * 4; y++)
      for (let x = r[0] * 4; x < (r[0] + r[2]) * 4; x++) T[y * N + x] = 1;
  });
  function cov(b, bx, by) {
    let s = 0;
    for (let y = by * b; y < (by + 1) * b; y++) for (let x = bx * b; x < (bx + 1) * b; x++) s += T[y * N + x];
    return s / (b * b);
  }
  const LV = [16, 8, 4, 2, 1],
    COV = {},
    NZ = { 16: 0.8, 8: 0.68, 4: 0.58, 2: 0.53, 1: 0.5 },
    NOISE = {},
    JIT = {};
  let seed = 29;
  function rnd() {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  }
  LV.forEach((b) => {
    const r = N / b,
      a = [];
    for (let y = 0; y < r; y++) for (let x = 0; x < r; x++) a.push(cov(b, x, y));
    COV[b] = a;
  });
  function reroll() {
    LV.forEach((b) => {
      const n = COV[b].length,
        a = new Float32Array(n),
        j = new Float32Array(n);
      for (let k = 0; k < n; k++) {
        a[k] = rnd() - 0.5;
        j[k] = rnd();
      }
      NOISE[b] = a;
      JIT[b] = j;
    });
  }
  reroll();
  function on(b, k) {
    return COV[b][k] + NOISE[b][k] * NZ[b] * 2 > 0.5;
  }
  let lastFlick = 0,
    lastLoop = -1,
    spark = {};
  let SEQ = [],
    t = 0;
  function wave(from, to, dir, d) {
    SEQ.push({ b: to, from, dir, t0: t, d });
    t += d;
  }
  // coarse waves have few tiles, so they run quicker; fine waves have many, so they take longer
  wave(16, 8, 1, 520);
  wave(8, 4, 1, 760);
  wave(4, 2, 1, 1000);
  wave(2, 1, 1, 1200);
  wave(1, 2, -1, 1200);
  wave(2, 4, -1, 1000);
  wave(4, 8, -1, 760);
  wave(8, 16, -1, 520);
  const LOOP = t;
  function resize() {
    const r = hero.getBoundingClientRect(),
      d = window.devicePixelRatio;
    W = Math.round(r.width * d);
    cv.width = cv.height = W;
    px = W / N;
  }
  function tint(k) {
    return (
      "rgb(" +
      Math.round(SIGc[0] + (TINTc[0] - SIGc[0]) * k) +
      "," +
      Math.round(SIGc[1] + (TINTc[1] - SIGc[1]) * k) +
      "," +
      Math.round(SIGc[2] + (TINTc[2] - SIGc[2]) * k) +
      ")"
    );
  }
  function tile(b, bx, by, scale) {
    // a tile with a hairline gap, so the grid size always reads
    const size = b * px,
      g = Math.max(1, size * 0.07),
      s = (size - g) * scale,
      cx = (bx + 0.5) * size,
      cy = (by + 0.5) * size;
    ctx.fillRect(Math.round(cx - s / 2), Math.round(cy - s / 2), Math.round(s), Math.round(s));
  }
  // wave position: 0 at the start corner, 1 at the opposite corner
  function front(dir, u) {
    return dir > 0 ? u : 1 - u;
  }
  function pos(b, k, cx, cy) {
    return ((cx + cy) / 2) * 0.62 + JIT[b][k] * 0.38;
  } // diagonal, scattered
  function passed(dir, f, p) {
    return dir > 0 ? p < f : p > f;
  }
  function frame(now) {
    const lt = now % LOOP,
      st = SEQ.find((step) => lt < step.t0 + step.d),
      loopN = Math.floor(now / LOOP);
    if (loopN !== lastLoop) {
      lastLoop = loopN;
      if (loopN > 0) reroll();
    }
    if (now - lastFlick > 45) {
      // glitter: soft sparkles drifting across whatever tiles are showing
      lastFlick = now;
      const bb = st.b,
        r = N / bb,
        n = r * r,
        want = Math.max(1, Math.round(n / 60));
      for (let q = 0; q < want; q++) {
        const kk = Math.floor(rnd() * n);
        if (on(bb, kk)) spark[bb + ":" + kk] = { t0: now, d: 650 + rnd() * 700, p: 0.35 + rnd() * 0.5 };
      }
    }
    const u = (lt - st.t0) / st.d;
    ctx.clearRect(0, 0, W, W);
    // faint lattice at the logo's own 8x8 grid
    ctx.fillStyle = "#1D3135";
    for (let gy = 0; gy <= 8; gy++)
      for (let gx = 0; gx <= 8; gx++)
        ctx.fillRect(gx * 4 * px - px * 0.12, gy * 4 * px - px * 0.12, px * 0.24, px * 0.24);
    const f = front(st.dir, u);
    draw(
      st.from,
      (p) => !passed(st.dir, f, p),
      0,
      0,
      now,
    );
    draw(
      st.b,
      (p) => passed(st.dir, f, p),
      f,
      st.dir,
      now,
    );
  }
  function draw(b, keep, f, dir, now) {
    const r = N / b;
    for (let by = 0; by < r; by++)
      for (let bx = 0; bx < r; bx++) {
        const idx = by * r + bx;
        if (!on(b, idx)) continue;
        const cx = (bx + 0.5) / r,
          cy = (by + 0.5) / r,
          p = pos(b, idx, cx, cy);
        if (keep && !keep(p)) continue;
        let k = 0,
          sc = 1;
        if (dir) {
          // just-arrived tiles pop in and flash
          const win = b >= 8 ? 0.4 : b >= 4 ? 0.24 : 0.14,
            age = Math.abs(f - p) / win;
          if (age < 1) {
            k = 1 - age;
            sc = 0.7 + 0.3 * Math.min(1, age * 1.4);
          }
        }
        const sp = spark[b + ":" + idx];
        if (sp) {
          const su = (now - sp.t0) / sp.d;
          if (su < 1) k = Math.max(k, Math.sin(Math.PI * su) * sp.p);
          else delete spark[b + ":" + idx];
        }
        ctx.fillStyle = k > 0 ? tint(k * 0.85) : SIG;
        tile(b, bx, by, sc);
      }
  }
  function still() {
    ctx.clearRect(0, 0, W, W);
    const save = NZ[4];
    NZ[4] = 0;
    draw(4, null, 0, 0, 0);
    NZ[4] = save;
  }

  return { frame, still, resize };
}
const mark = createMark(markEl);
let frameId;
let start;
let visible = false;
function animate(time) {
  start ??= time;
  render(time - start);
  mark.frame(time - start);
  frameId = requestAnimationFrame(animate);
}
function refresh() {
  cancelAnimationFrame(frameId);
  build();
  mark.resize();
  toggle.hidden = motion.matches;
  if (motion.matches || paused) {
    render(0);
    mark.still();
  } else if (visible && !document.hidden) {
    frameId = requestAnimationFrame(animate);
  }
}
refresh();
// Switching layouts changes the parent's height. React only to width changes
// and apply the new aspect ratio after the observer finishes.
let layoutWidth;
new ResizeObserver(([entry]) => {
  if (entry.contentRect.width === layoutWidth) return;
  layoutWidth = entry.contentRect.width;
  requestAnimationFrame(refresh);
}).observe(root.parentElement);
new IntersectionObserver(([entry]) => {
  visible = entry.isIntersecting;
  refresh();
}).observe(root);
motion.addEventListener("change", refresh);
document.addEventListener("visibilitychange", refresh);
toggle.addEventListener("click", () => {
  paused = !paused;
  toggle.textContent = paused ? "Play animation" : "Pause animation";
  start = undefined;
  refresh();
});
