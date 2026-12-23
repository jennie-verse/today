// ui.js — toasts, Undo, confirm dialogs, aria-live announcements. No domain logic.

const toastsHost = () => document.getElementById("toasts");
const liveRegion = () => document.getElementById("aria-live");

let currentToast = null; // { el, timer, onExpire }

export function announce(message) {
  const region = liveRegion();
  if (!region) return;
  region.textContent = "";
  // Re-trigger even if the same message repeats.
  window.requestAnimationFrame(() => { region.textContent = message; });
}

function settleCurrentToast() {
  if (!currentToast) return;
  clearTimeout(currentToast.timer);
  if (currentToast.onExpire) currentToast.onExpire();
  if (currentToast.el && currentToast.el.parentNode) currentToast.el.parentNode.removeChild(currentToast.el);
  currentToast = null;
}

// Plain status toast (no undo action) — used sparingly per plan §5-5.
export function toast(message, { duration = 3000 } = {}) {
  settleCurrentToast();
  const host = toastsHost();
  if (!host) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.setAttribute("role", "status");
  const span = document.createElement("span");
  span.textContent = message;
  el.appendChild(span);
  host.appendChild(el);
  const timer = setTimeout(() => {
    if (el.parentNode) el.parentNode.removeChild(el);
    if (currentToast && currentToast.el === el) currentToast = null;
  }, duration);
  currentToast = { el, timer, onExpire: null };
}

// Undo toast: `onUndo` reverts the action, `onCommit` finalizes it (called when
// the toast expires, or immediately when superseded by a new toast).
export function undoToast(message, { onUndo, onCommit, duration = 5000 } = {}) {
  settleCurrentToast();
  const host = toastsHost();
  if (!host) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.setAttribute("role", "status");
  const span = document.createElement("span");
  span.textContent = message;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = "Undo";
  el.appendChild(span);
  el.appendChild(btn);
  host.appendChild(el);

  const finish = (committed) => {
    clearTimeout(timer);
    if (el.parentNode) el.parentNode.removeChild(el);
    if (currentToast && currentToast.el === el) currentToast = null;
    if (committed && onCommit) onCommit();
  };

  btn.addEventListener("click", () => {
    finish(false);
    if (onUndo) onUndo();
  });

  const timer = setTimeout(() => finish(true), duration);
  currentToast = { el, timer, onExpire: onCommit || null };
}

// Generic toast with a custom action button (e.g. "Reload"), no auto-commit callback.
export function actionToast(message, { actionLabel, onAction, duration = 8000 } = {}) {
  settleCurrentToast();
  const host = toastsHost();
  if (!host) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.setAttribute("role", "status");
  const span = document.createElement("span");
  span.textContent = message;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = actionLabel;
  el.appendChild(span);
  el.appendChild(btn);
  host.appendChild(el);
  const finish = () => {
    clearTimeout(timer);
    if (el.parentNode) el.parentNode.removeChild(el);
    if (currentToast && currentToast.el === el) currentToast = null;
  };
  btn.addEventListener("click", () => { finish(); if (onAction) onAction(); });
  const timer = setTimeout(finish, duration);
  currentToast = { el, timer, onExpire: null };
}

// Keyboard behaviour shared by every sheet: focus moves into it, Tab stays inside,
// Escape closes only the sheet on top, and focus returns where it was. Returns
// the function to call when the sheet closes.
const openSheets = [];
export function holdFocus(sheet, onEscape, initial = sheet) {
  const previous = document.activeElement;
  const entry = {};
  function onKey(e) {
    if (openSheets.at(-1) !== entry || e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") { e.preventDefault(); onEscape(); }
    if (e.key !== "Tab") return;
    const items = [...sheet.querySelectorAll('button, input, select, textarea, a[href], [tabindex="0"]')]
      .filter((el) => !el.disabled && el.getClientRects().length);
    if (!items.length) return;
    const first = items[0], last = items.at(-1), current = document.activeElement;
    if (!sheet.contains(current) || current === sheet) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
    else if (e.shiftKey && current === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && current === last) { e.preventDefault(); first.focus(); }
  }
  openSheets.push(entry);
  document.addEventListener("keydown", onKey);
  if (initial === sheet) { sheet.tabIndex = -1; sheet.style.outline = "none"; }
  initial.focus();
  return () => {
    document.removeEventListener("keydown", onKey);
    const at = openSheets.indexOf(entry);
    if (at >= 0) openSheets.splice(at, 1);
    if (previous?.isConnected) previous.focus();
  };
}

// Confirm dialog rendered as a small sheet-like modal. Returns a Promise<boolean>.
export function confirmDialog({ title, message, confirmLabel = "Confirm", cancelLabel = "Cancel", danger = false }) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "overlay";
    overlay.replaceChildren();

    const frame = document.createElement("div");
    frame.className = "frame";
    const sheet = document.createElement("div");
    sheet.className = "sheet";
    sheet.setAttribute("role", "alertdialog");
    sheet.setAttribute("aria-modal", "true");

    const body = document.createElement("div");
    body.className = "sheet-body";
    const h2 = document.createElement("h2");
    h2.style.fontSize = "15px";
    h2.style.marginBottom = "8px";
    h2.textContent = title;
    const p = document.createElement("p");
    p.style.color = "var(--text-2)";
    p.style.fontSize = "13px";
    p.textContent = message;
    body.appendChild(h2);
    body.appendChild(p);

    const foot = document.createElement("div");
    foot.className = "sheet-foot";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn ghost";
    cancelBtn.textContent = cancelLabel;
    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.className = danger ? "btn danger" : "btn primary";
    okBtn.textContent = confirmLabel;
    foot.appendChild(cancelBtn);
    foot.appendChild(okBtn);

    sheet.appendChild(body);
    sheet.appendChild(foot);
    frame.appendChild(sheet);
    overlay.appendChild(frame);
    document.body.appendChild(overlay);

    const release = holdFocus(sheet, () => close(false), okBtn);

    function close(result) {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      release();
      resolve(result);
    }

    cancelBtn.addEventListener("click", () => close(false));
    okBtn.addEventListener("click", () => close(true));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(false); });
  });
}
