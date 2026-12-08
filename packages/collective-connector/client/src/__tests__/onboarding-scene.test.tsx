// @vitest-environment jsdom

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { OnboardingScene } from '../OnboardingScene.js';

const githubReady = { id: 'github' as const, ready: true as const };
const noop = async () => undefined;

describe('Collective onboarding scene', () => {
  it.each([
    ['bootstrap', '创建管理入口', true],
    ['invite', '验证并加入', true],
    ['missing', '登录共同体', false],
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

    expect(html).toContain('Human 登录尚未配置');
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
    expect(html).toContain('不需要复制 Client ID 或 secret');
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
