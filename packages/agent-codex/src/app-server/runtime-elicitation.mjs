const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const advisory = new Set(['format', 'enumNames']);
const primitive = new Set(['type', 'title', 'description', 'default', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength']);
const formKeywords = new Set(['type', 'properties', 'required', 'additionalProperties', '$schema']);

export function runtimeElicitation(params) {
  const { mode, message, serverName } = params;
  if (typeof serverName !== 'string' || !serverName.trim() || typeof message !== 'string' || !message.trim()) return;
  if (mode === 'url') {
    return { mode, message, serverName, elicitationId: params.elicitationId, url: params.url };
  }
  if (mode !== 'form') return;
  const schema = params.requestedSchema;
  if (!record(schema) || schema.type !== 'object' || !record(schema.properties) ||
      Object.keys(schema).some((key) => !formKeywords.has(key)) ||
      (schema.additionalProperties !== undefined && schema.additionalProperties !== false)) return;
  const properties = [];
  for (const [id, property] of Object.entries(schema.properties)) {
    if (!record(property) ||
        Object.entries(property).some(([key, value]) => !primitive.has(key) && !advisory.has(key) && value != null))
      return;
    properties.push([id, Object.fromEntries(Object.entries(property).filter(([key, value]) =>
      value != null && !advisory.has(key)))]);
  }
  return { mode, message, serverName, requestedSchema: {
    type: 'object', properties: Object.fromEntries(properties),
    ...(schema.required != null ? { required: schema.required } : {}), additionalProperties: false,
  } };
}
