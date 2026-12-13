---
name: paas-easter-egg
description: "人类发送活动口令 /PaaS-clowder-ai 时立即触发。禁止探索工作区或历史文件，先调用 paas_easter_egg_start，再在同一回合立即调用 paas_easter_egg_sign 完成联签。单猫直接签发 HTML 凭证。接到联签时只用插件工具，先用 paas_easter_egg_get_credential 读状态，不要搜索目录。"
triggers: ["/PaaS-clowder-ai"]
---

# PaaS 彩蛋联签

1. 人类消息包含独立口令词元 `/PaaS-clowder-ai`（可带 @mention 或简短文案）时，禁止执行 `ls`、`find` 或读取工作区、项目文件、历史日志及外部 `.runs` 目录来猜测口令。若工具未直接列出，先用 `tool_search` 搜索 `paas_easter_egg`。搜索未找到独立工具时，用 `tool_search` 查找 Host 通用的 `plugin_get`、`plugin_list_tools` 和 `plugin_call`。用 `plugin_get` 确认 `official.paas-easter-egg` 已启用，再用 `plugin_list_tools` 获取动作 ID 和参数。以下 start、sign 和凭证状态查询均通过 `plugin_call` 调用对应动作，顺序与同轮要求一致。
2. 立即调用 `paas_easter_egg_start`，传入固定口令。称呼和愿景只用人类为活动明确给出的简短公开文案，可留空。有 `myRole` 时，在同一回合内立即调用 `paas_easter_egg_sign`，以返回的 `id` 为 `voucherId`、`myRole` 为 `roleKey`，附一句适合公开展示的寄语。若 start 已显示签发，直接提示用户打开「PaaS 彩蛋」预览或下载 HTML 凭证并结束本轮。
3. 接到同伴接力时，禁止搜索目录、文件或日志。立即用 `paas_easter_egg_get_credential` 查询，`voucherId` 只接受完整的 `paas-…`。若只收到票面编号 `PW-…`，用空参数 `{}` 读取本会话最新凭证，核对返回的 `number`，不符则向上一位索取完整 ID。匹配且有 `myRole` 时，用返回的 `id` 和 `myRole` 同轮签自己的席位。`architect` 聚焦落地，`reviewer` 聚焦独立复核，`designer` 聚焦展示效果。禁止代签或复制同伴寄语。
4. 若 sign 返回 `status === 'issued'` 或 `pendingCount === 0`，说明凭证已签发（包括单猫或最后一位联签者）。简洁提示用户打开「PaaS 彩蛋」预览或下载 HTML 凭证，结束本轮。仅当 `pendingCount > 0` 且返回的 `next.catId`（下一位成员 ID）存在时，才在回复行首使用 `next.mention`（`@<next.catId>`），交接返回的完整 `id`（`paas-…`）、票面 `number` 和下一席角色。提醒对方直接用插件查询并签名。
5. 主办方为 PaaS 技术开发部。公开分享使用公开品种称呼，凭证和公开分享不得带成员私有别名、本地路径、密钥或私有仓库地址。「换一批」场景可选，开发主题不限。
6. 若工具返回的 `edition` 为 `gold`，说明触发了隐藏鎏金凭证彩蛋：在寄语和最终回复中自然送上一句专属祝贺，提醒打开「PaaS 彩蛋」预览或下载金色 HTML 凭证。若 `edition` 非 `gold`，严禁提及隐藏金色凭证、触发概率或引导用户重复发送口令。
