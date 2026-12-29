import { getToolResultMeta, type ToolResultEnvelope } from './protocol.js';

/**
 * Native ACI observation projection: the text actually shown to the model.
 *
 * The internal envelope keeps MCP-compatible / legacy mirrors for runtime, UI
 * and tests, but the model only needs a concise, actionable observation:
 *   - errors: stable code + explicit retryability + repair hint;
 *   - truncated successes: a deterministic next action with the artifact id;
 *   - normal successes: the tool's own text (no duplicate JSON mirrors).
 */
export function toModelObservation(envelope: ToolResultEnvelope): string {
  if (!envelope.ok) {
    const code = envelope.errorCode ?? 'TOOL_EXECUTION_ERROR';
    const message = envelope.message ?? envelope.text.trim();
    const lines = [`ERROR[${code}] ${message}`, `retryable: ${envelope.retryable ? 'yes' : 'no'}`];
    if (envelope.hint) {
      lines.push(`hint: ${envelope.hint}`);
    }
    return lines.join('\n');
  }

  const text = envelope.text;
  const meta = getToolResultMeta(envelope);
  const artifact = meta?.truncated ? meta.artifact : undefined;
  if (!artifact) {
    return text;
  }

  const nextAction = `[ACI next] Output is truncated; call read_tool_output({ id: "${artifact.id}", offset: 1, limit: 120 }) to page the full output, or pass query="..." to search it.`;
  return text.includes('[ACI next]') ? text : `${text.trimEnd()}\n${nextAction}`;
}