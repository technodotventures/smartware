import "./flow.js";
import "./cycles.js";

// The page can render and respond while the optional web fonts download.
document.getElementById("fonts").media = "all";
const menu = document.querySelector(".menu");
const nav = document.querySelector(".nav");
const sections = document.getElementById("sections");
function setMenu(open) {
  menu.setAttribute("aria-expanded", String(open));
  menu.textContent = open ? "Close" : "Menu";
}
menu.hidden = false;
menu.addEventListener("click", () => {
  const open = menu.getAttribute("aria-expanded") === "false";
  setMenu(open);
  if (open) sections.querySelector("a").focus();
});
document.addEventListener("click", (event) => {
  if (!menu.contains(event.target)) setMenu(false);
});
document.addEventListener("focusin", (event) => {
  if (!nav.contains(event.target)) setMenu(false);
});
nav.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && menu.getAttribute("aria-expanded") === "true") {
    setMenu(false);
    menu.focus();
  }
});

const ICONS = {
  memory: ["########", "########", "........", "########", "........", "######..", "........", "####...."],
  session: ["###..###", "#......#", "#......#", "...##...", "...##...", "#......#", "#......#", "###..###"],
  recall: [".####...", "#....#..", "#.##.#..", "#.##.#..", "#....#..", ".####.#.", "......##", ".......#"],
  lock: ["..####..", ".#....#.", ".#....#.", "########", "########", "###..###", "########", "########"],
};
document.querySelectorAll("svg[data-icon]").forEach((s) => {
  let out = "";
  ICONS[s.getAttribute("data-icon")].forEach((r, y) => {
    for (let x = 0; x < 8; x++) {
      if (r[x] === "#") out += '<rect x="' + x + '" y="' + y + '" width="1.02" height="1.02"/>';
    }
  });
  s.innerHTML = '<g fill="currentColor">' + out + "</g>";
});

// requests
const REQS = [
  {
    t: "Support Azure AI Search as a storage backend",
    type: "Integration",
    v: 41,
    by: "@ops-lena",
    st: "In cycle 14 · Prove",
  },
  {
    t: "Stream context packs as they are assembled",
    type: "Feature",
    v: 33,
    by: "@kwame-dev",
    st: "RFC-032 drafted",
  },
  {
    t: "Per-scope retention policies for regulated customers",
    type: "Feature",
    v: 27,
    by: "@finreg-tom",
    st: "Queued for cycle 15",
  },
  {
    t: "Read: newer work on temporal knowledge graphs",
    type: "Research",
    v: 18,
    by: "@ana.ml",
    st: "research-agent reading",
  },
  {
    t: "Error messages should say which MUST failed",
    type: "Product feedback",
    v: 12,
    by: "@jrw",
    st: "Queued for cycle 15",
  },
];
function esc(value) {
  const codes = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
  return value.replace(/[&<>"]/g, (char) => codes[char]);
}
const requests = document.getElementById("reqlist");
function renderRequests() {
  REQS.sort((a, b) => b.v - a.v);
  requests.innerHTML = REQS.map(
    (request, i) => `
    <div class="rq">
      <button class="vote" type="button" data-i="${i}" aria-pressed="${!!request.voted}" aria-label="Vote for ${esc(request.t)}">${request.v}<span>vote</span></button>
      <div><div class="t">${esc(request.t)}</div>
        <div class="m"><span>${request.type}</span><span>${esc(request.by)}</span><span class="status">${request.st}</span></div>
      </div>
    </div>`,
  ).join("");
}
requests.addEventListener("click", (event) => {
  const vote = event.target.closest(".vote");
  if (!vote) return;
  const item = REQS[Number(vote.dataset.i)];
  item.voted = !item.voted;
  item.v += item.voted ? 1 : -1;
  renderRequests();
  requests.querySelectorAll(".vote")[REQS.indexOf(item)].focus({ preventScroll: true });
});
renderRequests();
const form = document.getElementById("reqform");
const title = document.getElementById("rtitle");
const toast = document.getElementById("rtoast");
const draft = toast.querySelector("a");
form.addEventListener("input", () => {
  toast.hidden = true;
  draft.removeAttribute("href");
  title.setCustomValidity("");
});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!title.value.trim()) title.setCustomValidity("Enter a title.");
  if (!form.reportValidity()) return;
  const issue = new URL("https://github.com/technodotventures/smartware/issues/new");
  issue.searchParams.set("title", title.value.trim());
  issue.searchParams.set("body", form.elements.rtype.value + "\n\n" + document.getElementById("rbody").value.trim());
  draft.href = issue.href;
  toast.hidden = false;
  draft.focus();
});

// ===== badges =====
const LINK = "https://smartware.software";
function acts(k, alt) {
  const md = "[![" + alt + "](" + LINK + "/badges/" + k + ".svg)](" + LINK + ")";
  return (
    '<button class="copy" type="button" data-badge="' +
    k +
    '" data-alt="' +
    esc(alt) +
    '">Copy HTML</button>' +
    '<button class="copy" type="button" data-copy="' +
    esc(md) +
    '">Copy Markdown</button>' +
    '<button class="copy" type="button" data-badge="' +
    k +
    '">Copy SVG</button>'
  );
}
const T = [
  {
    id: "remembers",
    h: "Remembers with smartware",
    p: "The signature. For READMEs, docs and app footers.",
    alt: "Remembers with Smartware",
  },
  {
    id: "compact",
    h: "Compact",
    p: "The mark and the wordmark, for tight spots and nav bars.",
    alt: "Built on Smartware",
  },
  {
    id: "level",
    h: "Conformance",
    p: "Shows the level your memory passes in the conformance suite.",
    alt: "Smartware conformance",
  },
];
const box = document.getElementById("sbadges");
box.innerHTML = T.map((t) => {
  if (t.id === "level")
    return (
      '<div class="sb" data-id="level"><div class="hd"><h3>' +
      t.h +
      "</h3><p>" +
      t.p +
      '</p></div><div><div class="lv" role="group" aria-label="Conformance level">' +
      [1, 2, 3, 4]
        .map((n) => '<button type="button" data-n="' + n + '" aria-pressed="' + (n === 3) + '">L' + n + "</button>")
        .join("") +
      '</div><div class="stage one"><div class="ondark"><img alt="" data-img></div></div></div><div class="act" data-act></div></div>'
    );
  return (
    '<div class="sb" data-id="' +
    t.id +
    '" data-alt="' +
    t.alt +
    '"><div class="hd"><h3>' +
    t.h +
    "</h3><p>" +
    t.p +
    '</p></div><div><div class="lv" role="group" aria-label="Background"><button type="button" data-v="dark" aria-pressed="true">Light site</button><button type="button" data-v="light" aria-pressed="false">Dark site</button></div><div class="stage one"><div class="onlight"><img alt="" data-img></div></div></div><div class="act" data-act></div></div>'
  );
}).join("");
const lv = box.querySelector('[data-id="level"]');
function setLevel(n) {
  const k = "level-l" + n,
    names = { 1: "core", 2: "temporal", 3: "governed", 4: "adaptive" },
    alt = "Smartware L" + n + " conformant: " + names[n];
  lv.querySelector("[data-img]").src = "badges/" + k + ".svg";
  lv.querySelector("[data-img]").alt = alt;
  lv.querySelector("[data-act]").innerHTML = acts(k, alt);
  lv.querySelectorAll(".lv button").forEach((b) => {
    b.setAttribute("aria-pressed", String(+b.dataset.n === n));
  });
}
lv.querySelectorAll(".lv button").forEach((b) => {
  b.addEventListener("click", () => {
    setLevel(+b.dataset.n);
  });
});
box.querySelectorAll(".sb[data-alt]").forEach((x) => {
  function setV(v) {
    const k = x.dataset.id + "-" + v,
      img = x.querySelector("[data-img]"),
      st = img.parentNode;
    img.src = "badges/" + k + ".svg";
    img.alt = x.dataset.alt + (v === "dark" ? ", for light backgrounds" : ", for dark backgrounds");
    st.className = v === "dark" ? "onlight" : "ondark";
    x.querySelector("[data-act]").innerHTML = acts(k, x.dataset.alt);
    x.querySelectorAll(".lv button").forEach((b) => {
      b.setAttribute("aria-pressed", String(b.dataset.v === v));
    });
  }
  x.querySelectorAll(".lv button").forEach((b) => {
    b.addEventListener("click", () => {
      setV(b.dataset.v);
    });
  });
  setV("dark");
});
setLevel(3);
const tabs = [...document.querySelectorAll('#codetabs [role="tab"]')];
const labels = { req: "POST /v1/acme/recall", py: "Python client", mcp: "MCP 2026-07-28 · stdio" };
tabs.forEach((tab, i) => {
  const key = tab.dataset.t;
  tab.id = "tab-" + key;
  tab.tabIndex = i === 0 ? 0 : -1;
  tab.setAttribute("aria-controls", "panel-" + key);
  const panel = document.querySelector('#codetabs [data-p="' + key + '"]');
  panel.id = "panel-" + key;
  panel.setAttribute("role", "tabpanel");
  panel.setAttribute("aria-labelledby", tab.id);
  tab.addEventListener("click", () => {
    tabs.forEach((t) => {
      t.setAttribute("aria-selected", String(t === tab));
      t.tabIndex = t === tab ? 0 : -1;
      document.getElementById("panel-" + t.dataset.t).hidden = t !== tab;
    });
    document.querySelector("#codetabs .bar .t").textContent = labels[key];
  });
  tab.addEventListener("keydown", (event) => {
    const next = {
      ArrowLeft: (i + tabs.length - 1) % tabs.length,
      ArrowRight: (i + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  });
});

document.addEventListener("click", async (event) => {
  const button = event.target.closest("button.copy");
  if (!button || button.getAttribute("aria-disabled") === "true") return;
  const label = button.textContent;
  const { badge, alt, copy, source } = button.dataset;
  button.setAttribute("aria-disabled", "true");
  try {
    let text = source ? document.getElementById(source).textContent : copy;
    if (badge) {
      const response = await fetch("badges/" + badge + ".svg");
      if (!response.ok) throw new Error("Badge unavailable");
      const svg = (await response.text()).trim();
      if (!svg.startsWith("<svg ")) throw new Error("Invalid badge");
      text = alt ? '<a href="https://smartware.software" aria-label="' + esc(alt) + '">' + svg + "</a>" : svg;
    }
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
  } catch {
    button.textContent = "Copy failed";
  } finally {
    document.getElementById("copy-status").textContent = button.textContent;
    setTimeout(() => {
      button.textContent = label;
      button.removeAttribute("aria-disabled");
    }, 1400);
  }
});
