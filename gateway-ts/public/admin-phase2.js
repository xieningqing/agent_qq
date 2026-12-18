// Enhanced admin panel features - Phase 2
// Usability improvements

// ============================================
// 1. MCP Command Line Parser
// ============================================

/**
 * Parse a full command line into command and arguments
 * Supports quotes, escaping, and common shells
 */
function parseFullCommandLine(cmdline) {
  const tokens = [];
  let current = '';
  let inQuote = null;
  let escaped = false;
  
  for (let i = 0; i < cmdline.length; i++) {
    const char = cmdline[i];
    
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    
    if (char === '\\') {
      escaped = true;
      continue;
    }
    
    if (char === '"' || char === "'") {
      if (inQuote === char) {
        inQuote = null;
      } else if (!inQuote) {
        inQuote = char;
      } else {
        current += char;
      }
      continue;
    }
    
    if (!inQuote && /\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    
    current += char;
  }
  
  if (current) {
    tokens.push(current);
  }
  
  return tokens;
}

/**
 * Smart paste handler for MCP command field
 */
function handleMcpCommandPaste(event, row) {
  const pastedText = (event.clipboardData || window.clipboardData).getData('text');
  
  // Check if it looks like a full command line
  const trimmed = pastedText.trim();
  const tokens = parseFullCommandLine(trimmed);
  
  if (tokens.length <= 1) {
    // Single token, let default paste happen
    return;
  }
  
  event.preventDefault();
  
  // First token is the command
  const commandInput = row.querySelector('.endpoint');
  if (commandInput) {
    commandInput.value = tokens[0];
  }
  
  // Rest are arguments
  const argsContainer = row.querySelector('.argsEditor');
  if (argsContainer && tokens.length > 1) {
    // Clear existing args except the template
    argsContainer.querySelectorAll('.argRow').forEach(row => row.remove());
    
    // Add new args
    tokens.slice(1).forEach(arg => {
      addMcpArgument(argsContainer, arg);
    });
    
    // Show success feedback
    if (typeof showToast === 'function') {
      showToast(`已解析命令：${tokens[0]} + ${tokens.length - 1} 个参数`, 'success');
    }
  }
}

/**
 * Add a single argument to MCP args editor
 */
function addMcpArgument(container, value = '') {
  const row = document.createElement('div');
  row.className = 'argRow';
  row.innerHTML = `
    <input type="text" class="argValue" value="${escapeHtml(value)}" placeholder="参数">
    <button type="button" class="argRemove" title="移除">×</button>
  `;
  
  row.querySelector('.argRemove').addEventListener('click', () => {
    row.remove();
    if (window.adminEnhanced) window.adminEnhanced.markDirty('mcp');
  });
  
  row.querySelector('.argValue').addEventListener('input', () => {
    if (window.adminEnhanced) window.adminEnhanced.markDirty('mcp');
  });
  
  container.appendChild(row);
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// ============================================
// 2. Tool Search and Filter
// ============================================

class ToolSearchManager {
  constructor() {
    this.allTools = [];
    this.filteredTools = [];
    this.searchQuery = '';
    this.activeCategory = 'all';
    this.categories = {
      all: { label: '全部', count: 0 },
      builtin: { label: '内置工具', count: 0 },
      plugin: { label: '插件', count: 0 },
      mcp: { label: 'MCP', count: 0 }
    };
  }
  
  setTools(tools) {
    this.allTools = tools.map(tool => ({
      ...tool,
      category: this.detectCategory(tool),
      searchText: this.buildSearchText(tool)
    }));
    this.updateCategoryCounts();
    this.applyFilter();
  }
  
  detectCategory(tool) {
    const name = tool.name || '';
    if (name.startsWith('mcp_')) return 'mcp';
    if (tool.plugin) return 'plugin';
    return 'builtin';
  }
  
  buildSearchText(tool) {
    return [
      tool.name || '',
      tool.description || '',
      tool.plugin || ''
    ].join(' ').toLowerCase();
  }
  
  updateCategoryCounts() {
    Object.keys(this.categories).forEach(key => {
      this.categories[key].count = 0;
    });
    
    this.allTools.forEach(tool => {
      this.categories[tool.category].count++;
      this.categories.all.count++;
    });
  }
  
  setSearchQuery(query) {
    this.searchQuery = query.toLowerCase().trim();
    this.applyFilter();
  }
  
  setCategory(category) {
    this.activeCategory = category;
    this.applyFilter();
  }
  
  applyFilter() {
    this.filteredTools = this.allTools.filter(tool => {
      // Category filter
      if (this.activeCategory !== 'all' && tool.category !== this.activeCategory) {
        return false;
      }
      
      // Search filter
      if (this.searchQuery && !tool.searchText.includes(this.searchQuery)) {
        return false;
      }
      
      return true;
    });
    
    this.render();
  }
  
  render() {
    // This will be called by the main interface
    if (typeof this.onUpdate === 'function') {
      this.onUpdate({
        filtered: this.filteredTools,
        total: this.allTools.length,
        categories: this.categories,
        activeCategory: this.activeCategory
      });
    }
  }
}

// ============================================
// 3. Batch Operations
// ============================================

/**
 * Parse multi-line QQ numbers
 */
function parseQQList(text) {
  const lines = text.split(/[\n,，;；\s]+/);
  const qqs = [];
  const errors = [];
  
  lines.forEach(line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    
    if (window.adminEnhanced && window.adminEnhanced.validateQQ(trimmed)) {
      qqs.push(trimmed);
    } else {
      errors.push(trimmed);
    }
  });
  
  return { qqs, errors };
}

/**
 * Show batch add QQ dialog
 */
function showBatchAddQQDialog(targetArray, callback) {
  const dialog = document.createElement('dialog');
  dialog.className = 'batchDialog';
  dialog.innerHTML = `
    <div class="dialogHead">
      <div>
        <h3>批量添加 QQ</h3>
        <p class="meta">每行一个 QQ 号，或用逗号分隔</p>
      </div>
      <button class="dialogClose" type="button" aria-label="关闭">&times;</button>
    </div>
    <div class="dialogBody">
      <textarea id="batchQQInput" rows="10" placeholder="10001&#10;10002&#10;10003&#10;或: 10001, 10002, 10003"></textarea>
      <div id="batchQQPreview" style="margin-top:12px; display:none;">
        <div class="meta" style="margin-bottom:6px;">预览:</div>
        <div id="batchQQList"></div>
      </div>
      <div id="batchQQError" class="msg err" style="display:none; margin-top:12px;"></div>
    </div>
    <div class="dialogActions">
      <button class="act" type="button" id="batchQQCancel">取消</button>
      <button class="act primary" type="button" id="batchQQAdd" disabled>添加</button>
    </div>
  `;
  
  document.body.appendChild(dialog);
  
  const input = dialog.querySelector('#batchQQInput');
  const preview = dialog.querySelector('#batchQQPreview');
  const list = dialog.querySelector('#batchQQList');
  const error = dialog.querySelector('#batchQQError');
  const addBtn = dialog.querySelector('#batchQQAdd');
  
  let parsedResult = { qqs: [], errors: [] };
  
  input.addEventListener('input', () => {
    parsedResult = parseQQList(input.value);
    
    if (parsedResult.qqs.length > 0) {
      preview.style.display = 'block';
      list.innerHTML = parsedResult.qqs.map(qq => 
        `<span class="tag" style="margin:2px;">${qq}</span>`
      ).join('');
      addBtn.disabled = false;
      addBtn.textContent = `添加 ${parsedResult.qqs.length} 个`;
    } else {
      preview.style.display = 'none';
      addBtn.disabled = true;
      addBtn.textContent = '添加';
    }
    
    if (parsedResult.errors.length > 0) {
      error.style.display = 'block';
      error.textContent = `无效的 QQ 号: ${parsedResult.errors.join(', ')}`;
    } else {
      error.style.display = 'none';
    }
  });
  
  dialog.querySelector('.dialogClose').addEventListener('click', () => {
    dialog.close();
    dialog.remove();
  });
  
  dialog.querySelector('#batchQQCancel').addEventListener('click', () => {
    dialog.close();
    dialog.remove();
  });
  
  dialog.querySelector('#batchQQAdd').addEventListener('click', () => {
    const newQQs = parsedResult.qqs.filter(qq => !targetArray.includes(qq));
    if (newQQs.length > 0) {
      targetArray.push(...newQQs);
      callback(newQQs.length);
    }
    dialog.close();
    dialog.remove();
  });
  
  dialog.showModal();
}

/**
 * Export configuration as JSON
 */
function exportConfig(config, filename = 'agent-config.json') {
  const json = JSON.stringify(config, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  
  URL.revokeObjectURL(url);
}

/**
 * Import configuration from JSON
 */
function importConfig(callback) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json';
  
  input.addEventListener('change', (event) => {
    const file = event.target.files[0];
    if (!file) return;
    
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const config = JSON.parse(e.target.result);
        callback(config, null);
      } catch (error) {
        callback(null, '配置文件格式错误: ' + error.message);
      }
    };
    reader.readAsText(file);
  });
  
  input.click();
}

// ============================================
// 4. Toast Notifications
// ============================================

function showToast(message, type = 'info', duration = 3000) {
  // Check if toast container exists
  let container = document.getElementById('toastContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toastContainer';
    container.style.cssText = `
      position: fixed;
      top: 70px;
      right: 20px;
      z-index: 10000;
      display: flex;
      flex-direction: column;
      gap: 8px;
      pointer-events: none;
    `;
    document.body.appendChild(container);
  }
  
  const toast = document.createElement('div');
  toast.className = 'toast toast-' + type;
  toast.style.cssText = `
    padding: 12px 16px;
    border-radius: 6px;
    background: var(--panel);
    color: var(--ink);
    box-shadow: 0 4px 12px rgba(24, 35, 28, 0.15);
    border: 1px solid var(--line);
    font-size: 13px;
    max-width: 320px;
    pointer-events: auto;
    animation: slideIn 0.3s ease;
  `;
  
  if (type === 'success') {
    toast.style.borderColor = 'var(--ok)';
    toast.style.borderLeftWidth = '3px';
  } else if (type === 'error') {
    toast.style.borderColor = 'var(--err)';
    toast.style.borderLeftWidth = '3px';
  } else if (type === 'warn') {
    toast.style.borderColor = 'var(--warn)';
    toast.style.borderLeftWidth = '3px';
  }
  
  toast.textContent = message;
  container.appendChild(toast);
  
  // Auto remove
  setTimeout(() => {
    toast.style.animation = 'slideOut 0.3s ease';
    setTimeout(() => {
      toast.remove();
      if (container.children.length === 0) {
        container.remove();
      }
    }, 300);
  }, duration);
}

// Add animations to document
if (!document.getElementById('toastAnimations')) {
  const style = document.createElement('style');
  style.id = 'toastAnimations';
  style.textContent = `
    @keyframes slideIn {
      from {
        transform: translateX(100%);
        opacity: 0;
      }
      to {
        transform: translateX(0);
        opacity: 1;
      }
    }
    @keyframes slideOut {
      from {
        transform: translateX(0);
        opacity: 1;
      }
      to {
        transform: translateX(100%);
        opacity: 0;
      }
    }
  `;
  document.head.appendChild(style);
}

// ============================================
// Initialize Phase 2 Features
// ============================================

function initPhase2Features() {
  console.log('🚀 Initializing Phase 2 features...');
  
  // Setup MCP command paste handler
  document.addEventListener('paste', (event) => {
    const target = event.target;
    if (target.matches('#mcp .endpoint')) {
      const row = target.closest('tr');
      if (row) {
        handleMcpCommandPaste(event, row);
      }
    }
  });
  
  console.log('✅ Phase 2 features initialized');
}

// Export for use in main HTML
if (typeof window !== 'undefined') {
  window.adminPhase2 = {
    parseFullCommandLine,
    handleMcpCommandPaste,
    addMcpArgument,
    ToolSearchManager,
    parseQQList,
    showBatchAddQQDialog,
    exportConfig,
    importConfig,
    showToast,
    initPhase2Features
  };
  
  // Also export showToast globally for phase 1 to use
  window.showToast = showToast;
}
