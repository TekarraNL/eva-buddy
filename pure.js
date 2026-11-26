/*
 * Pure helpers shared by the content scripts and the node:test suite.
 * No DOM, no chrome.* APIs in here — that's what keeps it testable with
 * plain `node --test`. Exposed as globalThis.EBPure in the browser and
 * via module.exports under node.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.EBPure = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const escapeHtml = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[ch]));

  // -------- CSV parsing --------
  const parsePriceCsv = (text) => {
    // Strip UTF-8 BOM
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    // Sniff delimiter on the first physical line — tab beats comma if present
    const firstLine = text.split(/\r?\n/, 1)[0] || "";
    const delim = firstLine.includes("\t") && firstLine.split("\t").length > firstLine.split(",").length
      ? "\t" : ",";
    const lines = [];
    let row = [];
    let field = "";
    let inQ = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQ) {
        if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') inQ = false;
        else field += c;
      } else {
        if (c === '"') inQ = true;
        else if (c === delim) { row.push(field); field = ""; }
        else if (c === "\r" || c === "\n") {
          if (c === "\r" && text[i + 1] === "\n") i++;
          row.push(field); field = "";
          if (row.length > 1 || row[0] !== "") lines.push(row);
          row = [];
        } else field += c;
      }
    }
    if (field !== "" || row.length) { row.push(field); if (row.length > 1 || row[0] !== "") lines.push(row); }
    if (!lines.length) return { delim, header: [], objects: [] };
    const header = lines[0].map((h) => h.trim());
    const objects = lines.slice(1).map((line) => {
      const o = {};
      header.forEach((h, i) => (o[h] = (line[i] != null ? String(line[i]).trim() : "")));
      return o;
    });
    return { delim, header, objects };
  };

  // Case-insensitive column lookup with common aliases
  const pickCol = (row, candidates) => {
    const keys = Object.keys(row);
    for (const cand of candidates) {
      const k = keys.find((x) => x.toLowerCase() === cand.toLowerCase());
      if (k && row[k] !== "") return row[k];
    }
    return "";
  };

  // Accept many incoming date formats and normalise to ISO 8601 UTC.
  // Supports: yyyy-mm-dd, yyyy-mm-ddTHH:MM(:SS)?Z?, yyyy-mm-dd HH:MM(:SS)?,
  //           dd/mm/yyyy(?: HH:MM(:SS)?)?, dd-mm-yyyy(?: HH:MM(:SS)?)?
  // Whitespace inside the value is collapsed first so "31-12-9000  00:00:00"
  // (with the double space some EVA exports produce) parses cleanly.
  const normaliseDate = (s) => {
    s = String(s).trim().replace(/\s+/g, " ");
    if (!s) return null;
    // Already ISO 8601 with a T separator — pass through
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s;
    // ISO date only
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + "T00:00:00Z";
    const pad = (v, fb) => String(v == null ? (fb || 0) : v).padStart(2, "0");
    // ISO date + space + time
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/);
    if (m) {
      const [, y, mo, d, hh, mm, ss] = m;
      return y + "-" + pad(mo) + "-" + pad(d) + "T" + pad(hh) + ":" + pad(mm) + ":" + pad(ss) + "Z";
    }
    // dd-mm-yyyy or dd/mm/yyyy, optionally followed by HH:MM(:SS)
    m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?: (\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
    if (m) {
      const [, d, mo, y, hh, mm, ss] = m;
      const time = hh != null ? pad(hh) + ":" + pad(mm) + ":" + pad(ss) : "00:00:00";
      return y + "-" + pad(mo) + "-" + pad(d) + "T" + time + "Z";
    }
    return s;
  };

  // Validate + map one CSV row to one Prices[] entry for the Push body.
  // Same validation rules as buildAdjBody so error messages stay consistent.
  // Prices[].ID strategy: ProductBackendID (upsert key). Change it here if
  // SAP confirms a different convention.
  const buildPriceEntry = (row) => {
    const bid   = pickCol(row, ["BackendID", "Backend ID", "ProductBackendID", "ProductID"]);
    const price = pickCol(row, ["Price", "Value"]);
    const eff   = pickCol(row, ["EffectiveDate", "Effective Date", "StartDate", "From"]);
    const exp   = pickCol(row, ["ExpireDate", "Expire Date", "EndDate", "Until", "To"]);
    if (!bid)              return { error: "Missing BackendID" };
    if (price === "")      return { error: "Missing Price" };
    const valNum = Number(String(price).replace(",", "."));
    if (!isFinite(valNum)) return { error: 'Price not numeric: "' + price + '"' };
    const entry = {
      ID: String(bid),           // upsert key — TODO confirm with SAP
      ProductID: String(bid),     // BackendID value, resolved via Hybrid header
      Price: valNum,
    };
    if (eff) entry.StartDate = normaliseDate(eff);
    if (exp) entry.EndDate   = normaliseDate(exp);
    return { entry };
  };

  // Build one CreatePriceListManualInputAdjustment body for a single CSV row.
  // The CSV's `ID` column is intentionally IGNORED — the adjustment ID comes
  // from the page's most recent ListPriceListManualInputAdjustments call so
  // we always target whatever adjustment the user has open.
  const buildAdjBody = (row, adjId) => {
    const bid    = pickCol(row, ["BackendID", "Backend ID", "ProductBackendID", "ProductID"]);
    const price  = pickCol(row, ["Price", "Value"]);
    const eff    = pickCol(row, ["EffectiveDate", "Effective Date", "StartDate", "From"]);
    const exp    = pickCol(row, ["ExpireDate", "Expire Date", "EndDate", "Until", "To"]);
    if (!adjId)            return { error: "No active adjustment detected" };
    if (!bid)              return { error: "Missing BackendID" };
    if (price === "")      return { error: "Missing Price" };
    const valNum = Number(String(price).replace(",", "."));
    if (!isFinite(valNum)) return { error: 'Price not numeric: "' + price + '"' };
    const body = {
      PriceListAdjustmentID: adjId,
      // ProductID + EVA-IDs-Mode: Hybrid lets us pass the BackendID here and
      // have EVA resolve it server-side — no per-row GetProductDetail needed.
      ProductID: bid,
      Value: valNum,
    };
    if (eff) body.EffectiveDate = normaliseDate(eff);
    if (exp) body.ExpireDate    = normaliseDate(exp);
    return { body };
  };

  // -------- Return/refund detection on order objects --------
  // Strings in *captured* fields are pretty controlled — match "return" or
  // "refund" anywhere as a word.
  const isReturnishField = (text) =>
    typeof text === "string" && /\b(return|refund)/i.test(text);

  // Walk an order-object up to a few levels deep looking for return signals.
  // Handles snake_case + nested status objects + arrays of related items.
  const orderObjectIsReturnFlagged = (root) => {
    const STATUS_KEY_RE = /status|type|state|reason|kind|label|name/i;
    const RETURN_KEY_RE = /return|refund/i;

    const walk = (node, depth) => {
      if (!node || typeof node !== "object" || depth > 5) return false;
      if (Array.isArray(node)) {
        for (const c of node) if (walk(c, depth + 1)) return true;
        return false;
      }
      for (const k of Object.keys(node)) {
        const v = node[k];
        // 1. Boolean flag (is_returned, has_return_lines, IsReturned, …)
        if (RETURN_KEY_RE.test(k) && v === true) return true;
        // 2. String status/type/name field whose value mentions return/refund
        if (typeof v === "string" && STATUS_KEY_RE.test(k) && isReturnishField(v)) {
          return true;
        }
        // 3. Non-empty array under a return-related key (e.g. return_lines[])
        if (Array.isArray(v) && v.length > 0 && RETURN_KEY_RE.test(k)) return true;
        // 4. Recurse into nested objects/arrays
        if (v && typeof v === "object") {
          if (walk(v, depth + 1)) return true;
        }
      }
      return false;
    };

    return walk(root, 0);
  };

  // -------- Dashboard search term detection --------
  const detectSearchTerm = (raw) => {
    const t = (raw || "").trim();
    if (!t) return null;
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) return t; // email
    if (/^[0-9]+$/.test(t)) return t;                    // numeric ID
    return null;
  };

  const formatDuration = (sec) => {
    sec = Math.round(sec);
    if (sec < 60) return sec + "s";
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    if (m < 60) return m + "m " + s + "s";
    const h = Math.floor(m / 60);
    return h + "h " + (m % 60) + "m";
  };

  // -------- Incoming-shipment bulk receive --------
  const DAY_MS = 24 * 60 * 60 * 1000;

  // Number of complete days by which an absolute deadline has passed.
  // Future deadlines are negative; missing/invalid values are not selectable.
  const deadlineAgeDays = (deadline, nowMs) => {
    const deadlineMs = Date.parse(String(deadline || ""));
    const now = nowMs == null ? Date.now() : Number(nowMs);
    if (!Number.isFinite(deadlineMs) || !Number.isFinite(now)) return null;
    return Math.floor((now - deadlineMs) / DAY_MS);
  };

  const isTaskOldEnough = (task, thresholdDays, nowMs) => {
    const age = deadlineAgeDays(task && task.Deadline, nowMs);
    return age != null && age >= Math.max(0, Number(thresholdDays) || 0);
  };

  // Keep selection deterministic and enforce EVA Buddy's hard safety cap.
  const capTaskIds = (ids, max) => {
    const limit = Math.max(0, Number(max) || 0);
    const out = [];
    const seen = new Set();
    for (const id of ids || []) {
      const value = String(id || "");
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
      if (out.length >= limit) break;
    }
    return out;
  };

  // -------- Reservation pickups (Tasks → Pickups) --------

  // Flatten a StartReservationPickupTask response into display sections in the
  // order the Tasks app uses. Empty sections are dropped.
  const PICKUP_SECTIONS = [
    ["ReservedLines", "ready", "Ready for pickup"],
    ["ReceivedLines", "received", "Received, not yet reserved"],
    ["ShippedLines", "shipped", "Shipped, not yet received"],
    ["OrderedLines", "ordered", "Ordered"],
    ["CompletedLines", "completed", "Already picked up"],
  ];
  const firstNum = (...vals) => {
    for (const v of vals) if (typeof v === "number" && Number.isFinite(v)) return v;
    return null;
  };
  const pickupLineSections = (start) => {
    const out = [];
    if (!start || typeof start !== "object") return out;
    for (const [field, key, title] of PICKUP_SECTIONS) {
      const groups = Array.isArray(start[field]) ? start[field] : [];
      const lines = [];
      for (const group of groups) {
        for (const line of (group && Array.isArray(group.Lines)) ? group.Lines : []) {
          if (!line) continue;
          const product = line.Product || {};
          let note = "";
          if (key === "ready" && group.PackageNumber != null && group.TotalPackagesInShipment) {
            note = "Package " + group.PackageNumber + " of " + group.TotalPackagesInShipment;
          } else if (key === "shipped" && group.ExpectedDeliveryDate) {
            note = { expected: group.ExpectedDeliveryDate };
          } else if (key === "ordered") {
            const ou = group.FulfillingOrganizationUnit || line.FulfillingOrganizationUnit;
            if (ou && ou.Name) note = "Shipping from " + ou.Name;
          } else if (key === "completed" && group.PickedUpAt) {
            note = { pickedUp: group.PickedUpAt };
          }
          lines.push({
            orderLineId: line.OrderLineID != null ? String(line.OrderLineID) : "",
            name: String(product.DisplayValue || product.Name || line.OrderLineID || "Unknown product"),
            sku: String(product.BackendID || product.CustomID || ""),
            qty: key === "ready"
              ? firstNum(line.QuantityReserved, line.QuantityToShip, line.QuantityShipped)
              : firstNum(line.QuantityToShip, line.QuantityShipped, line.QuantityReserved),
            note,
          });
        }
      }
      if (lines.length) out.push({ key, title, lines });
    }
    return out;
  };

  // ParseBarcode → { type, code, orderId }. The verification code lives
  // somewhere under Data / Actions[].Parameters depending on the handler, so
  // search for it rather than hard-coding one path.
  const findVerificationCode = (resp) => {
    const out = { type: resp && resp.Type ? String(resp.Type) : null, code: null, orderId: null };
    const seen = new Set();
    const walk = (node, depth) => {
      if (!node || typeof node !== "object" || depth > 6 || seen.has(node)) return;
      seen.add(node);
      for (const k of Object.keys(node)) {
        const v = node[k];
        if (out.code == null && /^verificationcode$/i.test(k) && (typeof v === "string" || typeof v === "number") && String(v).trim()) {
          out.code = String(v).trim();
        } else if (out.orderId == null && /^orderid$/i.test(k) && (typeof v === "string" || typeof v === "number") && String(v).trim()) {
          out.orderId = String(v).trim();
        } else if (v && typeof v === "object") {
          walk(v, depth + 1);
        }
      }
    };
    walk(resp, 0);
    // An OrderID on an unrelated barcode type (e.g. a product) means nothing.
    if (!out.code && !/verify|order/i.test(out.type || "")) out.orderId = null;
    return out;
  };

  // Human "Expires in" text for a deadline: { text, overdue } or null.
  const describeDeadline = (deadline, nowMs) => {
    const ms = Date.parse(String(deadline || ""));
    const now = nowMs == null ? Date.now() : Number(nowMs);
    if (!Number.isFinite(ms) || !Number.isFinite(now)) return null;
    const diff = ms - now;
    const abs = Math.abs(diff);
    const HOUR = 60 * 60 * 1000;
    let amount;
    if (abs >= DAY_MS) {
      const d = Math.floor(abs / DAY_MS);
      amount = d + (d === 1 ? " day" : " days");
    } else if (abs >= HOUR) {
      const h = Math.floor(abs / HOUR);
      amount = h + (h === 1 ? " hour" : " hours");
    } else {
      const m = Math.max(1, Math.floor(abs / 60000));
      amount = m + (m === 1 ? " minute" : " minutes");
    }
    return diff >= 0
      ? { text: "in " + amount, overdue: false }
      : { text: amount + " ago", overdue: true };
  };

  return {
    escapeHtml,
    pickupLineSections,
    findVerificationCode,
    describeDeadline,
    parsePriceCsv,
    pickCol,
    normaliseDate,
    buildPriceEntry,
    buildAdjBody,
    isReturnishField,
    orderObjectIsReturnFlagged,
    detectSearchTerm,
    formatDuration,
    deadlineAgeDays,
    isTaskOldEnough,
    capTaskIds,
  };
});
