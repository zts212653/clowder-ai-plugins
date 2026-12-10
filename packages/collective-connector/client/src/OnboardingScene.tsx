import { type FormEvent, useState } from 'react';

import { CollectiveClientRequestError } from './client-request.js';
import type { ClientPhase, HumanAuthProviderStatus, InvitationCredentials, PasscodeCredentials } from './client-types.js';
import { useCollectiveText } from './collective-copy.js';
import type { EntryMode } from './human-auth-flow.js';

export function OnboardingScene({
  phase,
  mode,
  providers,
  hasAuthenticatedHuman = false,
  inviteUnavailable = false,
  error,
  onBootstrap,
  onAuthenticate,
  onPasscode,
  onInvitation,
  bootstrapNeeded = mode === 'bootstrap',
  onRetry = () => location.reload(),
  onConfigureProvider,
  onCreateCollective,
}: {
  readonly phase: ClientPhase;
  readonly mode: EntryMode;
  readonly providers: readonly HumanAuthProviderStatus[];
  readonly hasAuthenticatedHuman?: boolean;
  readonly inviteUnavailable?: boolean;
  readonly error?: string;
  readonly onBootstrap: (displayName: string) => Promise<void>;
  readonly onAuthenticate: () => Promise<void>;
  readonly onPasscode?: (credentials: PasscodeCredentials) => Promise<void>;
  readonly onInvitation?: (credentials: InvitationCredentials) => Promise<void>;
  readonly bootstrapNeeded?: boolean;
  readonly onRetry?: () => void;
  readonly onConfigureProvider: () => Promise<void>;
  readonly onCreateCollective: (name: string) => Promise<void>;
}) {
  const t = useCollectiveText();
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string>();
  const [preferGithub, setPreferGithub] = useState(false);
  const [inviteLogin, setInviteLogin] = useState(false);
  const [badInvite, setBadInvite] = useState(inviteUnavailable);
  const [collectiveName, setCollectiveName] = useState('猫猫协作组');
  const linkKey = bootstrapNeeded ? 'bootstrap' : 'invite';
  const [identified, setIdentified] = useState(() => new URLSearchParams(location.hash.slice(1)).get(linkKey));
  const inviteReady = providers.some((provider) => provider.id === 'invite' && provider.ready);
  const github = providers.find((provider) => provider.id === 'github');

  if (phase === 'loading') {
    return (
      <div className="state-scene" aria-live="polite">
        <p>{t('正在打开共同体…')}</p>
      </div>
    );
  }
  if (phase === 'unavailable') {
    return (
      <div className="state-scene state-scene-error" role="alert">
        <h2>{t('暂时连不上共同体服务')}</h2>
        <p>{location.origin}</p>
        <p>{t('请到「设置 → 插件 → Collective」检查地址，或粘贴管理员发来的完整邀请链接。')}</p>
        <button type="button" className="entry-primary" onClick={onRetry}>{t('重试连接')}</button>
      </div>
    );
  }

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setLocalError(undefined);
    try {
      await action();
    } catch (cause) {
      if (cause instanceof CollectiveClientRequestError) {
        if (['INVITE_INVALID', 'INVITE_EXPIRED'].includes(cause.code ?? '')) setBadInvite(true);
        else if (cause.status === 429) setLocalError(t('尝试次数太多，请稍后重试。'));
        else if (cause.code === 'AUTH_IDENTITY_CONFLICT') setLocalError(t('此账号已注册，请直接登录。'));
        else if (cause.status === 401) setLocalError(t(inviteReady ? '链接无法使用，请检查后重试。' : '登录账号或口令有误，请重试。'));
        else setLocalError(t('这次操作没有完成，请检查填写内容后重试。'));
      } else setLocalError(t('暂时无法完成，请稍后重试。'));
    } finally {
      setBusy(false);
    }
  };

  const submitValue = (action: (value: string) => Promise<void>) => async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get('value') ?? '').trim();
    if (value) await run(() => action(value));
  };

  const passcodeReady = providers.some((provider) => provider.id === 'passcode' && provider.ready);
  const canConfigureProvider = (!inviteReady && (!passcodeReady || preferGithub || phase === 'bind-identity')) && shouldConfigureProvider(github, mode, phase);
  const changeLink = (login: boolean) => {
    history.replaceState(null, '', location.pathname + location.search);
    setIdentified(null);
    setInviteLogin(login);
    setBadInvite(false);
    setLocalError(undefined);
  };

  if (canConfigureProvider) {
    return (
      <div className="entry-wrap">
        <section className="entry-card">
          <p className="entry-eyebrow">{t('Human 登录')}</p>
          <h2>{t('创建 GitHub 登录应用')}</h2>
          <p>{t('在 GitHub 确认一次，即可启用 GitHub 登录。')}</p>
          <div className="entry-action">
            <button type="button" disabled={busy} onClick={() => void run(onConfigureProvider)}>
              {t(busy ? '正在打开 GitHub…' : '在 GitHub 中创建')}
            </button>
          </div>
          {localError && <p className="form-error">{localError}</p>}
        </section>
      </div>
    );
  }

  if (phase === 'create-collective') {
    return (
      <EntryCard
        eyebrow={hasAuthenticatedHuman ? '选择下一步' : '第一次建立 Collective'}
        title={hasAuthenticatedHuman ? '新建共同体' : '给共同体起个名字'}
        description={
          hasAuthenticatedHuman
            ? '你已离开原共同体。可以在这里新建，也可以从新的邀请链接加入；原公开历史与署名仍会保留。'
            : '你会成为第一位管理者。首启完成后还需绑定 Human 身份，才能邀请成员、连接 Café 或进入日常协作。'
        }
        label="Collective 名称"
        defaultValue={collectiveName}
        button="建立 Collective"
        busy={busy}
        error={localError}
        onSubmit={submitValue(onCreateCollective)}
      />
    );
  }

  if (phase === 'bind-identity') {
    return (
      <AuthCard
        eyebrow="Human 身份"
        title="绑定你的 Human 身份"
        description="一次性初始化已经建立首个 Collective。完成身份验证后，才能邀请成员、连接 Café 或进入日常协作。"
        button="继续使用 GitHub 验证"
        providerReady={github?.ready === true}
        busy={busy}
        error={localError ?? error}
        onAuthenticate={() => run(onAuthenticate)}
      />
    );
  }

  if ((inviteReady && onInvitation) || (passcodeReady && onPasscode && !preferGithub)) {
    const register = inviteReady || !inviteLogin;
    const action = bootstrapNeeded ? '开通并进入共同体' : inviteReady ? '加入共同体' : register ? '加入并连接我的 Café' : '登录';
    const submit = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const access = register ? identified ?? readEntryLink(String(fields.get('link') ?? ''), linkKey) : undefined;
      if (register && !access) return setLocalError(t(bootstrapNeeded ? '请粘贴当前服务的完整初始化链接。' : '请粘贴当前服务的完整邀请链接。'));
      const displayName = String(fields.get('displayName') ?? '').trim();
      if (register && !displayName) return setLocalError(t('请填写你的名字。'));
      if (bootstrapNeeded && !collectiveName.trim()) return setLocalError(t('请填写共同体名称。'));
      if (inviteReady && onInvitation && access) {
        void run(() => onInvitation(bootstrapNeeded
          ? { secret: access, collectiveName: collectiveName.trim(), displayName }
          : { inviteToken: access, displayName }));
        return;
      }
      if (!onPasscode) return;
      const handle = String(fields.get('handle') ?? '').trim().toLowerCase();
      const passcode = String(fields.get('passcode') ?? '');
      if (register && Array.from(passcode).length < 12) return setLocalError(t('请设置至少 12 位的登录口令。'));
      if (new TextEncoder().encode(passcode).length > 256) return setLocalError(t('登录口令太长，请缩短后重试。'));
      void run(() => onPasscode({
        handle, passcode, ...(register ? { displayName } : {}),
        ...(bootstrapNeeded ? { secret: access, collectiveName } : { inviteToken: access }),
      }));
    };
    const inviteFailed = !bootstrapNeeded && register && (badInvite || (inviteUnavailable && identified !== null));
    return (
      <div className="entry-wrap">
        <section className="entry-card">
          <h2>{t(bootstrapNeeded ? '初始化共同体' : inviteFailed ? '邀请链接不可用' : register ? '加入共同体' : '登录共同体')}</h2>
          {bootstrapNeeded ? <p>{t('这个共同体还没有管理员。请使用服务器生成的一次性链接开通。')}</p> : inviteReady ? (
            !inviteFailed && <p>{t('填上你的名字即可加入，本机 Café 会自动保管接入凭证，以后打开免登录。')}</p>
          ) : (
            <div className="entry-options" aria-label={t('选择入场方式')}>
              <button type="button" aria-pressed={register} disabled={busy} onClick={() => inviteLogin && changeLink(false)}>{t('我有邀请链接')}</button>
              <button type="button" aria-pressed={inviteLogin} disabled={busy} onClick={() => register && changeLink(true)}>{t('已有账号登录')}</button>
            </div>
          )}
          {inviteFailed ? (
            <div className="entry-action">
              <p className="form-error" role="alert">{t(inviteReady
                ? '当前邀请链接已使用或过期，请联系管理员重新生成一条邀请链接发给你。'
                : '这条邀请已失效，可能已被使用或过期。')}</p>
              {!inviteReady && <button type="button" onClick={() => changeLink(true)}>{t('已有账号，直接登录')}</button>}
              <button type="button" className={inviteReady ? undefined : 'entry-secondary'} onClick={() => changeLink(false)}>{t('粘贴新的邀请链接')}</button>
            </div>
          ) : (
            <form onSubmit={submit}>
              {register && (identified ? (
                <div className="entry-recognized">
                  <span>{t(bootstrapNeeded ? '已自动识别初始化链接 ✓' : inviteReady ? '已自动识别邀请链接 ✓' : '已自动识别邀请链接，无需重复粘贴 ✓')}</span>
                  <button type="button" className="entry-secondary" disabled={busy} onClick={() => changeLink(false)}>{t('更换')}</button>
                </div>
              ) : (
                <label>{t(bootstrapNeeded ? '初始化链接' : '邀请链接')}
                  <input name="link" placeholder={t('粘贴完整链接')} autoComplete="off" spellCheck={false} required />
                </label>
              ))}
              {bootstrapNeeded && (
                <label>{t('共同体名称')}<input name="collectiveName" value={collectiveName} onChange={(event) => setCollectiveName(event.currentTarget.value)} maxLength={160} required /></label>
              )}
              {register && <label>{t('你的名字')}<input name="displayName" autoComplete="name" maxLength={160} required /></label>}
              {!inviteReady && <>
              <label>{t('登录账号')}
                <input name="handle" autoComplete="username" pattern="[a-zA-Z0-9][a-zA-Z0-9_\-]{2,47}" aria-describedby="collective-account-hint" required />
                <small id="collective-account-hint">{t('3–48 位，首位为字母或数字，可用下划线和连字符。')}</small>
              </label>
              <label>{t(register ? '设置登录口令' : '登录口令')}
                <input name="passcode" type="password" autoComplete={register ? 'new-password' : 'current-password'} placeholder={register ? t('至少 12 位字符') : undefined} aria-describedby={register ? 'collective-passcode-hint' : undefined} required />
                {register && <small id="collective-passcode-hint">{t('至少 12 位字符。')}</small>}
              </label>
              </>}
              <button type="submit" disabled={busy}>{t(busy ? '正在继续…' : action)}</button>
            </form>
          )}
          {!inviteFailed && (localError ?? (inviteLogin ? undefined : error)) && (
            <p className="form-error" role="alert">{localError ?? error}</p>
          )}
          {!inviteReady && !inviteFailed && github?.ready && (!register || identified) && (
            <button type="button" className="entry-secondary" disabled={busy} onClick={() => bootstrapNeeded && mode === 'bootstrap' ? setPreferGithub(true) : void run(onAuthenticate)}>{t('使用 GitHub 登录')}</button>
          )}
          {inviteReady && !bootstrapNeeded && !inviteFailed && <p className="provider-note">{t('无需设置账号和密码。若更换电脑，向管理员重新获取一条邀请链接即可。')}</p>}
          {register && (bootstrapNeeded || !inviteReady) && <details>
            <summary>{t(bootstrapNeeded ? '如何获取初始化链接？' : '还没有邀请链接？')}</summary>
            <p>{t(bootstrapNeeded
              ? '管理员可在服务器上私下读取服务数据目录里的 owner-bootstrap.url。受邀成员请等待管理员初始化。'
              : '请向共同体管理员索取完整邀请链接。')}</p>
          </details>}
        </section>
      </div>
    );
  }

  if (mode === 'bootstrap') {
    return (
      <EntryCard
        eyebrow="一次性初始化"
        title="创建这里的第一位管理者"
        description="这条链接只建立首位管理者。接着创建第一个 Collective，再单独绑定 Human 身份；日常登录无需再次使用初始化链接。"
        label="你希望显示的名字"
        button="创建管理入口"
        busy={busy}
        error={localError}
        onSubmit={submitValue(onBootstrap)}
      />
    );
  }

  if (mode === 'invite') {
    return (
      <AuthCard
        eyebrow="Collective 邀请"
        title="加入共同体"
        description="先验证你的 Human 身份，再接受这次邀请。登录后可连接你的 Café。"
        button="使用 GitHub 验证并加入"
        providerReady={github?.ready === true}
        busy={busy}
        error={localError ?? error}
        onAuthenticate={() => run(onAuthenticate)}
      />
    );
  }

  return (
    <AuthCard
      eyebrow="欢迎回来"
      title="登录共同体"
      description="用已经绑定的 Human 身份登录。若你是新成员，请从邀请链接进入。"
      button="使用 GitHub 登录"
      providerReady={github?.ready === true}
      busy={busy}
      error={localError ?? error}
      onAuthenticate={() => run(onAuthenticate)}
    />
  );
}

function readEntryLink(value: string, key: 'bootstrap' | 'invite') {
  try {
    const url = new URL(value.trim());
    if (url.origin !== location.origin || url.pathname !== '/' || url.username || url.password) return undefined;
    return new URLSearchParams(url.hash.slice(1)).get(key) || undefined;
  } catch {
    return undefined;
  }
}

function shouldConfigureProvider(
  github: HumanAuthProviderStatus | undefined,
  mode: EntryMode,
  phase: ClientPhase,
): boolean {
  return (
    github?.ready === false &&
    github.setupSupported === true &&
    (mode === 'bootstrap' || phase === 'create-collective' || phase === 'bind-identity')
  );
}

function AuthCard({
  eyebrow,
  title,
  description,
  button,
  providerReady,
  busy,
  error,
  onAuthenticate,
}: {
  readonly eyebrow: string;
  readonly title: string;
  readonly description: string;
  readonly button: string;
  readonly providerReady: boolean;
  readonly busy: boolean;
  readonly error?: string;
  readonly onAuthenticate: () => Promise<void>;
}) {
  const t = useCollectiveText();
  return (
    <div className="entry-wrap">
      <section className="entry-card">
        <p className="entry-eyebrow">{t(eyebrow)}</p>
        <h2>{t(title)}</h2>
        <p>{t(description)}</p>
        <div className="entry-action">
          <button type="button" disabled={busy || !providerReady} onClick={() => void onAuthenticate()}>
            {t(busy ? '正在前往验证…' : button)}
          </button>
        </div>
        {!providerReady && <p className="provider-note">{t('登录尚未配置，请联系共同体管理员。')}</p>}
        {error && <p className="form-error">{error}</p>}
      </section>
    </div>
  );
}

function EntryCard({
  eyebrow,
  title,
  description,
  label,
  defaultValue,
  button,
  busy,
  error,
  onSubmit,
}: {
  readonly eyebrow: string;
  readonly title: string;
  readonly description: string;
  readonly label: string;
  readonly defaultValue?: string;
  readonly button: string;
  readonly busy: boolean;
  readonly error?: string;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => Promise<void>;
}) {
  const t = useCollectiveText();
  return (
    <div className="entry-wrap">
      <section className="entry-card">
        <p className="entry-eyebrow">{t(eyebrow)}</p>
        <h2>{t(title)}</h2>
        <p>{t(description)}</p>
        <form onSubmit={(event) => void onSubmit(event)}>
          <label>
            {t(label)}
            <input name="value" defaultValue={defaultValue} autoComplete="name" required />
          </label>
          <button type="submit" disabled={busy}>
            {t(busy ? '正在继续…' : button)}
          </button>
        </form>
        {error && <p className="form-error">{error}</p>}
      </section>
    </div>
  );
}
