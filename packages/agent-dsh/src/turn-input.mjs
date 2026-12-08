/** Own only the current invocation's native turn and its delivery receipts. */
export function dshTurnInput(initialDeliveryId) {
  const deliveries = new Map();
  let nativeTurnId;
  let usage;
  let endReason;
  let accepting = true;
  return {
    get usage() {
      return usage;
    },
    async input(input, acp, signal) {
      if (!acp?.input) return { status: 'unsupported' };
      if (!accepting || nativeTurnId === undefined) return { status: 'turn_ended' };
      if (input.force || input.images?.length) return { status: 'unsupported' };
      if (!input.text.trim()) return { status: 'rejected', reason: 'invalid_input' };
      const { deliveryId, text } = input;
      const previous = deliveries.get(deliveryId);
      if (previous) return previous.text === text
        ? previous.handoff
        : { status: 'rejected', reason: 'invalid_input' };
      const delivery = {
        text,
        read: false,
        handoff: acp.input({ hostSessionId: input.sessionId, deliveryId, text, nativeTurnId }, signal)
          .then((result) => {
            if (result?.accepted === true) return result.nativeTurnId === nativeTurnId && result.deliveryId === deliveryId
              ? { status: 'accepted' }
              : { status: 'unknown' };
            if (result?.reason === 'no_active_turn' || result?.reason === 'turn_mismatch') return { status: 'turn_ended' };
            if (result?.reason === 'invalid_input' || result?.reason === 'provider_rejected')
              return { status: 'rejected', reason: result.reason };
            return { status: 'unknown' };
          }, () => ({ status: 'unknown' })),
      };
      deliveries.set(deliveryId, delivery);
      return delivery.handoff;
    },
    async inspect(input, acp, signal) {
      if (nativeTurnId === undefined || !deliveries.has(input.deliveryId) || !acp?.inspectInput) return 'unknown';
      const result = await acp.inspectInput({ hostSessionId: input.sessionId, deliveryId: input.deliveryId }, signal)
        .catch(() => undefined);
      if (result?.state === 'not_accepted') return 'not_accepted';
      if (result?.nativeTurnId !== nativeTurnId) return 'unknown';
      return result.state === 'read' || result.state === 'accepted' ? 'accepted' : 'unknown';
    },
    async *read(event, sessionId) {
      if (event.sessionId !== sessionId) return;
      if (event.type === 'turn_started') {
        nativeTurnId ??= event.nativeTurnId;
        return;
      }
      if (event.nativeTurnId !== nativeTurnId) return;
      if (event.type === 'usage') {
        usage = { ...usage, ...event.usage };
      } else if (event.type === 'input_read') {
        const delivery = deliveries.get(event.deliveryId);
        if (delivery && !delivery.read) {
          delivery.read = true;
          yield { type: 'input_read', deliveryId: event.deliveryId };
        } else if (!delivery && initialDeliveryId) {
          yield { type: 'input_read', deliveryId: initialDeliveryId };
          initialDeliveryId = undefined;
        }
      } else if (event.type === 'turn_ended') {
        endReason ??= event.reason;
        accepting = false;
      }
    },
    async *complete(acp, hostSessionId, signal) {
      accepting = false;
      const completed = endReason === 'completed';
      for (const [deliveryId, delivery] of deliveries) {
        const { status } = await delivery.handoff;
        if (status !== 'accepted' && status !== 'unknown') continue;
        if (completed && !delivery.read && acp?.inspectInput && !signal.aborted) {
          // A read notification may follow both the prompt response and the turn end.
          const result = await acp.inspectInput({ hostSessionId, deliveryId }, signal).catch(() => undefined);
          if (result?.nativeTurnId === nativeTurnId && result?.state === 'read') {
            delivery.read = true;
            yield { type: 'input_read', deliveryId };
          }
        }
        yield { type: 'input_completion', deliveryId, completed: completed && delivery.read };
      }
    },
  };
}
