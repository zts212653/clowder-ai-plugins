import {
  type MemoryPeopleRedactionStore,
  peopleRedactionScopeSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryHostPorts } from '../host-port.js';
import { redactPersonMemoryItem } from '../people/person-memory-redaction.js';

export async function dispatchPeopleRedaction(
  host: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  port: MemoryPeopleRedactionStore,
  value: unknown,
) {
  const scope = peopleRedactionScopeSchema.parse(value);
  const result = await redactPersonMemoryItem(host, port, scope);
  if (scope.operation === 'people.redact') return result;
  return 'item' in result ? { action: 'redact_item' as const, ...result } : { error: result.outcome };
}
