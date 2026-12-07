import type { IncomingMessage, ServerResponse } from 'node:http';
import { ZodError } from 'zod';
import { CollectiveServiceError } from './errors.js';
import { readJsonBody, requireBearer, requiredQuery, writeJson } from './http-transport.js';
import type { CollectiveV1Sessions } from './v1-sessions.js';
import { v1Id } from './v1-model.js';

export async function routeV1(
  sessions: CollectiveV1Sessions,
  streams: Set<ServerResponse>,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
) {
  const path = url.pathname.split('/').slice(3);
  const [resource, id, action, subId, subject] = path;
  const method = request.method;
  const token = requireBearer(request);

  if (resource === 'events' && id === 'stream' && method === 'GET') {
    const address = url.searchParams.has('connectionId')
      ? { connectionId: requiredQuery(url, 'connectionId') }
      : { collectiveId: requiredQuery(url, 'collectiveId') };
    const unsubscribe = sessions.subscribe(token, address, () => {
      response.write('event: changed\ndata: {}\n\n');
    });
    streams.add(response);
    const heartbeat = setInterval(() => response.write(': heartbeat\n\n'), 15_000);
    heartbeat.unref();
    response.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      streams.delete(response);
    });
    response.writeHead(200, { 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' });
    response.write('event: changed\ndata: {}\n\n');
    return;
  }

  try {
    const body = method === 'POST' || method === 'PATCH'
      ? await readJsonBody(request, action === 'works' ? 6 * 1024 * 1024 : undefined) : {};
    if (resource === 'sessions' && !id) {
      if (method === 'GET') return writeJson(response, 200, sessions.list(requiredQuery(url, 'collectiveId'), token));
      if (method === 'POST') return writeJson(response, 201, await sessions.create(token, body));
    } else if (resource === 'sessions' && id) {
      if (!action && method === 'GET') return writeJson(response, 200, sessions.detail(id, token));
      if (action === 'members' && !subId && method === 'POST')
        return writeJson(response, 200, await sessions.addMembers(id, token, body));
      if (action === 'lifecycle' && method === 'PATCH')
        return writeJson(response, 200, await sessions.lifecycle(id, token, body));
      if (action === 'cats' && method === 'POST' && !subId)
        return writeJson(response, 200, await sessions.bind(id, token, body));
      if (action === 'cats' && subId && !subject && method === 'DELETE')
        return writeJson(response, 200, await sessions.unbind(id, subId, token));
      if (action === 'cats' && subId && subject === 'resources' && method === 'POST')
        return writeJson(response, 200, await sessions.publishResource(id, subId, token, body));
      if (action === 'messages' && method === 'POST')
        return writeJson(response, 201, await sessions.send(id, token, body));
      if (action === 'deliveries' && method === 'POST')
        return writeJson(response, 200, await sessions.finish(id, token, body));
      if (action === 'works' && method === 'POST')
        return writeJson(response, 201, await sessions.share(id, token, body));
    } else if (resource === 'approvals' && id && action === 'decide' && method === 'POST') {
      return writeJson(response, 200, await sessions.decide(id, token, body.decision));
    } else if (resource === 'endpoints' && id === 'register' && method === 'POST') {
      return writeJson(response, 200, await sessions.register(token, body));
    } else if (resource === 'endpoints' && id === 'return-targets' && method === 'POST') {
      return writeJson(response, 200, sessions.targets(v1Id.parse(body.connectionId), token));
    }
  } catch (error) {
    if (!(error instanceof ZodError)) throw error;
    throw new CollectiveServiceError('V1_INPUT_INVALID', 'Collective session request is invalid', 400);
  }
  throw new CollectiveServiceError('NOT_FOUND', 'Route not found', 404);
}
