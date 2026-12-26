const CYCLE = 7 * 864e5,
  EPOCH = Date.UTC(2026, 6, 10);

function fmtDate(cycle) {
  return new Date(EPOCH + (cycle - 1) * CYCLE).toLocaleDateString("en-AU", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
}
function tick() {
  const pos = (((Date.now() - EPOCH) % CYCLE) + CYCLE) % CYCLE,
    frac = pos / CYCLE,
    day = Math.min(7, Math.floor(frac * 7) + 1);
  document.querySelectorAll(".js-day").forEach((e) => {
    e.textContent = "day " + day + " of 7";
  });
  const left = CYCLE - pos,
    d = Math.floor(left / 864e5),
    h = Math.floor((left % 864e5) / 36e5),
    m = Math.floor((left % 36e5) / 6e4);
  const el = document.getElementById("left");
  if (el) el.textContent = d + "d " + String(h).padStart(2, "0") + "h " + String(m).padStart(2, "0") + "m left";
  const C = 2 * Math.PI * 128,
    arc = document.getElementById("arc");
  arc.setAttribute("stroke-dasharray", (C * frac).toFixed(1) + " " + C.toFixed(1));
  const st = Math.min(3, Math.floor(frac * 4));
  document.querySelectorAll(".ring [data-st]").forEach((n) => {
    const i = +n.dataset.st;
    n.classList.toggle("on", i === st);
    if (n.tagName === "rect") n.classList.toggle("done", i < st);
  });
  const a = frac * 2 * Math.PI - Math.PI / 2;
  document
    .getElementById("dot")
    .setAttribute(
      "transform",
      "translate(" + (260 + 128 * Math.cos(a)).toFixed(1) + " " + (214 + 128 * Math.sin(a)).toFixed(1) + ")",
    );
}
tick();
setInterval(tick, 30000);

const SRC = { r: "research", m: "market", f: "feedback", c: "community" };
const SRCN = { r: "Research", m: "Market", f: "Product feedback", c: "Community" };
const LOG = [
  [
    "r|Bi-temporal validity on every record",
    "m|Weighted RRF fusion as the baseline ranker",
    "f|Citations returned with every item",
    "c|Python client",
  ],
  [
    "r|Pseudo-relevance feedback channel",
    "r|Sentence-window max-pooling for long messages",
    "f|Token budget becomes a hard cap",
    "c|MCP stdio server",
  ],
  [
    "m|Unknown parameters rejected, never ignored",
    "r|Relative dates resolved when written",
    "f|Thread headers shown once per pack",
    "c|HTTP binding",
  ],
  [
    "r|Permissions checked before ranking, on every channel",
    "r|Summaries never more visible than their sources",
    "f|Dry run before forget",
    "c|Docker image",
  ],
  ["m|Explicit supersession links", "r|Claims with one-or-many cardinality", "f|history verb", "c|TypeScript client"],
  [
    "r|Dialogue spans: questions keep their answers",
    "f|Short replies keep their prompt",
    "m|Entity channel with hub damping",
    "c|Postgres storage adapter",
  ],
  [
    "r|Learned ranker, trained on dev splits only",
    'r|Query splitting for "between A and B"',
    "f|Coverage score and abstain hint",
    "c|Slack connector",
  ],
  [
    "m|Redaction cascades to derived memories",
    "f|Retracted content blocked from re-ingest",
    'r|Thread interleaving for "how many" questions',
    "c|LangGraph adapter",
  ],
  [
    "r|known_at: what did we know then?",
    "f|Snapshot token for repeatable recall",
    "m|Change feed with cursors",
    "c|Self-hosting guide",
  ],
  [
    "r|Reflect jobs with full lineage",
    "f|Profile verb requires a budget",
    "c|CrewAI adapter",
    "m|Lossless export and import",
  ],
  [
    "r|Standing rules learned from draft-to-final edits",
    "f|Learned rules need human approval",
    "m|Conformance suite, levels L1 to L4",
    "c|Go client",
  ],
  [
    "r|Fact-level recall for long histories",
    "f|Index rebuilds 3x faster",
    "m|Benchmark harness open-sourced",
    "c|Notion connector",
  ],
  [
    "r|Secret labels gated at recall",
    "f|Confirm before destructive forget over MCP",
    "m|Subscriptions filtered by permissions",
    "c|Rust client",
  ],
];
const RECALL = [71.2, 72.0, 73.4, 74.1, 74.0, 77.8, 80.9, 81.3, 81.5, 82.0, 82.4, 84.1, 85.6];
const changes = LOG.flatMap((cycle, i) =>
  cycle.map((entry) => {
    const [source, title] = entry.split("|");
    return { cycle: i + 1, source, title };
  }),
);
const lattice = document.getElementById("lat");
const slider = document.getElementById("cyc");
slider.max = String(LOG.length + 1);
let selected = changes.length - 1;
const slots = Array.from({ length: 64 }, (_, index) => {
  const button = document.createElement("button");
  button.type = "button";
  button.addEventListener("click", () => {
    selected = index;
    draw();
  });
  lattice.append(button);
  return button;
});

function slotColor(age) {
  return age === 0 ? "var(--signal)" : age <= 2 ? "var(--tint)" : age <= 5 ? "#3F6066" : "#2A4146";
}

function draw() {
  const cycle = slider.valueAsNumber;
  const shipped = Math.min(cycle, LOG.length);
  const pending = cycle > shipped;
  const count = changes.filter((change) => change.cycle <= shipped).length;
  document.getElementById("cycn").textContent = cycle;
  document.getElementById("cycd").textContent = fmtDate(cycle) + (pending ? " · in progress" : "");
  document.getElementById("cycc").textContent = count + " changes shipped";
  selected = Math.min(selected, count - 1);
  slots.forEach((button, index) => {
    const available = index < count;
    button.disabled = !available;
    button.className = "slot";
    button.style.background = "";
    if (!available) {
      button.removeAttribute("aria-label");
      button.removeAttribute("aria-pressed");
      button.setAttribute("aria-hidden", "true");
      if (pending && index < count + 8) button.classList.add("flight");
      return;
    }
    const change = changes[index];
    button.classList.add("c");
    button.classList.toggle("sel", selected === index);
    button.style.background = slotColor(shipped - change.cycle);
    button.removeAttribute("aria-hidden");
    button.setAttribute("aria-pressed", String(selected === index));
    button.setAttribute("aria-label", `Cycle ${change.cycle}: ${change.title}`);
  });
  const { cycle: chosen, source, title } = changes[selected];
  document.getElementById("detail").innerHTML = `
    <div class="m"><i class="sq s-${SRC[source]}"></i>${SRCN[source]} · cycle ${chosen} · ${fmtDate(chosen)}</div>
    <h3>${title}</h3>`;
  const entries = changes
    .filter((change) => change.cycle === shipped)
    .map((change) => `<li><i class="sq s-${SRC[change.source]}"></i>${change.title}</li>`);
  document.getElementById("chlog").innerHTML = `<li>Shipped in cycle ${shipped}</li>${entries.join("")}`;
  drawRecall(shipped);
}

function drawRecall(shipped) {
  const left = 34,
    right = 388,
    top = 10,
    bottom = 106;
  const x = (i) => left + ((right - left) * i) / (RECALL.length - 1);
  const y = (value) => top + ((bottom - top) * (90 - value)) / 20;
  const ticks = [70, 80, 90].map(
    (value) => `<line x1="${left}" x2="${right}" y1="${y(value)}" y2="${y(value)}" stroke="var(--deep)"/>
      <text x="${left - 8}" y="${y(value) + 3}" text-anchor="end">${value}</text>`,
  );
  const points = RECALL.map((value, i) => `${x(i).toFixed(1)},${y(value).toFixed(1)}`);
  const current = RECALL[shipped - 1];
  const cx = x(shipped - 1),
    cy = y(current);
  document.getElementById("spark").innerHTML = `
    ${ticks.join("")}
    <text x="${left}" y="124">C1</text><text x="${right}" y="124" text-anchor="end">C${RECALL.length}</text>
    <polyline points="${points.join(" ")}" fill="none" stroke="var(--deep2)" stroke-width="1.5"/>
    <polyline points="${points.slice(0, shipped).join(" ")}" fill="none" stroke="var(--signal)" stroke-width="2"/>
    <rect x="${cx - 4}" y="${cy - 4}" width="8" height="8" fill="var(--signal)"/>
    <text x="${Math.min(cx + 8, right - 30)}" y="${cy - 8}" style="fill:var(--frost)">${current.toFixed(1)}</text>`;
}
slider.addEventListener("input", draw);
draw();

// sample feed
const EVENTS = [
  ["bench-agent", "LoCoMo dev rerun with sharded index: 85.9 (+0.3)"],
  ["triage-agent", "merged 2 duplicate requests into #208"],
  ["research-agent", "read 4 new papers on memory consolidation in agents"],
  ["spec-agent", "opened RFC-032: streaming context packs"],
  ["market-agent", "logged a new long-context benchmark"],
  ["maintainer", "approved RFC-030 for the spec"],
  ["bench-agent", "Azure AI Search adapter: 52 of 68 MUSTs passing"],
  ["feedback-agent", "grouped 6 reports of slow recall above 1M memories"],
];
const feed = document.getElementById("feed");
let ev = 5;
function li(e, age, isNew) {
  const l = document.createElement("li");
  if (isNew) l.className = "new";
  l.innerHTML =
    '<span class="who">' + e[0] + "</span><span>" + e[1] + '</span><span class="when" data-age="' + age + '"></span>';
  return l;
}
function ageText(m) {
  return m < 1 ? "now" : m < 60 ? m + "m ago" : Math.floor(m / 60) + "h ago";
}
function renderAges() {
  feed.querySelectorAll(".when").forEach((w) => {
    w.textContent = ageText(+w.dataset.age);
  });
}
[
  [0, 2],
  [1, 9],
  [2, 26],
  [3, 51],
  [4, 94],
].forEach((p) => {
  feed.appendChild(li(EVENTS[p[0]], p[1]));
});
renderAges();
const motion = matchMedia("(prefers-reduced-motion: reduce)");
setInterval(() => {
  if (motion.matches || document.hidden) return;
  feed.querySelectorAll(".when").forEach((w) => {
    w.dataset.age = +w.dataset.age + 1;
  });
  feed.insertBefore(li(EVENTS[ev % EVENTS.length], 0, true), feed.firstChild);
  ev++;
  while (feed.children.length > 5) feed.removeChild(feed.lastChild);
  renderAges();
}, 7000);

// board
const BOARD = [
  {
    h: "Listen",
    n: "signals in",
    gate: "Triage agent tags, merges and scores every signal.",
    cards: [
      ["c", "Azure AI Search as a storage backend", "41 votes · #208"],
      ["f", "Recall slows above 1M memories", "6 reports grouped"],
      ["r", "Query-time entity linking from recent papers", "research-agent"],
      ["m", "Append-only writes becoming the norm", "market signal"],
    ],
  },
  {
    h: "Propose",
    n: "RFCs drafted",
    gate: "Spec-agent drafts; anything touching the spec waits for a maintainer.",
    cards: [
      ["r", "RFC-031: entity-aware recall channel", "spec-agent · needs sign-off"],
      ["c", "RFC-032: streaming context packs", "spec-agent · draft"],
    ],
  },
  {
    h: "Prove",
    n: "under test",
    gate: "No benchmark may drop by more than 0.5 points. Every MUST must pass.",
    cards: [
      ["f", "Sharded BM25 index", "p50 18 → 9 ms", 62],
      ["c", "Azure AI Search adapter", "52 / 68 MUSTs", 76],
    ],
  },
  {
    h: "Ship",
    n: "merged",
    gate: "Release-agent tags a version and writes the changelog.",
    cards: [
      ["f", "Fix: as_of ignored by the neighbours verb", 'v0.1.14 · <span class="ok">all gates passed</span>'],
      ["c", "Self-host on Fly.io guide", "docs · merged"],
    ],
  },
];
document.getElementById("boardcols").innerHTML = BOARD.map(
  (c) =>
    '<div class="col"><h3>' +
    c.h +
    "<span>" +
    c.cards.length +
    " " +
    c.n +
    '</span></h3><p class="gate">' +
    c.gate +
    "</p>" +
    c.cards
      .map((x) => {
        return (
          '<div class="card"><div class="t">' +
          x[1] +
          '</div><div class="m"><i class="sq s-' +
          SRC[x[0]] +
          '"></i>' +
          SRCN[x[0]] +
          " · " +
          x[2] +
          "</div>" +
          (x[3] ? '<div class="meter"><i style="width:' + x[3] + '%"></i></div>' : "") +
          "</div>"
        );
      })
      .join("") +
    "</div>",
).join("");
