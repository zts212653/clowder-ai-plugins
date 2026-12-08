export async function restoreControlThread(connection, sessionId) {
  const resumed = await connection.request('thread/resume', { threadId: sessionId });
  if (resumed?.thread?.id !== sessionId) throw new Error('authoritative_native_rpc_rejoin_mismatch');
}
