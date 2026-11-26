/*
 * Tasks → Pickups. The admin's /tasks-new section lists every store task type
 * except the click-&-collect "Ready for pickup" tasks the Tasks app shows.
 * We add a purple (= EVA Buddy, not native) "Pickups" entry to the Tasks
 * sidebar that renders, in EVA's own page/card/table markup:
 *
 *   list    ListReservationPickupTasks for the selected store (OU from the
 *           bottom-left picker, read from localStorage.evaRequestedOrganizationUnitID)
 *           + GetOrder per task for customer / open balance (read-only).
 *   detail  read-only order summary until the user presses Start pickup, then
 *           StartReservationPickupTask → line sections (ready / received /
 *           shipped / ordered), VerifyCustomer (scanned QR or typed code, via
 *           ParseBarcode) or ForceVerifyCustomer (manual), and finally
 *           CompleteReservationPickupTask — each behind an inline confirm.
 *
 * The view lives at <current tasks path>#eva-buddy-pickups so it survives a
 * reload; any native navigation (new path, no hash) closes it.
 */
(() => {
  const EB = globalThis.__evaBuddy;
  if (!EB) return;
  const { escapeHtml, pickupLineSections, findVerificationCode, describeDeadline } = EBPure;

  const HASH = "#eva-buddy-pickups";
  const NAV_ID = "eva-pickups-nav";
  const VIEW_ID = "eva-pickups-view";
  const ROOT_CLASS = "eva-pickups-on";
  const COL_ATTR = "data-eva-pu-col";
  const PAGE_LIMIT = 100;
  const MAX_PAGES = 10;
  const ORDER_CONCURRENCY = 4;
  const COUNT_REFRESH_MS = 120000;
  const PRODUCT_PROPERTIES = ["display_value", "primary_image"];
  const ICON = (id, cls) =>
    '<svg class="' + (cls || "h-4 w-4 fill-current text-current") + '"><use href="/icons/icon-defs.svg#' + id + '"></use></svg>';

  // ---------------------------------------------------------------
  // Page / store context
  // ---------------------------------------------------------------
  const onTasksPage = () => /^\/tasks-new(\/|$)/.test(location.pathname);
  const isActive = () => onTasksPage() && location.hash === HASH;

  const currentOuId = () => {
    let id = null;
    try { id = localStorage.getItem("evaRequestedOrganizationUnitID"); } catch (_) {}
    if (id) return String(id);
    const h = EB.getAuthHeaders() || {};
    const k = Object.keys(h).find((x) => /^eva-requested-organizationunitid$/i.test(x));
    return k && h[k] ? String(h[k]) : null;
  };

  const currentOuName = () => {
    for (const b of document.querySelectorAll("button")) {
      if (EB.isOwnUi(b)) continue;
      const t = (b.textContent || "").replace(/\s+/g, " ").trim();
      const m = t.match(/^Organization unit\s*(.+)$/i);
      if (m) return m[1].trim();
    }
    return null;
  };

  // Every call runs in the selected store. Override the harvested header in
  // its own casing — adding a second, differently-cased key would make fetch
  // join both values ("1, 5705").
  const call = (endpoint, body) => {
    const ou = currentOuId();
    const extra = {};
    if (ou) {
      const h = EB.getAuthHeaders() || {};
      const k = Object.keys(h).find((x) => /^eva-requested-organizationunitid$/i.test(x)) ||
        "eva-requested-organizationunitid";
      extra[k] = ou;
    }
    return EB.evaApiCall(endpoint, body, extra, { timeoutMs: 20000 });
  };

  const ok = (res) => (res && res.status >= 200 && res.status < 300 && res.data && !res.data.Error) ? res.data : null;
  const apiError = (res) => {
    const d = res && res.data;
    const e = d && d.Error;
    if (res && res.error === "no-auth") return "EVA hasn't made an API call yet on this page — wait a second and try again.";
    return String((e && (e.Message || e.Code || e.Type)) || (d && (d.Message || d.message)) ||
      (res && res.error) || (res && res.status ? "HTTP " + res.status : "Unknown API error"));
  };

  const fmtDate = (v) => {
    const ms = Date.parse(String(v || ""));
    if (!Number.isFinite(ms)) return "—";
    return new Date(ms).toLocaleString(undefined, { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  };
  const fmtDay = (v) => {
    const ms = Date.parse(String(v || ""));
    return Number.isFinite(ms) ? new Date(ms).toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" }) : "—";
  };
  const fmtMoney = (amount, currency) => {
    if (typeof amount !== "number") return "—";
    try { return new Intl.NumberFormat(undefined, { style: "currency", currency: currency || "EUR" }).format(amount); }
    catch (_) { return amount.toFixed(2) + (currency ? " " + currency : ""); }
  };

  // ---------------------------------------------------------------
  // State
  // ---------------------------------------------------------------
  const state = {
    ou: null,            // OU the list below belongs to
    loading: false,
    error: null,
    tasks: [],
    loadedAt: null,
    count: null,         // sidebar badge (null = unknown)
    countAt: 0,
    detail: null,        // see openDetail()
  };
  const orders = new Map(); // OrderID → { loading, root, order, error }
  let loadSeq = 0;

  const taskOrderId = (t) => (t && t.Data && t.Data.OrderID != null) ? String(t.Data.OrderID) : "";
  const userName = (u) => u ? (u.FullName || [u.FirstName, u.LastName].filter(Boolean).join(" ") || u.EmailAddress || ("User " + u.ID)) : "";

  let pendingLoad = false;
  async function loadTasks() {
    if (!EB.getAuthHeaders()) { pendingLoad = true; state.loading = true; render(); return; }
    pendingLoad = false;
    const seq = ++loadSeq;
    const ou = currentOuId();
    state.loading = true;
    state.error = null;
    render();
    const all = [];
    let pageToken = null;
    let error = null;
    for (let i = 0; i < MAX_PAGES; i++) {
      const body = pageToken ? { PageToken: pageToken } : { InitialPageConfig: { Limit: PAGE_LIMIT } };
      const res = await call("ListReservationPickupTasks", body);
      if (seq !== loadSeq) return;
      const val = ok(res);
      if (!val) { error = apiError(res); break; }
      all.push(...(Array.isArray(val.Results) ? val.Results : []));
      pageToken = val.NextPageToken;
      if (!pageToken) break;
    }
    all.sort((a, b) => (Date.parse(a.CreationTime) || 0) - (Date.parse(b.CreationTime) || 0));
    state.ou = ou;
    state.loading = false;
    state.error = error;
    if (!error) {
      state.tasks = all;
      state.count = all.length;
      state.countAt = Date.now();
    }
    state.loadedAt = new Date();
    render();
    renderNav();
    if (!error) enrichOrders(all.map(taskOrderId).filter(Boolean));
  }

  // Count-only refresh for the sidebar badge (first page is enough to tell
  // "none" from "some"; exact when ≤ PAGE_LIMIT).
  async function refreshCount() {
    const ou = currentOuId();
    if (!ou || !EB.getAuthHeaders()) return;
    state.countAt = Date.now();
    const res = await call("ListReservationPickupTasks", { InitialPageConfig: { Limit: PAGE_LIMIT } });
    if (currentOuId() !== ou) return;
    const val = ok(res);
    if (!val) return;
    const n = Array.isArray(val.Results) ? val.Results.length : 0;
    state.count = val.NextPageToken ? Math.max(n, PAGE_LIMIT) + "+" : n;
    renderNav();
  }

  async function fetchOrder(id) {
    let entry = orders.get(id);
    if (entry && (entry.loading || entry.order)) return entry;
    entry = { loading: true };
    orders.set(id, entry);
    const res = await call("GetOrder", { OrderID: id });
    const val = ok(res);
    entry.loading = false;
    if (val && val.Result) { entry.root = val; entry.order = val.Result; }
    else entry.error = apiError(res);
    return entry;
  }

  async function enrichOrders(ids) {
    const queue = ids.filter((id) => !orders.has(id) || orders.get(id).error);
    let rendering = null;
    const scheduleRender = () => {
      if (rendering) return;
      rendering = setTimeout(() => { rendering = null; render(); }, 150);
    };
    const worker = async () => {
      while (queue.length) {
        const id = queue.shift();
        await fetchOrder(id);
        scheduleRender();
      }
    };
    await Promise.all(Array.from({ length: Math.min(ORDER_CONCURRENCY, queue.length) }, worker));
  }

  // ---------------------------------------------------------------
  // Navigation
  // ---------------------------------------------------------------
  const openView = () => {
    if (isActive()) { state.detail = null; render(); return; }
    history.pushState(history.state, "", location.pathname + location.search + HASH);
  };

  // Clicking our own sidebar entry while on another native entry only changes
  // the hash; clicking a native entry while we're open navigates (new path, no
  // hash) — or, for the *current* native page, React Router pushes the same
  // path without our hash. Either way isActive() flips and the tick tears down.
  document.addEventListener("click", (e) => {
    const a = e.target && e.target.closest && e.target.closest("a");
    if (!a) return;
    if (a.id !== NAV_ID) {
      // A native sidebar entry for the page we're already on is a no-op for
      // React Router, so drop our hash ourselves and let the click proceed.
      if (isActive() && /^\/tasks-new(\/|$)/.test(a.getAttribute("href") || "") && !EB.isOwnUi(a)) {
        history.replaceState(history.state, "", location.pathname + location.search);
        state.detail = null;
        render();
      }
      return;
    }
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    openView();
  }, true);

  // ---------------------------------------------------------------
  // Sidebar entry
  // ---------------------------------------------------------------
  const findNativeNavAnchor = () =>
    document.querySelector('a[data-sentry-component="MenuItemLink"][href="/tasks-new/reservations"]') ||
    document.querySelector('a[href="/tasks-new/reservations"]') ||
    Array.from(document.querySelectorAll('a[href^="/tasks-new/"]')).filter((a) => a.id !== NAV_ID).pop() || null;

  function renderNav() {
    if (!onTasksPage()) { document.getElementById(NAV_ID)?.remove(); return; }
    const ref = findNativeNavAnchor();
    if (!ref || !ref.parentElement) return;
    let a = document.getElementById(NAV_ID);
    if (!a || a.parentElement !== ref.parentElement) {
      a?.remove();
      a = document.createElement("a");
      a.id = NAV_ID;
      a.setAttribute("data-eva-buddy", "pickups");
      a.title = "Pickups — added by EVA Buddy (not part of EVA)";
      ref.insertAdjacentElement("afterend", a);
    }
    // EVA's own link classes, minus the active-state ones; active colours are ours.
    const cls = (ref.className || "").split(/\s+/)
      .filter((c) => c && c !== "bg-action-default" && c !== "text-inverted").join(" ");
    const want = cls + (isActive() ? " is-active" : "");
    if (a.className !== want) a.className = want;
    const href = location.pathname + location.search + HASH;
    if (a.getAttribute("href") !== href) a.setAttribute("href", href);

    let badge = "";
    if (state.count === 0) {
      badge = '<div class="absolute -right-1.5 -top-1.5 flex h-[13px] items-center justify-center rounded-full  text-center font-sans text-sm text-inverted  w-[13px] bg-indication-green">' +
        ICON("checkmark") + "</div>";
    } else if (state.count != null) {
      badge = '<div class="eva-pu-badge">' + escapeHtml(state.count) + "</div>";
    }
    const html =
      '<div class="flex items-center"><div class="text-current relative flex items-center justify-center">' +
        badge + ICON("shopping-bag-filled") +
      '</div><span class="truncate pl-2">Pickups</span></div>';
    if (a.__evaHtml !== html) { a.innerHTML = html; a.__evaHtml = html; }
  }

  // ---------------------------------------------------------------
  // View mounting
  // ---------------------------------------------------------------
  const findContentColumn = () => {
    const marked = document.querySelector("[" + COL_ATTR + "]");
    if (marked && marked.isConnected && marked.querySelector(":scope > main, :scope > header")) return marked;
    const h1 = Array.from(document.querySelectorAll("header h1")).find((h) => !EB.isOwnUi(h));
    const col = h1 && h1.closest("header") && h1.closest("header").parentElement;
    if (col) col.setAttribute(COL_ATTR, "");
    return col || null;
  };

  function ensureView() {
    const active = isActive();
    document.documentElement.classList.toggle(ROOT_CLASS, active);
    if (!active) {
      document.getElementById(VIEW_ID)?.remove();
      return null;
    }
    const col = findContentColumn();
    if (!col) return null;
    let view = document.getElementById(VIEW_ID);
    if (!view || view.parentElement !== col) {
      view?.remove();
      view = document.createElement("div");
      view.id = VIEW_ID;
      view.setAttribute("data-eva-buddy", "pickups");
      view.className = "flex flex-1 flex-col";
      col.prepend(view);
      view.addEventListener("click", onViewClick);
      view.addEventListener("keydown", onViewKey);
      view.addEventListener("input", onViewInput);
      view.__evaHtml = null;
    }
    return view;
  }

  // ---------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------
  const BTN_OUTLINE = "relative outline-hidden font-normal rounded-sm flex justify-center items-center font-sans transition-colors duration-150 ease-in-out text-base box-border bg-transparent border solid border-default text-primary hover:bg-overlay-subtle hover:border-hover w-fit eva-pu-btn";
  const btn = (action, label, opts) => {
    const o = opts || {};
    return '<button type="button" data-action="' + action + '"' + (o.disabled ? " disabled" : "") +
      ' class="' + (o.primary ? "eva-pu-btn eva-pu-btn-primary" : BTN_OUTLINE) + (o.cls ? " " + o.cls : "") + '"' +
      (o.title ? ' title="' + escapeHtml(o.title) + '"' : "") + ">" + o.icon + escapeHtml(label) + "</button>";
  };

  const header = (title, opts) => {
    const o = opts || {};
    return '<header class="sticky top-0 left-0 z-30 flex items-center justify-between gap-2 p-4 min-h-[70px] w-full">' +
      '<div class="flex items-center gap-x-2 pe-2">' +
        (o.back ? btn("back", "", { icon: "←", title: "Back to pickups", cls: "eva-pu-back" }) : "") +
        '<h1 class="text-primary text-3xl font-bold truncate">' + escapeHtml(title) + "</h1>" +
        '<span class="eva-pu-chip" title="Not part of EVA — added by the EVA Buddy extension">EVA Buddy</span>' +
      "</div>" +
      '<div class="flex items-center gap-2">' + (o.right || "") + "</div>" +
    "</header>";
  };

  const card = (title, body, right) =>
    '<div class="rounded-lg w-full bg-surface-primary">' +
      '<div class="flex flex-col rounded-t-lg bg-surface-primary"><div class="p-4 flex justify-between items-start gap-2">' +
        '<div class="flex gap-2.5 h-8 items-center overflow-hidden truncate"><h2 class="text-primary text-2xl font-semibold truncate">' + escapeHtml(title) + "</h2></div>" +
        '<div class="flex items-center justify-end gap-2">' + (right || "") + "</div>" +
      "</div></div>" + body +
    "</div>";

  const th = (label) =>
    '<th class="group py-4 text-left align-top font-medium text-primary bg-surface-primary"><div class="inline-flex w-full flex-1 gap-2 border-e border-solid border-default px-4 transition-colors group-last:border-e-0 justify-start font-semibold">' +
    escapeHtml(label) + "</div></th>";

  const emptyState = (title, text, icon) =>
    '<div class="flex h-full items-center eva-pu-empty"><div class="flex flex-1 flex-col items-center justify-center ">' +
      ICON(icon || "done", "fill-current mb-4 h-6 w-6 text-secondary") +
      '<h2 class="text-primary text-2xl font-semibold mb-2.5">' + escapeHtml(title) + "</h2>" +
      '<span class="text-secondary text-base text-center">' + escapeHtml(text) + "</span>" +
    "</div></div>";

  const deadlineHtml = (deadline) => {
    const d = describeDeadline(deadline);
    if (!d) return '<span class="text-secondary">—</span>';
    return '<span class="' + (d.overdue ? "eva-pu-overdue" : "") + '" title="' + escapeHtml(fmtDate(deadline)) + '">' +
      escapeHtml(d.overdue ? "Expired " + d.text : d.text) + "</span>";
  };

  const customerOf = (entry) => {
    const c = entry && entry.order && entry.order.Customer;
    return c ? (c.FullName || [c.FirstName, c.LastName].filter(Boolean).join(" ") || c.EmailAddress || "") : "";
  };

  function renderList() {
    const store = currentOuName();
    const right = btn("refresh", state.loading ? "Refreshing…" : "Refresh", { icon: "↻ ", disabled: state.loading });
    let body;
    if (state.error) {
      body = '<div class="eva-pu-msg eva-pu-msg-error">Could not load pickups: ' + escapeHtml(state.error) + "</div>";
    } else if (state.loading && !state.tasks.length) {
      body = '<div class="eva-pu-msg">Loading pickups…</div>';
    } else if (!state.tasks.length) {
      body = emptyState("Done", "There are no pickups ready for this store. Please ensure you have selected the correct store in the left panel.");
    } else {
      const rows = state.tasks.map((t) => {
        const oid = taskOrderId(t);
        const entry = orders.get(oid);
        const cust = entry && entry.loading ? '<span class="text-secondary">…</span>' :
          escapeHtml(customerOf(entry) || "—");
        const open = entry && entry.root && typeof entry.root.OpenAmount === "number" && entry.root.OpenAmount > 0.004
          ? ' <span class="eva-pu-pill eva-pu-pill-warn" title="Open balance — payment needed before pickup">Open ' +
            escapeHtml(fmtMoney(entry.root.OpenAmount, entry.order && entry.order.CurrencyID)) + "</span>"
          : "";
        const status = t.StartTime
          ? '<span class="eva-pu-pill">Started' + (t.User ? " · " + escapeHtml(userName(t.User)) : "") + "</span>"
          : '<span class="eva-pu-pill eva-pu-pill-ok">Ready</span>';
        return '<tr class="eva-pu-row" data-action="open" data-task="' + escapeHtml(t.ID) + '">' +
          '<td><a class="eva-pu-link" href="/orders/orders/' + encodeURIComponent(oid) + '" data-stop="1">' + escapeHtml(oid || "—") + "</a>" + open + "</td>" +
          "<td>" + cust + "</td>" +
          "<td>" + escapeHtml(fmtDate(t.CreationTime)) + "</td>" +
          "<td>" + deadlineHtml(t.Deadline) + "</td>" +
          "<td>" + status + (t.IsUrgent ? ' <span class="eva-pu-pill eva-pu-pill-warn">Urgent</span>' : "") + "</td>" +
          '<td class="eva-pu-actions">' + btn("open", "Open", { primary: true, icon: "" }) + "</td>" +
        "</tr>";
      }).join("");
      body = '<div class="relative flex flex-col"><div class="overflow-x-auto"><table class="relative w-full caption-top text-base eva-pu-table">' +
        "<thead><tr>" + th("Order") + th("Customer") + th("Created") + th("Expires") + th("Status") + th("") + "</tr></thead>" +
        "<tbody>" + rows + "</tbody></table></div></div>";
    }
    const sub = '<span class="text-secondary text-base">' +
      escapeHtml((store ? store : "No store selected") + (state.tasks.length && !state.error ? " · " + state.tasks.length + " ready" : "")) +
      "</span>";
    return header("Pickups", { right }) +
      '<main class="flex-1 outline-none"><div class="flex min-h-full flex-col gap-4 p-4 pt-0">' +
        card("Ready for pickup", body, sub) +
      "</div></main>";
  }

  function renderDetail() {
    const d = state.detail;
    const t = d.task;
    const oid = taskOrderId(t);
    const entry = orders.get(oid);
    const order = entry && entry.order;
    const root = entry && entry.root;
    const c = order && order.Customer;
    const currency = order && order.CurrencyID;
    const openAmount = root && typeof root.OpenAmount === "number" ? root.OpenAmount : null;
    const hasOpen = openAmount != null && openAmount > 0.004;

    const field = (label, value) =>
      '<div class="eva-pu-field"><div class="text-secondary eva-pu-label">' + escapeHtml(label) + '</div><div class="text-primary">' + value + "</div></div>";
    const summary =
      '<div class="eva-pu-grid">' +
        field("Order", '<a class="eva-pu-link" href="/orders/orders/' + encodeURIComponent(oid) + '">' + escapeHtml(oid) + "</a>" +
          (order && order.BackendID ? ' <span class="text-secondary">(' + escapeHtml(order.BackendID) + ")</span>" : "")) +
        field("Customer", entry && entry.loading ? "…" :
          c ? escapeHtml(customerOf(entry) || "—") +
            (c.EmailAddress ? '<div class="text-secondary">' + escapeHtml(c.EmailAddress) + "</div>" : "") +
            (c.PhoneNumber ? '<div class="text-secondary">' + escapeHtml(c.PhoneNumber) + "</div>" : "")
          : (entry && entry.error ? '<span class="eva-pu-overdue">' + escapeHtml(entry.error) + "</span>" : "—")) +
        field("Expires", deadlineHtml(t.Deadline) + '<div class="text-secondary">' + escapeHtml(fmtDate(t.Deadline)) + "</div>") +
        field("Order total", order ? escapeHtml(fmtMoney(root.TotalAmountInTax != null ? root.TotalAmountInTax : order.TotalAmountInTax, currency)) : "…") +
        field("Open balance", openAmount == null ? "…" :
          '<span class="' + (hasOpen ? "eva-pu-overdue" : "") + '">' + escapeHtml(fmtMoney(openAmount, currency)) + "</span>") +
        field("Task", escapeHtml(t.ID) + (t.User ? '<div class="text-secondary">Assigned to ' + escapeHtml(userName(t.User)) + "</div>" : "")) +
      "</div>" +
      (hasOpen ? '<div class="eva-pu-msg eva-pu-msg-warn">This order still has an open balance of ' + escapeHtml(fmtMoney(openAmount, currency)) +
        ". In the Tasks app this is paid via <em>Open in Checkout App</em> before the pickup is completed.</div>" : "");

    // Lines: after Start we have the real pickup sections; before, a read-only
    // preview of the order's product lines.
    let lines;
    if (d.start) {
      const sections = pickupLineSections(d.start);
      lines = sections.length ? sections.map((s) =>
        '<div class="eva-pu-section"><div class="eva-pu-section-title text-primary">' + escapeHtml(s.title) +
          ' <span class="text-secondary">(' + s.lines.length + ")</span></div>" +
          s.lines.map((l) => {
            const note = typeof l.note === "string" ? l.note :
              l.note && l.note.expected ? "Expected to arrive on " + fmtDay(l.note.expected) :
              l.note && l.note.pickedUp ? "Picked up " + fmtDate(l.note.pickedUp) : "";
            return '<div class="eva-pu-line eva-pu-line-' + s.key + '">' +
              '<div class="eva-pu-qty">' + (l.qty != null ? escapeHtml(l.qty) + "×" : "") + "</div>" +
              '<div class="eva-pu-line-main"><div class="text-primary">' + escapeHtml(l.name) + "</div>" +
                '<div class="text-secondary">' + escapeHtml([l.sku, note].filter(Boolean).join(" · ")) + "</div></div>" +
            "</div>";
          }).join("") +
        "</div>").join("") : '<div class="eva-pu-msg">No order lines returned for this pickup.</div>';
    } else if (order && Array.isArray(order.Lines)) {
      const product = order.Lines.filter((l) => l && l.ProductID && !l.IsCancelled);
      lines = '<div class="eva-pu-msg">Preview from the order. Start the pickup to see which lines are actually reserved.</div>' +
        product.map((l) =>
          '<div class="eva-pu-line"><div class="eva-pu-qty">' + escapeHtml(l.QuantityOrdered != null ? l.QuantityOrdered + "×" : "") + "</div>" +
          '<div class="eva-pu-line-main"><div class="text-primary">' + escapeHtml(l.Description || l.ProductID) + "</div>" +
          '<div class="text-secondary">' + escapeHtml("Reserved " + (l.QuantityReserved || 0) + (l.QuantityShipped ? " · shipped " + l.QuantityShipped : "")) + "</div></div></div>"
        ).join("");
    } else {
      lines = '<div class="eva-pu-msg">' + (entry && entry.loading ? "Loading order…" : "Order details unavailable.") + "</div>";
    }

    // Steps
    const readyCount = d.start ? (pickupLineSections(d.start).find((s) => s.key === "ready") || { lines: [] }).lines.length : 0;
    const busy = !!d.busy;
    let steps = "";
    if (d.completed) {
      steps = '<div class="eva-pu-msg eva-pu-msg-ok">Pickup completed. Receipts can be printed or emailed from ' +
        '<a class="eva-pu-link" href="/orders/orders/' + encodeURIComponent(oid) + '">the order</a>.</div>' +
        '<div class="eva-pu-step-actions">' + btn("back", "Back to pickups", { primary: true, icon: "" }) + "</div>";
    } else {
      const stepRow = (n, title, done, content) =>
        '<div class="eva-pu-step' + (done ? " is-done" : "") + '"><div class="eva-pu-step-num">' + (done ? "✓" : n) + "</div>" +
        '<div class="eva-pu-step-body"><div class="text-primary eva-pu-step-title">' + escapeHtml(title) + "</div>" + content + "</div></div>";

      const s1 = d.start
        ? '<div class="text-secondary">Started — task is assigned to you.</div>'
        : '<div class="text-secondary">Starts the task and assigns it to you, like opening it in the Tasks app.</div>' +
          '<div class="eva-pu-step-actions">' + btn("start", busy && d.busy === "start" ? "Starting…" : "Start pickup", { primary: true, icon: "", disabled: busy }) + "</div>";

      let s2;
      if (d.verified) {
        s2 = '<div class="text-secondary">Customer verified' + (d.verifiedHow ? " (" + escapeHtml(d.verifiedHow) + ")" : "") + ".</div>";
      } else if (!d.start) {
        s2 = '<div class="text-secondary">Scan the customer\'s QR code or verify manually.</div>';
      } else if (d.confirm === "force") {
        s2 = '<div class="eva-pu-confirm">Verify <strong>' + escapeHtml(customerOf(entry) || "the customer") +
          "</strong> without a QR code? Only do this after checking their identity." +
          '<div class="eva-pu-step-actions">' + btn("force-confirm", busy ? "Verifying…" : "Yes, verify manually", { primary: true, icon: "", disabled: busy }) +
          btn("cancel-confirm", "Cancel", { icon: "", disabled: busy }) + "</div></div>";
      } else {
        s2 = '<div class="text-secondary">Scan the customer\'s QR code (a hand scanner types into the field) or type their verification code.</div>' +
          '<div class="eva-pu-step-actions">' +
            '<input type="text" class="eva-pu-input" data-field="code" placeholder="Scan or type verification code" autocomplete="off" value="' + escapeHtml(d.code || "") + '"' + (busy ? " disabled" : "") + ">" +
            btn("verify", busy && d.busy === "verify" ? "Verifying…" : "Verify", { primary: true, icon: "", disabled: busy || !(d.code || "").trim() }) +
            btn("force", "Verify manually", { icon: "", disabled: busy }) +
          "</div>";
      }

      let s3;
      if (!d.start || !d.verified) {
        s3 = '<div class="text-secondary">Available once the customer is verified.</div>';
      } else if (d.confirm === "complete") {
        s3 = '<div class="eva-pu-confirm">Hand over ' + readyCount + " ready line" + (readyCount === 1 ? "" : "s") + " to <strong>" +
          escapeHtml(customerOf(entry) || "the customer") + "</strong> and complete the pickup?" +
          (hasOpen ? ' <span class="eva-pu-overdue">The order still has an open balance of ' + escapeHtml(fmtMoney(openAmount, currency)) + ".</span>" : "") +
          '<div class="eva-pu-step-actions">' + btn("complete-confirm", busy ? "Completing…" : "Yes, complete pickup", { primary: true, icon: "", disabled: busy }) +
          btn("cancel-confirm", "Cancel", { icon: "", disabled: busy }) + "</div></div>";
      } else {
        s3 = (readyCount ? "" : '<div class="eva-pu-msg eva-pu-msg-warn">Nothing is reserved for pickup yet on this order.</div>') +
          '<div class="eva-pu-step-actions">' + btn("complete", "Complete pickup", { primary: true, icon: "", disabled: busy || !readyCount }) + "</div>";
      }

      steps = stepRow(1, "Start pickup", !!d.start, s1) +
        stepRow(2, "Verify customer", !!d.verified, s2) +
        stepRow(3, "Complete pickup", false, s3);
    }

    const err = d.error ? '<div class="eva-pu-msg eva-pu-msg-error">' + escapeHtml(d.error) + "</div>" : "";
    return header("Pickup · " + oid, { back: true, right: '<span class="text-secondary text-base">' + escapeHtml(currentOuName() || "") + "</span>" }) +
      '<main class="flex-1 outline-none"><div class="flex min-h-full flex-col gap-4 p-4 pt-0">' +
        card("Order", '<div class="eva-pu-pad">' + summary + "</div>") +
        card("Complete pickup", '<div class="eva-pu-pad">' + err + steps + "</div>") +
        card(d.start ? "Order lines" : "Order lines (preview)", '<div class="eva-pu-pad">' + lines + "</div>") +
      "</div></main>";
  }

  function render() {
    const view = ensureView();
    renderNav();
    if (!view) return;
    const html = state.detail ? renderDetail() : renderList();
    if (view.__evaHtml === html) return;
    // Keep the verification field's focus/caret across async re-renders.
    const focused = document.activeElement && view.contains(document.activeElement) && document.activeElement.matches("input")
      ? { field: document.activeElement.getAttribute("data-field"), start: document.activeElement.selectionStart, end: document.activeElement.selectionEnd }
      : null;
    view.innerHTML = html;
    view.__evaHtml = html;
    if (focused) {
      const input = view.querySelector('input[data-field="' + focused.field + '"]');
      if (input && !input.disabled) {
        input.focus();
        try { input.setSelectionRange(focused.start, focused.end); } catch (_) {}
      }
    }
  }

  // ---------------------------------------------------------------
  // Detail actions
  // ---------------------------------------------------------------
  function openDetail(taskId) {
    const task = state.tasks.find((t) => String(t.ID) === String(taskId));
    if (!task) return;
    state.detail = { task, ou: currentOuId(), start: null, verified: false, verifiedHow: null, completed: false,
      busy: null, confirm: null, error: null, code: "" };
    render();
    const oid = taskOrderId(task);
    if (oid) fetchOrder(oid).then(render);
    const main = document.getElementById(VIEW_ID);
    if (main && main.parentElement) main.parentElement.scrollTop = 0;
  }

  const stillSame = (d) => state.detail === d && currentOuId() === d.ou;

  async function doStart(d) {
    d.busy = "start"; d.error = null; render();
    const res = await call("StartReservationPickupTask", { UserTaskID: d.task.ID, IncludedFields: PRODUCT_PROPERTIES });
    if (!stillSame(d)) return;
    d.busy = null;
    const val = ok(res);
    if (val) d.start = val;
    else d.error = "Could not start the pickup: " + apiError(res);
    render();
    if (val) setTimeout(() => document.querySelector("#" + VIEW_ID + ' input[data-field="code"]')?.focus(), 0);
  }

  async function doVerify(d) {
    const raw = (d.code || "").trim();
    if (!raw) return;
    const oid = taskOrderId(d.task);
    d.busy = "verify"; d.error = null; render();
    // A scanned QR is a barcode payload — ParseBarcode turns it into the
    // VerificationCode. A hand-typed code may not parse; then use it as-is.
    let code = raw;
    const parsed = ok(await call("ParseBarcode", { Barcode: raw }));
    if (!stillSame(d)) return;
    if (parsed) {
      const f = findVerificationCode(parsed);
      if (f.orderId && f.orderId !== oid) {
        d.busy = null;
        d.error = "This QR code belongs to order " + f.orderId + ", not " + oid + ".";
        render();
        return;
      }
      if (f.code) code = f.code;
    }
    const res = await call("VerifyCustomer", { OrderID: oid, VerificationCode: code });
    if (!stillSame(d)) return;
    d.busy = null;
    if (ok(res)) { d.verified = true; d.verifiedHow = "QR / code"; }
    else d.error = "Verification failed: " + apiError(res);
    render();
  }

  async function doForceVerify(d) {
    d.busy = "force"; d.error = null; render();
    const res = await call("ForceVerifyCustomer", { OrderID: taskOrderId(d.task) });
    if (!stillSame(d)) return;
    d.busy = null;
    d.confirm = null;
    if (ok(res)) { d.verified = true; d.verifiedHow = "manually"; }
    else d.error = "Manual verification failed: " + apiError(res) +
      (res && res.status === 403 ? " (needs the ReleasePaidPickupOrders functionality)" : "");
    render();
  }

  async function doComplete(d) {
    d.busy = "complete"; d.error = null; render();
    const res = await call("CompleteReservationPickupTask", { UserTaskID: d.task.ID });
    if (!stillSame(d)) return;
    d.busy = null;
    d.confirm = null;
    if (ok(res)) {
      d.completed = true;
      state.tasks = state.tasks.filter((t) => String(t.ID) !== String(d.task.ID));
      if (typeof state.count === "number") state.count = Math.max(0, state.count - 1);
    } else {
      d.error = "Could not complete the pickup: " + apiError(res);
    }
    render();
  }

  function onViewClick(e) {
    const el = e.target.closest("[data-action], a");
    if (!el) return;
    if (el.tagName === "A") return; // order links: normal navigation
    const action = el.getAttribute("data-action");
    if (el.disabled) return;
    const d = state.detail;
    switch (action) {
      case "refresh": loadTasks(); break;
      case "open": {
        const row = el.closest("[data-task]");
        if (row) openDetail(row.getAttribute("data-task"));
        break;
      }
      case "back":
        if (d && d.busy) return;
        state.detail = null;
        render();
        if (d && (d.completed || d.start)) loadTasks();
        break;
      case "start": if (d && !d.busy) doStart(d); break;
      case "verify": if (d && !d.busy) doVerify(d); break;
      case "force": if (d && !d.busy) { d.confirm = "force"; d.error = null; render(); } break;
      case "force-confirm": if (d && !d.busy) doForceVerify(d); break;
      case "complete": if (d && !d.busy) { d.confirm = "complete"; d.error = null; render(); } break;
      case "complete-confirm": if (d && !d.busy) doComplete(d); break;
      case "cancel-confirm": if (d && !d.busy) { d.confirm = null; render(); } break;
    }
  }

  function onViewInput(e) {
    const input = e.target;
    if (!input.matches || !input.matches('input[data-field="code"]') || !state.detail) return;
    state.detail.code = input.value;
    const verifyBtn = document.querySelector("#" + VIEW_ID + ' [data-action="verify"]');
    if (verifyBtn) verifyBtn.disabled = !!state.detail.busy || !input.value.trim();
  }

  function onViewKey(e) {
    if (e.key !== "Enter") return;
    if (!e.target.matches || !e.target.matches('input[data-field="code"]')) return;
    e.preventDefault();
    const d = state.detail;
    if (d && !d.busy) { d.code = e.target.value; doVerify(d); }
  }

  // ---------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------
  let wasActive = false;
  let lastOu = null;

  EB.onTick(() => {
    if (!onTasksPage()) {
      document.getElementById(NAV_ID)?.remove();
      document.getElementById(VIEW_ID)?.remove();
      document.documentElement.classList.remove(ROOT_CLASS);
      wasActive = false;
      return;
    }
    const ou = currentOuId();
    if (ou !== lastOu) {
      const changed = lastOu !== null;
      lastOu = ou;
      if (changed) {
        // New store → nothing from the old one may be acted on.
        state.detail = null;
        state.tasks = [];
        state.count = null;
        state.error = null;
        loadSeq++;
        state.loading = false;
      }
      if (isActive()) loadTasks(); else refreshCount();
    }
    const active = isActive();
    if (active && !wasActive) {
      state.detail = null;
      if (!state.loading || pendingLoad) loadTasks();
    } else if (active && pendingLoad) {
      loadTasks();
    }
    if (!active && wasActive) state.detail = null;
    wasActive = active;
    if (!active && Date.now() - state.countAt > COUNT_REFRESH_MS && EB.getAuthHeaders()) refreshCount();
    render();
  });
})();
