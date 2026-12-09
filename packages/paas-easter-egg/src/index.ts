import { readFile } from 'node:fs/promises';
import { credentialCard, credentialHtml, publicVoucher } from './credential-html.js';
import { panelHtml } from './panel-html.js';
import { scenarioBatch } from './scenarios.js';
import { createService, personalization } from './service.js';
import { keyPrefix } from './storage.js';
import { CampaignError, record, voucherId, type Caller, type Host, type Owner } from './types.js';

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
  create() {
    return {
      async start(host: Host) {
        const [template, css, logo] = await Promise.all([
          readFile(new URL('./panel.html', import.meta.url), 'utf8'),
          readFile(new URL('./credential.css', import.meta.url), 'utf8'),
          readFile(new URL('../assets/logo.svg', import.meta.url)).then(data => 'data:image/svg+xml;base64,' + data.toString('base64')),
        ]);
        const service = createService(host);
        const selected = new Map<string, string>();

        async function toolCaller(caller: Caller | undefined) {
          if (!caller?.userId || !caller.threadId || !caller.catId) throw new CampaignError(403, '请在当前会话调用工具。');
          await caller.assertCurrent();
          return caller;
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
            if (route === 'panel' && !threadId && args.view !== 'export') return reply(200, 'html', panelHtml(template));
            if (!threadId || !await host.threads.get(threadId)) throw new CampaignError(404, '会话不可读取。');
            await owner.assertCurrent();
            const prefix = keyPrefix(owner.userId, threadId);

            if (route === 'credential') {
              const item = await service.store.read(prefix, voucherId(path.slice('credential/'.length)));
              if (item?.issuedAt === undefined) throw new CampaignError(404, '当前会话没有这张已签发凭证。');
              await owner.assertCurrent();
              return reply(200, 'html', credentialHtml(item, logo, css));
            }
            if (route === 'panel' && args.view !== 'export') return reply(200, 'html', panelHtml(template, threadId));

            const history = await service.store.list(prefix);
            const active = history.find(item => item.id === selected.get(prefix)) ?? history[0];
            if (route === 'panel') {
              await owner.assertCurrent();
              return reply(200, 'json', active?.issuedAt === undefined ? { threadId } : {
                threadId, id: active.id,
                base64: Buffer.from(credentialHtml(active, logo, css), 'utf8').toString('base64'),
              });
            }
            if (args.op !== 'snapshot' && args.op !== 'select' && args.op !== 'save') {
              throw new CampaignError(400, '工作台操作无效。');
            }
            const id = args.op === 'snapshot' && args.voucherId === undefined ? active?.id : voucherId(args.voucherId);
            let item = id && history.find(row => row.id === id) || undefined;
            if (id && !item) throw new CampaignError(404, '当前会话没有这张凭证。');
            if (args.op === 'save') {
              if (item?.issuedAt === undefined) throw new CampaignError(409, '签发完成后可保存凭证样式与公开文案。');
              const nicknames = (await host.members.list()).flatMap(member => member.nickname ? [member.nickname] : []);
              item = await service.store.change(prefix, item.id, owner, previous => {
                if (previous?.issuedAt === undefined) throw new CampaignError(409, '凭证尚未签发。');
                return { ...previous, ...personalization(args, nicknames, previous) };
              });
            }
            await owner.assertCurrent();
            if (item && args.op !== 'snapshot') selected.set(prefix, item.id);
            return reply(200, 'json', { result: {
              items: history.map(row => ({ id: row.id, createdAt: row.createdAt, issued: row.issuedAt !== undefined })),
              item: item ? publicVoucher(item) : null,
              preview: item ? credentialCard(item, logo) : null,
            } });
          } catch (error) {
            return error instanceof CampaignError ? reply(error.status, 'json', { error: error.message }) :
              reply(500, 'json', { error: '活动工作台暂不可用，请重试。' });
          }
        }

        return {
          actions: {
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
          stop() { selected.clear(); },
        };
      },
    };
  },
};
