export const version = "2026-07-28";
export function request(id, method, params = {}, capabilities = {}) {
  return { jsonrpc: "2.0", id, method, params: { ...params, _meta: {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientCapabilities": capabilities,
  } } };
}
export const forms = { elicitation: { form: {} } };
export const accepted = { confirm: { action: "accept", content: { confirm: true } } };
