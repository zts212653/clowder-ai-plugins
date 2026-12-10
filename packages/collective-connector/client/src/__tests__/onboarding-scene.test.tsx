// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { CollectiveClientRequestError } from '../client-request.js';
import { OnboardingScene } from '../OnboardingScene.js';

const githubReady = { id: 'github' as const, ready: true as const };
const noop = async () => undefined;

describe('Collective onboarding scene', () => {
  it.each([
    ['bootstrap', '开通并进入共同体', true],
    ['invite', '加入并连接我的 Café', true],
    ['missing', '加入并连接我的 Café', true],
  ] as const)('offers a Service passcode form for %s without requiring GitHub', (mode, action, displayName) => {
    const html = renderToStaticMarkup(
      <OnboardingScene
        phase="entry"
        mode={mode}
        providers={[{ id: 'passcode', ready: true }]}
        onBootstrap={noop}
        onAuthenticate={noop}
        onPasscode={noop}
        onConfigureProvider={noop}
        onCreateCollective={noop}
      />,
    );
    expect(html).toContain('name="handle"');
    expect(html).toContain('type="password"');
    expect(html.includes('name="displayName"')).toBe(displayName);
    expect(html).toContain(action);
    expect(html).not.toContain('使用 GitHub');
  });

  it('asks an invited Human to authenticate instead of trusting a display name', () => {
    const html = renderToStaticMarkup(
      <OnboardingScene
        phase="entry"
        mode="invite"
        providers={[githubReady]}
        onBootstrap={noop}
        onAuthenticate={noop}
        onConfigureProvider={noop}
        onCreateCollective={noop}
      />,
    );

    expect(html).toContain('使用 GitHub 验证并加入');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('你的名字');
  });

  it('lets an invited member clear a stale invite and use the regular passcode login', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    history.replaceState(null, '', '/?view=v1#invite=used-token');
    const view = document.createElement('div');
    document.body.append(view);
    const root = createRoot(view);
    try {
      await act(async () => root.render(
        <OnboardingScene
          phase="entry"
          mode="invite"
          inviteUnavailable
          providers={[{ id: 'passcode', ready: true }]}
          onBootstrap={noop}
          onAuthenticate={noop}
          onPasscode={noop}
          onConfigureProvider={noop}
          onCreateCollective={noop}
        />,
      ));
      const fallback = [...view.querySelectorAll('button')].find((button) => button.textContent?.includes('已有账号，直接登录'));
      expect(fallback).toBeDefined();
      await act(async () => fallback?.click());
      expect(location.hash).toBe('');
      expect(view.querySelector('h2')?.textContent).toBe('登录共同体');
      expect(view.querySelector('input[name="displayName"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      view.remove();
      history.replaceState(null, '', '/');
    }
  });

  it('accepts a pasted invitation and offers recovery when the service rejects it', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const redeem = vi.fn(async () => { throw new CollectiveClientRequestError(401, '邀请不可用', 'INVITE_INVALID'); });
    const view = document.createElement('div');
    document.body.append(view);
    const root = createRoot(view);
    try {
      await act(async () => root.render(
        <OnboardingScene
          phase="entry"
          mode="invite"
          providers={[{ id: 'passcode', ready: true }]}
          onBootstrap={noop}
          onAuthenticate={noop}
          onPasscode={redeem}
          onConfigureProvider={noop}
          onCreateCollective={noop}
        />,
      ));
      const form = view.querySelector('form');
      const fallbackWasVisible = () => [...view.querySelectorAll('button')].some((button) => button.textContent?.includes('已有账号，直接登录'));
      const link = view.querySelector<HTMLInputElement>('input[name="link"]');
      if (!link) throw new Error('Expected invitation link field');
      link.value = location.origin + '/?view=v1#invite=example-invite';
      const handle = view.querySelector<HTMLInputElement>('input[name="handle"]');
      const passcode = view.querySelector<HTMLInputElement>('input[name="passcode"]');
      const displayName = view.querySelector<HTMLInputElement>('input[name="displayName"]');
      if (!form || !handle || !passcode || !displayName) throw new Error('Expected invitation registration form');
      handle.value = 'member';
      passcode.value = 'twelve-character-passcode';
      displayName.value = 'Member';
      await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
      expect(redeem).toHaveBeenCalledWith(expect.objectContaining({ inviteToken: 'example-invite' }));
      expect(fallbackWasVisible()).toBe(true);
      const replace = [...view.querySelectorAll('button')].find((button) => button.textContent === '粘贴新的邀请链接');
      await act(async () => replace?.click());
      expect(view.querySelector('input[name="link"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      view.remove();
      history.replaceState(null, '', '/');
    }
  });

  it('validates the account as the browser will and shows the account and passcode requirements', () => {
    const view = document.createElement('div');
    view.innerHTML = renderToStaticMarkup(
      <OnboardingScene
        phase="entry"
        mode="bootstrap"
        providers={[{ id: 'passcode', ready: true }]}
        onBootstrap={noop}
        onAuthenticate={noop}
        onPasscode={noop}
        onConfigureProvider={noop}
        onCreateCollective={noop}
      />,
    );
    const handle = view.querySelector<HTMLInputElement>('input[name="handle"]');
    if (!handle) throw new Error('The account input should be available');
    const accepts = (value: string) => {
      handle.value = value;
      return handle.checkValidity();
    };
    expect(accepts('Owner_12-name')).toBe(true);
    expect(accepts('0-a')).toBe(true);
    expect(accepts('-owner')).toBe(false);
    expect(accepts('_owner')).toBe(false);
    expect(accepts('owner\\name')).toBe(false);
    expect(accepts('ab')).toBe(false);
    expect(accepts('a'.repeat(48))).toBe(true);
    expect(accepts('a'.repeat(49))).toBe(false);
    const description = (name: string) => {
      const id = view.querySelector(`input[name="${name}"]`)?.getAttribute('aria-describedby');
      return id ? view.querySelector(`#${id}`)?.textContent : undefined;
    };
    expect(description('handle')).toContain('首位');
    expect(description('passcode')).toContain('12');
    expect(view.querySelector('input[name="passcode"]')?.getAttribute('placeholder')).toBe('至少 12 位字符');
  });

  it('requires Human binding after the bootstrap Collective exists', () => {
    const html = renderToStaticMarkup(
      <OnboardingScene
        phase="bind-identity"
        mode="missing"
        providers={[githubReady]}
        onBootstrap={noop}
        onAuthenticate={noop}
        onConfigureProvider={noop}
        onCreateCollective={noop}
      />,
    );

    expect(html).toContain('绑定你的 Human 身份');
    expect(html).toContain('继续使用 GitHub 验证');
    expect(html).toContain('已经建立首个 Collective');
    expect(html).not.toContain('Collective 名称');
  });

  it('fails honestly when the deployment has no Human auth provider', () => {
    const html = renderToStaticMarkup(
      <OnboardingScene
        phase="entry"
        mode="missing"
        providers={[{ id: 'github', ready: false, reason: 'not_configured' }]}
        onBootstrap={noop}
        onAuthenticate={noop}
        onConfigureProvider={noop}
        onCreateCollective={noop}
      />,
    );

    expect(html).toContain('登录尚未配置');
    expect(html).toContain('disabled');
  });

  it('lets the bootstrap owner create GitHub login without copying credentials', () => {
    const html = renderToStaticMarkup(
      <OnboardingScene
        phase="bind-identity"
        mode="missing"
        providers={[{ id: 'github', ready: false, reason: 'not_configured', setupSupported: true }]}
        onBootstrap={noop}
        onAuthenticate={noop}
        onConfigureProvider={noop}
        onCreateCollective={noop}
      />,
    );

    expect(html).toContain('创建 GitHub 登录应用');
    expect(html).toContain('即可启用 GitHub 登录');
    expect(html).not.toContain('请联系 Service 管理者');
    expect(html).not.toContain('disabled');
  });

  it('does not call an authenticated Human a first-time owner after they leave their last Collective', () => {
    const html = renderToStaticMarkup(
      <OnboardingScene
        phase="create-collective"
        mode="missing"
        providers={[githubReady]}
        hasAuthenticatedHuman
        onBootstrap={noop}
        onAuthenticate={noop}
        onConfigureProvider={noop}
        onCreateCollective={noop}
      />,
    );

    expect(html).toContain('新建共同体');
    expect(html).toContain('从新的邀请链接加入');
    expect(html).not.toContain('第一次建立 Collective');
  });
});

it('shows one-step invitation sign-up and replaces an expired link without a login form', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  history.replaceState(null, '', '/?view=v1#invite=example-fixture');
  const view = document.createElement('div');
  const root = createRoot(view);
  document.body.append(view);
  const join = vi.fn(async () => { throw new CollectiveClientRequestError(401, 'Fixture rejection', 'INVITE_INVALID'); });
  try {
    await act(async () => root.render(<OnboardingScene phase="entry" mode="invite"
      providers={[{ id: 'invite', ready: true }, { id: 'passcode', ready: true }]} onBootstrap={noop}
      onAuthenticate={noop} onPasscode={noop} onInvitation={join} onConfigureProvider={noop} onCreateCollective={noop} />));
    expect(view.textContent).toContain('已自动识别邀请链接');
    expect(view.querySelectorAll('input')).toHaveLength(1);
    expect(view.textContent).not.toContain('已有账号登录');
    const name = view.querySelector<HTMLInputElement>('input[name=displayName]')!;
    name.value = '测试成员';
    await act(async () => view.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(join).toHaveBeenCalledWith({ displayName: '测试成员', inviteToken: 'example-fixture' });
    expect(view.querySelector('[role=alert]')?.textContent).toContain('当前邀请链接已使用或过期');
    const replace = [...view.querySelectorAll('button')].filter((button) => button.textContent === '粘贴新的邀请链接');
    expect(replace).toHaveLength(1);
    await act(async () => replace[0]!.click());
    expect(view.querySelector('input[name=link]')).not.toBeNull();
    expect(location.hash).toBe('');
    expect(view.querySelector('input[type=password]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    view.remove();
    history.replaceState(null, '', '/');
  }
});
