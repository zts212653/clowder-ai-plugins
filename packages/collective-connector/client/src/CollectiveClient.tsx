import { CollectiveScopeRecovery } from './CollectiveScopeRecovery.js';
import { CollectiveV1Workspace } from './CollectiveV1Workspace.js';
import { CollectiveWorkspace } from './CollectiveWorkspace.js';
import { collectiveClientNamespace } from './human-send-custody.js';
import { MessageExpressionProvider } from './message-expression-context.js';
import { OnboardingScene } from './OnboardingScene.js';
import { ProductShell } from './ProductShell.js';
import { useCollectiveClient } from './use-collective-client.js';
import { useHostWorldDirectory } from './use-host-world-directory.js';

export function CollectiveClient() {
  const hostOrigin = new URLSearchParams(location.search).get('hostOrigin');
  const embedded = window.parent !== window && hostOrigin !== null;
  return <LiveCollectiveClient embedded={embedded} />;
}

function LiveCollectiveClient({ embedded }: { readonly embedded: boolean }) {
  const client = useCollectiveClient();
  const { snapshot } = client;
  useHostWorldDirectory({ embedded, snapshot, selectCollective: client.selectCollective });
  const canSteward = !snapshot.restrictedScope && snapshot.collective?.role === 'steward';
  const canPair =
    !snapshot.restrictedScope && snapshot.phase === 'ready' && Boolean(snapshot.me?.auth && snapshot.collective);

  if (!snapshot.restrictedScope && snapshot.phase === 'ready' && snapshot.collective && snapshot.me) {
    const query = new URLSearchParams(location.search);
    if (snapshot.meta?.capabilities?.sessionsV1 === 1 && query.get('view') === 'v1') {
      return (
        <CollectiveV1Workspace
          key={collectiveClientNamespace(snapshot)}
          collectiveId={snapshot.collective.collectiveId}
          collectiveName={snapshot.collective.name}
          canInvite={canSteward}
          notice={snapshot.notice}
          request={client.hostHumanSession.request}
          subscribe={client.subscribe}
          onInvite={client.createInvite}
          onPair={client.pairHost}
          onPaired={client.hostHumanSession.onPaired}
          pairingStatus={client.hostHumanSession.pairingStatus}
        />
      );
    }

    return (
      <MessageExpressionProvider value={client.expression}>
        <CollectiveWorkspace key={collectiveClientNamespace(snapshot)} embedded={embedded} client={client} />
      </MessageExpressionProvider>
    );
  }

  if (!snapshot.restrictedScope && snapshot.phase !== 'ready') {
    const status = snapshot.phase === 'loading' ? '正在连接' : snapshot.phase === 'unavailable' ? '连接中断' : '服务已连接';
    return (
      <main className="collective-entry" data-phase={snapshot.phase}>
        <header className="entry-context">
          <strong>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/><circle cx="9" cy="7" r="4"/></svg>
            Collective
          </strong>
          <span aria-label={status}>{location.host}<i aria-hidden="true" /></span>
        </header>
        <OnboardingScene
          phase={snapshot.phase}
          mode={client.invitationMode}
          providers={snapshot.providers}
          bootstrapNeeded={snapshot.meta?.bootstrapNeeded}
          hasAuthenticatedHuman={Boolean(snapshot.me?.auth)}
          inviteUnavailable={snapshot.inviteUnavailable}
          error={snapshot.error}
          onBootstrap={client.bootstrap}
          onAuthenticate={client.authenticate}
          onPasscode={async (credentials) => {
            await client.authenticatePasscode(credentials);
            if (credentials.collectiveName) await client.createCollective(credentials.collectiveName.trim());
          }}
          onInvitation={async (credentials) => {
            await client.authenticateInvitation(credentials);
            if ('collectiveName' in credentials) await client.createCollective(credentials.collectiveName);
          }}
          onConfigureProvider={client.configureProvider}
          onCreateCollective={client.createCollective}
        />
      </main>
    );
  }
  return (
    <ProductShell
      embedded={embedded}
      collective={snapshot.collective}
      collectives={snapshot.me?.collectives}
      onSelectCollective={client.selectCollective}
      connection={snapshot.connection}
      canSteward={canSteward}
      canPair={canPair}
      notice={snapshot.notice}
      onInvite={() => void client.createInvite()}
      onPair={() => void client.pairHost()}
    >
      {snapshot.restrictedScope ? (
        <CollectiveScopeRecovery
          key={`${snapshot.restrictedScope.serviceInstanceId}:${snapshot.restrictedScope.collectiveId}:${snapshot.restrictedScope.humanId}`}
          scope={snapshot.restrictedScope}
          onRetry={client.hostHumanSession.refresh}
          onAuthenticate={client.authenticate}
        />
      ) : (
        <p className="channel-empty">选择一个共同体，继续交流。</p>
      )}
    </ProductShell>
  );
}
