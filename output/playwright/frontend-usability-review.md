# 前端可用性审查与桌面优化记录

## 原审查结论

审查范围为模型与渠道、权限、记忆、系统状态；以首次配置、保存、测试、删除、错误恢复为重点。原始复现使用隔离的模拟 API，没有修改真实部署数据。

原界面存在以下问题：

- 错误提示调用未定义的 `setModelView()`，删除唯一渠道时触发脚本异常。
- 测试成功后修改服务地址，旧的成功提示依然显示。
- 模型嵌套在渠道中，不能更换使用渠道；删除渠道却要求先切换模型。
- 网络错误原样显示 `All connection attempts failed`，缺少排障指引。
- 默认模型草稿与顶部摘要不一致；保存入口离实际编辑区较远。
- 表单标签未关联输入；回复上限数值框和滑杆范围不同。
- 权限搜索触发未保存提示，删除记忆没有确认，系统刷新失败后旧绿色状态仍显示。
- 新渠道帮助文案错误地把密钥保存位置描述为 YAML。

原审查证据：[frontend-usability-evidence.json](frontend-usability-evidence.json)。

## 本轮桌面优化

根据用户要求，不再围绕手机布局扩展。这次保持现有绿色管理台风格，调整操作结构：

- 将菜单改为“AI 配置”，提供“模型配置 / 服务渠道 / 对话与记忆”三个子视图。
- 模型提供显示名称、API 模型 ID、使用渠道三个基础字段，可直接迁移渠道。
- 高级参数默认收起；保留温度滑杆，回复上限改用精确数值和常用预设。
- 顶部保存栏固定在滚动时可见的位置，说明模型与渠道一起保存；对话与记忆保持独立保存。
- 区分当前默认与待保存默认，避免把草稿当作线上生效状态。
- 保存期间禁用编辑与重复提交；保存失败保留输入；放弃修改需确认。
- 修改配置会清除旧测试结果，迟到的测试响应不会覆盖新配置的状态。
- 增加地址、模型字段校验、网络错误排查文案及配置读取重试入口。
- 修复权限搜索错误脏状态、记忆删除保护及系统状态过期提示。

## 验证

- 隔离模拟接口的真实 Chromium 浏览器回归：17 项通过，页面脚本错误为 0。
- 网关 TypeScript 构建通过。
- 网关管理接口及配置相关测试：26 项通过。
- 检查桌面 1440 和 1024 像素宽度；1024 下没有页面横向溢出。
- 没有使用真实 LLM 调用验证用户渠道，也没有部署或重启容器。

回归脚本：[frontend-desktop-regression.cjs](frontend-desktop-regression.cjs)  
结构化结果：[frontend-desktop-regression.json](frontend-desktop-regression.json)  
模型截图：[desktop-models-after.png](desktop-models-after.png)  
渠道截图：[desktop-channels-after.png](desktop-channels-after.png)

## 在 WSL 更新现有部署

前端资源被打包进 Gateway 镜像，本地源码修改不会自动替换已运行容器中的文件。在共享源码目录执行：

```bash
cd /mnt/e/project/python/agent_qq/deploy
docker compose up -d --build --no-deps gateway
```

然后在原管理页面按 Ctrl+F5 强制刷新。该命令不删除持久化数据卷，不重建 NapCat、NoneBot 或 Agent；Gateway 会有短暂重启。
