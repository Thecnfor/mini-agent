/**
 * 零依赖属性测试工具（确定性 PRNG + 反例输出）。
 *
 * 设计取舍：本仓库没有其他测试依赖，为了不引入 fast-check 及其传递依赖（pure-rand）
 * 与 lockfile 变更，这里实现测试所需的最小集：
 *   - 生成器：constant / constantFrom / boolean / integer / double / string / array / record / oneof
 *   - 组合：Arbitrary.map / Arbitrary.chain
 *   - 断言：property / asyncProperty + assert({ numRuns, seed })
 *
 * 失败时输出可复现的 seed 与反例（不做收缩，seed 即最小复现输入）。
 */
export type Rng = () => number;

export interface Arbitrary<T> {
  generate(rng: Rng): T;
  map<U>(fn: (value: T) => U): Arbitrary<U>;
  chain<U>(fn: (value: T) => Arbitrary<U>): Arbitrary<U>;
}

function arbitrary<T>(generate: (rng: Rng) => T): Arbitrary<T> {
  return {
    generate,
    map<U>(fn: (value: T) => U): Arbitrary<U> {
      return arbitrary((rng) => fn(generate(rng)));
    },
    chain<U>(fn: (value: T) => Arbitrary<U>): Arbitrary<U> {
      return arbitrary((rng) => fn(generate(rng)).generate(rng));
    },
  };
}

function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function intBetween(rng: Rng, min: number, max: number): number {
  if (max <= min) return min;
  return min + Math.floor(rng() * (max - min + 1));
}

function pickOne<T>(rng: Rng, items: readonly T[]): T {
  return items[intBetween(rng, 0, items.length - 1)]!;
}

export function constant<T>(value: T): Arbitrary<T> {
  return arbitrary(() => value);
}

export function constantFrom<T>(...values: readonly T[]): Arbitrary<T> {
  return arbitrary((rng) => pickOne(rng, values));
}

export function boolean(): Arbitrary<boolean> {
  return arbitrary((rng) => rng() < 0.5);
}

export function integer(opts: { min?: number; max?: number } = {}): Arbitrary<number> {
  const min = opts.min ?? -0x7fffffff;
  const max = opts.max ?? 0x7fffffff;
  return arbitrary((rng) => intBetween(rng, min, max));
}

export function double(opts: { min?: number; max?: number; noNaN?: boolean } = {}): Arbitrary<number> {
  const min = opts.min ?? 0;
  const max = opts.max ?? 1;
  return arbitrary((rng) => min + rng() * (max - min));
}

const ALPHABET = Array.from(
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-.,:;()[]{}<>"\'/\\|!@#$%^&*=+?~`\n\t',
);

export function string(opts: { minLength?: number; maxLength?: number } = {}): Arbitrary<string> {
  const min = opts.minLength ?? 0;
  const max = Math.max(min, opts.maxLength ?? 20);
  return arbitrary((rng) => {
    const len = intBetween(rng, min, max);
    let out = '';
    for (let i = 0; i < len; i++) out += pickOne(rng, ALPHABET);
    return out;
  });
}

export function array<T>(
  arb: Arbitrary<T>,
  opts: { minLength?: number; maxLength?: number } = {},
): Arbitrary<T[]> {
  const min = opts.minLength ?? 0;
  const max = Math.max(min, opts.maxLength ?? 10);
  return arbitrary((rng) => {
    const len = intBetween(rng, min, max);
    const out: T[] = [];
    for (let i = 0; i < len; i++) out.push(arb.generate(rng));
    return out;
  });
}

type ShapeResult<M> = { [K in keyof M]: M[K] extends Arbitrary<infer U> ? U : never };

export function record<M extends Record<string, Arbitrary<unknown>>>(shape: M): Arbitrary<ShapeResult<M>> {
  return arbitrary((rng) => {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(shape)) out[key] = shape[key]!.generate(rng);
    return out as ShapeResult<M>;
  });
}

export function oneof<T>(...arbs: readonly Arbitrary<T>[]): Arbitrary<T> {
  return arbitrary((rng) => pickOne(rng, arbs).generate(rng));
}

export type PropertyRunResult =
  | { ok: true }
  | { ok: false; counterexample: unknown[]; error: unknown };

export interface Property {
  run(seed: number): Promise<PropertyRunResult>;
}

function makeProperty(args: readonly unknown[], asyncRun: boolean): Property {
  const predicate = args[args.length - 1] as (...values: unknown[]) => unknown;
  const generators = args.slice(0, -1) as Arbitrary<unknown>[];
  return {
    async run(seed: number): Promise<PropertyRunResult> {
      const rng = mulberry32(seed);
      const values = generators.map((g) => g.generate(rng));
      try {
        const result = predicate(...values);
        if (asyncRun || (typeof result === 'object' && result !== null && 'then' in result)) {
          await result;
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, counterexample: values, error };
      }
    },
  };
}

export function property<A>(arb: Arbitrary<A>, predicate: (a: A) => void): Property;
export function property<A, B>(a: Arbitrary<A>, b: Arbitrary<B>, predicate: (a: A, b: B) => void): Property;
export function property(...args: unknown[]): Property {
  return makeProperty(args, false);
}

export function asyncProperty<A>(arb: Arbitrary<A>, predicate: (a: A) => Promise<void>): Property;
export function asyncProperty<A, B>(
  a: Arbitrary<A>,
  b: Arbitrary<B>,
  predicate: (a: A, b: B) => Promise<void>,
): Property;
export function asyncProperty(...args: unknown[]): Property {
  return makeProperty(args, true);
}

function stringifyValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export async function assert(prop: Property, opts: { numRuns?: number; seed?: number } = {}): Promise<void> {
  const numRuns = opts.numRuns ?? 100;
  const baseSeed = opts.seed ?? 0x5eed1234;
  for (let i = 0; i < numRuns; i++) {
    const seed = (baseSeed + i * 2654435761) >>> 0;
    const result = await prop.run(seed);
    if (!result.ok) {
      const counterexample = result.counterexample.map(stringifyValue).join(', ');
      const cause = result.error instanceof Error ? result.error.message : String(result.error);
      throw new Error(
        `Property failed after ${i + 1} test(s) (seed=${seed})\nCounterexample: [${counterexample}]\nCause: ${cause}`,
      );
    }
  }
}
