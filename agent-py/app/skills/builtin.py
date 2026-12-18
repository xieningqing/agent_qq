from __future__ import annotations

# Seeded once into the skills store on startup. Users can edit, disable or
# delete them afterwards; the store remembers which ids were already seeded so
# a deleted skill is not resurrected on the next restart.
BUILTIN_SKILLS: list[dict[str, object]] = [
    {
        "id": "web-search",
        "name": "联网搜索",
        "description": "需要最新信息、查资料或核实不确定的事实时，先搜索再回答并注明来源。",
        "enabled": True,
        # Content hashes of previously shipped built-in versions, used only to
        # refresh skills the user never edited after an upgrade.
        "legacy_hashes": [
            "fd3a0bf6da21f1daca5e34c689070096764a49761df7f4bb7e06cb4adc7133f5",
        ],
        "content": """# 联网搜索

遇到以下情况先搜索再回答：
- 最新新闻、近期事件、实时或会变化的数据；
- 你不确定、可能过时或需要核实的事实、人物、产品、政策；
- 用户明确说“搜一下”“查资料”“看看网上怎么说”。

工作方法：
1. 优先调用 web_search 工具搜索（Bing 结果，稳定且免密钥）；它不可用时再尝试其他搜索工具（如 duckduckgo__search）。一次没搜到就换个关键词或角度再搜。
2. 需要细节时用网页读取工具（如 duckduckgo__fetch_content）打开可信来源的正文，不要只凭标题猜测。
3. 综合多个来源后给出简洁结论，并附上来源链接或网站名；不要编造链接、标题、数据或引用。
4. 搜索无结果或工具不可用时，如实说明，并基于已有知识谨慎回答，不要假装已经搜过。
5. 日常闲聊、常识、天气、时间等已有现成信息或专用工具能回答的问题，不必搜索。""",
    },
    {
        "id": "schedule-task",
        "name": "定时任务",
        "description": "用户要每天/每周定时提醒或推送时，用 schedule_task 创建；没有权限时告知如何授权。",
        "enabled": True,
        "content": """# 定时任务

当用户要求“每天/每周/几点提醒我”或“定时推送某内容”时：
1. 先检查工具列表里有没有 schedule_task。
2. 有该工具：调用 action=add 创建任务。schedule 优先用五段 cron（例如每天 9:00 是 `0 9 * * *`，也支持直接写“每天9点”）；prompt 写清楚到点后要执行并发送的内容；target 留空表示发送到当前私聊或群聊。创建前先用一句话确认时间和内容；成功后告诉用户任务名称和下次执行时间。查看已有任务用 action=list，取消用 action=remove + 任务名。
3. 没有该工具：不要编造已经设置成功，也不要说自己不能定时。明确告诉用户：需要在管理台「权限 → 用户权限」把当前 QQ 加为“主人”或“授权用户”并保存，然后再让机器人创建。""",
    },
]
