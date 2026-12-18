// Enhanced admin panel features
// Phase 1: Safety & Validation

// Track unsaved changes
const dirtyState = {
  bot: false,
  model: false,
  context: false,
  permission: false,
  mcp: false,
  tasks: false,
  routing: false,
  roles: false
};

function markDirty(section) {
  dirtyState[section] = true;
  updateSaveButtons();
  updatePageTitle();
  if (section === "model" && typeof updateModelWorkspace === "function") updateModelWorkspace();
}

function markClean(section) {
  dirtyState[section] = false;
  updateSaveButtons();
  updatePageTitle();
  if (section === "model" && typeof updateModelWorkspace === "function") updateModelWorkspace();
}

function hasUnsavedChanges() {
  return Object.values(dirtyState).some(v => v);
}

function updateSaveButtons() {
  const sections = {
    bot: ["saveBot"],
    model: ["saveModel"],
    context: ["saveContext"],
    permission: ["savePermission"],
    mcp: ["saveMcp"],
    tasks: ["saveTasks"],
    routing: ["saveRouting"],
    roles: ["saveRoles"]
  };
  Object.entries(sections).forEach(([key, ids]) => {
    ids.forEach(id => {
      const btn = document.getElementById(id);
      if (btn) {
        const originalText = btn.dataset.originalText || btn.textContent.replace(" *", "");
        if (!btn.dataset.originalText) btn.dataset.originalText = originalText;
        btn.textContent = dirtyState[key] ? originalText + " *" : originalText;
        btn.style.fontWeight = dirtyState[key] ? "650" : "";
      }
    });
  });
}

function updatePageTitle() {
  const title = "QQ Agent 管理台";
  document.title = hasUnsavedChanges() ? "* " + title : title;
}

// Generic confirm dialog
let pendingConfirm = null;
function showConfirm(title, message) {
  return new Promise((resolve) => {
    const dialog = document.getElementById("confirmDialog");
    if (!dialog) {
      // Fallback for browsers without dialog support
      resolve(window.confirm(message));
      return;
    }
    // A second confirmation while one is open replaces it instead of throwing
    // InvalidStateError from showModal().
    if (pendingConfirm) {
      const previous = pendingConfirm;
      pendingConfirm = null;
      previous.cleanup();
      previous.resolve(false);
    }

    const okBtn = document.getElementById("confirmOk");
    const cancelBtn = document.getElementById("confirmCancel");
    const closeBtn = document.getElementById("confirmClose");
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      if (pendingConfirm === current) pendingConfirm = null;
      cleanup();
      resolve(value);
    };
    const cleanup = () => {
      okBtn.removeEventListener("click", handleOk);
      cancelBtn.removeEventListener("click", handleCancel);
      closeBtn.removeEventListener("click", handleCancel);
      dialog.removeEventListener("cancel", handleCancel);
      if (dialog.open) dialog.close();
    };
    const handleOk = () => settle(true);
    const handleCancel = (event) => {
      if (event && event.type === "cancel") event.preventDefault();
      settle(false);
    };
    const current = { resolve, cleanup };
    pendingConfirm = current;

    document.getElementById("confirmTitle").textContent = title;
    document.getElementById("confirmMessage").textContent = message;
    okBtn.addEventListener("click", handleOk);
    cancelBtn.addEventListener("click", handleCancel);
    closeBtn.addEventListener("click", handleCancel);
    dialog.addEventListener("cancel", handleCancel);

    try {
      dialog.showModal();
    } catch (e) {
      if (pendingConfirm === current) pendingConfirm = null;
      cleanup();
      resolve(window.confirm(message));
    }
  });
}

// Validation helpers
function validateQQ(qq) {
  const str = String(qq).trim();
  return /^\d{5,12}$/.test(str);
}

function validateUrl(url) {
  if (!url) return true; // Empty URLs are allowed
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

function validateCron(cron) {
  const fields = String(cron || "").trim().split(/\s+/);
  const limits = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  if (fields.length !== 5) return false;
  return fields.every((field, index) => field.split(",").every(part => {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match || (match[2] !== undefined && Number(match[2]) < 1)) return false;
    if (match[1] === "*") return true;
    const [low, high = low] = match[1].split("-").map(Number);
    return low >= limits[index][0] && high <= limits[index][1] && high >= low;
  }));
}

function validateApiKey(key) {
  if (!key) return true; // Empty is OK (will use stored key)
  // Basic checks: should be a reasonable length and format
  const trimmed = key.trim();
  if (trimmed.length < 10) return false;
  if (!/^[a-zA-Z0-9_\-\.]+$/.test(trimmed)) return false;
  return true;
}

// Real-time validation feedback
function attachValidation(input, validator, errorMsg) {
  const showError = () => {
    input.style.borderColor = "var(--err)";
    input.title = errorMsg;
  };
  
  const clearError = () => {
    input.style.borderColor = "";
    input.title = "";
  };
  
  input.addEventListener("blur", () => {
    const value = input.value.trim();
    if (value && !validator(value)) {
      showError();
    } else {
      clearError();
    }
  });
  
  input.addEventListener("input", () => {
    if (input.style.borderColor) {
      const value = input.value.trim();
      if (!value || validator(value)) {
        clearError();
      }
    }
  });
}

// Warn before leaving page with unsaved changes
window.addEventListener("beforeunload", (event) => {
  if (hasUnsavedChanges()) {
    event.preventDefault();
    event.returnValue = "您有未保存的更改，确定要离开吗？";
    return event.returnValue;
  }
});

// Enhanced delete with confirmation
async function safeDelete(itemType, itemName, callback) {
  const confirmed = await showConfirm(
    "确认删除",
    `确定要删除${itemType}"${itemName}"吗？此操作无法撤销。`
  );
  if (confirmed) {
    callback();
  }
}

// Show validation errors in a friendly way
function showValidationError(sectionId, message) {
  const msgId = sectionId + "Msg";
  if (typeof show === "function") {
    show(msgId, message, "err");
  }
  // Also show a toast notification if available
  if (typeof showToast === "function") {
    showToast(message, "error");
  }
}

// Initialize enhanced features
function initEnhancedFeatures() {
  // Add confirm dialog to DOM if not exists
  if (!document.getElementById("confirmDialog")) {
    const dialog = document.createElement("dialog");
    dialog.id = "confirmDialog";
    dialog.innerHTML = `
      <div class="dialogHead">
        <div>
          <h3 id="confirmTitle">确认操作</h3>
          <p class="meta" id="confirmMessage"></p>
        </div>
        <button class="dialogClose" type="button" id="confirmClose" aria-label="关闭">&times;</button>
      </div>
      <div class="dialogActions">
        <button class="act" type="button" id="confirmCancel">取消</button>
        <button class="act danger primary" type="button" id="confirmOk">确认</button>
      </div>
    `;
    document.body.appendChild(dialog);
  }
  
  // Track input changes for dirty state
  document.addEventListener("input", (event) => {
    const target = event.target;
    if (target.matches("#context input")) {
      markDirty("context");
    } else if (target.matches("#model input, #model select, #model textarea")) {
      markDirty("model");
    } else if (target.matches("#permission input, #permission select") && target.id !== "permissionSearch") {
      markDirty("permission");
    } else if (target.matches("#mcp input, #mcp select, #mcp textarea")) {
      markDirty("mcp");
    } else if (target.matches("#tasks input")) {
      markDirty("tasks");
    }
  });
  
  // Add keyboard shortcuts
  document.addEventListener("keydown", (event) => {
    // Ctrl+S / Cmd+S to save
    if ((event.ctrlKey || event.metaKey) && event.key === "s") {
      event.preventDefault();
      const activeSection = document.querySelector("section.active");
      if (activeSection) {
        const saveBtn = activeSection.id === "model" && state.modelView === "context"
          ? document.getElementById("saveContext") : activeSection.querySelector("button[id^='save']");
        if (saveBtn && !saveBtn.disabled) {
          saveBtn.click();
        }
      }
    }
  });
  
  document.addEventListener("click", event => {
    if (event.target.closest("#addMcp, #mcp .argAdd, #mcp .argDel, #mcp .rm")) markDirty("mcp");
    if (event.target.closest("#addTask")) markDirty("tasks");
  });

  console.log("✅ Enhanced admin features initialized");
}

// Export for use in main HTML
if (typeof window !== "undefined") {
  window.adminEnhanced = {
    markDirty,
    markClean,
    showConfirm,
    safeDelete,
    validateQQ,
    validateUrl,
    validateCron,
    validateApiKey,
    attachValidation,
    showValidationError,
    initEnhancedFeatures
  };
}
