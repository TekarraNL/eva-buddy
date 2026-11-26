/*
 * Incoming-shipment bulk receive for /tasks-new/incoming-shipment.
 *
 * Selection is driven by ListReceiveShipmentTasks captures and keyed by task
 * ID. Execution is deliberately conservative: every task is revalidated,
 * processed sequentially, and requires a review confirmation before any
 * StartReceiveShipment / FullyReceiveShipment call can occur.
 */
(() => {
  const EB = globalThis.__evaBuddy;
  if (!EB) return;
  const { escapeHtml, isTaskOldEnough, capTaskIds } = EBPure;

  const PATH = "/tasks-new/incoming-shipment";
  const DEFAULT_AGE_DAYS = 14;
  const MAX_BATCH = 50;
  const MIN_ITEM_INTERVAL_MS = 1000;
  const PRODUCT_PROPERTIES = ["display_value", "primary_image"];
  const UI_ID = "eva-incoming-bulk";
  const MODAL_ID = "eva-incoming-bulk-modal";

  const tasksById = new Map();
  const selectedIds = new Set();
  let currentUserId = null;
  let currentUserLoading = false;
  let currentUserAttempted = false;
  let pageSizeAttempted = false;
  let runningState = null;
  let activeStoreKey = null;

  const isOverview = () => location.pathname.replace(/\/$/, "") === PATH;
  const idOf = (value) => value == null ? "" : String(value);

  const resultValue = (res) => {
    if (!res || res.status < 200 || res.status >= 300 || !res.data) return null;
    if (res.data.Error) return null;
    return res.data.Result != null ? res.data.Result : res.data;
  };

  const apiError = (res) => {
    const data = res && res.data;
    const err = data && data.Error;
    return String(
      (err && (err.Message || err.Code || err.Type)) ||
      (data && (data.Message || data.message)) ||
      (res && res.error) ||
      (res && res.status ? "HTTP " + res.status : "Unknown API error")
    );
  };

  const responseTasks = (data) => {
    const root = data && data.Result != null ? data.Result : data;
    const candidates = [
      root && root.Results,
      root && root.Page,
      root && root.Tasks,
      Array.isArray(root) ? root : null,
    ];
    return candidates.find(Array.isArray) || [];
  };

  const ingestTaskList = (data) => {
    const rows = responseTasks(data);
    if (!rows.length && !data) return;
    tasksById.clear();
    rows.forEach((task) => {
      if (task && task.ID != null) tasksById.set(idOf(task.ID), task);
    });
    for (const id of Array.from(selectedIds)) {
      if (!tasksById.has(id)) selectedIds.delete(id);
    }
  };

  const assigneeId = (task) => idOf(
    task && task.User && task.User.ID != null ? task.User.ID :
    task && task.Assignee && task.Assignee.ID != null ? task.Assignee.ID : null
  );

  const assignment = (task) => {
    const assigned = assigneeId(task);
    if (!assigned) return "unassigned";
    if (currentUserId && assigned === currentUserId) return "current";
    return "other";
  };

  const selectedStore = () => {
    const controls = Array.from(document.querySelectorAll("button, [role='button']"));
    for (const node of controls) {
      if (EB.isOwnUi(node)) continue;
      const text = (node.textContent || "").replace(/\s+/g, " ").trim();
      // EVA currently concatenates the label and ID in textContent
      // (for example "Organization unit2419 Roermond"). Accept either form.
      const match = text.match(/^Organization unit\s*(\d+)\s+(.+)$/i);
      if (match) return { id: match[1], name: match[2].trim() };
    }
    return null;
  };

  const storeKey = (store) => store ? store.id + "|" + store.name : "";

  const resetForStore = (nextKey) => {
    if (runningState && !runningState.finished) runningState.stopRequested = true;
    selectedIds.clear();
    tasksById.clear();
    document.getElementById(UI_ID)?.remove();
    if (!runningState) document.getElementById(MODAL_ID)?.remove();
    document.querySelectorAll(".eva-incoming-select-head, .eva-incoming-select-cell")
      .forEach((node) => node.remove());
    activeStoreKey = nextKey;
  };

  const syncStore = () => {
    const store = selectedStore();
    const nextKey = storeKey(store);
    if (!nextKey) return store;
    if (activeStoreKey && activeStoreKey !== nextKey) resetForStore(nextKey);
    else if (!activeStoreKey) activeStoreKey = nextKey;
    return store;
  };

  const ensureCurrentUser = async () => {
    if (currentUserId || currentUserLoading || currentUserAttempted || !isOverview() || !EB.getAuthHeaders()) return;
    currentUserLoading = true;
    currentUserAttempted = true;
    try {
      const res = await EB.evaApiCall("GetCurrentUser", {});
      const value = resultValue(res);
      const id = value && (
        value.User && value.User.ID != null ? value.User.ID :
        value.ID != null ? value.ID : null
      );
      if (id != null) currentUserId = idOf(id);
    } finally {
      currentUserLoading = false;
      try { ensureUi(); } catch (_) {}
    }
  };

  const findTable = () => Array.from(document.querySelectorAll("table")).find((table) => {
    if (!table.tBodies || !table.tBodies[0]) return false;
    return Array.from(table.tBodies[0].rows).some((row) => rowTaskId(row));
  }) || null;

  function rowTaskId(row) {
    for (const cell of Array.from(row.cells || [])) {
      const text = (cell.textContent || "").trim();
      if (tasksById.has(text)) return text;
    }
    return null;
  }

  const eligibleForSelection = (task) => assignment(task) !== "other";

  const syncRowControls = (table) => {
    const headRow = table.tHead && table.tHead.rows && table.tHead.rows[0];
    if (headRow && !headRow.querySelector(".eva-incoming-select-head")) {
      const th = document.createElement("th");
      th.className = "eva-incoming-select-head";
      th.setAttribute("data-eva-buddy", "incoming-select");
      th.innerHTML = '<input type="checkbox" aria-label="Select visible eligible incoming shipments">';
      headRow.prepend(th);
      const all = th.querySelector("input");
      all.addEventListener("click", (event) => event.stopPropagation());
      all.addEventListener("change", () => {
        const ids = Array.from(table.tBodies[0].rows).map(rowTaskId).filter(Boolean);
        if (all.checked) {
          const merged = capTaskIds([
            ...selectedIds,
            ...ids.filter((id) => eligibleForSelection(tasksById.get(id))),
          ], MAX_BATCH);
          selectedIds.clear();
          merged.forEach((id) => selectedIds.add(id));
        } else {
          ids.forEach((id) => selectedIds.delete(id));
        }
        ensureUi();
      });
    }

    const visibleEligible = [];
    Array.from(table.tBodies[0].rows).forEach((row) => {
      const id = rowTaskId(row);
      if (!id) return;
      const task = tasksById.get(id);
      const eligible = eligibleForSelection(task);
      if (eligible) visibleEligible.push(id);
      let cell = row.querySelector(".eva-incoming-select-cell");
      if (!cell) {
        cell = document.createElement("td");
        cell.className = "eva-incoming-select-cell";
        cell.setAttribute("data-eva-buddy", "incoming-select");
        cell.innerHTML = '<input type="checkbox">';
        row.prepend(cell);
        const input = cell.querySelector("input");
        input.addEventListener("click", (event) => event.stopPropagation());
        input.addEventListener("change", () => {
          if (input.checked && selectedIds.size >= MAX_BATCH) {
            input.checked = false;
            return;
          }
          input.checked ? selectedIds.add(id) : selectedIds.delete(id);
          ensureUi();
        });
      }
      const input = cell.querySelector("input");
      input.checked = selectedIds.has(id);
      input.disabled = !eligible || !!runningState;
      input.setAttribute("aria-label", "Select incoming shipment task " + id);
      input.title = eligible ? "Select task " + id :
        "Assigned to another user (or the current user could not be verified)";
    });

    const head = headRow && headRow.querySelector(".eva-incoming-select-head input");
    if (head) {
      const selectedVisible = visibleEligible.filter((id) => selectedIds.has(id)).length;
      head.checked = visibleEligible.length > 0 && selectedVisible === visibleEligible.length;
      head.indeterminate = selectedVisible > 0 && selectedVisible < visibleEligible.length;
      head.disabled = !!runningState;
    }
  };

  const ensureNativePageSize = () => {
    if (pageSizeAttempted || !isOverview()) return;
    const buttons = Array.from(document.querySelectorAll("button"));
    const trigger = buttons.find((button) => {
      if (EB.isOwnUi(button)) return false;
      const aria = (button.getAttribute("aria-label") || "").toLowerCase();
      const text = (button.textContent || "").trim();
      return aria.includes("rows per page") ||
        (text === "10" && button.closest("[role='radiogroup']"));
    });
    if (!trigger) return;
    if ((trigger.textContent || "").trim() === "50") {
      pageSizeAttempted = true;
      return;
    }
    pageSizeAttempted = true;
    trigger.click();
    setTimeout(() => {
      const choices = Array.from(document.querySelectorAll(
        "[role='option'], [role='menuitem'], [role='radio'], input[type='radio'], button"
      ));
      const option = choices.find((node) => {
        if (node === trigger || EB.isOwnUi(node)) return false;
        const ownText = (node.textContent || "").trim();
        const aria = (node.getAttribute("aria-label") || "").trim();
        const wrapperText = (node.closest("label, [role='presentation'], div")?.textContent || "").trim();
        return ownText === "50" || aria === "50" || wrapperText === "50";
      });
      if (option) option.click();
    }, 80);
  };

  const renderToolbar = (ui) => {
    const store = selectedStore();
    const threshold = Number(ui.querySelector(".eva-incoming-age")?.value || DEFAULT_AGE_DAYS);
    const storeOk = !!store;
    const assignedElsewhere = Array.from(tasksById.values()).filter((task) => assignment(task) === "other").length;
    const existing = ui.querySelector(".eva-incoming-bulk-card");
    if (existing) {
      existing.querySelector(".eva-incoming-count").textContent = selectedIds.size + " selected";
      existing.querySelector(".eva-incoming-review").disabled = !selectedIds.size || !storeOk || !!runningState;
      existing.querySelector(".eva-incoming-note").textContent =
        (storeOk ? "Uses absolute EVA deadlines. " : "Waiting for the selected store. ") +
        (assignedElsewhere ? assignedElsewhere + " task(s) assigned elsewhere are excluded." :
          "Assigned tasks are checked against the current user.");
      return;
    }
    ui.innerHTML =
        '<div class="eva-incoming-bulk-card">' +
        '<div class="eva-incoming-bulk-title"><strong>EVA Buddy · bulk receive</strong>' +
          '<span>' + (store ? "Store " + escapeHtml(store.id + " " + store.name) : "No store selected") +
          ' · max ' + MAX_BATCH + '</span></div>' +
        '<div class="eva-incoming-bulk-actions">' +
          '<label>Deadline overdue by <input class="eva-incoming-age" type="number" min="0" max="3650" value="' +
            escapeHtml(threshold) + '"> days</label>' +
          '<button type="button" class="eva-incoming-select-age">Select matching</button>' +
          '<button type="button" class="eva-incoming-clear">Clear</button>' +
          '<span class="eva-incoming-count">' + selectedIds.size + ' selected</span>' +
          '<button type="button" class="eva-incoming-review"' +
            (!selectedIds.size || !storeOk || runningState ? " disabled" : "") + '>Review batch</button>' +
        '</div>' +
        '<div class="eva-incoming-note">' +
          (storeOk ? "Uses absolute EVA deadlines. " : "Waiting for the selected store. ") +
          (assignedElsewhere ? assignedElsewhere + " task(s) assigned elsewhere are excluded." : "Assigned tasks are checked against the current user.") +
        '</div>' +
      '</div>';

    const ageInput = ui.querySelector(".eva-incoming-age");
    ageInput.addEventListener("change", () => {
      const value = Math.max(0, Number(ageInput.value) || 0);
      ageInput.value = String(value);
    });
    ui.querySelector(".eva-incoming-select-age").addEventListener("click", () => {
      const cutoff = Math.max(0, Number(ageInput.value) || 0);
      const ids = Array.from(tasksById.values())
        .filter((task) => eligibleForSelection(task) && isTaskOldEnough(task, cutoff))
        .map((task) => idOf(task.ID));
      selectedIds.clear();
      capTaskIds(ids, MAX_BATCH).forEach((id) => selectedIds.add(id));
      ensureUi();
    });
    ui.querySelector(".eva-incoming-clear").addEventListener("click", () => {
      selectedIds.clear();
      ensureUi();
    });
    ui.querySelector(".eva-incoming-review").addEventListener("click", openReview);
  };

  function ensureUi() {
    if (!isOverview()) {
      document.getElementById(UI_ID)?.remove();
      document.getElementById(MODAL_ID)?.remove();
      pageSizeAttempted = false;
      return;
    }
    syncStore();
    ensureCurrentUser();
    ensureNativePageSize();
    const table = findTable();
    if (!table) return;
    syncRowControls(table);
    let ui = document.getElementById(UI_ID);
    if (!ui) {
      ui = document.createElement("section");
      ui.id = UI_ID;
      ui.setAttribute("data-eva-buddy", "incoming-bulk");
      table.parentElement.insertBefore(ui, table);
    }
    if (!ui.querySelector(".eva-incoming-age")) {
      ui.innerHTML = '<input class="eva-incoming-age" value="' + DEFAULT_AGE_DAYS + '">';
    }
    renderToolbar(ui);
  }

  function openReview() {
    const store = selectedStore();
    if (runningState || !store) return;
    const ids = capTaskIds(Array.from(selectedIds), MAX_BATCH);
    if (!ids.length) return;
    document.getElementById(MODAL_ID)?.remove();
    const overlay = document.createElement("div");
    overlay.id = MODAL_ID;
    overlay.innerHTML =
      '<div class="eva-incoming-modal-card">' +
        '<header><strong>Review incoming-shipment batch</strong><button type="button" class="eva-incoming-close">×</button></header>' +
        '<div class="eva-incoming-modal-body">' +
          '<dl><dt>Store</dt><dd>' + escapeHtml(store.id + ' ' + store.name) + '</dd>' +
          '<dt>Selected tasks</dt><dd>' + ids.length + '</dd>' +
          '<dt>Processing</dt><dd>Sequentially, approximately one task per second</dd></dl>' +
          '<p>Every task will be revalidated immediately before receipt. Non-automatic or reassigned tasks will be skipped.</p>' +
          '<div class="eva-incoming-modal-actions"><button type="button" class="eva-incoming-cancel">Cancel</button>' +
          '<button type="button" class="eva-incoming-confirm">Receive ' + ids.length + ' shipment' + (ids.length === 1 ? "" : "s") + '</button></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    const close = () => {
      if (runningState && runningState.overlay === overlay && !runningState.finished) return;
      overlay.remove();
    };
    overlay.querySelector(".eva-incoming-close").addEventListener("click", close);
    overlay.querySelector(".eva-incoming-cancel").addEventListener("click", close);
    overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
    overlay.querySelector(".eva-incoming-confirm").addEventListener("click", () => startBatch(ids, overlay, store));
  }

  const newEntry = (id) => ({
    taskId: id,
    shipmentId: null,
    state: "queued",
    message: "Waiting",
    updatedAt: new Date().toISOString(),
  });

  const setEntry = (entry, state, message, shipmentId) => {
    entry.state = state;
    entry.message = String(message || "");
    if (shipmentId != null) entry.shipmentId = idOf(shipmentId);
    entry.updatedAt = new Date().toISOString();
    renderProgress();
  };

  const countStates = (entries) => {
    const out = { queued: 0, processing: 0, completed: 0, skipped: 0, failed: 0 };
    (entries || []).forEach((entry) => { if (entry && entry.state in out) out[entry.state]++; });
    return out;
  };

  const renderProgress = () => {
    if (!runningState || !runningState.overlay.isConnected) return;
    const body = runningState.overlay.querySelector(".eva-incoming-modal-body");
    const counts = countStates(runningState.entries);
    body.innerHTML =
      '<div class="eva-incoming-progress-summary">' +
        Object.keys(counts).map((key) => '<span class="state-' + key + '">' + key + ': ' + counts[key] + '</span>').join("") +
      '</div>' +
      '<div class="eva-incoming-audit">' + runningState.entries.map((entry) =>
        '<div class="eva-incoming-audit-row state-' + entry.state + '"><strong>' + escapeHtml(entry.taskId) + '</strong>' +
        '<span>' + escapeHtml(entry.state) + '</span><small>' + escapeHtml(entry.message) + '</small></div>'
      ).join("") + '</div>' +
      (runningState.finished ? '<p class="eva-incoming-refresh-note">' +
        'Review the results, then refresh the overview when you are ready.</p>' : '') +
      '<div class="eva-incoming-modal-actions">' +
        (runningState.finished
          ? '<button type="button" class="eva-incoming-refresh">Refresh overview</button>'
          : '<button type="button" class="eva-incoming-stop"' +
              (runningState.stopRequested ? " disabled" : "") + '>' +
              (runningState.stopRequested ? "Stopping…" : "Stop") + '</button>') +
      '</div>';
    const stop = body.querySelector(".eva-incoming-stop");
    if (stop) stop.addEventListener("click", () => {
      runningState.stopRequested = true;
      renderProgress();
    });
    const refresh = body.querySelector(".eva-incoming-refresh");
    if (refresh) refresh.addEventListener("click", () => location.reload());
  };

  const isAutomatic = (value) => value === 1 || String(value).toLowerCase() === "automatic";

  const taskIsTerminal = (details) => {
    const status = details && (details.Details?.Status ?? details.Status);
    if (status === 10 || status === 11) return true;
    return /^(completed|cancelled|canceled)$/i.test(String(status || ""));
  };

  const processTask = async (entry) => {
    const store = selectedStore();
    if (!isOverview() || !store || (runningState && runningState.storeKey !== storeKey(store))) {
      setEntry(entry, "skipped", "Store or page changed before processing");
      return;
    }

    const detailsRes = await EB.evaApiCall("GetUserTaskDetails", { UserTaskID: entry.taskId });
    const details = resultValue(detailsRes);
    if (!details) {
      setEntry(entry, "failed", "Assignment revalidation failed: " + apiError(detailsRes));
      return;
    }
    if (taskIsTerminal(details)) {
      setEntry(entry, "skipped", "Task is already completed or cancelled");
      return;
    }
    const assigned = idOf(details.Details?.User?.ID ?? details.User?.ID);
    if (assigned && (!currentUserId || assigned !== currentUserId)) {
      setEntry(entry, "skipped", "Assigned to another user");
      return;
    }

    const storeNow = selectedStore();
    if (!storeNow || (runningState && runningState.storeKey !== storeKey(storeNow))) {
      setEntry(entry, "skipped", "Store changed before task start");
      return;
    }

    const request = { UserTaskID: entry.taskId, IncludedProductProperties: PRODUCT_PROPERTIES };
    const startRes = await EB.evaApiCall("StartReceiveShipment", request);
    const started = resultValue(startRes);
    if (!started) {
      setEntry(entry, "failed", "StartReceiveShipment failed: " + apiError(startRes));
      return;
    }
    const shipmentId = started.WorkSet && started.WorkSet.ShipmentID;
    if (!isAutomatic(started.ReceiveMethod)) {
      setEntry(entry, "skipped", "Task started, but ReceiveMethod is not Automatic", shipmentId);
      return;
    }
    if (!shipmentId) {
      setEntry(entry, "failed", "Task started but no shipment ID was returned");
      return;
    }

    const receiveRes = await EB.evaApiCall("FullyReceiveShipment", { ID: shipmentId });
    if (!resultValue(receiveRes)) {
      setEntry(entry, "failed", "Task started; FullyReceiveShipment failed: " + apiError(receiveRes), shipmentId);
      return;
    }
    setEntry(entry, "completed", "Shipment received", shipmentId);
  };

  async function startBatch(ids, overlay, store) {
    if (runningState || !store || storeKey(selectedStore()) !== storeKey(store)) return;
    overlay.querySelector(".eva-incoming-close").disabled = true;
    runningState = {
      overlay,
      entries: ids.map(newEntry),
      stopRequested: false,
      finished: false,
      startedAt: new Date().toISOString(),
      store,
      storeKey: storeKey(store),
    };
    renderProgress();
    ensureUi();

    for (let i = 0; i < runningState.entries.length; i++) {
      const entry = runningState.entries[i];
      if (runningState.stopRequested) {
        for (let j = i; j < runningState.entries.length; j++) {
          setEntry(runningState.entries[j], "skipped", "Stopped before processing");
        }
        break;
      }
      const itemStarted = Date.now();
      setEntry(entry, "processing", "Revalidating task");
      try {
        await processTask(entry);
      } catch (err) {
        setEntry(entry, "failed", "Unexpected error: " + String(err && err.message || err));
      }
      const wait = MIN_ITEM_INTERVAL_MS - (Date.now() - itemStarted);
      if (wait > 0 && i < runningState.entries.length - 1 && !runningState.stopRequested) {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }

    runningState.finished = true;
    const needsInspection = runningState.entries.some((entry) => entry.state === "failed");
    if (needsInspection) {
      console.warn("[EVA Buddy] Incoming-shipment batch failed item(s)",
        runningState.entries.filter((entry) => entry.state === "failed").map((entry) => ({
          taskId: entry.taskId,
          shipmentId: entry.shipmentId,
          message: entry.message,
        })));
    }
    renderProgress();
  }

  EB.onCapture((cap) => {
    if ((cap.endpoint || "").toLowerCase() === "listreceiveshipmenttasks") {
      ingestTaskList(cap.data);
      try { ensureUi(); } catch (_) {}
    }
  });

  EB.onRouteChange(() => {
    pageSizeAttempted = false;
    if (!isOverview()) selectedIds.clear();
  });
  EB.onTick(() => { try { ensureUi(); } catch (_) {} });
})();
