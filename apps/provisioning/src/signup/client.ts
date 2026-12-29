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
    cfg: null, me: null, signup: null, pinnedInstallId: null, workspaces: [], canCreate: true, view: "loading",
    slug: "", avail: null, availSlug: "", seq: 0,
    gate: null, token: null, busy: false, joining: false, joinErr: "", note: "", step: "auto", chips: [], chipsFor: "", err: "", notice: "", widget: null, poll: null, inviteCode: null
  };
  // How long the ready view waits before it shows "Open your instance" as a
  // fallback, when the automatic hand-off has not left the page.
  var FALLBACK_MS = 3000;
  var SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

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
    if (quietShell && quietShell.parentNode) quietShell.parentNode.removeChild(quietShell);
    quietShell = null;
    quietRoot = null;
    if (splitShell) splitShell.hidden = false;
    root.replaceChildren(panel);
  }
  function quiet(panel) {
    var tpl = document.getElementById("t-quiet");
    if (!tpl || !splitShell || !splitShell.parentNode) { shell(panel); return; }
    if (!quietShell) {
      quietShell = tpl.content.firstElementChild.cloneNode(true);
      quietRoot = quietShell.querySelector("#quiet-app");
      splitShell.parentNode.appendChild(quietShell);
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
      action,
      h("p", { class: "fine muted small" }, [price()])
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
    mountTurnstile();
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

  function mountTurnstile() {
    S.widget = null;
    if (S.view !== "address" || !S.me || !S.cfg.turnstileSiteKey || !refs.ts) return;
    function render() {
      if (!window.turnstile || !document.body.contains(refs.ts)) return;
      S.widget = window.turnstile.render(refs.ts, {
        sitekey: S.cfg.turnstileSiteKey, action: "signup",
        callback: function (t) { S.token = t; paintCreate(); },
        "expired-callback": function () { S.token = null; paintCreate(); },
        "error-callback": function () { S.token = null; paintCreate(); }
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
    return api("POST", "/auth/logout").then(function () {
      S.me = null; S.signup = null; S.pinnedInstallId = null; S.workspaces = []; S.canCreate = true; S.slug = ""; S.avail = null; S.token = null; S.err = ""; S.chips = []; S.chipsFor = ""; S.edited = false; S.step = "auto"; S.gate = null; S.note = ""; S.joinErr = ""; S.inviteCode = null; try { sessionStorage.removeItem("oa_invite"); } catch (e) {} route();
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
    if (!chooserEnabled()) { S.workspaces = []; S.canCreate = true; return Promise.resolve(); }
    var activeInvite = S.cfg && S.cfg.referralInvites && S.inviteCode ? S.inviteCode : null;
    return api("GET", "/api/v1/signup/workspaces", null, activeInvite ? { "x-oa-invite-code": activeInvite } : null).then(function (r) {
      S.workspaces = r.status === 200 && r.body && Array.isArray(r.body.workspaces) ? r.body.workspaces : [];
      S.canCreate = r.status === 200 && r.body && typeof r.body.canCreate === "boolean" ? r.body.canCreate : true;
    }, function () { S.workspaces = []; S.canCreate = true; });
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
  function stopPoll() { clearInterval(S.poll); S.polling = false; }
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
    if (!document.hidden && S.polling) pollOnce();
  });

  // ---------- routing ----------
  function render() {
    if (S.view === "closed") viewClosed();
    else if (S.view === "choose") viewChoose();
    else if (S.view === "setup") viewSetup();
    else if (S.view === "join") viewJoin();
    else if (S.view === "listed") viewListed();
    else if (S.view === "address") viewAddress();
    else viewSignin();
  }
  function showChooser() {
    return S.workspaces.length > 1 || (S.workspaces.length === 1 && S.canCreate && pinnedSignupEnabled());
  }
  function route() {
    stopPoll();
    clearTimeout(S.fbT); S.fbT = null; S.opening = false; S.openStarted = false; S.auto = false;
    refs = {};
    var inFlight = S.signup && S.signup.stage !== "ready" && S.signup.stage !== "failed";
    if (S.me && !desktop && !inFlight && showChooser() && S.step !== "address" && S.step !== "signin") {
      S.pinnedInstallId = null;
      S.view = "choose";
    } else if (S.me && S.signup && S.step !== "address") {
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
      else S.view = S.me && S.step !== "signin" ? "address" : "signin";
    }
    render();
  }

  function boot() {
    var q = new URLSearchParams(window.location.search);
    var inv = q.get("invite");
    if (inv) { S.inviteCode = inv; try { sessionStorage.setItem("oa_invite", inv); } catch (e) {} }
    else { try { var stored = sessionStorage.getItem("oa_invite"); if (stored) S.inviteCode = stored; } catch (e) {} }
    var e = q.get("error");
    if (e && NOTICES[e]) S.notice = NOTICES[e];
    if (e) window.history.replaceState(window.history.state, "", S.inviteCode ? "/?invite=" + encodeURIComponent(S.inviteCode) : "/");
    fetch("/api/v1/config", { credentials: "same-origin" }).then(function (r) { return r.json(); }).then(function (cfg) {
      S.cfg = cfg;
      return api("GET", "/api/v1/me");
    }).then(function (r) {
      if (r.status === 200 && r.body && r.body.principal === "user") S.me = { email: r.body.email, csrf: r.body.csrf };
      return S.me ? Promise.all([loadSignup(), loadWorkspaces()]) : null;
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
