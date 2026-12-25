import { z } from 'zod';
import type { LLMToolDefinition } from '../llm/provider.js';
import { AgentError } from '../types/errors.js';
import type { ToolDefinition } from './types.js';

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();
  private frozen = false;
  private cachedSchemas?: readonly LLMToolDefinition[];

  register<TInput extends z.ZodType>(tool: ToolDefinition<TInput>): this {
    if (this.frozen) {
      throw new AgentError('INVALID_CONFIG', `Cannot register tool "${tool.name}" after registry is frozen.`);
    }
    if (!tool.name || !/^[a-zA-Z0-9_-]+$/.test(tool.name)) {
      throw new AgentError('INVALID_CONFIG', `Invalid tool name: "${tool.name}".`);
    }
    if (this.tools.has(tool.name)) {
      throw new AgentError('INVALID_CONFIG', `Duplicate tool registration: "${tool.name}".`);
    }
    this.tools.set(tool.name, tool as unknown as ToolDefinition);
    this.cachedSchemas = undefined;
    return this;
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  listNames(): string[] {
    return Array.from(this.tools.keys()).sort((a, b) => a.localeCompare(b));
  }

  listDefinitions(): readonly ToolDefinition[] {
    return this.listNames().map((name) => this.tools.get(name)!);
  }

  isFrozen(): boolean {
    return this.frozen;
  }

  freeze(): this {
    this.frozen = true;
    this.getSchemas();
    return this;
  }

  /**
   * Returns tool schemas sorted deterministically by name and frozen.
   * Keeping tool definitions in identical byte order preserves KV Cache prefixes.
   */
  getSchemas(): readonly LLMToolDefinition[] {
    if (this.cachedSchemas) {
      return this.cachedSchemas;
    }

    const sortedNames = this.listNames();
    const schemas: LLMToolDefinition[] = sortedNames.map((name) => {
      const tool = this.tools.get(name)!;
      const rawJsonSchema = z.toJSONSchema(tool.inputSchema, {
        target: 'draft-7',
        unrepresentable: 'any',
      }) as Record<string, unknown>;

      // Strip top-level $schema for broad OpenAI-compatible gateway support.
      const { $schema: _ignored, ...parameters } = rawJsonSchema;
      return Object.freeze({
        name: tool.name,
        description: tool.description,
        parameters,
      });
    });

    this.cachedSchemas = Object.freeze(schemas);
    return this.cachedSchemas;
  }
}
