import { z } from 'zod';

export const INVOKE_ACTION = 'heinote.invoke';

export const invokeInput = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).describe('HTTP method listed in the Agent API contract.'),
  path: z.string().max(512)
    .regex(/^\/api\/v1\/(?:spaces|pages|search|databases|memos|todos)(?:\/[a-zA-Z0-9_-]{1,160})*$/,
      'path must be a content Agent API path under /api/v1/spaces, /api/v1/pages, /api/v1/search, /api/v1/databases, /api/v1/memos or /api/v1/todos.')
    .describe('Content Agent API path under /api/v1/{spaces,pages,search,databases,memos,todos}. Supply query parameters separately.'),
  query: z.record(z.string().min(1), z.union([z.string(), z.number().finite(), z.boolean()]))
    .describe('Query parameters, for example {q: "计划", limit: 10}.').optional(),
  body: z.record(z.string(), z.unknown())
    .describe('JSON object for POST, PUT, PATCH or DELETE. Use the contract fields exactly, including revision and requestId when required.')
    .optional(),
}).strict();
