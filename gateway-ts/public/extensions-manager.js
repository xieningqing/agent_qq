// 插件与 Skills 管理界面
// 这两个能力都落在磁盘上：插件是网关的插件目录，Skills 是 Agent 的 skill 目录。
// 页面只通过网关的同源 API 访问它们，与其余模块保持一致。

class ExtensionsManager {
  constructor() {
    this.plugins = [];
    this.skills = [];
    this.skillBusy = false;
    this.pluginBusy = false;
    this.skillQuery = "";
    this.skillEditor = null;
  }

  async init() {
    await Promise.all([
      this.loadPlugins().catch(() => {}),
      this.loadSkills().catch(() => {}),
    ]);
  }

  async load() {
    await Promise.all([this.loadPlugins(), this.loadSkills()]);
  }

  // ------------------------------------------------------------ 插件

  async loadPlugins() {
    const data = await api("/v1/plugins");
    this.plugins = data.plugins || [];
    this.renderPlugins();
    this.renderPluginCount();
  }

  async reloadPlugins() {
    const data = await api("/v1/plugins/reload", { method: "POST" });
    this.plugins = data.plugins || this.plugins;
    this.renderPlugins();
    this.renderPluginCount();
    await loadTools().catch(() => {});
  }

  renderPluginCount() {
    const count = document.getElementById("pluginCount");
    if (count) count.textContent = String(this.plugins.length);
  }

  renderPlugins() {
    const list = document.getElementById("pluginList");
    if (!list) return;
    if (!this.plugins.length) {
      list.innerHTML =
        "<div class='permissionEmpty'><strong>还没有安装插件</strong>" +
        "上传一个含 <code>plugin.yaml</code> 与入口文件的 ZIP，或把插件目录放进网关的插件目录。</div>";
      return;
    }
    list.innerHTML = "";
    this.plugins.forEach((plugin) => {
      const item = document.createElement("div");
      item.className = "item";
      const loaded = plugin.loaded !== false;
      const enabled = plugin.enabled !== false;
      const tags = [
        plugin.version ? "<span class='tag'>v" + escapeExtensionHtml(plugin.version) + "</span>" : "",
        loaded ? "<span class='tag ok'>已加载</span>" : "",
        !enabled ? "<span class='tag warn'>已停用</span>" : "",
      ].join("");
      item.innerHTML =
        "<div class='top'><strong>" + escapeExtensionHtml(plugin.name) + "</strong>" + tags +
        "<span class='sp meta'>" + (plugin.tools || []).length + " 个工具</span></div>" +
        (plugin.description ? "<div class='meta'>" + escapeExtensionHtml(plugin.description) + "</div>" : "") +
        (plugin.tools && plugin.tools.length
          ? "<div class='meta' style='margin-top:4px'>" + escapeExtensionHtml(plugin.tools.join(", ")) + "</div>"
          : "") +
        (plugin.error
          ? "<div class='msg show err' style='margin:8px 0 0;padding:6px 8px'>加载失败：" +
            escapeExtensionHtml(plugin.error) + "</div>"
          : "") +
        "<div class='row' style='margin-top:8px'>" +
          "<button class='act' data-plugin-action='" + (enabled ? "disable" : "enable") +
          "' data-plugin='" + escapeExtensionHtml(plugin.name) + "'>" +
          (enabled ? "停用" : "启用") + "</button>" +
          "<button class='act' data-plugin-reload='" + escapeExtensionHtml(plugin.name) + "'>重新加载</button>" +
          "<button class='act danger' data-plugin-remove='" + escapeExtensionHtml(plugin.name) + "'>删除</button>" +
        "</div>";
      list.appendChild(item);
    });
  }

  async togglePlugin(name, enable) {
    if (this.pluginBusy) return;
    this.pluginBusy = true;
    try {
      const result = await api(
        `/v1/plugins/${encodeURIComponent(name)}/${enable ? "enable" : "disable"}`,
        { method: "POST" },
      );
      this.plugins = result.plugins || this.plugins;
      this.renderPlugins();
      if (result.plugin && result.plugin.error) {
        show("toolsMsg", `插件「${name}」启用失败：${result.plugin.error}`, "err");
      } else {
        show("toolsMsg", enable ? `已启用插件「${name}」` : `已停用插件「${name}」`, "ok");
      }
      await loadTools().catch(() => {});
    } catch (error) {
      show("toolsMsg", "操作失败：" + error.message, "err");
    } finally {
      this.pluginBusy = false;
    }
  }

  async removePlugin(name) {
    const confirmed = window.adminEnhanced
      ? await window.adminEnhanced.showConfirm("删除插件", `删除插件「${name}」？该操作会移除它的文件、工具与已保存的状态。`)
      : confirm(`删除插件「${name}」？`);
    if (!confirmed) return;
    try {
      const result = await api(`/v1/plugins/${encodeURIComponent(name)}`, { method: "DELETE" });
      this.plugins = result.plugins || this.plugins.filter((plugin) => plugin.name !== name);
      this.renderPlugins();
      show("toolsMsg", `已删除插件「${name}」`, "ok");
      await loadTools().catch(() => {});
    } catch (error) {
      show("toolsMsg", "删除失败：" + error.message, "err");
    }
  }

  async installPlugin(file) {
    if (!file) return;
    if (!/\.zip$/i.test(file.name)) {
      show("toolsMsg", "插件包需要是 .zip 文件", "err");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      show("toolsMsg", "插件包不能超过 5 MB", "err");
      return;
    }
    try {
      const dataBase64 = await fileToBase64(file);
      const result = await api("/v1/plugins/install", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename: file.name, data_base64: dataBase64 }),
      });
      this.plugins = result.plugins || this.plugins;
      this.renderPlugins();
      const installed = this.plugins.find((plugin) => plugin.name === result.name);
      if (installed && installed.error) {
        show("toolsMsg", `已安装插件「${result.name}」，但加载失败：${installed.error}`, "err");
      } else {
        show("toolsMsg", `已安装插件「${result.name}」`, "ok");
      }
      await loadTools().catch(() => {});
    } catch (error) {
      show("toolsMsg", "安装失败：" + error.message, "err");
    }
  }

  // ------------------------------------------------------------ Skills

  async loadSkills() {
    const data = await api("/v1/skills");
    this.skills = data.skills || [];
    this.renderSkills();
    this.renderSkillCount();
  }

  renderSkillCount() {
    const count = document.getElementById("skillCount");
    if (count) count.textContent = String(this.skills.length);
  }

  filteredSkills() {
    const query = this.skillQuery.trim().toLowerCase();
    if (!query) return this.skills;
    return this.skills.filter((skill) =>
      [skill.name, skill.description, skill.content].join(" ").toLowerCase().includes(query),
    );
  }

  renderSkills() {
    const list = document.getElementById("skillList");
    if (!list) return;
    const skills = this.filteredSkills();
    if (!skills.length) {
      list.innerHTML = this.skills.length
        ? "<div class='permissionEmpty'><strong>没有匹配的 Skill</strong>请尝试其他搜索关键词。</div>"
        : "<div class='permissionEmpty'><strong>还没有 Skill</strong>" +
          "点「新建 Skill」写一份工作方法，或导入现成的 <code>SKILL.md</code> 或 ZIP 包。启用后 Agent 会在每轮对话中读取。</div>";
      return;
    }
    list.innerHTML = "";
    skills.forEach((skill) => {
      const item = document.createElement("div");
      item.className = "item" + (skill.enabled ? "" : " skillDisabled");
      item.innerHTML =
        "<div class='top'><strong>" + escapeExtensionHtml(skill.name) + "</strong>" +
          (skill.enabled ? "<span class='tag ok'>已启用</span>" : "<span class='tag warn'>已停用</span>") +
          "<span class='sp meta'>" + escapeExtensionHtml(skill.id) + "</span></div>" +
        (skill.description
          ? "<div class='meta'>" + escapeExtensionHtml(skill.description) + "</div>"
          : "<div class='meta'>未填写描述</div>") +
        "<div class='row' style='margin-top:8px'>" +
          "<button class='act' data-skill-edit='" + escapeExtensionHtml(skill.id) + "'>编辑</button>" +
          "<button class='act' data-skill-toggle='" + escapeExtensionHtml(skill.id) + "'>" +
            (skill.enabled ? "停用" : "启用") + "</button>" +
          "<button class='act danger' data-skill-remove='" + escapeExtensionHtml(skill.id) + "'>删除</button>" +
        "</div>";
      list.appendChild(item);
    });
  }

  async toggleSkill(skill) {
    if (this.skillBusy) return;
    this.skillBusy = true;
    try {
      await api(`/v1/skills/${encodeURIComponent(skill.id)}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: !skill.enabled }),
      });
      show("skillsMsg", skill.enabled ? `已停用「${skill.name}」` : `已启用「${skill.name}」`, "ok");
      await this.loadSkills();
    } catch (error) {
      show("skillsMsg", "操作失败：" + error.message, "err");
    } finally {
      this.skillBusy = false;
    }
  }

  async removeSkill(skill) {
    const confirmed = window.adminEnhanced
      ? await window.adminEnhanced.showConfirm("删除 Skill", `删除 Skill「${skill.name}」？此操作无法撤销。`)
      : confirm(`删除 Skill「${skill.name}」？`);
    if (!confirmed) return;
    try {
      await api(`/v1/skills/${encodeURIComponent(skill.id)}`, { method: "DELETE" });
      show("skillsMsg", `已删除「${skill.name}」`, "ok");
      await this.loadSkills();
    } catch (error) {
      show("skillsMsg", "删除失败：" + error.message, "err");
    }
  }

  openSkillEditor(skill) {
    const dialog = document.getElementById("skillDialog");
    if (!dialog) return;
    const editing = !!skill;
    this.skillEditor = editing ? skill.id : null;
    document.getElementById("skillDialogTitle").textContent = editing ? "编辑 Skill" : "新建 Skill";
    document.getElementById("skillName").value = skill?.name || "";
    document.getElementById("skillDescription").value = skill?.description || "";
    document.getElementById("skillContent").value = skill?.content || "";
    document.getElementById("skillEnabled").checked = skill ? skill.enabled !== false : true;
    show("skillDialogMsg", "", "ok");
    document.getElementById("skillDialogMsg").classList.remove("show");
    dialog.showModal();
    document.getElementById("skillName").focus();
  }

  async saveSkill() {
    const name = document.getElementById("skillName").value.trim();
    const description = document.getElementById("skillDescription").value.trim();
    const content = document.getElementById("skillContent").value.trim();
    const enabled = document.getElementById("skillEnabled").checked;
    if (!name) {
      show("skillDialogMsg", "请填写名称", "err");
      return;
    }
    if (!content) {
      show("skillDialogMsg", "请填写 Skill 内容", "err");
      return;
    }
    const button = document.getElementById("skillDialogSave");
    button.disabled = true;
    try {
      const payload = { name, description, content, enabled };
      if (this.skillEditor) {
        await api(`/v1/skills/${encodeURIComponent(this.skillEditor)}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
      } else {
        await api("/v1/skills", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
      }
      document.getElementById("skillDialog").close();
      show("skillsMsg", this.skillEditor ? `已保存「${name}」` : `已创建「${name}」`, "ok");
      await this.loadSkills();
    } catch (error) {
      show("skillDialogMsg", "保存失败：" + error.message, "err");
    } finally {
      button.disabled = false;
    }
  }

  async importSkill(file) {
    if (!file) return;
    if (!/\.(md|zip)$/i.test(file.name)) {
      show("skillsMsg", "只支持 SKILL.md 或 .zip 文件", "err");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      show("skillsMsg", "导入文件不能超过 5 MB", "err");
      return;
    }
    try {
      const dataBase64 = await fileToBase64(file);
      const result = await api("/v1/skills/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename: file.name, data_base64: dataBase64 }),
      });
      const imported = result.imported || [];
      show("skillsMsg", `已导入 ${imported.length} 个 Skill：${imported.map((skill) => skill.name).join("、")}`, "ok");
      await this.loadSkills();
    } catch (error) {
      show("skillsMsg", "导入失败：" + error.message, "err");
    }
  }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      resolve(result.includes(",") ? result.slice(result.indexOf(",") + 1) : result);
    };
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

function escapeExtensionHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

if (typeof window !== "undefined") {
  window.extensionsManager = new ExtensionsManager();
}
