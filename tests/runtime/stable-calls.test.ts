import { describe, expect, it, vi } from 'vitest';
import type { OpelCallable, OpelRuntime } from '../../src/types';
import { geometryRuntime } from '../support/geometry-runtime';
import { lint as lintAll } from '../support/test-utils';

// Narrowing shows up as the presence or absence of nullability diagnostics, so
// the overload-ambiguity warning is excluded to keep it from masking the result.
function lint(...args: Parameters<typeof lintAll>) {
  return lintAll(...args).filter(
    (diagnostic) =>
      !diagnostic.message.startsWith('Multiple function signatures')
  );
}

// The shared geometry runtime plus a no-argument function returning a Circle and
// a Circle method with a nullable result, so a stable receiver chain can be tested.
const baseRuntime: OpelRuntime = {
  ...geometryRuntime,
  functions: {
    ...geometryRuntime.functions,
    currentCircle: {
      signatures: [{ parameters: [], returns: { $ref: 'Circle' } }],
    },
  },
  methods: {
    ...geometryRuntime.methods,
    Circle: {
      ...geometryRuntime.methods.Circle,
      label: {
        signatures: [
          { parameters: [], returns: { type: 'string', nullable: true } },
        ],
      },
    },
  },
};

function markStable(callable: OpelCallable): OpelCallable {
  return {
    ...callable,
    signatures: callable.signatures.map((signature) => ({
      ...signature,
      stable: true,
    })),
  };
}

// Marks the named functions and Circle methods stable on a copy of the runtime.
function stableRuntime(
  functions: readonly string[],
  circleMethods: readonly string[] = []
): OpelRuntime {
  const runtime: OpelRuntime = baseRuntime;
  const pick = (
    entries: Readonly<Record<string, OpelCallable>> | undefined,
    names: readonly string[]
  ) =>
    Object.fromEntries(
      Object.entries(entries ?? {}).map(([name, callable]) => [
        name,
        names.includes(name) ? markStable(callable) : callable,
      ])
    );
  return {
    ...runtime,
    functions: pick(runtime.functions, functions),
    methods: {
      ...runtime.methods,
      Circle: pick(runtime.methods?.Circle, circleMethods),
    },
  };
}

describe('stable calls', () => {
  describe('repeated function calls', () => {
    const guarded =
      "if (currentShape() != null) 'id: ' + currentShape().id else ''";

    it('reuses a null check for a repeated stable call', () => {
      expect(
        lint(guarded, { runtime: stableRuntime(['currentShape']) })
      ).toEqual([]);
    });

    it('does not reuse a null check when the call is not marked stable', () => {
      expect(lint(guarded, { runtime: baseRuntime })).not.toEqual([]);
    });

    it('does not reuse a null check across different functions', () => {
      const source =
        "if (currentShape() != null) 'id: ' + nonNullShape().id + currentShape().id else ''";
      expect(
        lint(source, { runtime: stableRuntime(['currentShape']) })
      ).toEqual([]);
      expect(
        lint("if (nonNullShape() != null) 'id: ' + currentShape().id else ''", {
          runtime: stableRuntime(['currentShape', 'nonNullShape']),
        })
      ).not.toEqual([]);
    });
  });

  describe('repeated method calls', () => {
    const guarded =
      "if (currentCircle().label() != null) 'label: ' + currentCircle().label() else ''";

    it('reuses a null check through a stable receiver chain', () => {
      expect(
        lint(guarded, {
          runtime: stableRuntime(['currentCircle'], ['label']),
        })
      ).toEqual([]);
    });

    it('does not reuse a null check when the method is not stable', () => {
      expect(
        lint(guarded, { runtime: stableRuntime(['currentCircle']) })
      ).not.toEqual([]);
    });

    it('does not reuse a null check when the receiver is not stable', () => {
      expect(
        lint(guarded, { runtime: stableRuntime([], ['label']) })
      ).not.toEqual([]);
    });
  });

  describe('overloads', () => {
    it('does not narrow a call that several signatures could match', () => {
      const runtime: OpelRuntime = {
        ...baseRuntime,
        functions: {
          ...baseRuntime.functions,
          currentShape: {
            signatures: [
              {
                parameters: [],
                returns: { $ref: 'Shape' },
                stable: true,
              },
              {
                parameters: [],
                returns: { $ref: 'Shape' },
                stable: true,
              },
            ],
          },
        },
      };
      const source =
        "if (currentShape() != null) 'id: ' + currentShape().id else ''";
      expect(lint(source, { runtime })).not.toEqual([]);
    });
  });

  describe('runtime validation', () => {
    it.each([['yes'], [1], [null]])(
      'warns about a non-boolean stable value %j and treats the call as unstable',
      (stable) => {
        const onRuntimeIssues = vi.fn();
        const runtime = {
          ...baseRuntime,
          functions: {
            ...baseRuntime.functions,
            currentShape: {
              signatures: [
                { parameters: [], returns: { $ref: 'Shape' }, stable },
              ],
            },
          },
        } as unknown as OpelRuntime;
        const source =
          "if (currentShape() != null) 'id: ' + currentShape().id else ''";

        expect(lint(source, { runtime, onRuntimeIssues })).not.toEqual([]);
        expect(onRuntimeIssues).toHaveBeenCalledWith([
          expect.objectContaining({
            code: 'invalid-metadata',
            severity: 'warning',
            path: '/functions/currentShape/signatures/0/stable',
          }),
        ]);
      }
    );

    it('accepts an explicit false and a boolean true without issues', () => {
      for (const stable of [true, false]) {
        const onRuntimeIssues = vi.fn();
        const runtime: OpelRuntime = {
          ...baseRuntime,
          functions: {
            ...baseRuntime.functions,
            currentShape: {
              signatures: [
                { parameters: [], returns: { $ref: 'Shape' }, stable },
              ],
            },
          },
        };
        lint('currentShape()', { runtime, onRuntimeIssues });
        expect(onRuntimeIssues).not.toHaveBeenCalled();
      }
    });
  });
});
