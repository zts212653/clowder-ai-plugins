import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DeviceRecord } from '../pairing/devices.js';
import type { HomeRouteGuards } from './home-routes.js';
import { homePathSegment, sendHomeSource } from './home-source.js';
import { HttpError, readJson } from './io.js';
import type { RouteServices } from './routes.js';

export function createHomeHappeningRoutes(s: RouteServices, guards: HomeRouteGuards) {
  const writeHeaders = { origin: new URL(s.webBase).origin };

  async function projection(res: ServerResponse): Promise<void> {
    sendHomeSource(res, await s.upstream.forward('GET', '/api/home/happening-now'));
  }

  async function liveCancel(
    threadId: string,
    executionId: string,
    device: DeviceRecord,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const thread = homePathSegment(threadId);
    const execution = homePathSegment(executionId);
    const body = await readJson(req, 4096);
    const { catId, expectedInvocationId } = body;
    if (
      Object.keys(body).length !== 2 ||
      typeof catId !== 'string' || catId.length > 100 ||
      typeof expectedInvocationId !== 'string' || expectedInvocationId.length > 256
    ) {
      throw new HttpError(400, 'bad_request', 'The exact live execution identity is required');
    }
    homePathSegment(catId);
    homePathSegment(expectedInvocationId);
    await guards.requireConversation(threadId);
    guards.requireNotRevoked(device);
    const path = `/api/threads/${thread}/executions/live/${execution}/cancel`;
    sendHomeSource(res, await s.upstream.forward('POST', path, { body, headers: writeHeaders }));
  }

  async function holdStatus(taskId: string, res: ServerResponse): Promise<void> {
    const path = `/api/callbacks/hold-ball/${homePathSegment(taskId)}/status?tailBytes=16384`;
    sendHomeSource(res, await s.upstream.forward('GET', path));
  }

  async function holdCancel(taskId: string, device: DeviceRecord, res: ServerResponse): Promise<void> {
    const path = `/api/callbacks/hold-ball/${homePathSegment(taskId)}`;
    guards.requireNotRevoked(device);
    sendHomeSource(res, await s.upstream.forward('DELETE', path, { headers: writeHeaders }));
  }

  async function trajectory(threadId: string, invocationId: string, res: ServerResponse): Promise<void> {
    homePathSegment(threadId);
    const query = new URLSearchParams({ threadId });
    const path = `/api/invocations/${homePathSegment(invocationId)}/trajectory?${query}`;
    sendHomeSource(res, await s.upstream.forward('GET', path));
  }

  async function transcript(sessionId: string, invocationId: string, res: ServerResponse): Promise<void> {
    const path = `/api/sessions/${homePathSegment(sessionId)}/invocations/${homePathSegment(invocationId)}`;
    sendHomeSource(res, await s.upstream.forward('GET', path));
  }

  return { projection, liveCancel, holdStatus, holdCancel, trajectory, transcript };
}
