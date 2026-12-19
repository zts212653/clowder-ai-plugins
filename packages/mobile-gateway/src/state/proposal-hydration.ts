import { extractProposalIdsFromMessage, isTerminalProposal } from '../model/proposals.js';
import type { UpstreamMessage } from '../model/messages.js';
import type { UpstreamClient } from '../upstream/http.js';
import { readProposal } from '../upstream/reads.js';
import type { Logger } from './schedule.js';
import type { GatewayStore } from './store.js';

/** Max concurrent proposal lookups per message page so opening a busy thread stays light on the host. */
const PROPOSAL_FETCH_CONCURRENCY = 4;

/**
 * Hydrates live host status for every F128 thread-proposal card in `messages` whose cached state is
 * missing or still non-terminal. Failures are logged and ignored so one unreachable proposal never
 * blocks loading a conversation.
 */
export async function hydrateProposals(
  upstream: UpstreamClient,
  store: GatewayStore,
  messages: readonly UpstreamMessage[],
  log: Logger,
): Promise<void> {
  const needed: string[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    for (const proposalId of extractProposalIdsFromMessage(message)) {
      if (seen.has(proposalId)) continue;
      seen.add(proposalId);
      const cached = store.getProposal(proposalId);
      if (cached && isTerminalProposal(cached)) continue;
      needed.push(proposalId);
    }
  }
  if (needed.length === 0) return;

  for (let i = 0; i < needed.length; i += PROPOSAL_FETCH_CONCURRENCY) {
    const batch = needed.slice(i, i + PROPOSAL_FETCH_CONCURRENCY);
    await Promise.all(
      batch.map(async (proposalId) => {
        try {
          const proposal = await readProposal(upstream, proposalId);
          if (proposal) store.setProposal(proposal);
        } catch (error) {
          log('warn', 'mobile gateway: proposal read failed', { proposalId, error: String(error) });
        }
      }),
    );
  }
}
