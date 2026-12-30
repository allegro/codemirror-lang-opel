import { describe, expect, it, vi } from 'vitest';
import type { OpelCallable, OpelOptions, OpelRuntime } from '../../src/types';
import { geometryRuntime } from '../support/geometry-runtime';
import { lint } from '../support/test-utils';

const NULLABLE_SHAPE_PROPERTY =
  'Property "id" is only defined for some variants';
const NULLABLE_STRING_PLUS =
  "Operator '+' cannot be applied to types 'string' and 'string | null'";

function diagnosticsWith(
  message: string,
  source: string,
  runtime: OpelRuntime,
  options: Omit<OpelOptions, 'runtime'> = {}
) {
  return lint(source, { ...options, runtime }).filter((diagnostic) =>
    diagnostic.message.includes(message)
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
    ...baseRuntime,
    functions: pick(baseRuntime.functions, functions),
    methods: {
      ...baseRuntime.methods,
      Circle: pick(baseRuntime.methods?.Circle, circleMethods),
    },
  };
}

// Replaces currentShape's signatures on a copy of the base runtime.
function withCurrentShapeSignatures(
  signatures: readonly unknown[]
): OpelRuntime {
  return {
    ...baseRuntime,
    functions: { ...baseRuntime.functions, currentShape: { signatures } },
  } as unknown as OpelRuntime;
}

describe('stable calls', () => {
  describe('repeated function calls', () => {
    const guarded =
      "if (currentShape() != null) 'id: ' + currentShape().id else ''";

    it('reuses a null check for a repeated stable call', () => {
      expect(
        diagnosticsWith(
          NULLABLE_SHAPE_PROPERTY,
          guarded,
          stableRuntime(['currentShape'])
        )
      ).toEqual([]);
    });

    it('does not reuse a null check when the call is not marked stable', () => {
      expect(
        diagnosticsWith(NULLABLE_SHAPE_PROPERTY, guarded, baseRuntime)
      ).toHaveLength(1);
    });

    it('does not reuse a null check from a different stable function', () => {
      expect(
        diagnosticsWith(
          NULLABLE_SHAPE_PROPERTY,
          "if (nonNullShape() != null) 'id: ' + currentShape().id else ''",
          stableRuntime(['currentShape', 'nonNullShape'])
        )
      ).toHaveLength(1);
    });
  });

  describe('repeated method calls', () => {
    const guarded =
      "if (currentCircle().label() != null) 'label: ' + currentCircle().label() else ''";

    it('reuses a null check through a stable receiver chain', () => {
      expect(
        diagnosticsWith(
          NULLABLE_STRING_PLUS,
          guarded,
          stableRuntime(['currentCircle'], ['label'])
        )
      ).toEqual([]);
    });

    it('does not reuse a null check when the method is not stable', () => {
      expect(
        diagnosticsWith(
          NULLABLE_STRING_PLUS,
          guarded,
          stableRuntime(['currentCircle'])
        )
      ).toHaveLength(1);
    });

    it('does not reuse a null check when the receiver is not stable', () => {
      expect(
        diagnosticsWith(
          NULLABLE_STRING_PLUS,
          guarded,
          stableRuntime([], ['label'])
        )
      ).toHaveLength(1);
    });
  });

  describe('overloads', () => {
    const guarded =
      "if (currentShape() != null) 'id: ' + currentShape().id else ''";

    it('narrows a call when every signature it could match is stable', () => {
      const runtime = withCurrentShapeSignatures([
        { parameters: [], returns: { $ref: 'Shape' }, stable: true },
        { parameters: [], returns: { $ref: 'Shape' }, stable: true },
      ]);
      expect(
        diagnosticsWith(NULLABLE_SHAPE_PROPERTY, guarded, runtime)
      ).toEqual([]);
    });

    it('does not narrow a call when one signature it could match is not stable', () => {
      const runtime = withCurrentShapeSignatures([
        { parameters: [], returns: { $ref: 'Shape' }, stable: true },
        { parameters: [], returns: { $ref: 'Shape' } },
      ]);
      expect(
        diagnosticsWith(NULLABLE_SHAPE_PROPERTY, guarded, runtime)
      ).toHaveLength(1);
    });
  });

  describe('runtime validation', () => {
    const guarded =
      "if (currentShape() != null) 'id: ' + currentShape().id else ''";

    it.each([['yes'], [1], [null]])(
      'warns about a non-boolean stable value %j and treats the call as unstable',
      (stable) => {
        const onRuntimeIssues = vi.fn();
        const runtime = withCurrentShapeSignatures([
          { parameters: [], returns: { $ref: 'Shape' }, stable },
        ]);

        expect(
          diagnosticsWith(NULLABLE_SHAPE_PROPERTY, guarded, runtime, {
            onRuntimeIssues,
          })
        ).toHaveLength(1);
        expect(onRuntimeIssues).toHaveBeenCalledWith([
          expect.objectContaining({
            code: 'invalid-metadata',
            severity: 'warning',
            path: '/functions/currentShape/signatures/0/stable',
          }),
        ]);
      }
    );

    it.each([[true], [false]])(
      'accepts stable: %j without reporting runtime issues',
      (stable) => {
        const onRuntimeIssues = vi.fn();
        const runtime = withCurrentShapeSignatures([
          { parameters: [], returns: { $ref: 'Shape' }, stable },
        ]);
        lint(guarded, { runtime, onRuntimeIssues });
        expect(onRuntimeIssues).not.toHaveBeenCalled();
      }
    );
  });
});
