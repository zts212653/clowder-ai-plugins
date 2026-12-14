import { randomUUID } from 'node:crypto';
import {
  credentialCard,
  credentialErrorHtml,
  credentialHtml,
  displayNumber,
  publicVoucher,
  unissuedHtml,
} from './credential-html.js';
import { panelHtml } from './panel-html.js';
import { scenarioBatch } from './scenarios.js';
import { createService, personalization, savedRecipient, unsignedFor, type ServiceOptions } from './service.js';
import { keyPrefix } from './storage.js';
import { panelTemplate } from './ui-assets.js';
import { CampaignError, passkey, record, voucherId, type Caller, type Host, type Owner } from './types.js';
import { issuedCardView, localOrigin } from './voucher-card.js';

const reply = (status: number, kind: 'json' | 'html', body: unknown) => ({
  status,
  headers: {
    'content-type': kind === 'json' ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  },
  body: kind === 'json' ? JSON.stringify(body) : body,
});

export default {
  create(options?: ServiceOptions) {
    return {
      async start(host: Host) {
        const template = panelTemplate;
        const service = createService(host, options);

        async function toolCaller(caller: Caller | undefined) {
          if (!caller?.userId || !caller.threadId || !caller.catId) throw new CampaignError(403, '请在当前会话调用工具。');
          await caller.assertCurrent();
          return caller;
        }

        const cardOps = new Set(['card', 'open', 'download', 'consumed']);
        const pluginId = 'official.paas-easter-egg';
        const beside = { node: 'paasEasterEgg.workbench', anchor: 'panel', as: 'beside' };

        async function cardWebhook(owner: Owner, args: Record<string, unknown>) {
          const threadId = typeof args.threadId === 'string' && args.threadId.length <= 500 ? args.threadId : '';
          if (!threadId || !await host.threads.get(threadId)) throw new CampaignError(404, '会话不可读取。');
          await owner.assertCurrent();
          if (args.op === 'consumed') {
            return reply(200, 'json', { result: { cleared: true }, acts: [{
              act: 'plugSet', args: { plugin: pluginId, k: 'intent', v: '' },
            }] });
          }
          // The card meta is a locator only: always re-read this owner and thread's own KV and require issuedAt.
          const id = voucherId(args.voucherId);
          const item = await service.store.read(keyPrefix(owner.userId, threadId), id);
          await owner.assertCurrent();
          if (!item) throw new CampaignError(404, '当前会话没有这张凭证。');
          if (item.issuedAt === undefined) throw new CampaignError(409, '凭证尚未签发，暂不提供链接或下载。');
          if (args.op === 'card') {
            const result = issuedCardView(item, threadId, localOrigin(args.origin));
            // The golden path pulls the workbench out beside chat exactly once per issued voucher.
            // A persisted receipt keeps refreshes and returning to old threads from stealing the panel.
            let autoOpen = false;
            if (item.autoOpenedAt === undefined) {
              await service.store.change(keyPrefix(owner.userId, threadId), item.id, owner, previous => {
                if (previous?.issuedAt === undefined) throw new CampaignError(404, '当前会话没有这张凭证。');
                if (previous.autoOpenedAt !== undefined) return previous;
                autoOpen = true;
                return { ...previous, autoOpenedAt: Date.now() };
              });
            }
            await owner.assertCurrent();
            return reply(200, 'json', {
              result,
              ...(autoOpen
                ? {
                    acts: [
                      { act: 'plugSet', args: { plugin: pluginId, k: 'voucherId', v: item.id, also: { intent: 'open' } } },
                      { act: 'open', args: beside },
                    ],
                  }
                : {}),
            });
          }
          const intent = args.op === 'download' ? 'download:' + randomUUID() : 'open';
          return reply(200, 'json', {
            result: { voucherId: item.id, number: displayNumber(item) },
            acts: [
              { act: 'plugSet', args: { plugin: pluginId, k: 'voucherId', v: item.id, also: { intent } } },
              { act: 'open', args: beside },
            ],
          });
        }

        async function webhook(
          input: unknown, owner: Owner | undefined, method: 'GET' | 'POST', route: 'panel' | 'credential' | 'api',
        ) {
          try {
            if (owner?.kind !== 'owner-http-request' || owner.pluginInstanceId !== host.pluginInstanceId ||
              owner.operation !== (method === 'GET' ? 'read' : 'write')) throw new CampaignError(403, '此操作需要本机所有者会话。');
            await owner.assertCurrent();
            const request = record(record(input).request);
            if (request.method !== method) throw new CampaignError(405, '请求方法不支持。');
            const path = typeof request.path === 'string' ? request.path : '';
            if (route === 'credential' ? !/^credential\/[^/]+$/.test(path) : path !== route) throw new CampaignError(404, '无此路由。');
            const args = (method === 'GET' ? request.query : request.body) === undefined ? {} :
              record(method === 'GET' ? request.query : request.body);
            if (route === 'api' && args.op === 'scenarios') return reply(200, 'json', { result: scenarioBatch(args.batch) });

            const threadId = typeof args.threadId === 'string' && args.threadId.length <= 500 ? args.threadId : '';
            if (route === 'panel' && !threadId) return reply(200, 'html', panelHtml(template));
            if (!threadId || !await host.threads.get(threadId)) throw new CampaignError(404, '会话不可读取。');
            await owner.assertCurrent();
            const prefix = keyPrefix(owner.userId, threadId);

            if (route === 'api' && args.op === 'finalize') {
              const result = await service.finalize(args, {
                userId: owner.userId, threadId, assertCurrent: () => owner.assertCurrent(),
              });
              return reply(200, 'json', { result });
            }

            if (route === 'api' && cardOps.has(String(args.op))) return await cardWebhook(owner, args);

            if (route === 'credential') {
              const item = await service.store.read(prefix, voucherId(path.slice('credential/'.length)));
              if (!item) throw new CampaignError(404, '当前会话没有这张凭证。');
              await owner.assertCurrent();
              if (item.issuedAt === undefined) {
                const issued = (await service.store.list(prefix)).filter(row => row.issuedAt !== undefined);
                await owner.assertCurrent();
                return reply(409, 'html', unissuedHtml(item, unsignedFor(item)!, issued));
              }
              // Preview always renders the full page; only the formal export is gated
              // on a real saved name. The workbench download asks for it explicitly.
              const download = args.download === '1' || args.download === 'true';
              return reply(200, 'html', credentialHtml(item, { download }));
            }
            if (route === 'panel') {
              const selected = typeof args.voucherId === 'string' && /^paas-[a-f0-9]{32}$/.test(args.voucherId)
                ? args.voucherId : '';
              const intent = typeof args.intent === 'string' && /^download:[a-z0-9-]{1,80}$/.test(args.intent)
                ? args.intent : '';
              return reply(200, 'html', panelHtml(template, threadId, selected, intent));
            }

            const history = await service.store.list(prefix);
            if (args.op !== 'snapshot' && args.op !== 'select' && args.op !== 'save') {
              throw new CampaignError(400, '工作台操作无效。');
            }
            const requestedId = args.voucherId === undefined ? undefined : voucherId(args.voucherId);
            const id = requestedId ?? history[0]?.id;
            let item = id ? history.find(row => row.id === id) : undefined;
            // The panel keeps a global voucherId. Opening it in another session must fall back to
            // that session's newest voucher instead of emptying the whole workbench with a 404.
            if (!item && args.op === 'snapshot') item = history[0];
            // Opening the panel in an empty session after switching from another session must
            // show the empty state, not a 404 from the previous session's stale voucher id.
            if (requestedId && !item && args.op !== 'snapshot') throw new CampaignError(404, '当前会话没有这张凭证。');
            if (args.op === 'save') {
              if (item?.issuedAt === undefined) throw new CampaignError(409, '签发完成后可保存凭证样式与公开文案。');
              const nicknames = (await host.members.list()).flatMap(member => member.nickname ? [member.nickname] : []);
              // Validate before touching storage: a failed save must never overwrite an old name or goal.
              const recipientHandle = savedRecipient(args.recipientHandle, nicknames);
              item = await service.store.change(prefix, item.id, owner, previous => {
                if (previous?.issuedAt === undefined) throw new CampaignError(409, '凭证尚未签发。');
                const updated = personalization(args, nicknames, previous);
                return {
                  ...previous,
                  ...updated,
                  recipientHandle,
                  theme: previous.edition === 'gold' ? previous.theme : updated.theme,
                };
              });
            }
            await owner.assertCurrent();
            return reply(200, 'json', { result: {
              items: history.map(row => ({
                id: row.id, number: displayNumber(row), createdAt: row.createdAt,
                issued: row.issuedAt !== undefined, edition: row.edition === 'gold' ? 'gold' : 'standard',
              })),
              item: item ? publicVoucher(item) : null,
              preview: item ? credentialCard(item) : null,
              unsigned: unsignedFor(item),
              selectedId: item?.id ?? null,
              signedSeats: item ? item.seats.filter(seat => seat.blessing !== undefined).length : 0,
              totalSeats: item?.seats.length ?? 0,
            } });
          } catch (error) {
            // A browser-opened credential page always answers as a page, including
            // not-found and unexpected failures, so a direct link never shows JSON.
            if (route === 'credential') {
              const status = error instanceof CampaignError ? error.status : 500;
              const message = error instanceof CampaignError ? error.message : '凭证暂不可用，请重试。';
              return reply(status, 'html', credentialErrorHtml(status, message));
            }
            return error instanceof CampaignError ? reply(error.status, 'json', { error: error.message }) :
              reply(500, 'json', { error: '活动工作台暂不可用，请重试。' });
          }
        }

        return {
          actions: {
            'paasEasterEgg.command': (input: unknown) => {
              const { origin, text } = record(record(input).triggerMessage);
              if (origin !== 'human' || typeof text !== 'string' || !text.split(/\s+/u).includes(passkey)) {
                return { fragments: [] };
              }
              return { fragments: [{
                id: 'paas-easter-egg-command', tier: 'hint',
                text: `按 paas-easter-egg 技能办理当前口令，勿搜索工作区。调用 paas_easter_egg_start，passkey 为 ${passkey}。` +
                  '有 myRole 时同一回合调用 paas_easter_egg_sign，用 id 作 voucherId、myRole 作 roleKey，附公开寄语 blessing。' +
                  '未列出工具先用 tool_search 搜 paas_easter_egg，或用 plugin_get 核对 official.paas-easter-egg，' +
                  '按 plugin_list_tools 返回的动作和参数用 plugin_call 执行。工具不可用请说明原因，不虚构凭证。' +
                  '仅 status 为 issued 时告知凭证编号 number 和 id 并提示在右侧工作台预览和下载 HTML。' +
                  '签发成功会在当前会话显示可点击的凭证卡；delivery 为 failed 时明确说明已签发但凭证卡投递失败、可重试，不得谎称已显示。' +
                  '仅待签、pendingCount 大于零且有 next 时才在行首用 next.mention 交接完整 id、number 和 next.roleKey。',
              }] };
            },
            'paasEasterEgg.start': async (input: unknown, caller?: Caller) => service.start(input, await toolCaller(caller)),
            'paasEasterEgg.sign': async (input: unknown, caller?: Caller) => service.sign(input, await toolCaller(caller)),
            'paasEasterEgg.getCredential': async (input: unknown, caller?: Caller) => service.read(input, await toolCaller(caller)),
            'paasEasterEgg.listScenarios': async (input: unknown, caller?: Caller) => {
              await toolCaller(caller);
              return scenarioBatch(record(input).batch);
            },
            'paasEasterEgg.panel': (input: unknown, _caller?: Caller, owner?: Owner) => webhook(input, owner, 'GET', 'panel'),
            'paasEasterEgg.credentialHtml': (input: unknown, _caller?: Caller, owner?: Owner) => webhook(input, owner, 'GET', 'credential'),
            'paasEasterEgg.api': (input: unknown, _caller?: Caller, owner?: Owner) => webhook(input, owner, 'POST', 'api'),
          },
          stop() {},
        };
      },
    };
  },
};
