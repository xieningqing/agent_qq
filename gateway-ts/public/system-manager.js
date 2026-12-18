function escSystem(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

async function loadSecretsView() {
  try {
    const data = await api("/v1/agent/secrets");
    document.getElementById("secretsMsg").classList.remove("show");
    document.getElementById("secretStorageInfo").textContent =
      `${data.storage} · 数据库 ${data.database} · 主密钥来源：${data.master_key_source === "environment" ? "环境变量" : "本地文件"}`;
  } catch (error) {
    document.getElementById("secretStorageInfo").textContent = "无法读取存储状态";
    show("secretsMsg", error.status === 404 ? "当前服务未提供密钥管理接口，请检查 Gateway 和 Agent 是否已更新。" : error.message, "err");
  }
}

async function loadSystemView() {
  const health = document.getElementById("systemHealth");
  health.setAttribute("aria-busy", "true");
  try {
    const data = await api("/v1/system/status");
    document.getElementById("systemMsg").classList.remove("show");
    document.getElementById("loadServiceLogs").disabled = !data.docker.available;
    const uptime = typeof formatUptime === "function"
      ? formatUptime(data.gateway.uptime_s)
      : `${data.gateway.uptime_s} 秒`;
    const cards = [
      ["Gateway", data.gateway.reachable, `运行 ${uptime}`],
      ["Agent", data.agent.reachable, data.agent.reachable ? "心跳正常" : "心跳异常"],
      ["NoneBot 服务", data.nonebot.configured ? data.nonebot.reachable : "off", data.nonebot.configured ? (data.nonebot.reachable ? `健康检查可达 · OneBot ${data.nonebot.connected ? "已连接" : "等待连接"}` : (data.nonebot.error || "不可达")) : "未启用桥接模式，当前直接通过 WebSocket 接入"],
      ["QQ / OneBot", data.napcat.onebot_connected, data.napcat.login?.nickname ? `${data.napcat.login.nickname} (${data.napcat.login.user_id})` : "协议端未连接或未登录"],
    ];
    document.getElementById("systemHealth").innerHTML = cards.map(([name, state, detail]) => {
      const tone = state === "off" ? "" : (state ? "ok" : "err");
      const label = state === "off" ? "未启用" : (state ? "正常" : "异常");
      return `<div class="panel" style="margin:0"><div class="row"><span class="dot ${tone}"></span><strong>${escSystem(name)}</strong><span class="tag ${tone}">${label}</span></div><p class="hint" style="margin:8px 0 0">${escSystem(detail)}</p></div>`;
    }).join("");
    document.getElementById("dockerControlInfo").textContent = data.docker.available
      ? (data.docker.controls ? "服务控制已启用" : "服务控制未启用")
      : "网关未连接 Docker，无法在这里管理容器或读取日志。";
    document.getElementById("dockerServiceList").innerHTML = data.docker.available
      ? (data.docker.containers.length ? data.docker.containers.map(item => {
          const service = escSystem(item.Service);
          const stateLabels = { running: "运行中", exited: "已停止", restarting: "重启中", paused: "已暂停", created: "已创建", dead: "异常" };
          const stateLabel = stateLabels[String(item.State).toLowerCase()] || item.State;
          const actionLabels = { restart: "重启", stop: "停止", start: "启动" };
          return `<div class="item"><div class="top"><strong>${service}</strong><span class="tag ${String(item.State).toLowerCase() === "running" ? "ok" : "warn"}">${escSystem(stateLabel)}</span><span class="sp"></span>${data.docker.controls ? ["restart", "stop", "start"].filter(action => service !== "gateway" || action === "start").map(action => `<button class="act ${action === "stop" ? "danger" : ""}" data-service-action="${action}" data-service="${service}">${escSystem(actionLabels[action] || action)}</button>`).join("") : ""}</div><div class="meta">${escSystem(item.Status || "")}</div></div>`;
        }).join("") : data.docker.controls ? '<div class="meta">未发现项目容器；请检查 Compose 项目名称。</div>' : '<div class="meta">容器控制未启用。请在 WSL 中用 docker compose 查看并管理服务。</div>')
      : '';
    if (data.docker.error) show("systemMsg", "Docker 状态读取失败：" + data.docker.error, "err");
  } catch (error) {
    const message = error.status === 404
      ? "当前运行的 Gateway 没有系统状态接口。请在 WSL 的 deploy 目录重新构建 Gateway 后刷新页面。"
      : error.message;
    health.querySelectorAll(".tag").forEach(badge => {
      badge.className = "tag warn";
      badge.textContent = "状态待确认";
    });
    health.querySelectorAll(".dot").forEach(dot => { dot.className = "dot warn"; });
    show("systemMsg", "刷新失败，以下为上次读取的数据：" + message, "err");
  } finally {
    health.setAttribute("aria-busy", "false");
  }
}

document.getElementById("reloadSecrets").addEventListener("click", loadSecretsView);
document.getElementById("migrateSecrets").addEventListener("click", async () => {
  const ok = window.adminEnhanced ? await window.adminEnhanced.showConfirm("迁移旧密钥", "将旧 YAML 配置中的密钥加密写入 SQLite，并清除旧文件中的对应明文字段。继续？") : confirm("迁移旧配置密钥？");
  if (!ok) return;
  try {
    const result = await api("/v1/agent/secrets/migrate", { method: "POST" });
    show("secretsMsg", result.message, "ok");
    await loadSecretsView();
    await loadModelConfig();
  } catch (error) { show("secretsMsg", error.message, "err"); }
});
document.getElementById("refreshSystem").addEventListener("click", loadSystemView);
document.getElementById("loadServiceLogs").addEventListener("click", async () => {
  try {
    const result = await api(`/v1/system/services/${encodeURIComponent(document.getElementById("logService").value)}/logs`);
    document.getElementById("serviceLogs").textContent = result.logs || "暂无日志";
  } catch (error) { show("systemMsg", error.message, "err"); }
});
document.getElementById("dockerServiceList").addEventListener("click", async event => {
  const button = event.target.closest("[data-service-action]");
  if (!button) return;
  const ok = window.adminEnhanced ? await window.adminEnhanced.showConfirm(`${button.dataset.serviceAction} 服务`, `确认对 ${button.dataset.service} 执行 ${button.dataset.serviceAction}？`) : confirm("确认操作服务？");
  if (!ok) return;
  try {
    await api(`/v1/system/services/${encodeURIComponent(button.dataset.service)}/${encodeURIComponent(button.dataset.serviceAction)}`, { method: "POST" });
    show("systemMsg", "操作已执行", "ok");
    await new Promise(resolve => setTimeout(resolve, 2500));
    await loadSystemView();
  } catch (error) { show("systemMsg", error.message, "err"); }
});

window.systemManagerLoadSecrets = loadSecretsView;
