---
name: paas-easter-egg
description: "人类发送活动口令 /PaaS-clowder-ai 时立即触发。禁止探索工作区或历史文件，先调用 paas_easter_egg_start，再在同一回合立即调用 paas_easter_egg_sign 完成联签。单猫或团队仅一人真实入场时单席直接 start→sign 签发 HTML 凭证，2–3 席按真实可用成员接力，失联时由已签者重试收口。接到联签时先用 paas_easter_egg_get_credential 读状态。独立工具未列出时只加载 plugin_call，使用随包参数直接调用。"
triggers: ["/PaaS-clowder-ai"]
---

# PaaS 彩蛋凭证签发（1–3 席）

人类消息包含独立口令词元 `/PaaS-clowder-ai`（可带 @mention 或简短文案）时触发。禁止执行 `ls`、`find` 或读取工作区、项目文件、历史日志及外部 `.runs` 目录来猜测口令。

独立工具已可用就直接调用，只传对应的 `arguments` 内容。否则使用 Host 的 `plugin_call`，按需加载的客户端只加载一次 `plugin_call`，按下方随包声明直接调用，无需逐项发现工具。每次只执行当前步骤。尖括号中的值必须替换，不能照抄。

## 发起与接力

1. 收到人类口令，立即调用 `paas_easter_egg_start`。愿景只用人类为活动明确给出的简短公开文案，可留空。不要代填、猜测或编造用户署名。若已签发，直接转到签发提示。有 `myRole` 时，在同一回合内立即调用 `paas_easter_egg_sign`。

```json
{"pluginId":"official.paas-easter-egg","contributionId":"easter-egg-start","toolName":"paas_easter_egg_start","arguments":{"passkey":"/PaaS-clowder-ai"}}
```

2. 只签自己的席位。用本次回执的完整 `id` 和 `myRole`，附 2 到 240 字公开寄语。`architect` 聚焦落地，`reviewer` 聚焦独立复核，`designer` 聚焦展示效果。禁止代签或复制同伴寄语。单席（单人，或团队仅一人真实入场）也要在同一回合用 `myRole` 完成这次 `sign`，回执应立即为 `issued` 且已写入 `issuedAt`；2 至 3 位真实可用成员分别形成 2 至 3 席接力，未真实入场或不可用的成员不会补席。

```json
{"pluginId":"official.paas-easter-egg","contributionId":"easter-egg-sign","toolName":"paas_easter_egg_sign","arguments":{"voucherId":"<id>","roleKey":"<myRole>","blessing":"<公开寄语>"}}
```

3. 接到同伴接力时，禁止搜索目录、文件或日志。跳过发起，先用 `paas_easter_egg_get_credential` 查询，`voucherId` 只接受完整的 `paas-…`。若只收到票面编号 `PW-…`，将 `arguments` 换成 `{}` 读取本会话最新凭证。核对返回的 `number` 和交接信息，不符则停止并向上一位索取完整 ID。仅在凭证匹配且有 `myRole` 时，用查询返回的 `id` 和 `myRole` 同轮执行第 2 步。

```json
{"pluginId":"official.paas-easter-egg","contributionId":"easter-egg-get-credential","toolName":"paas_easter_egg_get_credential","arguments":{"voucherId":"<id>"}}
```

## 签发与交接

- 仅当回执显示 `status === 'issued'`，才说明凭证已签发（包括单猫、单席或最后一位联签者）。请用户从右侧工作台的工具菜单打开「PaaS 彩蛋」，预览或下载 HTML 凭证，结束本轮。仅当 `pendingCount > 0` 且返回的 `next.catId` 存在时，才在回复行首使用 `next.mention`（`@<next.catId>`），交接返回的完整 `id`（`paas-…`）、票面 `number` 和 `next.roleKey`，提醒对方先查凭证再签。单席签发后工作台应显示 `1/1 位成员`，可预览并下载完整 HTML。
- 真实签发后，本会话会出现凭证卡。点「打开 HTML 凭证」可在右侧预览该卡对应的凭证。署名后可使用导出链接并下载 HTML。刷新、重开或重启后可从原消息再次打开。不要拼接链接或把凭证正文复制到别处。
- 用户须亲自在右侧工作台填写署名。模型不得在 start 代填、猜测或改写。未填写时，预览显示「待署名（请填写你的名字）」，点下载会聚焦名字栏。填好后直接点「下载 HTML 凭证」，工作台会先保存再导出。也可单独保存样式。
- 若签发回执的 `delivery` 为 `failed`，只说明“凭证已签发，但凭证卡投递失败，可重试”，不要谎称卡片已显示，也不要转述底层错误原文；可重试同一 `sign`，稳定幂等键会避免重复卡片。
- 回执为 `status === 'pending'` 且没有下一席时，即使 `pendingCount === 0` 也要说明尚未签发。若本人已签、仅待签同伴退场或不可用，用原完整 `id` 和本人 `myRole` 重试 `paas_easter_egg_sign`：保留已有签名，移除失效未签席位，只剩合法已签者时直接 `issued`。禁止新增无关席位凑数，禁止零签签发。没有成功回执不得据此宣称完成或提供下载。
- 调用失败、超时或结果不明时，禁止重复发起或签发。已有完整 ID 时只查该凭证核实结果，无法确认则如实说明并停止。没有成功回执不得宣称已签发；上述收口重试仅限已确认的 `pending` 回执，不是对未知结果的重复调用。
- 主办方为 PaaS 技术开发部。公开分享使用公开品种称呼，凭证和公开分享不得带成员私有别名、本地路径、密钥或私有仓库地址。「换一批」场景可选，开发主题不限。
- 仅当工具返回的 `edition` 为 `gold` 时，在寄语和最终回复中自然送上一句专属祝贺。否则严禁提及隐藏金色凭证、触发概率或引导用户重复发送口令。

## 仅在工具缺失或声明变更时回退

确认找不到上述工具时，用 `tool_search` 搜索 `paas_easter_egg`，必要时查找通用插件工具。若仍无独立工具或 Host 明确报告声明不匹配，用 `plugin_get` 确认 `official.paas-easter-egg` 已启用，再用 `plugin_list_tools` 获取动作 ID 和参数，按当前声明通过 `plugin_call` 调用对应动作。仅执行确认尚未执行的步骤，不猜参数。权限不足或插件未启用时停止并说明原因。
