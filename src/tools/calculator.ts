import { create, all, type MathNode } from 'mathjs';
import { z } from 'zod';
import { ToolError } from './errors.js';
import type { ToolDefinition } from './types.js';

const math = create(all!, {});

const MAX_EXPRESSION_LENGTH = 256;

const ALLOWED_FUNCTIONS = new Set([
  'abs',
  'sqrt',
  'cbrt',
  'pow',
  'exp',
  'log',
  'log10',
  'log2',
  'sin',
  'cos',
  'tan',
  'asin',
  'acos',
  'atan',
  'floor',
  'ceil',
  'round',
  'min',
  'max',
  'mod',
]);

const ALLOWED_SYMBOLS = new Set(['pi', 'e', 'PI', 'E']);

const ALLOWED_OPERATORS = new Set(['+', '-', '*', '/', '^', '%']);

function validateAst(node: MathNode): void {
  switch (node.type) {
    case 'ConstantNode': {
      const value = (node as unknown as { value: unknown }).value;
      if (typeof value !== 'number') {
        throw new ToolError(
          'INVALID_ARGUMENTS',
          `Unsupported constant type: ${typeof value}. Only numbers are allowed.`,
          { retryable: true, hint: 'Use numeric literals only.' },
        );
      }
      return;
    }
    case 'SymbolNode': {
      const name = (node as unknown as { name: string }).name;
      if (!ALLOWED_SYMBOLS.has(name)) {
        throw new ToolError(
          'INVALID_ARGUMENTS',
          `Disallowed symbol "${name}".`,
          { retryable: true, hint: `Allowed constants: ${Array.from(ALLOWED_SYMBOLS).join(', ')}.` },
        );
      }
      return;
    }
    case 'ParenthesisNode': {
      const content = (node as unknown as { content: MathNode }).content;
      validateAst(content);
      return;
    }
    case 'OperatorNode': {
      const opNode = node as unknown as { op: string; args?: MathNode[] };
      if (!ALLOWED_OPERATORS.has(opNode.op)) {
        throw new ToolError(
          'INVALID_ARGUMENTS',
          `Disallowed operator "${opNode.op}".`,
          { retryable: true, hint: `Allowed operators: ${Array.from(ALLOWED_OPERATORS).join(' ')}` },
        );
      }
      for (const arg of opNode.args ?? []) {
        validateAst(arg);
      }
      return;
    }
    case 'FunctionNode': {
      const fnNode = node as unknown as { fn?: { name?: string }; name?: string; args?: MathNode[] };
      const fnName = fnNode.name ?? fnNode.fn?.name ?? '';
      if (!ALLOWED_FUNCTIONS.has(fnName)) {
        throw new ToolError(
          'INVALID_ARGUMENTS',
          `Disallowed function "${fnName}".`,
          { retryable: true, hint: `Allowed functions: ${Array.from(ALLOWED_FUNCTIONS).join(', ')}.` },
        );
      }
      for (const arg of fnNode.args ?? []) {
        validateAst(arg);
      }
      return;
    }
    default:
      throw new ToolError(
        'INVALID_ARGUMENTS',
        `Disallowed expression node type "${node.type}".`,
        { retryable: true, hint: 'Pass a pure arithmetic expression without assignments, arrays, or code.' },
      );
  }
}

export const calculatorInputSchema = z.object({
  expression: z
    .string()
    .trim()
    .min(1)
    .max(MAX_EXPRESSION_LENGTH)
    .describe('Arithmetic or math expression to evaluate, e.g. "(23 + 17) * 2.5" or "sqrt(144)".'),
});

export const calculatorTool: ToolDefinition<typeof calculatorInputSchema> = {
  name: 'calculator',
  description:
    'Safely evaluates numeric math expressions (operators + - * / ^ %, constants pi/e, and standard functions like sqrt, abs, round, floor, ceil, min, max, pow, log, sin, cos). Use this instead of mental arithmetic for multi-step or decimal calculations. Do NOT pass assignments, arrays, or arbitrary code.',
  inputSchema: calculatorInputSchema,
  sideEffect: 'read',
  idempotency: 'natural',
  idempotent: true,
  timeoutMs: 1_000,
  maxOutputChars: 500,
  maxAutoRetries: 0,
  async execute(input) {
    let parsed: MathNode;
    try {
      parsed = math.parse(input.expression);
    } catch (err) {
      throw new ToolError(
        'INVALID_ARGUMENTS',
        `Invalid math expression syntax: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: true, hint: 'Check balanced parentheses and valid arithmetic operators.' },
      );
    }
    validateAst(parsed);

    const compiled = parsed.compile();
    const rawResult: unknown = compiled.evaluate({
      pi: Math.PI,
      PI: Math.PI,
      e: Math.E,
      E: Math.E,
    });

    if (typeof rawResult !== 'number' || !Number.isFinite(rawResult)) {
      throw new ToolError(
        'INVALID_ARGUMENTS',
        `Expression did not produce a finite number (got ${String(rawResult)}).`,
        { retryable: true, hint: 'Check for division by zero or invalid domain inputs.' },
      );
    }

    // Preserve exact safe integers (e.g. >12 digits) without toPrecision(12) rounding.
    const formattedResult = Number.isSafeInteger(rawResult)
      ? rawResult
      : Number(rawResult.toPrecision(12));

    return {
      data: { expression: input.expression, result: formattedResult },
      text: `${input.expression} = ${formattedResult}`,
    };
  },
};
