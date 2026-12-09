import { z } from 'zod';

export const INVOKE_ACTION = 'heinote.invoke';

const BLOCKED_PREFIX = /^\/api\/v1\/(?:auth|embed)(?:\/|$)/i;

export const invokeInput = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).describe('HTTP method listed in the Agent API contract.'),
  path: z.string().max(512)
    .regex(/^\/api\/v1\/[a-zA-Z0-9_-]{1,160}(?:\/[a-zA-Z0-9_-]{1,160})*$/,
      'path must be an Agent API path under /api/v1/, such as /api/v1/pages or /api/v1/spaces.')
    .refine((value) => !BLOCKED_PREFIX.test(value),
      'path cannot target /api/v1/auth or /api/v1/embed endpoints.')
    .describe('Agent API path under /api/v1/ (excluding /api/v1/auth and /api/v1/embed). Supply query parameters separately.'),
  query: z.record(z.string().min(1), z.union([z.string(), z.number().finite(), z.boolean()]))
    .describe('Query parameters, for example {q: "计划", limit: 10}.').optional(),
  body: z.record(z.string(), z.unknown())
    .describe('JSON object for POST, PUT, PATCH or DELETE. Use the contract fields exactly, including revision and requestId when required.')
    .optional(),
}).strict();
