import type { SessionInitResult } from '@clowder-ai/plugin-contract';
import type { PluginMemberHost } from '@clowder-ai/plugin-sdk';
import type { FileProfileRepository } from './FileProfileRepository.js';
import {
  CURRENT_CORPUS_PROFILE_URI,
  CURRENT_RELATIONSHIP_PROFILE_URI,
  renderUserCapsuleSection,
} from './profile-contract.js';

export const PROFILE_CAPSULE_FRAGMENT_ID = 'profile-capsule';

export function createProfileOpeningProjection(
  repository: Pick<FileProfileRepository, 'readCapsule' | 'readCorpus' | 'listPrimers'>,
  members?: Pick<PluginMemberHost, 'get' | 'list'>,
) {
  type Fragment = SessionInitResult['fragments'][number];
  const owners = new Map<string, { capsule?: Fragment; corpus: boolean; primers: Set<string> }>();
  const relationships = new Map<string, string>();
  async function refreshMember(catId: string, assertCurrent?: () => Promise<void>) {
    const member = await members?.get(catId).catch(() => null);
    await assertCurrent?.();
    if (member?.available && member.relationshipKey) relationships.set(catId, member.relationshipKey);
    else relationships.delete(catId);
  }
  return {
    refreshMember,
    async primeMembers() {
      const directory = await members?.list().catch(() => []);
      await Promise.all(directory?.map(({ catId }) => refreshMember(catId)) ?? []);
    },
    refresh(owner: string) {
      owners.delete(owner);
      let capsule: Fragment | undefined;
      try {
        const source = repository.readCapsule(owner);
        const text = source && renderUserCapsuleSection(source.content);
        if (text && source)
          capsule = { id: PROFILE_CAPSULE_FRAGMENT_ID, section: 'identity_context', text, fingerprint: source.revision };
      } catch (error) {
        console.warn('[memory] Profile opening capsule unavailable', error);
      }
      try {
        owners.set(owner, {
          capsule,
          corpus: !!repository.readCorpus(owner),
          primers: new Set(repository.listPrimers(owner).map(({ relationshipKey }) => relationshipKey)),
        });
      } catch (error) {
        if (capsule) owners.set(owner, { capsule, corpus: false, primers: new Set() });
        console.warn('[memory] Profile opening pointers unavailable', error);
      }
    },
    async project(owner: string, catId: string, assertCurrent: () => Promise<void>): Promise<SessionInitResult> {
      await assertCurrent();
      const current = owners.get(owner);
      if (!current) return { fragments: [] };
      const relationshipKey = relationships.get(catId);
      const pointers = [
        ...(relationshipKey && current.primers.has(relationshipKey)
          ? [
              '关系轨迹: ' +
                CURRENT_RELATIONSHIP_PROFILE_URI +
                '（cat_cafe_read_memory ref={kind:"profile",layer:"primer"} 按需读）',
            ]
          : []),
        ...(current.corpus
          ? [
              '共享事实: ' +
                CURRENT_CORPUS_PROFILE_URI +
                '（cat_cafe_read_memory ref={kind:"profile",layer:"corpus"} 按需读）',
            ]
          : []),
      ];
      const fragments: Fragment[] = current.capsule ? [current.capsule] : [];
      if (pointers.length) {
        fragments.push({
          id: 'profile-read-pointers',
          section: 'identity_context',
          text: [...pointers, '读源走本轮绑定的连接；勿用独立 App 的同名工具替代。'].join('\n'),
          fingerprint:
            pointers.length === 2
              ? 'primer+corpus'
              : relationshipKey && current.primers.has(relationshipKey)
                ? 'primer'
                : 'corpus',
        });
      }
      return { fragments };
    },
  };
}
