import { z } from 'zod';

export const INVOKE_ACTION = 'heinote.invoke';

export const invokeInput = z.object({
  method: z.enum(['GET', 'POST', 'PATCH', 'DELETE']).describe('HTTP method listed in the Agent API contract.'),
  path: z.string().max(512)
    .regex(/^\/api\/v1\/(?:pages|search|databases)(?:\/[a-zA-Z0-9_-]{1,160})*$/,
      'path must be an Agent API path under /api/v1/pages, /api/v1/search or /api/v1/databases, such as /api/v1/pages.')
    .describe('Agent API path. Supply query parameters separately.'),
  query: z.record(z.string().min(1), z.union([z.string(), z.number().finite(), z.boolean()]))
    .describe('Query parameters, for example {q: "计划", limit: 10}.').optional(),
  body: z.record(z.string(), z.unknown())
    .describe('JSON object for POST, PATCH or DELETE. Use the contract fields exactly, including revision and requestId when required.')
    .optional(),
}).strict();
