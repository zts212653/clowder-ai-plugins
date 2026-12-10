import { assertPluginMember, type PluginMember as ContractPluginMember } from '@clowder-ai/plugin-contract';

export interface PluginMember extends ContractPluginMember {
  readonly relationshipKey?: string;
}
/** One Host registry; packages keep their own business selection and bindings. */
export interface PluginMemberHost {
  list(): Promise<readonly PluginMember[]>;
  get(catId: string): Promise<PluginMember | null>;
}
export function createMemberClient(host: PluginMemberHost, assertActive: () => void): PluginMemberHost {
  if (!host || typeof host.list !== 'function' || typeof host.get !== 'function') throw new TypeError('Host members port requires list/get');
  const snapshot = (value: unknown): PluginMember => {
    const { relationshipKey, ...member } = (value ?? {}) as { relationshipKey?: unknown };
    assertPluginMember(member);
    if (relationshipKey !== undefined &&
      (typeof relationshipKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(relationshipKey))) {
      throw new TypeError('Invalid PluginMember relationshipKey');
    }
    return Object.freeze(structuredClone({ ...member, ...(relationshipKey === undefined ? {} : { relationshipKey }) }));
  };
  return Object.freeze({
    async list() {
      assertActive(); const rows = await host.list(); assertActive();
      if (!Array.isArray(rows)) throw new TypeError('Invalid Host members');
      return Object.freeze(rows.map(snapshot));
    },
    async get(catId: string) {
      assertActive();
      if (typeof catId !== 'string' || !catId || catId.trim() !== catId) throw new TypeError('Invalid member id');
      const value = await host.get(catId); assertActive();
      if (value === null) return null;
      const row = snapshot(value);
      if (row.catId !== catId) throw new TypeError('Host returned another member');
      return row;
    },
  });
}
