// The sign-up page's script (served as /app.js; CSP script-src 'self' plus
// Turnstile). Plain browser JS, no framework and nothing from the admin SPA.
// It only ever writes text through textContent: no innerHTML, so no value
// from the API or the URL can become markup. Keep backticks and dollar-brace
// out of this string (it is a template literal).
export const CLIENT_JS = String.raw`(function () {
  "use strict";
  var root = document.getElementById("app");
  var splitShell = document.getElementById("split-shell");
  var quietShell = null;
  var quietRoot = null;
  var S = {
    cfg: null, me: null, signup: null, pinnedInstallId: null, workspaces: [], canCreate: true,
    trialEligible: true, ownedCount: 0,
    paidIntentId: null, paidIntent: null, paidResume: null, paidNotFound: false,
    paidCheckoutSeq: 0, paidSubmitting: false, paidPollSeq: 0,
    paidPlan: "solo", paidInterval: "month", paidSeats: 1, paidErr: "", paidNotice: "", paidNoticeKind: "",
    view: "loading",
    slug: "", avail: null, availSlug: "", seq: 0,
    gate: null, token: null, busy: false, joining: false, joinErr: "", note: "", step: "auto", chips: [], chipsFor: "", err: "", notice: "", widget: null, poll: null, inviteCode: null
  };
  // How long the ready view waits before it shows "Open your instance" as a
  // fallback, when the automatic hand-off has not left the page.
  var FALLBACK_MS = 3000;
  var SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
  var PAID_INTENT_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;
  var MAX_TEAM_SEATS = 500;
  var PAID_PRICES = {
    solo: { month: 5, year: 50 },
    team: { month: 10, year: 100 }
  };
  var PAID_OPEN_MSG = "Your checkout is still open. Resume it below, or stay here if you already completed payment.";
  var PAID_CANCELLED_MSG = "Checkout was cancelled. Your address isn't charged; pick a plan to try again.";
  var PAID_NOT_FOUND_MSG = "We couldn't find that checkout. Return to your workspaces or start a new checkout.";

  function h(tag, props, kids) {
    var el = document.createElement(tag);
    var k;
    for (k in props || {}) {
      var v = props[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    (kids || []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return el;
  }

  function api(method, path, body, extra) {
    var headers = { accept: "application/json" };
    if (body) headers["content-type"] = "application/json";
    if (method !== "GET" && S.me && S.me.csrf) headers["x-csrf-token"] = S.me.csrf;
    if (extra) { for (var k in extra) headers[k] = extra[k]; }
    return fetch(path, {
      method: method, headers: headers, credentials: "same-origin",
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.text().then(function (t) {
        var j = null;
        try { j = t ? JSON.parse(t) : null; } catch (e) { j = null; }
        return { status: r.status, body: j, code: j && j.error && j.error.code, message: j && j.error && j.error.message, details: j && j.error && j.error.details };
      });
    });
  }

  var HOSTED_URL = "https://docs.open-artifacts.com/technical-details/hosted";
  function nw(t) { return h("span", { class: "nw" }, [t]); }
  function host(slug) { return slug + "." + S.cfg.appDomain; }
  function chooserEnabled() { return !!(S.cfg && S.cfg.workspaceChooser); }
  function pinnedSignupEnabled() { return !!(S.cfg && S.cfg.pinnedSignup === true); }
  function paidMultiWorkspaceEnabled() { return !!(S.cfg && S.cfg.paidMultiWorkspace === true); }
  function clearPaidIntentUrl() {
    try {
      var q = new URLSearchParams(window.location.search);
      if (!q.has("paid_intent") && !q.has("cancelled")) return;
      q.delete("paid_intent");
      q.delete("cancelled");
      var qs = q.toString();
      window.history.replaceState(window.history.state, "", qs ? "/?" + qs : "/");
    } catch (e) {}
  }
  function isSafeCheckoutUrl(raw) {
    try {
      var u = new URL(raw);
      return u.protocol === "https:" && !u.username && !u.password;
    } catch (e) { return false; }
  }
  function rid() {
    var a = new Uint8Array(18);
    crypto.getRandomValues(a);
    return "su-" + Array.prototype.map.call(a, function (b) {
      return ("0" + b.toString(16)).slice(-2);
    }).join("");
  }

  // The split shell (both tiles, the wordmark, the picture and the footer) is
  // in the document; only the form in the entry tile changes between steps, so
  // the picture never restarts. The quiet shell is mounted from #t-quiet only
  // while the multi-workspace chooser (#5958) is shown.
  function shell(panel) {
    S.paidCheckoutSeq += 1;
    S.paidSubmitting = false;
    if (quietShell && quietShell.parentNode) quietShell.parentNode.removeChild(quietShell);
    quietShell = null;
    quietRoot = null;
    if (splitShell) splitShell.hidden = false;
    root.replaceChildren(panel);
  }
  function quiet(panel, opts) {
    var tpl = document.getElementById("t-quiet");
    if (!tpl || !splitShell || !splitShell.parentNode) { shell(panel); return; }
    if (!quietShell) {
      quietShell = tpl.content.firstElementChild.cloneNode(true);
      quietRoot = quietShell.querySelector("#quiet-app");
      splitShell.parentNode.appendChild(quietShell);
    }
    var isPmw = !!(opts && opts.pmw);
    quietShell.className = isPmw ? "tiles quiet pmw" : "tiles quiet";
    quietRoot.className = isPmw && opts.wide ? "body pmw-wide" : "body";
    var qh = quietShell.querySelector(".qh");
    if (qh) {
      var existingAside = qh.querySelector(".pmw-aside");
      if (existingAside) existingAside.parentNode.removeChild(existingAside);
      if (isPmw && S.me) {
        qh.appendChild(h("div", { class: "pmw-aside" }, [
          h("span", { class: "pmw-email", title: S.me.email }, [S.me.email]),
          h("button", { type: "button", class: "pmw-signout", onclick: signOut }, ["Sign out"])
        ]));
      }
    }
    splitShell.hidden = true;
    quietRoot.replaceChildren(panel);
  }
  // The static icons the document carries as templates.
  function icon(name) {
    return document.getElementById("i-" + name).content.firstElementChild.cloneNode(true);
  }
  function note(kind, text) {
    return h("div", { class: "nt " + kind, role: kind === "bad" || kind === "warn" ? "alert" : "status" }, [
      icon("info"), h("span", {}, typeof text === "string" ? [text] : text)
    ]);
  }
  // "Logged in as x. Not you?", under the form.
  function whoRow() {
    return h("div", { class: "who" }, [
      h("span", {}, ["Logged in as ", h("b", {}, [S.me.email])]),
      h("button", { class: "lk", type: "button", onclick: signOut }, ["Not you?"])
    ]);
  }

  var NOTICES = {
    expired: "Sign-in expired. Try again.",
    denied: "Google sign-in did not finish. Try again.",
    rate_limited: "Too many attempts. Wait a few minutes and try again."
  };

  // ---------- sign-ups closed (design: sign-ups closed, option B) ----------
  function viewClosed() {
    var inp = h("input", {
      type: "text", id: "go", autocomplete: "off", autocapitalize: "none",
      spellcheck: "false", placeholder: "acme", "aria-describedby": "go-help"
    });
    var box = h("div", { class: "in" }, [inp, h("span", { class: "suf" }, ["." + S.cfg.appDomain])]);
    var help = h("p", { class: "hp help tight", id: "go-help", "aria-live": "polite" });
    function go() {
      var v = inp.value.trim().toLowerCase();
      if (!SLUG_RE.test(v)) {
        box.className = "in err";
        help.className = "hp bad help tight err";
        help.textContent = "Use letters, numbers and hyphens.";
        return;
      }
      window.location.assign("https://" + host(v) + "/");
    }
    inp.addEventListener("keydown", function (e) { if (e.key === "Enter") go(); });
    shell(h("div", { class: "panel" }, [
      h("h1", {}, ["Sign-ups are closed for now"]),
      h("p", { class: "lead" }, ["We're not opening new workspaces yet. You can run Open Artifacts yourself today."]),
      h("div", { class: "stack" }, [h("a", { class: "b btn pri", href: "https://docs.open-artifacts.com/technical-details/self-hosting-set-up", rel: "noopener" }, ["Run it yourself"])]),
      h("p", { class: "fine muted small" }, ["It's open source and runs on your own account."]),
      h("div", { class: "or" }, ["or"]),
      h("div", { class: "f field tight flush" }, [
        h("label", { for: "go" }, ["Already have a workspace?"]),
        box,
        help
      ]),
      h("div", { class: "stack close" }, [h("button", { class: "b btn sec", type: "button", onclick: go }, ["Go to it"])])
    ]));
  }

  // ---------- sign-in, then the address (design: round 2, address option A) ----------
  var refs = {};
  var PRICE_TRIAL = "Solo: free for 30 days, then $50 a year ($4.16 a month) or $5 a month. No card needed.";
  var PRICE_BETA = "Free during the private beta. No card needed.";
  function price() { return S.cfg && S.cfg.billing ? PRICE_TRIAL : PRICE_BETA; }

  var PROVIDERS = {
    google: { label: "Continue with Google", href: "/auth/start", icon: "google" },
    microsoft: { label: "Continue with Microsoft", href: "/auth/start/microsoft", icon: "microsoft" },
    github: { label: "Continue with GitHub", href: "/auth/start/github", icon: "github" },
    apple: { label: "Continue with Apple", href: "/auth/start/apple", icon: "apple" }
  };
  function activeProviders() {
    var explicit = S.cfg && Array.isArray(S.cfg.providers);
    var list = explicit ? S.cfg.providers : ["google"];
    var out = list.filter(function (p) { return Object.prototype.hasOwnProperty.call(PROVIDERS, p); });
    return explicit ? out : (out.length ? out : ["google"]);
  }

  // First screen: configured providers in canonical order (first is dark, rest light).
  // Back from the address step lands here still signed in, with Continue in place of the buttons.
  function viewSignin() {
    var list = activeProviders();
    var googleOnly = list.length === 1 && list[0] === "google";
    var action;
    if (S.me) {
      action = h("div", {}, [
        h("div", { class: "stack" }, [h("button", { class: "b btn pri", type: "button", onclick: function () { S.pinnedInstallId = null; S.step = "address"; route(); } }, ["Continue"])]),
        whoRow()
      ]);
    } else if (list.length === 0) {
      action = note("bad", "Sign-in is not available right now.");
    } else {
      action = h("div", { class: "stack" }, list.map(function (id, idx) {
        var p = PROVIDERS[id];
        return h("a", {
          class: idx === 0 ? "b btn pri" : "b btn sec",
          href: p.href,
          onclick: rememberDesktop
        }, [icon(p.icon), h("span", {}, [p.label])]);
      }));
    }
    var lead = googleOnly
      ? "Use your Google account. If you already have a workspace, we'll take you to it."
      : "If you already have a workspace, we'll take you to it.";
    var noticeText = S.notice === NOTICES.denied && !googleOnly
      ? "Sign-in did not finish. Try again."
      : S.notice;
    shell(h("div", { class: "panel" }, [
      h("h1", {}, [S.me ? "Continue to Open Artifacts" : "Sign up or log in"]),
      S.me || list.length === 0 ? null : h("p", { class: "lead" }, [lead]),
      noticeText ? note("bad", noticeText) : null,
      action
    ]));
  }

  // ---------- multi-workspace chooser (#5958, DoR dq3Yp4PywsnN2wrB v8 choose) ----------
  function openWorkspace(w) {
    var plain = "https://" + w.host + "/";
    if (w.status === "paused" || !w.owned) {
      window.location.assign(plain);
      return;
    }
    api("POST", "/auth/open", { installId: w.installId }).then(function (r) {
      var u = r.status === 200 && r.body && typeof r.body.url === "string" ? r.body.url : plain;
      window.location.assign(u);
    }, function () { window.location.assign(plain); });
  }
  function viewChoose() {
    var rows = (S.workspaces || []).map(function (w) {
      var paused = w.status === "paused";
      var label = w.name || w.slug;
      var initial = String(label || "?").slice(0, 1).toUpperCase();
      return h("button", {
        type: "button",
        class: paused ? "w off" : "w",
        onclick: function () { openWorkspace(w); }
      }, [
        h("span", { class: "ic", "aria-hidden": "true" }, [initial]),
        h("span", {}, [
          h("span", { class: "n" }, [label]),
          h("br"),
          h("span", { class: "h" }, [w.host])
        ]),
        paused
          ? h("span", { class: "pl" }, ["Paused"])
          : h("span", { class: "go" }, [icon("go")])
      ]);
    });
    quiet(h("div", { class: "panel" }, [
      h("h1", {}, ["Choose a workspace"]),
      h("div", { class: "ws" }, rows),
      S.canCreate
        ? h("div", { class: "stack close" }, [
            h("button", {
              type: "button",
              class: "b btn sec",
              onclick: function () { S.pinnedInstallId = null; S.step = "address"; route(); }
            }, ["Create a workspace"])
          ])
        : null,
      whoRow()
    ]));
  }

  // ---------- Phase 2 paid multi-workspace screens (cloud#1175, DoR HT1D41UweK1f8uqv v4) ----------
  function workspaceInitials(label) {
    var parts = String(label || "?").trim().split(/[\s-]+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0].slice(0, 1) + parts[1].slice(0, 1)).toUpperCase();
    return String(label || "?").slice(0, 1).toUpperCase();
  }
  function workspaceIconClass(w) {
    if (!w.owned) return "ic pmw-mem";
    if (w.tier === "team" || w.tier === "business") return "ic pmw-accent";
    return "ic";
  }
  function workspaceTierLabel(tier) {
    if (tier === "solo") return "Solo";
    if (tier === "team") return "Team";
    if (tier === "business") return "Business";
    return "";
  }
  function workspaceBadge(w) {
    if (w.status === "paused") return h("span", { class: "pmw-badge pmw-paused" }, ["Paused"]);
    var role = w.owned ? "Owner" : "Member";
    var tier = workspaceTierLabel(w.tier);
    return h("span", { class: "pmw-badge" }, [tier ? tier + " \u00b7 " + role : role]);
  }
  function startCreateAnother() {
    stopPoll();
    clearPaidIntentUrl();
    S.pinnedInstallId = null;
    S.paidIntentId = null;
    S.paidIntent = null;
    S.paidResume = null;
    S.paidNotFound = false;
    S.paidSubmitting = false;
    S.slug = "";
    S.avail = null;
    S.availSlug = "";
    S.err = "";
    S.paidErr = "";
    S.paidNotice = "";
    S.paidNoticeKind = "";
    S.edited = false;
    if (S.trialEligible === false) {
      S.paidPlan = "solo";
      S.paidInterval = "month";
      S.paidSeats = 1;
      S.step = "paid-create";
    } else {
      S.step = "address";
    }
    route();
  }

  function viewReturning() {
    var w = S.workspaces[0];
    var paused = w.status === "paused";
    var label = w.name || w.slug;
    quiet(h("div", { class: "panel" }, [
      h("h1", {}, ["Welcome back"]),
      h("p", { class: "lead" }, [
        "You are signed in as ", h("b", {}, [S.me.email]),
        ". Open your workspace to pick up where you left off."
      ]),
      h("div", { class: "ws", "aria-label": "Your workspace" }, [
        h("div", { class: paused ? "w off" : "w" }, [
          h("div", { class: workspaceIconClass(w), "aria-hidden": "true" }, [workspaceInitials(label)]),
          h("div", { class: "pmw-meta" }, [
            h("div", { class: "n" }, [label]),
            h("div", { class: "h" }, [w.host])
          ]),
          h("div", { class: "pmw-right" }, [workspaceBadge(w)])
        ])
      ]),
      h("div", { class: "stack" }, [
        h("button", {
          type: "button",
          class: "b pri",
          onclick: function () { openWorkspace(w); }
        }, [h("span", {}, ["Continue to " + w.host]), icon("arrow-r")])
      ]),
      S.canCreate
        ? h("div", { class: "pmw-sec-row" }, [
            h("button", {
              type: "button",
              class: "pmw-lk-btn",
              onclick: startCreateAnother
            }, [icon("plus"), h("span", {}, ["Create another workspace"])])
          ])
        : null
    ]), { pmw: true });
  }

  function viewPaidChoose() {
    var list = S.workspaces || [];
    var rows = list.map(function (w) {
      var paused = w.status === "paused";
      var label = w.name || w.slug;
      return h("button", {
        type: "button",
        class: paused ? "w off" : "w",
        role: "listitem",
        onclick: function () { openWorkspace(w); }
      }, [
        h("div", { class: workspaceIconClass(w), "aria-hidden": "true" }, [workspaceInitials(label)]),
        h("div", { class: "pmw-meta" }, [
          h("div", { class: "n" }, [label]),
          h("div", { class: "h" }, [w.host])
        ]),
        h("div", { class: "pmw-right" }, [
          workspaceBadge(w),
          h("span", { class: "go", "aria-hidden": "true" }, [icon("chev-r")])
        ])
      ]);
    });
    quiet(h("div", { class: "panel" }, [
      h("h1", {}, ["Choose a workspace"]),
      h("p", { class: "lead" }, [
        "You belong to ", h("b", {}, [list.length + " workspaces"]),
        " as ", h("b", {}, [S.me.email]), "."
      ]),
      h("div", { class: "ws", role: "list", "aria-label": "Your workspaces" }, rows),
      S.canCreate ? h("div", { class: "pmw-divider" }) : null,
      S.canCreate
        ? h("button", {
            type: "button",
            class: "pmw-create",
            onclick: startCreateAnother
          }, [icon("plus"), h("span", {}, ["Create another workspace"])])
        : null
    ]), { pmw: true });
  }

  function isExactPaidResume(slug, tier, interval, seatCount) {
    var r = S.paidResume;
    if (!r) return false;
    var seats = tier === "team" ? seatCount : 1;
    return slug === r.slug && tier === r.tier && interval === r.interval && seats === r.seatCount;
  }
  function isCurrentPaidResume() {
    return isExactPaidResume(S.slug, S.paidPlan, S.paidInterval, S.paidPlan === "team" ? S.paidSeats : 1);
  }

  function canPaidCheckout() {
    var slugReady = S.availSlug === S.slug && (
      S.avail === "ok" ||
      (S.avail === "taken" && isCurrentPaidResume())
    );
    return !!S.me && slugReady && !S.paidSubmitting && !S.busy &&
      (!S.cfg.turnstileSiteKey || !!S.token) && !!S.cfg.turnstileSiteKey;
  }

  function paintPaidAvail() {
    if (!refs.paidHelp || !refs.paidBox) return;
    var s = S.slug, a = S.avail;
    var cls = "hp", box = "in";
    var kids = [];
    if (!s) {
      kids = [h("span", {}, ["Use lowercase letters, numbers, and hyphens."])];
    } else if (a === null || S.availSlug !== s) {
      kids = [h("span", {}, ["Checking..."])];
    } else if (a === "ok") {
      cls += " ok";
      kids = [icon("check"), h("span", {}, [host(s) + " is available"])];
    } else if (a === "taken" && isCurrentPaidResume()) {
      cls += " ok";
      kids = [icon("check"), h("span", {}, [host(s) + " is held for your checkout"])];
    } else if (a === "taken") {
      cls += " bad"; box += " err";
      kids = [icon("info"), h("span", {}, [host(s) + " is already taken."])];
    } else if (a === "cooling") {
      cls += " bad"; box += " err";
      kids = [icon("info"), h("span", {}, [host(s) + " was used recently and isn't available yet. Try another name."])];
    } else if (a === "reserved") {
      cls += " bad"; box += " err";
      kids = [icon("info"), h("span", {}, [host(s) + " is reserved. Try another name."])];
    } else if (a === "rate_limited") {
      cls += " bad";
      kids = [icon("info"), h("span", {}, ["Too many checks. Wait a moment."])];
    } else if (a === "error") {
      cls += " bad";
      kids = [icon("info"), h("span", {}, ["Couldn't check that address. Try again."])];
    } else {
      cls += " bad"; box += " err";
      kids = [icon("info"), h("span", {}, ["Use 1 to 32 lowercase letters, numbers, or hyphens."])];
    }
    refs.paidHelp.className = cls;
    refs.paidHelp.replaceChildren.apply(refs.paidHelp, kids);
    refs.paidBox.className = box;
    paintPaidSubmit();
  }

  function checkPaidSlug(immediate) {
    var s = S.slug;
    S.avail = null;
    clearTimeout(timer);
    if (!s) { paintPaidAvail(); return; }
    if (!SLUG_RE.test(s) || s.slice(2, 4) === "--") {
      S.avail = "invalid"; S.availSlug = s; paintPaidAvail(); return;
    }
    paintPaidAvail();
    var n = ++S.seq;
    function run() {
      api("GET", "/api/v1/slugs/" + encodeURIComponent(s)).then(function (r) {
        if (n !== S.seq || S.view !== "paid-create") return;
        S.availSlug = s;
        if (r.status === 200 && r.body) S.avail = r.body.status;
        else if (r.code === "rate_limited") S.avail = "rate_limited";
        else if (r.status === 401) { S.me = null; S.paidIntentId = null; S.paidIntent = null; S.paidResume = null; S.notice = NOTICES.expired; route(); return; }
        else S.avail = "error";
        paintPaidAvail();
      }, function () {
        if (n !== S.seq || S.view !== "paid-create") return;
        S.availSlug = s; S.avail = "error"; paintPaidAvail();
      });
    }
    if (immediate) run();
    else timer = setTimeout(run, 300);
  }

  function paintPaidControls() {
    var locked = !!S.paidSubmitting;
    if (refs.paidInp) refs.paidInp.disabled = locked;
    if (refs.btnMonth) refs.btnMonth.disabled = locked;
    if (refs.btnYear) refs.btnYear.disabled = locked;
    if (refs.soloCard) refs.soloCard.disabled = locked;
    if (refs.teamCard) refs.teamCard.disabled = locked;
    if (refs.seatDec) refs.seatDec.disabled = locked || S.paidSeats <= 1;
    if (refs.seatInc) refs.seatInc.disabled = locked || S.paidSeats >= MAX_TEAM_SEATS;
  }

  function paintPaidPricing() {
    if (!refs.soloCard) return;
    var isYear = S.paidInterval === "year";
    refs.btnMonth.setAttribute("aria-pressed", isYear ? "false" : "true");
    refs.btnYear.setAttribute("aria-pressed", isYear ? "true" : "false");

    refs.priceSolo.textContent = isYear ? "$" + PAID_PRICES.solo.year : "$" + PAID_PRICES.solo.month;
    refs.unitSolo.textContent = isYear ? "/yr" : "/mo";
    refs.billSolo.textContent = isYear ? "Billed yearly" : "Billed monthly";
    refs.priceTeam.textContent = isYear ? "$" + PAID_PRICES.team.year : "$" + PAID_PRICES.team.month;
    refs.unitTeam.textContent = isYear ? "/creator/yr" : "/creator/mo";
    refs.billTeam.textContent = isYear ? "Billed yearly" : "Billed monthly";

    var isTeam = S.paidPlan === "team";
    refs.soloCard.className = "pmw-plan-card" + (isTeam ? "" : " selected");
    refs.soloCard.setAttribute("aria-checked", isTeam ? "false" : "true");
    refs.teamCard.className = "pmw-plan-card" + (isTeam ? " selected" : "");
    refs.teamCard.setAttribute("aria-checked", isTeam ? "true" : "false");

    refs.seatRow.hidden = !isTeam;
    refs.seatCount.textContent = String(S.paidSeats);
    refs.seatDec.disabled = !!S.paidSubmitting || S.paidSeats <= 1;
    refs.seatInc.disabled = !!S.paidSubmitting || S.paidSeats >= MAX_TEAM_SEATS;

    var p = PAID_PRICES[isTeam ? "team" : "solo"];
    var unitName = isTeam ? "Team" : "Solo";
    var intervalName = isYear ? "Yearly" : "Monthly";
    var qty = isTeam ? S.paidSeats : 1;
    var total = (isYear ? p.year : p.month) * qty;
    var creatorWord = isTeam ? (" \u00b7 " + S.paidSeats + (S.paidSeats === 1 ? " creator" : " creators")) : "";
    refs.summaryLabel.textContent = unitName + " \u00b7 " + intervalName + creatorWord;
    refs.summaryTotal.textContent = "$" + total + (isYear ? "/yr billed today" : "/mo billed today");
  }

  function onPaidOrderChange() {
    paintPaidPricing();
    paintPaidAvail();
  }

  function paintPaidNotice() {
    if (!refs.paidNotice) return;
    refs.paidNotice.replaceChildren();
    if (S.paidNotice) {
      refs.paidNotice.appendChild(note(S.paidNoticeKind || "bad", S.paidNotice));
    }
  }

  function paintPaidSubmit() {
    paintPaidControls();
    if (!refs.paidBtn) return;
    var submitting = !!S.paidSubmitting;
    refs.paidBtn.disabled = submitting || !canPaidCheckout();
    if (submitting) {
      refs.paidBtn.className = "b pri busy";
      refs.paidBtn.setAttribute("aria-busy", "true");
      refs.paidBtn.replaceChildren(h("span", { class: "spin", "aria-hidden": "true" }), h("span", {}, ["Opening checkout..."]));
    } else {
      refs.paidBtn.className = "b pri";
      refs.paidBtn.removeAttribute("aria-busy");
      refs.paidBtn.replaceChildren(h("span", {}, ["Continue to checkout"]), icon("arrow-r"));
    }
    refs.paidErr.replaceChildren();
    var msg = S.paidErr;
    if (S.me && !S.cfg.turnstileSiteKey) msg = "Checkout is temporarily unavailable. Please try again in a moment.";
    if (msg) refs.paidErr.appendChild(note("bad", msg));
  }

  function resumePaidPollIfActive() {
    if (S.view !== "paid-create" || S.paidSubmitting || !S.paidIntentId || !S.paidIntent || !S.paidIntent.intentId) return;
    var st = S.paidIntent.status;
    if (st === "checkout_open" || st === "pending_checkout") startPaidPoll();
  }

  function submitPaidCheckout() {
    if (S.paidSubmitting || !canPaidCheckout()) return;
    stopPoll();
    S.paidSubmitting = true;
    S.busy = true;
    var seq = ++S.paidCheckoutSeq;
    S.paidErr = "";
    paintPaidSubmit();
    var slug = S.slug;
    var tier = S.paidPlan;
    var interval = S.paidInterval;
    var seatCount = tier === "team" ? S.paidSeats : 1;
    api("POST", "/api/v1/signup/paid-checkout", {
      slug: slug,
      tier: tier,
      interval: interval,
      seatCount: seatCount,
      turnstile: S.token
    }).then(function (r) {
      if (seq !== S.paidCheckoutSeq || !S.paidSubmitting) return;
      S.paidSubmitting = false;
      S.busy = false;
      if (r.status === 201 && r.body && typeof r.body.checkoutUrl === "string" && isSafeCheckoutUrl(r.body.checkoutUrl)) {
        if (S.paidResume && S.paidResume.slug !== slug) S.paidResume = null;
        window.location.assign(r.body.checkoutUrl);
        return;
      }
      resetTurnstile();
      if (r.status === 401) { S.me = null; S.paidIntentId = null; S.paidIntent = null; S.paidResume = null; S.notice = NOTICES.expired; route(); return; }
      if (r.code === "signups_closed") { S.view = "closed"; render(); return; }
      if (r.status === 409 || r.code === "slug_taken") {
        S.paidResume = null;
        S.avail = r.message === "slug_cooling" ? "cooling" : "taken";
        S.availSlug = slug;
        S.paidErr = "That address is already taken. Try a different one.";
        paintPaidAvail();
        resumePaidPollIfActive();
        return;
      }
      if (r.code && CREATE_ERR[r.code]) {
        S.paidErr = CREATE_ERR[r.code];
        paintPaidSubmit();
        resumePaidPollIfActive();
        return;
      }
      S.paidErr = "Checkout is temporarily unavailable. Please try again in a moment.";
      paintPaidSubmit();
      resumePaidPollIfActive();
    }, function () {
      if (seq !== S.paidCheckoutSeq || !S.paidSubmitting) return;
      S.paidSubmitting = false;
      S.busy = false;
      resetTurnstile();
      S.paidErr = "Checkout is temporarily unavailable. Please try again in a moment.";
      paintPaidSubmit();
      resumePaidPollIfActive();
    });
  }

  function viewPaidCreate() {
    var inp = h("input", {
      type: "text", id: "paid-slug", autocomplete: "off", autocapitalize: "none",
      spellcheck: "false", placeholder: "your-team", maxlength: "32",
      "aria-describedby": "paid-slug-hp", value: S.slug
    });
    inp.addEventListener("input", function () {
      if (S.paidSubmitting) return;
      S.slug = inp.value.trim().toLowerCase();
      S.paidErr = "";
      checkPaidSlug(false);
    });
    inp.addEventListener("keydown", function (e) { if (e.key === "Enter" && !S.paidSubmitting) submitPaidCheckout(); });
    refs.paidInp = inp;
    refs.paidBox = h("div", { class: "in" }, [inp, h("span", { class: "suf" }, ["." + S.cfg.appDomain])]);
    refs.paidHelp = h("p", { class: "hp", id: "paid-slug-hp", "aria-live": "polite" });

    refs.btnMonth = h("button", {
      type: "button", "aria-pressed": "true",
      onclick: function () { if (S.paidSubmitting) return; S.paidInterval = "month"; onPaidOrderChange(); }
    }, ["Monthly"]);
    refs.btnYear = h("button", {
      type: "button", "aria-pressed": "false",
      onclick: function () { if (S.paidSubmitting) return; S.paidInterval = "year"; onPaidOrderChange(); }
    }, [h("span", {}, ["Yearly"]), h("span", { class: "pmw-seg-save" }, ["2 months free"])]);

    refs.priceSolo = h("span", { class: "pmw-plan-price" }, ["$5"]);
    refs.unitSolo = h("span", { class: "pmw-plan-unit" }, ["/mo"]);
    refs.billSolo = h("span", { class: "pmw-plan-bill" }, ["Billed monthly"]);
    refs.soloCard = h("button", {
      type: "button", class: "pmw-plan-card selected", role: "radio", "aria-checked": "true",
      onclick: function () { if (S.paidSubmitting) return; S.paidPlan = "solo"; onPaidOrderChange(); }
    }, [
      h("div", { class: "pmw-plan-top" }, [
        h("span", { class: "pmw-plan-name" }, ["Solo"]),
        h("span", { class: "pmw-plan-radio", "aria-hidden": "true" })
      ]),
      h("div", { class: "pmw-plan-price-row" }, [refs.priceSolo, refs.unitSolo]),
      refs.billSolo,
      h("div", { class: "pmw-plan-meta" }, ["Per account. 200 AI credits/mo. Viewers free."])
    ]);

    refs.priceTeam = h("span", { class: "pmw-plan-price" }, ["$10"]);
    refs.unitTeam = h("span", { class: "pmw-plan-unit" }, ["/creator/mo"]);
    refs.billTeam = h("span", { class: "pmw-plan-bill" }, ["Billed monthly"]);
    refs.teamCard = h("button", {
      type: "button", class: "pmw-plan-card", role: "radio", "aria-checked": "false",
      onclick: function () { if (S.paidSubmitting) return; S.paidPlan = "team"; onPaidOrderChange(); }
    }, [
      h("div", { class: "pmw-plan-top" }, [
        h("span", { class: "pmw-plan-name" }, ["Team"]),
        h("span", { class: "pmw-plan-radio", "aria-hidden": "true" })
      ]),
      h("div", { class: "pmw-plan-price-row" }, [refs.priceTeam, refs.unitTeam]),
      refs.billTeam,
      h("div", { class: "pmw-plan-meta" }, ["Per creator. 400 AI credits/creator/mo. Invite members and share folders."])
    ]);

    refs.seatDec = h("button", {
      type: "button", "aria-label": "Decrease creators",
      onclick: function () { if (S.paidSubmitting) return; if (S.paidSeats > 1) { S.paidSeats -= 1; onPaidOrderChange(); } }
    }, ["-"]);
    refs.seatCount = h("span", {}, [String(S.paidSeats)]);
    refs.seatInc = h("button", {
      type: "button", "aria-label": "Increase creators",
      onclick: function () { if (S.paidSubmitting) return; if (S.paidSeats < MAX_TEAM_SEATS) { S.paidSeats += 1; onPaidOrderChange(); } }
    }, ["+"]);
    refs.seatRow = h("div", { class: "pmw-seat-row", hidden: true }, [
      h("div", {}, [
        h("div", { class: "pmw-seat-label" }, ["Creators"]),
        h("div", { class: "pmw-seat-sub" }, ["Viewers and commenters are always free"])
      ]),
      h("div", { class: "pmw-stepper", role: "group", "aria-label": "Creator count" }, [
        refs.seatDec, refs.seatCount, refs.seatInc
      ])
    ]);

    refs.summaryLabel = h("span", {}, ["Solo \u00b7 Monthly"]);
    refs.summaryTotal = h("strong", {}, ["$5/mo billed today"]);
    refs.paidNotice = h("div", { "aria-live": "polite" });
    refs.ts = h("div", { class: "ts" });
    refs.paidErr = h("div", { "aria-live": "polite" });
    refs.paidBtn = h("button", {
      type: "button", class: "b pri", onclick: submitPaidCheckout
    }, [h("span", {}, ["Continue to checkout"]), icon("arrow-r")]);

    quiet(h("div", { class: "panel" }, [
      S.workspaces.length > 0
        ? h("button", {
            type: "button",
            class: "pmw-back",
            onclick: function () {
              stopPoll();
              clearPaidIntentUrl();
              S.paidIntentId = null;
              S.paidIntent = null;
              S.paidResume = null;
              S.paidCheckoutSeq += 1;
              S.paidSubmitting = false;
              S.busy = false;
              S.step = "auto";
              S.paidErr = "";
              S.paidNotice = "";
              S.paidNoticeKind = "";
              route();
            }
          }, [icon("chev-l"), h("span", {}, ["Back to workspaces"])])
        : null,
      h("h1", {}, ["Create a new workspace"]),
      h("p", { class: "lead" }, ["Choose an address and plan for your additional workspace."]),
      note("info", "Your free trial has already been used on this account. Additional workspaces start billed immediately."),
      refs.paidNotice,
      h("div", { class: "f" }, [
        h("label", { for: "paid-slug" }, ["Workspace address"]),
        refs.paidBox,
        refs.paidHelp
      ]),
      h("div", { class: "pmw-plan-section" }, [
        h("div", { class: "pmw-plan-head" }, [
          h("span", { class: "pmw-plan-head-lbl" }, ["Plan"]),
          h("div", { class: "pmw-seg", role: "group", "aria-label": "Billing interval" }, [
            refs.btnMonth, refs.btnYear
          ])
        ]),
        h("div", { class: "pmw-plan-grid", role: "radiogroup", "aria-label": "Select a plan" }, [
          refs.soloCard, refs.teamCard
        ]),
        refs.seatRow
      ]),
      h("div", { class: "pmw-summary" }, [refs.summaryLabel, refs.summaryTotal]),
      refs.paidErr,
      refs.ts,
      h("div", { class: "stack" }, [refs.paidBtn]),
      h("p", { class: "fine" }, [
        "Your address is held for 30 minutes while you complete checkout. Each workspace is billed separately so canceling one never affects another."
      ])
    ]), { pmw: true, wide: true });

    paintPaidNotice();
    paintPaidPricing();
    paintPaidSubmit();
    mountTurnstile(paintPaidSubmit);
    if (S.slug) checkPaidSlug(true);
    else paintPaidAvail();
    inp.focus();
  }

  function openPaidWorkspace(hostName, installId) {
    var plain = "https://" + hostName + "/";
    var seq = S.paidCheckoutSeq;
    api("POST", "/auth/open", installId ? { installId: installId } : null).then(function (r) {
      if (seq !== S.paidCheckoutSeq) return;
      var u = r.status === 200 && r.body && typeof r.body.url === "string" ? r.body.url : plain;
      window.location.assign(u);
    }, function () {
      if (seq !== S.paidCheckoutSeq) return;
      window.location.assign(plain);
    });
  }

  function viewPaidNotFound() {
    shell(h("div", { class: "panel", "aria-live": "polite" }, [
      h("h1", {}, ["Checkout not found"]),
      note("bad", "We couldn't find that checkout. Return to your workspaces or start a new checkout."),
      h("div", { class: "stack" }, [
        S.workspaces.length > 0
          ? h("button", {
              class: "b btn pri",
              type: "button",
              onclick: function () { S.paidNotFound = false; S.step = "auto"; route(); }
            }, ["Back to workspaces"])
          : null,
        S.canCreate
          ? h("button", {
              class: S.workspaces.length > 0 ? "b btn sec" : "b btn pri",
              type: "button",
              onclick: function () { S.paidNotFound = false; startCreateAnother(); }
            }, ["Start a new checkout"])
          : null
      ])
    ]));
  }

  function viewPaidSetup() {
    var intent = S.paidIntent;
    if (!intent) { route(); return; }
    var st = intent.status;
    var slug = intent.slug || "";
    var hostName = intent.host || (slug ? host(slug) : "");
    if (st === "ready") {
      clearPaidIntentUrl();
      var btn = h("a", {
        class: "b btn pri cta",
        href: "https://" + hostName + "/",
        onclick: function (ev) {
          ev.preventDefault();
          openPaidWorkspace(hostName, intent.installId || null);
        }
      }, ["Open your workspace"]);
      var panel = h("div", { class: "panel", "aria-live": "polite" }, [
        h("h1", {}, ["Ready. Opening ", slug, "\u2026"]),
        h("div", { class: "state" }, [
          h("p", { class: "lab" }, ["Ready"]),
          h("ul", { class: "steps" }, [
            step("done", "Payment confirmed"),
            step("done", "Create your workspace"),
            step("done", "Send your welcome email")
          ])
        ])
      ]);
      shell(panel);
      if (!S.openStarted) {
        S.openStarted = true;
        openPaidWorkspace(hostName, intent.installId || null);
        S.auto = true;
        S.fbT = setTimeout(function () {
          S.fbT = null;
          if (S.view === "paid-setup" && S.auto && document.body.contains(panel)) panel.appendChild(btn);
        }, FALLBACK_MS);
      }
      return;
    }
    if (st === "failed") {
      clearPaidIntentUrl();
      shell(h("div", { class: "panel", "aria-live": "polite" }, [
        h("h1", {}, ["We couldn't set up ", slug || "your workspace"]),
        note("bad", "We couldn't finish setting up your workspace. Please contact support."),
        h("div", { class: "stack" }, [
          h("a", { class: "b btn sec", href: "mailto:" + HELP_EMAIL }, ["Email support"]),
          S.workspaces.length > 0
            ? h("button", {
                class: "b btn sec",
                type: "button",
                onclick: function () {
                  S.paidIntentId = null; S.paidIntent = null; S.step = "auto"; route();
                }
              }, ["Back to workspaces"])
            : null
        ])
      ]));
      return;
    }
    var checking = st === "checking";
    var pendingPayment = st === "payment_pending" || st === "pending_checkout" || st === "checkout_open";
    refs.live = h("div", { role: "status" });
    var heading = checking
      ? "Checking your checkout"
      : pendingPayment ? "Confirming your payment" : "Setting up " + slug;
    var leadText = checking
      ? "We're confirming your checkout status. This will update automatically."
      : pendingPayment
        ? "Your workspace will open automatically as soon as payment clears. You can safely close this tab and check back later."
        : SETUP_LEAD;
    var stepsList = checking
      ? [
          step("now", "Checking checkout status")
        ]
      : pendingPayment
        ? [
            step("done", "Address held"),
            step("now", "Confirming payment"),
            step("todo", "Creating your workspace")
          ]
        : [
            step("done", "Payment confirmed"),
            step("now", "Creating your workspace"),
            step("todo", "Sending your welcome email")
          ];
    shell(h("div", { class: "panel ld", "aria-live": "polite" }, [
      h("h1", {}, [heading]),
      h("p", { class: "lead" }, [leadText]),
      refs.live,
      h("ul", { class: "steps" }, stepsList)
    ]));
    paintLive();
  }

  // ---------- private beta (design: waitlist screens, #2096) ----------
  var NOTE_MAX = 280, NOTE_NEAR = 40;
  function viewJoin() {
    var ta = h("textarea", {
      class: "ta", id: "use", rows: "2", maxlength: String(NOTE_MAX), "aria-describedby": "use-count",
      disabled: S.joining
    });
    ta.value = S.note;
    var cnt = h("p", { class: "hp help count", id: "use-count", "aria-live": "polite" });
    function paintCount() {
      var left = NOTE_MAX - ta.value.length;
      cnt.textContent = left <= NOTE_NEAR ? left + " left" : "";
      cnt.className = "hp help count" + (left <= 0 ? " near" : "");
    }
    ta.addEventListener("input", function () { S.note = ta.value; paintCount(); });
    paintCount();
    shell(h("div", { class: "panel" }, [
      h("h1", {}, ["Open Artifacts is in private beta"]),
      h("p", { class: "lead" }, ["We're letting people in a few at a time. We'll email you when it's your turn."]),
      h("div", { class: "f field" }, [h("label", { for: "use" }, ["What would you use it for? (optional)"]), h("div", { class: "in" }, [ta]), cnt]),
      S.joinErr ? note("bad", S.joinErr) : null,
      h("div", { class: "stack" }, [h("button", { class: "b btn pri cta" + (S.joining ? " busy" : ""), type: "button", disabled: S.joining, "aria-busy": S.joining ? "true" : null, onclick: joinWaitlist },
        S.joining ? [h("span", { class: "spin", "aria-hidden": "true" }), "Joining\u2026"] : ["Join the waitlist"])]),
      whoRow()
    ]));
  }
  function joinWaitlist() {
    if (S.joining) return;
    S.joining = true; S.joinErr = ""; render();
    var note = S.note.trim();
    api("POST", "/api/v1/signup/waitlist", note ? { note: note } : {}).then(function (r) {
      S.joining = false;
      if (r.status === 200 && r.body && r.body.gate === "waitlisted") { S.gate = "waitlisted"; route(); return; }
      if (r.status === 401) { S.me = null; S.notice = NOTICES.expired; route(); return; }
      if (r.code === "invalid_state" && r.details && r.details.reason === "already_allowed") { S.gate = "allowed"; S.step = "address"; route(); return; }
      S.joinErr = "That didn't save. Try again."; render();
    }, function () {
      S.joining = false; S.joinErr = "That didn't save. Try again."; render();
    });
  }
  function viewListed() {
    shell(h("div", { class: "panel" }, [
      h("h1", {}, ["You're on the list"]),
      h("p", { class: "lead" }, ["We'll email ", h("b", {}, [S.me.email]), " when you're in. Nothing else to do for now."]),
      h("p", { class: "fine muted small" }, ["Don't want to wait? ", h("a", { class: "lk", href: "https://docs.open-artifacts.com/technical-details/self-hosting-set-up", rel: "noopener" }, ["Run it yourself, free"]), "."]),
      whoRow()
    ]));
  }

  function viewAddress() {
    var inp = h("input", {
      type: "text", id: "slug", autocomplete: "off", autocapitalize: "none",
      spellcheck: "false", placeholder: "acme", maxlength: "32",
      "aria-describedby": "slug-help", value: S.slug
    });
    inp.addEventListener("input", function () {
      S.edited = true;
      S.slug = inp.value.trim().toLowerCase();
      S.err = "";
      checkSlug();
    });
    inp.addEventListener("keydown", function (e) { if (e.key === "Enter") create(); });
    refs.inp = inp;
    refs.box = h("div", { class: "in" }, [inp, h("span", { class: "suf" }, ["." + S.cfg.appDomain])]);
    refs.help = h("p", { class: "hp help", id: "slug-help", "aria-live": "polite" });
    refs.sugg = h("div", { class: "sugg" });
    refs.chips = h("div", { class: "chips" });
    refs.err = h("div", { "aria-live": "polite" });
    refs.btn = h("button", { class: "b btn pri cta", type: "button", onclick: create }, ["Create my workspace"]);
    refs.ts = h("div", { class: "ts" });

    shell(h("div", { class: "panel" }, [
      h("h1", {}, ["Choose your address"]),
      h("p", { class: "lead" }, ["It's where you, your team and your agents will meet. You can't change it later."]),
      S.notice ? note("warn", S.notice) : null,
      h("div", { class: "f field" }, [h("label", { for: "slug" }, ["Address"]), refs.box, refs.help, refs.sugg, refs.chips]),
      refs.err, refs.ts,
      h("div", { class: "stack" }, [refs.btn]),
      whoRow(),
      h("button", { class: "lk back", type: "button", onclick: function () { S.pinnedInstallId = null; S.step = !desktop && showChooser() ? "auto" : "signin"; route(); } }, ["Back"]),
      h("p", { class: "fine muted small" }, [price()])
    ]));
    paintAvail();
    paintChips();
    paintCreate();
    mountTurnstile(paintCreate);
    inp.focus();
    loadChips();
  }

  // Suggestions: the Google Workspace domain (the sign-in's hd, which is the
  // email's domain whenever there is one; Gmail has none) and the email's
  // local part. Each is checked first; only free ones show.
  function slugify(x) {
    return String(x).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 26).replace(/-+$/, "");
  }
  function companyOf(email) {
    var d = String(email).split("@")[1] || "";
    if (/^(gmail|googlemail)\.com$/i.test(d)) return "";
    var p = d.toLowerCase().split(".");
    if (p.length >= 3 && /^(co|com|org|net|ac|gov|edu)$/.test(p[p.length - 2])) return slugify(p[p.length - 3]);
    return p.length >= 2 ? slugify(p[p.length - 2]) : "";
  }
  function candidates(email) {
    var co = companyOf(email), me = slugify(String(email).split("@")[0]);
    var base = co || me;
    var out = [];
    [co, me, base ? slugify(base) + "-team" : ""].forEach(function (c) {
      if (c && out.indexOf(c) < 0 && SLUG_RE.test(c) && c.slice(2, 4) !== "--") out.push(c);
    });
    return out;
  }
  function loadChips() {
    if (S.chipsFor === S.me.email) { prefill(); return; }
    var email = S.me.email;
    Promise.all(candidates(email).map(function (c) {
      return api("GET", "/api/v1/slugs/" + encodeURIComponent(c)).then(function (r) {
        return r.status === 200 && r.body && r.body.status === "ok" ? c : null;
      }, function () { return null; });
    })).then(function (all) {
      if (!S.me || S.me.email !== email) return;
      S.chips = all.filter(Boolean);
      S.chipsFor = email;
      prefill();
    });
  }
  function prefill() {
    if (!refs.inp) return;
    if (!S.edited && !S.slug && S.chips.length) {
      S.slug = S.chips[0]; S.avail = "ok"; S.availSlug = S.slug;
      refs.inp.value = S.slug;
    }
    paintAvail();
    paintChips();
  }
  function paintChips() {
    if (!refs.chips) return;
    refs.chips.replaceChildren();
    (S.chips || []).forEach(function (c) {
      refs.chips.appendChild(h("button", {
        type: "button", class: "chip" + (c === S.slug ? " sel" : ""), "aria-pressed": c === S.slug ? "true" : "false",
        onclick: function () { S.slug = c; refs.inp.value = c; checkSlug(); refs.inp.focus(); }
      }, [c]));
    });
  }

  var AVAIL_MSG = {
    invalid: "Use 1 to 32 letters, numbers and hyphens, not starting or ending with a hyphen.",
    reserved: "That address is reserved. Pick another."
  };

  function paintAvail() {
    if (!refs.help) return;
    var s = S.slug, a = S.avail;
    var cls = "hp help", text = "", box = "in", good = false;
    refs.sugg.replaceChildren();
    if (!s) text = "Pick the address your team will use.";
    else if (a === null || S.availSlug !== s) text = "Checking...";
    else if (a === "ok") { cls += " ok"; good = true; text = s + " is available"; }
    else if (a === "taken" || a === "cooling") {
      cls += " bad err"; box += " err";
      var base = s.slice(0, 26);
      var opts = [base + "-team", base + "-labs"];
      text = a === "cooling"
        ? host(s) + " was used recently and isn't available yet. Pick another address."
        : host(s) + " is taken.";
      opts.forEach(function (o) {
        refs.sugg.appendChild(h("button", { type: "button", onclick: function () {
          S.slug = o; refs.inp.value = o; checkSlug(); refs.inp.focus();
        } }, [o]));
      });
    } else if (a === "rate_limited") { cls += " bad err"; text = "Too many checks. Wait a moment."; }
    else if (a === "error") { cls += " bad err"; text = "Couldn't check that address. Try again."; }
    else { cls += " bad err"; box += " err"; text = AVAIL_MSG[a] || AVAIL_MSG.invalid; }
    refs.help.className = cls;
    refs.help.replaceChildren.apply(refs.help, good ? [icon("check"), text] : /\bbad\b/.test(cls) ? [icon("info"), text] : [text]);
    refs.box.className = box;
    paintChips();
    paintCreate();
  }

  var timer = null;
  function checkSlug() {
    var s = S.slug;
    S.avail = null;
    clearTimeout(timer);
    if (!s) { paintAvail(); return; }
    if (!SLUG_RE.test(s) || s.slice(2, 4) === "--") {
      S.avail = "invalid"; S.availSlug = s; paintAvail(); return;
    }
    paintAvail();
    var n = ++S.seq;
    timer = setTimeout(function () {
      api("GET", "/api/v1/slugs/" + encodeURIComponent(s)).then(function (r) {
        if (n !== S.seq) return;
        S.availSlug = s;
        if (r.status === 200 && r.body) S.avail = r.body.status;
        else if (r.code === "rate_limited") S.avail = "rate_limited";
        else if (r.status === 401) { S.me = null; S.notice = NOTICES.expired; route(); return; }
        else S.avail = "error";
        paintAvail();
      }, function () {
        if (n !== S.seq) return;
        S.availSlug = s; S.avail = "error"; paintAvail();
      });
    }, 300);
  }

  function canCreate() {
    return !!S.me && S.avail === "ok" && S.availSlug === S.slug && !S.busy &&
      (!S.cfg.turnstileSiteKey || !!S.token) && !!S.cfg.turnstileSiteKey;
  }
  function paintCreate() {
    if (!refs.btn) return;
    refs.btn.disabled = !canCreate();
    refs.btn.textContent = S.busy ? "Creating..." : "Create my workspace";
    refs.err.replaceChildren();
    var msg = S.err;
    if (S.me && !S.cfg.turnstileSiteKey) msg = "Sign-ups are temporarily unavailable. Try again later.";
    if (msg) {
      refs.err.appendChild(note("bad", msg));
    }
  }

  function mountTurnstile(onToken) {
    S.widget = null;
    var cb = onToken || paintCreate;
    if ((S.view !== "address" && S.view !== "paid-create") || !S.me || !S.cfg.turnstileSiteKey || !refs.ts) return;
    function render() {
      if (!window.turnstile || !document.body.contains(refs.ts)) return;
      S.widget = window.turnstile.render(refs.ts, {
        sitekey: S.cfg.turnstileSiteKey, action: "signup",
        callback: function (t) { S.token = t; cb(); },
        "expired-callback": function () { S.token = null; cb(); },
        "error-callback": function () { S.token = null; cb(); }
      });
    }
    if (window.turnstile) { render(); return; }
    if (document.getElementById("ts-api")) { window.__oaTs = render; return; }
    window.__oaTs = render;
    var sc = document.createElement("script");
    sc.id = "ts-api"; sc.async = true;
    sc.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__oaTsLoaded";
    document.head.appendChild(sc);
  }
  window.__oaTsLoaded = function () { if (window.__oaTs) window.__oaTs(); };

  var CREATE_ERR = {
    turnstile_failed: "The verification did not pass. Try again.",
    rate_limited: "Too many attempts. Wait a minute and try again.",
    slug_invalid: AVAIL_MSG.invalid,
    slug_reserved: AVAIL_MSG.reserved
  };

  var HELP_EMAIL = "hello@open-artifacts.com";
  var LIMIT_ERR = [
    "You already have an Open Artifacts workspace with this Google account. Need help? Email ",
    h("a", { href: "mailto:" + HELP_EMAIL }, [HELP_EMAIL]), "."
  ];

  function create() {
    if (!canCreate()) return;
    S.busy = true; S.err = ""; paintCreate();
    var slug = S.slug;
    var activeInvite = S.cfg && S.cfg.referralInvites && S.inviteCode ? S.inviteCode : null;
    api("POST", "/api/v1/installs", { requestId: rid(), slug: slug, turnstile: S.token }, activeInvite ? { "x-oa-invite-code": activeInvite } : null).then(function (r) {
      S.busy = false;
      if (r.status === 202 || r.status === 200 || r.status === 201) {
        S.inviteCode = null; try { sessionStorage.removeItem("oa_invite"); } catch (e) {}
        // A synchronous create can already be ready. Only trust the
        // committed result for this slug, and derive its host locally.
        var done = r.body && r.body.job && r.body.job.status === "done" &&
          r.body.install && r.body.install.state === "active" && r.body.install.slug === slug;
        var installId = pinnedSignupEnabled() && r.body && r.body.install && typeof r.body.install.id === "string" ? r.body.install.id : null;
        S.pinnedInstallId = installId;
        S.signup = installId
          ? { stage: done ? "ready" : "queued", slug: slug, host: host(slug), installId: installId }
          : { stage: done ? "ready" : "queued", slug: slug, host: host(slug) };
        S.view = "setup";
        S.openStarted = false; S.auto = false; clearTimeout(S.fbT); S.fbT = null;
        refs = {};
        if (done) S.opening = true;
        else { S.opening = false; startPoll(); }
        render();
        return;
      }
      resetTurnstile();
      if (r.status === 403 && r.details && r.details.reason === "not_invited") {
        if (S.inviteCode) {
          S.inviteCode = null;
          try { sessionStorage.removeItem("oa_invite"); } catch (e) {}
          S.notice = "That invite link is no longer active or couldn't be used with this account. You can join the waitlist below.";
        }
        S.gate = "waitlist";
        route();
        return;
      }
      if (r.code === "signups_closed") { S.view = "closed"; render(); return; }
      if (r.code === "signup_limit") {
        S.pinnedInstallId = null;
        loadSignup().then(function () {
          route();
          if (S.view === "address") { S.err = LIMIT_ERR; paintCreate(); }
        });
        return;
      }
      if (r.code === "slug_taken") { S.avail = r.message === "slug_cooling" ? "cooling" : "taken"; S.availSlug = slug; S.err = ""; paintAvail(); return; }
      if (r.status === 401) { S.me = null; S.notice = NOTICES.expired; route(); return; }
      S.err = CREATE_ERR[r.code] || (r.code === "forbidden" && r.message && r.message !== "forbidden" ? r.message : null) || "We couldn't create your workspace. Try again in a few minutes.";
      paintCreate();
    }, function () {
      S.busy = false; resetTurnstile();
      S.err = "We couldn't reach Open Artifacts. Check your connection and try again.";
      paintCreate();
    });
  }

  function resetTurnstile() {
    S.token = null;
    try { if (window.turnstile && S.widget !== null) window.turnstile.reset(S.widget); } catch (e) {}
  }

  function signOut() {
    S.paidCheckoutSeq += 1;
    S.paidPollSeq += 1;
    S.paidSubmitting = false;
    S.busy = false;
    stopPoll();
    return api("POST", "/auth/logout").then(function () {
      clearPaidIntentUrl();
      S.me = null; S.signup = null; S.pinnedInstallId = null; S.workspaces = []; S.canCreate = true;
      S.trialEligible = true; S.ownedCount = 0; S.paidIntentId = null; S.paidIntent = null; S.paidResume = null; S.paidNotFound = false;
      S.paidPlan = "solo"; S.paidInterval = "month"; S.paidSeats = 1; S.paidErr = ""; S.paidNotice = ""; S.paidNoticeKind = "";
      S.slug = ""; S.avail = null; S.availSlug = ""; S.token = null; S.err = ""; S.chips = []; S.chipsFor = ""; S.edited = false; S.step = "auto"; S.gate = null; S.note = ""; S.joinErr = ""; S.inviteCode = null; try { sessionStorage.removeItem("oa_invite"); } catch (e) {} route();
    });
  }
  function startOver() {
    S.signup = null; S.pinnedInstallId = null; S.slug = ""; S.avail = null; S.err = ""; S.token = null; S.step = "address"; S.edited = false;
    route();
  }

  // ---------- provisioning (design: provisioning screen) ----------
  function step(state, title, sub) {
    var cls = { done: "done", now: "on", fail: "fail", wait: "", todo: "" }[state];
    var label = { done: "Done", now: "In progress", wait: "Waiting", fail: "Failed", todo: "Not started" }[state];
    var mark = state === "done" ? icon("check") : state === "now" ? h("span", { class: "spin" }) : state === "fail" ? "!" : null;
    return h("li", { class: cls }, [
      h("span", { class: "d", "aria-hidden": "true" }, [mark]),
      h("span", {}, [
        h("span", { class: "sr" }, [label + ": "]),
        title,
        sub ? h("br") : null,
        sub ? h("span", { class: "muted" }, [sub]) : null
      ])
    ]);
  }

  function pendingLabel(g) {
    if (g.stage === "waiting_cap") return "Lots of people are signing up right now. You're in line, and it starts on its own.";
    return "Creating " + g.slug + "." + S.cfg.appDomain + "\u2026";
  }
  var SETUP_LEAD = "This usually takes about 5 minutes. You can close this tab. We'll email you when it's ready.";

  // Built once and survives status updates: only the lead line (and the
  // lost-connection notice) change in place.
  function viewLoading() {
    var g = S.signup;
    if (!refs.ld || !document.body.contains(refs.ld)) {
      refs.lab = h("p", { class: "lead", "aria-live": "polite" });
      refs.live = h("div", { role: "status" });
      refs.ld = h("div", { class: "panel ld" }, [
        h("h1", {}, ["Setting up ", g.slug]),
        refs.lab,
        refs.live,
        h("ul", { class: "steps" }, [
          step("done", "Address reserved"),
          step("now", "Creating your workspace"),
          step("todo", "Sending your welcome email")
        ])
      ]);
      shell(refs.ld);
    }
    // No wait-time line while in line for the daily cap: it starts on its own.
    refs.lab.textContent = g.stage === "waiting_cap" ? pendingLabel(g) : SETUP_LEAD;
    paintLive();
  }

  // Only carry this tab's Desktop launch across the Google round trip.
  // Never send the fragment to the signup server, broker, or workspace.
  var desktopKey = "oa-signup-desktop";
  var desktopTTL = 30 * 60 * 1000;
  var desktopTimer;
  var desktop = readDesktopLaunch();
  function desktopTimeLeft() {
    return desktop.start + desktopTTL - Date.now();
  }
  function readDesktopLaunch() {
    var hash = window.location.hash;
    var start = Date.now();
    // Reloading this history entry keeps the launch. A new web visit has no state.
    if (!hash && window.history.state && window.history.state.desktop) {
      hash = window.history.state.desktop.hash;
      start = window.history.state.desktop.start;
    }
    try {
      var saved = window.sessionStorage.getItem(desktopKey);
      window.sessionStorage.removeItem(desktopKey);
      if (!hash && saved) {
        var launch = JSON.parse(saved);
        hash = launch.hash;
        start = launch.start;
      }
    } catch (e) { /* storage unavailable: keep ordinary web signup working */ }
    var match = /^#desktop=([A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{43})$/.exec(hash);
    // Retain expired launches on reload so the user can still choose the browser.
    if (!match || !Number.isFinite(start) || start > Date.now()) return null;
    window.history.replaceState({ desktop: { hash: hash, start: start } }, "", window.location.pathname + window.location.search);
    return { hash: hash, start: start, nonce: match[1], challenge: match[2] };
  }
  function rememberDesktop() {
    if (!desktop) return;
    try { window.sessionStorage.setItem(desktopKey, JSON.stringify(desktop)); } catch (e) {}
  }

  // Bind the new workspace to the launch nonce without disclosing it in
  // OAuth state. Desktop independently checks this MAC before exchanging.
  async function desktopState(slug) {
    var encoder = new TextEncoder();
    var key = await crypto.subtle.importKey("raw", encoder.encode(desktop.nonce), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    var signature = await crypto.subtle.sign("HMAC", key, encoder.encode(slug));
    var mac = btoa(String.fromCharCode.apply(null, new Uint8Array(signature))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return mac + "." + slug;
  }

  async function openDesktop() {
    if (S.busy) return;
    if (desktopTimeLeft() <= 0) { viewDesktop(false); return; }
    S.busy = true;
    try {
      var slug = S.signup.slug;
      var origin = "https://" + host(slug);
      var state = await desktopState(slug);
      if (desktopTimeLeft() <= 0) throw new Error();
      var desktopInstallId = pinnedSignupEnabled() ? (S.pinnedInstallId || (S.signup && S.signup.installId) || null) : null;
      var r = await api("POST", "/auth/open", desktopInstallId ? { installId: desktopInstallId } : null);
      if (desktopTimeLeft() <= 0 || r.status !== 200 || !r.body || !r.body.silent) throw new Error();
      var u = new URL(r.body.url);
      if (u.origin !== origin || u.pathname !== "/auth/login/google" || u.username || u.password || u.hash || !u.searchParams.get("silent")) throw new Error();
      // Keep the existing workspace consent and one-use PKCE exchange.
      var params = new URLSearchParams({
        response_type: "code", code_challenge_method: "S256", code_challenge: desktop.challenge,
        state: state, redirect_uri: "open-artifacts://auth/callback"
      });
      u.searchParams.set("next", "/auth/desktop/authorize?" + params);
      window.location.assign(u.href);
    } catch (e) {
      viewDesktop(true);
    } finally { S.busy = false; }
  }

  function viewDesktop(help) {
    var g = S.signup, busy = g.stage !== "ready" && g.stage !== "failed", failed = g.stage === "failed";
    var remaining = desktopTimeLeft(), expired = g.stage === "ready" && remaining <= 0;
    var title = busy ? "Creating your workspace" : failed ? "Setup didn’t finish" :
      expired ? "This link has expired" : help ? "Didn’t open?" : "Your workspace is ready";
    var desc = busy ? (g.stage === "waiting_cap" ? pendingLabel(g) : "You can close this tab. We’ll email you when your workspace is ready.") :
      failed ? "We couldn’t create this workspace. The name is available again. Try signing up again or contact support." :
      expired ? "Return to Desktop and sign in again." :
      help ? "Choose Open when your browser asks. If the app is missing, install it first." :
      "Open " + g.slug + " on this computer to connect your AI apps.";
    var body = [h("h1", {}, [title]), h("p", { class: "lead" }, [desc])];
    if (busy) {
      refs.live = h("div", { role: "status" });
      body.push(h("ol", { class: "steps" }, [step("done", "Workspace name reserved"), step("now", "Setting up " + g.slug)]), refs.live);
      paintLive();
    } else if (failed) {
      body.push(h("div", { class: "stack" }, [h("button", { class: "b btn pri", onclick: startOver }, ["Try again"])]));
    } else {
      clearTimeout(desktopTimer);
      body.push(h("div", { class: "who" }, [h("b", {}, [g.slug]), h("span", { class: "muted small" }, [g.host])]));
      var acts = h("div", { class: "stack" });
      body.push(acts);
      if (!expired) {
        desktopTimer = setTimeout(function () { viewDesktop(help); }, remaining);
        acts.appendChild(h("button", { class: "b btn pri", onclick: openDesktop }, ["Open in Open Artifacts Desktop"]));
      }
      acts.appendChild(h("a", { class: expired ? "b btn pri" : "b btn sec secondary", href: "https://" + g.host + "/", onclick: openInstance }, ["Continue in browser"]));
      if (!expired && !help) body.push(h("button", { class: "lk small aside", onclick: function () { viewDesktop(true); } }, ["Didn’t open?"]));
    }
    shell(h("div", { class: "webcase" }, [h("div", { class: "panel", "aria-live": "polite" }, body)]));
    if (g.stage === "ready" && !expired && !help && !S.openStarted) {
      S.openStarted = true;
      var desktopOpenedKey = "oa-signup-desktop-opened:" + g.slug, desktopSeen = false;
      try { desktopSeen = !!window.sessionStorage.getItem(desktopOpenedKey); } catch (e) { desktopSeen = false; }
      if (!desktopSeen) {
        try { window.sessionStorage.setItem(desktopOpenedKey, "1"); } catch (e) { /* no storage: still once per page view */ }
        openDesktop();
      }
    }
  }

  function viewSetup() {
    var g = S.signup, hostName = g.host, st = g.stage;
    if (desktop && typeof g.slug === "string" && SLUG_RE.test(g.slug) && g.host === host(g.slug)) {
      viewDesktop(false);
      return;
    }
    if (st !== "ready" && st !== "failed") { viewLoading(); return; }
    var steps, label, head, body = [];
    var reserve = step("done", "Reserve your address");
    var create = "Create your workspace", email = "Send your welcome email";
    if (st === "ready") {
      label = "Ready";
      var btn = h("a", { class: "b btn pri cta", href: "https://" + hostName + "/", onclick: openInstance }, S.opening ? ["Open your workspace"] : ["Open " + hostName]);
      // Seen going from in progress to ready in this page view: "fresh", with
      // the checklist. Otherwise a returning owner whose instance is ready.
      // Either way we go in once per tab session (sessionStorage guard, so a
      // failed hand-off that reloads the page cannot loop).
      var key = "oa-signup-opened:" + hostName, seen = false;
      try { seen = !!window.sessionStorage.getItem(key); } catch (e) { seen = false; }
      var auto = S.opening || !seen;
      if (S.opening) {
        head = [h("h1", {}, ["Ready. Opening ", g.slug, "\u2026"])];
        steps = [reserve, step("done", create), step("done", email)];
      } else {
        head = [h("h1", {}, ["Log in"]),
          whoRow(),
          h("p", { class: "lead" }, ["You have ", nw(hostName), "."])];
        steps = null;
      }
      body = [];
      if (!S.openStarted) {
        S.openStarted = true;
        if (auto) {
          try { window.sessionStorage.setItem(key, "1"); } catch (e) { /* no storage: still once per page view */ }
          goToInstance(btn.href, pinnedSignupEnabled() ? (S.pinnedInstallId || g.installId) : undefined);
          S.auto = true;
          S.fbT = setTimeout(function () {
            S.fbT = null;
            if (S.view === "setup" && S.auto) document.querySelector(".panel").appendChild(btn);
          }, FALLBACK_MS);
        }
      }
      if (!auto) body = [btn];
    } else {
      label = "Something went wrong while we were building it.";
      head = [h("h1", {}, ["We couldn't set up ", g.slug])];
      steps = [reserve, step("fail", create, "This didn't finish."), step("todo", email)];
      body = [
        note("bad", "We've been alerted and will look into it. Your address isn't reserved anymore. If you have questions, email support."),
        h("div", { class: "stack" }, [
          h("a", { class: "b btn sec", href: "mailto:" + HELP_EMAIL }, ["Email support"]),
          h("button", { class: "b btn sec", type: "button", onclick: startOver }, ["Try again"])
        ])
      ];
    }
    shell(h("div", { class: "panel", "aria-live": "polite" }, head.concat(steps ? [
      h("div", { class: "state" }, [h("p", { class: "lab" }, [label]), h("ul", { class: "steps" }, steps)])
    ] : [], body)));
  }

  // POST /auth/open mints a short-lived ticket so the instance can sign the
  // owner in without a second prompt; any failure is the plain link.
  function openInstance(ev) {
    ev.preventDefault();
    goToInstance(ev.currentTarget.href, pinnedSignupEnabled() ? (S.pinnedInstallId || (S.signup && S.signup.installId)) : undefined);
  }
  function goToInstance(plain, explicitInstallId) {
    var id = pinnedSignupEnabled() ? (explicitInstallId || S.pinnedInstallId || (S.signup && S.signup.installId) || null) : null;
    api("POST", "/auth/open", id ? { installId: id } : null).then(function (r) {
      var u = r.status === 200 && r.body && typeof r.body.url === "string" ? r.body.url : plain;
      window.location.assign(u);
    }, function () { window.location.assign(plain); });
  }

  function loadWorkspaces() {
    if (!chooserEnabled()) { S.workspaces = []; S.canCreate = true; S.trialEligible = true; S.ownedCount = 0; return Promise.resolve(); }
    var activeInvite = S.cfg && S.cfg.referralInvites && S.inviteCode ? S.inviteCode : null;
    return api("GET", "/api/v1/signup/workspaces", null, activeInvite ? { "x-oa-invite-code": activeInvite } : null).then(function (r) {
      S.workspaces = r.status === 200 && r.body && Array.isArray(r.body.workspaces) ? r.body.workspaces : [];
      S.canCreate = r.status === 200 && r.body && typeof r.body.canCreate === "boolean" ? r.body.canCreate : true;
      S.trialEligible = r.status === 200 && r.body && typeof r.body.trialEligible === "boolean" ? r.body.trialEligible : true;
      S.ownedCount = r.status === 200 && r.body && typeof r.body.ownedCount === "number"
        ? r.body.ownedCount
        : S.workspaces.filter(function (w) { return !!w.owned; }).length;
    }, function () { S.workspaces = []; S.canCreate = true; S.trialEligible = true; S.ownedCount = 0; });
  }
  function loadPaidIntent(intentId) {
    if (!intentId) return Promise.resolve({ kind: "none" });
    return api("GET", "/api/v1/signup/paid-intent/" + encodeURIComponent(intentId)).then(function (r) {
      if (r.status === 401) return { kind: "unauth" };
      if (r.status === 404 || r.status === 403) return { kind: "gone" };
      if (r.status !== 200 || !r.body || typeof r.body.status !== "string") return { kind: "error" };
      return { kind: "ok", intent: r.body };
    }, function () { return { kind: "error" }; });
  }
  function handlePaidIntentGone() {
    clearPaidIntentUrl();
    S.paidIntentId = null;
    S.paidIntent = null;
    S.paidResume = null;
    if (paidMultiWorkspaceEnabled() && S.canCreate && S.trialEligible === false) {
      S.paidNotFound = false;
      S.slug = "";
      S.avail = null;
      S.availSlug = "";
      S.paidErr = "";
      S.paidNotice = PAID_NOT_FOUND_MSG;
      S.paidNoticeKind = "bad";
      S.step = "paid-create";
    } else {
      S.paidNotFound = true;
    }
  }
  function buildPaidResume(intent) {
    var validResumeTier = intent && (intent.tier === "solo" || intent.tier === "team");
    var validResumeInterval = intent && (intent.interval === "month" || intent.interval === "year");
    var validResumeSeats = intent && (intent.tier === "solo" ? true : (typeof intent.seatCount === "number" && intent.seatCount >= 1 && intent.seatCount <= MAX_TEAM_SEATS));
    return intent && intent.status === "checkout_open" && typeof intent.slug === "string" && intent.slug && validResumeTier && validResumeInterval && validResumeSeats
      ? {
          intentId: typeof intent.intentId === "string" ? intent.intentId : "",
          slug: intent.slug,
          tier: intent.tier,
          interval: intent.interval,
          seatCount: intent.tier === "team" ? intent.seatCount : 1
        }
      : null;
  }
  function prefillFromPaidIntent(intent, noticeText, noticeKind) {
    if (intent && typeof intent.slug === "string") S.slug = intent.slug;
    S.paidPlan = intent && intent.tier === "team" ? "team" : "solo";
    S.paidInterval = intent && intent.interval === "year" ? "year" : "month";
    S.paidSeats = intent && typeof intent.seatCount === "number" && intent.seatCount >= 1 && intent.seatCount <= MAX_TEAM_SEATS ? intent.seatCount : 1;
    S.paidResume = buildPaidResume(intent);
    S.avail = null;
    S.availSlug = "";
    S.paidErr = "";
    S.paidNotice = noticeText || "";
    S.paidNoticeKind = noticeText ? (noticeKind || "bad") : "";
  }
  function pollPaidOnce() {
    if (document.hidden || S.inflight || (S.view !== "paid-setup" && S.view !== "paid-create") || !S.paidIntentId) return;
    if (S.view === "paid-create" && S.paidSubmitting) return;
    S.inflight = true;
    var id = S.paidIntentId;
    var pollSeq = S.paidPollSeq;
    var before = S.paidIntent && S.paidIntent.status;
    var wasOffline = S.offline;
    loadPaidIntent(id).then(function (res) {
      if (pollSeq !== S.paidPollSeq) return;
      S.inflight = false;
      if ((S.view !== "paid-setup" && S.view !== "paid-create") || S.paidIntentId !== id) return;
      if (S.view === "paid-create" && S.paidSubmitting) return;
      if (res.kind === "unauth") {
        stopPoll(); S.me = null; S.paidIntentId = null; S.paidIntent = null; S.paidResume = null; S.offline = false;
        S.notice = NOTICES.expired; route(); return;
      }
      if (res.kind === "gone") {
        stopPoll(); S.offline = false;
        if (S.view === "paid-create") {
          clearPaidIntentUrl();
          S.paidIntentId = null; S.paidIntent = null;
          var goneResumeSlug = S.paidResume ? S.paidResume.slug : null;
          S.paidResume = null;
          S.paidNotice = PAID_NOT_FOUND_MSG;
          S.paidNoticeKind = "bad";
          paintPaidNotice();
          paintPaidAvail();
          if (goneResumeSlug && S.slug === goneResumeSlug && S.avail === "taken") checkPaidSlug(true);
          return;
        }
        handlePaidIntentGone();
        route(); return;
      }
      if (res.kind === "error") {
        S.fails = (S.fails || 0) + 1;
        if (S.view === "paid-setup" && S.fails >= 3 && !S.offline) { S.offline = true; paintLive(); }
        return;
      }
      S.paidIntent = res.intent;
      S.fails = 0;
      if (wasOffline) { S.offline = false; paintLive(); }
      var st = S.paidIntent && S.paidIntent.status;
      if (st === "cancelled" || st === "expired") {
        stopPoll();
        var terminalIntent = S.paidIntent;
        clearPaidIntentUrl();
        S.paidIntentId = null; S.paidIntent = null;
        var prevResumeSlug = S.paidResume ? S.paidResume.slug : null;
        S.paidResume = null;
        if (S.view === "paid-create") {
          S.paidNotice = PAID_CANCELLED_MSG;
          S.paidNoticeKind = "bad";
          paintPaidNotice();
          paintPaidAvail();
          if (prevResumeSlug && S.slug === prevResumeSlug && S.avail === "taken") checkPaidSlug(true);
          return;
        }
        if (paidMultiWorkspaceEnabled()) {
          prefillFromPaidIntent(terminalIntent, PAID_CANCELLED_MSG, "bad");
          S.step = "paid-create";
        } else {
          S.notice = PAID_CANCELLED_MSG;
        }
        route();
        return;
      }
      if (st === "checkout_open" || st === "pending_checkout") {
        if (S.view === "paid-create") {
          if (st === "checkout_open" && !S.paidResume) {
            S.paidResume = buildPaidResume(S.paidIntent);
            if (S.paidResume) paintPaidAvail();
          }
          return;
        }
        if (paidMultiWorkspaceEnabled()) {
          route();
          return;
        }
        if (st !== before) render();
        return;
      }
      if (S.view === "paid-create") {
        S.paidResume = null;
        S.paidNotice = "";
        S.paidNoticeKind = "";
        S.view = "paid-setup";
        S.openStarted = false; S.auto = false; clearTimeout(S.fbT); S.fbT = null;
        refs = {};
        render();
        if (st === "ready" || st === "failed") stopPoll();
        return;
      }
      if (st !== before) render();
      if (st === "ready" || st === "failed") stopPoll();
    });
  }
  function startPaidPoll() {
    clearInterval(S.poll);
    S.polling = true; S.fails = 0; S.offline = false;
    S.poll = setInterval(pollPaidOnce, 5000);
  }
  function loadSignup(pinnedId) {
    var pin = pinnedSignupEnabled() && typeof pinnedId === "string" && pinnedId ? pinnedId : null;
    var path = pin ? "/api/v1/signup?installId=" + encodeURIComponent(pin) : "/api/v1/signup";
    return api("GET", path).then(function (r) {
      if (r.status === 401) return "unauth";
      if (r.status === 200 && r.body) S.gate = r.body.gate || null;
      if (r.status === 404 || (r.status === 200 && r.body && r.body.stage === "none")) {
        if (!pin) S.signup = null;
        return "gone";
      }
      if (r.status !== 200 || !r.body) return "error";
      var bodyId = pinnedSignupEnabled() && typeof r.body.installId === "string" && r.body.installId ? r.body.installId : null;
      if (pin && bodyId !== pin) return "mismatch";
      var id = pinnedSignupEnabled() ? (bodyId || (S.signup && S.signup.slug === r.body.slug ? S.signup.installId : null)) : null;
      S.signup = id
        ? { stage: r.body.stage, slug: r.body.slug, host: r.body.host, installId: id }
        : { stage: r.body.stage, slug: r.body.slug, host: r.body.host };
      return "ok";
    }, function () { return "error"; });
  }
  function paintLive() {
    if (!refs.live) return;
    refs.live.className = S.offline ? "nt warn" : "";
    refs.live.textContent = S.offline ? "Can't reach the server. Retrying\u2026" : "";
  }
  function stopPoll() {
    clearInterval(S.poll);
    S.polling = false;
    S.inflight = false;
    S.paidPollSeq += 1;
  }
  function pollOnce() {
    if (document.hidden || S.inflight || S.view !== "setup") return;
    S.inflight = true;
    var pin = pinnedSignupEnabled() ? (S.pinnedInstallId || null) : null;
    var before = S.signup && S.signup.stage;
    var wasOffline = S.offline;
    loadSignup(pin).then(function (res) {
      S.inflight = false;
      if (S.view !== "setup") return;
      if ((pinnedSignupEnabled() ? (S.pinnedInstallId || null) : null) !== pin) return;
      if (res === "unauth") {
        stopPoll(); S.me = null; S.signup = null; S.pinnedInstallId = null; S.offline = false;
        S.notice = NOTICES.expired; route(); return;
      }
      if (res === "gone") { stopPoll(); S.signup = null; S.pinnedInstallId = null; S.offline = false; route(); return; }
      if (res === "mismatch") return;
      if (res === "error") {
        S.fails = (S.fails || 0) + 1;
        if (S.fails >= 3 && !S.offline) { S.offline = true; paintLive(); }
        return;
      }
      S.fails = 0;
      if (wasOffline) { S.offline = false; paintLive(); }
      if (S.signup.stage === "ready" && before !== "ready" && before !== "failed") S.opening = true;
      if (S.signup.stage !== before) render();
      if (S.signup.stage === "ready" || S.signup.stage === "failed") stopPoll();
    });
  }
  function startPoll() {
    clearInterval(S.poll);
    S.polling = true; S.fails = 0; S.offline = false;
    S.poll = setInterval(pollOnce, 5000);
  }
  window.addEventListener("pagehide", function () { clearTimeout(S.fbT); S.fbT = null; });
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && S.polling) {
      if (S.view === "paid-setup" || S.view === "paid-create") pollPaidOnce();
      else pollOnce();
    }
  });

  // ---------- routing ----------
  function render() {
    if (S.view === "closed") viewClosed();
    else if (S.view === "returning") viewReturning();
    else if (S.view === "choose") { if (paidMultiWorkspaceEnabled()) viewPaidChoose(); else viewChoose(); }
    else if (S.view === "paid-create") viewPaidCreate();
    else if (S.view === "paid-setup") viewPaidSetup();
    else if (S.view === "paid-not-found") viewPaidNotFound();
    else if (S.view === "setup") viewSetup();
    else if (S.view === "join") viewJoin();
    else if (S.view === "listed") viewListed();
    else if (S.view === "address") viewAddress();
    else viewSignin();
  }
  function showChooser() {
    if (paidMultiWorkspaceEnabled()) return S.workspaces.length >= 1;
    return S.workspaces.length > 1 || (S.workspaces.length === 1 && S.canCreate && pinnedSignupEnabled());
  }
  function route() {
    stopPoll();
    S.paidCheckoutSeq += 1;
    S.paidSubmitting = false;
    S.busy = false;
    clearTimeout(S.fbT); S.fbT = null; S.opening = false; S.openStarted = false; S.auto = false;
    refs = {};
    // Checkout return reconciliation (?paid_intent=...) ALWAYS runs even if
    // paidMultiWorkspace is currently off so a customer returning from checkout
    // during a flag toggle or outage still lands in their workspace.
    if (S.me && S.paidIntentId && S.paidIntent) {
      var pi = S.paidIntent;
      var st = pi.status;
      if (st === "cancelled" || st === "expired") {
        clearPaidIntentUrl();
        S.paidIntentId = null; S.paidIntent = null;
        if (paidMultiWorkspaceEnabled()) {
          prefillFromPaidIntent(pi, PAID_CANCELLED_MSG, "bad");
          S.step = "paid-create";
        } else {
          S.paidResume = null;
          S.notice = PAID_CANCELLED_MSG;
        }
      } else if (
        (st === "pending_checkout" || st === "checkout_open") &&
        paidMultiWorkspaceEnabled()
      ) {
        prefillFromPaidIntent(pi, PAID_OPEN_MSG, "info");
        S.pinnedInstallId = null;
        S.step = "paid-create";
        S.view = "paid-create";
        startPaidPoll();
        render();
        return;
      } else {
        S.view = "paid-setup";
        if (st !== "ready" && st !== "failed") startPaidPoll();
        render();
        return;
      }
    }
    if (S.me && S.paidNotFound) {
      S.view = "paid-not-found";
      render();
      return;
    }
    var inFlight = S.signup && S.signup.stage !== "ready" && S.signup.stage !== "failed";
    if (S.me && !desktop && !inFlight && paidMultiWorkspaceEnabled() && S.step === "paid-create") {
      S.pinnedInstallId = null;
      S.view = "paid-create";
    } else if (S.me && !desktop && !inFlight && showChooser() && S.step !== "address" && S.step !== "paid-create" && S.step !== "signin") {
      S.pinnedInstallId = null;
      S.view = paidMultiWorkspaceEnabled() && S.workspaces.length === 1 ? "returning" : "choose";
    } else if (S.me && S.signup && S.step !== "address" && S.step !== "paid-create") {
      S.view = "setup";
      if (S.signup.stage !== "ready" && S.signup.stage !== "failed") {
        if (pinnedSignupEnabled() && !S.pinnedInstallId && S.signup.installId) S.pinnedInstallId = S.signup.installId;
        startPoll();
      }
    } else {
      S.pinnedInstallId = null;
      if (!S.cfg.open) S.view = "closed";
      else if (S.me && S.gate === "waitlist" && !(S.cfg.referralInvites && S.inviteCode)) S.view = "join";
      else if (S.me && S.gate === "waitlisted" && !(S.cfg.referralInvites && S.inviteCode)) S.view = "listed";
      else if (S.me && S.step !== "signin" && paidMultiWorkspaceEnabled() && S.trialEligible === false && S.canCreate) S.view = "paid-create";
      else S.view = S.me && S.step !== "signin" ? "address" : "signin";
    }
    render();
  }

  function boot() {
    var q = new URLSearchParams(window.location.search);
    var inv = q.get("invite");
    if (inv) { S.inviteCode = inv; try { sessionStorage.setItem("oa_invite", inv); } catch (e) {} }
    else { try { var stored = sessionStorage.getItem("oa_invite"); if (stored) S.inviteCode = stored; } catch (e) {} }
    var pi = q.get("paid_intent");
    if (pi && PAID_INTENT_ID_RE.test(pi)) {
      S.paidIntentId = pi;
    }
    var e = q.get("error");
    if (e && NOTICES[e]) S.notice = NOTICES[e];
    if (e) {
      q.delete("error");
      var qs = q.toString();
      window.history.replaceState(window.history.state, "", qs ? "/?" + qs : "/");
    }
    fetch("/api/v1/config", { credentials: "same-origin" }).then(function (r) { return r.json(); }).then(function (cfg) {
      S.cfg = cfg;
      return api("GET", "/api/v1/me");
    }).then(function (r) {
      if (r.status === 200 && r.body && r.body.principal === "user") S.me = { email: r.body.email, csrf: r.body.csrf };
      if (!S.me) return null;
      var tasks = [loadSignup(), loadWorkspaces()];
      var paidRes = null;
      if (S.paidIntentId) {
        tasks.push(loadPaidIntent(S.paidIntentId).then(function (res) { paidRes = res; }));
      }
      return Promise.all(tasks).then(function () {
        if (!S.paidIntentId || !paidRes) return;
        if (paidRes.kind === "ok") {
          S.paidIntent = paidRes.intent;
        } else if (paidRes.kind === "unauth") {
          S.me = null;
          S.paidIntentId = null;
          S.paidIntent = null;
          S.paidResume = null;
          S.notice = NOTICES.expired;
        } else if (paidRes.kind === "gone") {
          handlePaidIntentGone();
        } else if (paidRes.kind === "error") {
          S.paidIntent = { intentId: S.paidIntentId, status: "checking", slug: "" };
        }
      });
    }).then(route, function () {
      root.replaceChildren(h("div", { class: "panel" }, [
        h("h1", {}, ["Open Artifacts"]),
        h("p", { class: "lead" }, ["We couldn't load this page. Reload to try again."])
      ]));
    });
  }
  boot();
})();
`;
