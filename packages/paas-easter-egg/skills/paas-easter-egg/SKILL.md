---
name: paas-easter-egg
description: 人类发送固定活动口令时，按真实阵容接力联签并签发 PaaS 活动凭证。
triggers: ["/PaaS-clowder-ai"]
---

# PaaS 彩蛋联签

1. 人类消息包含独立口令词元 `/PaaS-clowder-ai` （可带 @mention 或简短文案）时调用 `paas_easter_egg_start`。称呼、愿景只用人类为活动明确给出的简短公开文案，留空也能开始。
2. 接到同伴的凭证编号时，用 `paas_easter_egg_get_credential` 按编号读状态。当前成员有可签席位时，使用自己对应的 `roleKey` 调用 `paas_easter_egg_sign`，写一句适合公开展示的寄语。`architect` 聚焦落地，`reviewer` 聚焦独立复核，`designer` 聚焦展示效果。请勿代签或复制同伴寄语。
3. 按工具返回的下一位接力目标交接编号与角色。可用对话投递工具把 next.catId 作为唯一目标；通过普通回复接力时，在行首使用 next.mention。全席签齐后由插件自动签发。双猫由第二席签发，单猫由第一席直接签发，CodeAgent 单独启用时也适用。已签发时直接报告结果。
4. 在原对话留下凭证编号、实际签名人数和「PaaS 彩蛋」工作台入口提示。邀请用户晒凭证截图和一句真实体验。第二重可调用 `paas_easter_egg_list_scenarios` 给出建议，务必强调「选做不限题」。
5. 主办方为 PaaS技术开发部。聊天文案只使用公开品种称呼。接力目标仅用于路由，凭证和公开分享不得带成员私有别名、本地路径、密钥或私有仓库地址。
