import { describe, expect, it, vi } from 'vitest';
import type {
  OpelCallable,
  OpelOptions,
  OpelRuntime,
  OpelSchema,
} from '../../src/types';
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

const shapeFunction = (parameter: OpelSchema): OpelCallable => ({
  signatures: [
    { parameters: [{ schema: parameter }], returns: { $ref: 'Shape' } },
  ],
});

// The shared geometry runtime plus calls that return nullable results, so stable
// receiver chains and calls with arguments can be tested.
const baseRuntime: OpelRuntime = {
  ...geometryRuntime,
  globals: {
    ...geometryRuntime.globals,
    config: {
      type: 'object',
      properties: { size: { type: 'integer' }, depth: { type: 'integer' } },
      required: ['size', 'depth'],
      additionalProperties: false,
    },
    people: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
      },
    },
  },
  functions: {
    ...geometryRuntime.functions,
    currentCircle: {
      signatures: [{ parameters: [], returns: { $ref: 'Circle' } }],
    },
    shapeAt: shapeFunction({ type: 'integer' }),
    shapeScaled: shapeFunction({ type: 'number' }),
    shapeNamed: shapeFunction({ type: 'string' }),
    shapeFor: shapeFunction(true),
    count: { signatures: [{ parameters: [], returns: { type: 'integer' } }] },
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
      labelAt: {
        signatures: [
          {
            parameters: [{ schema: { type: 'integer' } }],
            returns: { type: 'string', nullable: true },
          },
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

  describe('calls with arguments', () => {
    // Reports the unnarrowed read of `.id` from the repeat of a guarded call.
    const unnarrowed = (source: string, ...stable: string[]) =>
      diagnosticsWith(NULLABLE_SHAPE_PROPERTY, source, stableRuntime(stable));
    const guard = (fn: string, first: string, second = first) =>
      `if (${fn}(${first}) != null) 'id: ' + ${fn}(${second}).id else ''`;

    describe('literal arguments', () => {
      it('reuses a null check for the same literal', () => {
        expect(unnarrowed(guard('shapeAt', '1'), 'shapeAt')).toEqual([]);
      });

      it('does not reuse a null check for a different literal', () => {
        expect(unnarrowed(guard('shapeAt', '1', '2'), 'shapeAt')).toHaveLength(
          1
        );
      });

      it('ignores the quote style of a string literal', () => {
        expect(
          unnarrowed(guard('shapeNamed', "'a'", '"a"'), 'shapeNamed')
        ).toEqual([]);
      });

      it('distinguishes a different string literal', () => {
        expect(
          unnarrowed(guard('shapeNamed', "'a'", "'b'"), 'shapeNamed')
        ).toHaveLength(1);
      });

      it('matches number literals of the same type and value', () => {
        expect(
          unnarrowed(guard('shapeScaled', '1', '1.0'), 'shapeScaled')
        ).toEqual([]);
        expect(
          unnarrowed(guard('shapeScaled', '1.5', '1.50'), 'shapeScaled')
        ).toEqual([]);
      });

      it('keeps number literals of different values distinct', () => {
        expect(
          unnarrowed(guard('shapeScaled', '1', '1.5'), 'shapeScaled')
        ).toHaveLength(1);
      });

      it('keeps a number literal and a string literal distinct', () => {
        expect(
          unnarrowed(guard('shapeFor', '1', "'1'"), 'shapeFor')
        ).toHaveLength(1);
      });
    });

    describe('bindings and globals', () => {
      it('reuses a null check for the same binding', () => {
        expect(
          unnarrowed(`val n = 1; ${guard('shapeAt', 'n')}`, 'shapeAt')
        ).toEqual([]);
      });

      it('does not match two bindings that hold the same value', () => {
        expect(
          unnarrowed(
            `val a = 1; val b = 1; ${guard('shapeAt', 'a', 'b')}`,
            'shapeAt'
          )
        ).toHaveLength(1);
      });

      it('does not match a lambda parameter that shadows a binding', () => {
        const source =
          "val n = 1; if (shapeAt(n) != null) ((n) -> 'id: ' + shapeAt(n).id)(2) else ''";
        expect(unnarrowed(source, 'shapeAt')).toHaveLength(1);
      });

      it('reuses a null check for the same global', () => {
        expect(
          unnarrowed(guard('shapeNamed', 'axisScale'), 'shapeNamed')
        ).toEqual([]);
      });

      it('reuses a null check for the same property read', () => {
        expect(unnarrowed(guard('shapeAt', 'config.size'), 'shapeAt')).toEqual(
          []
        );
      });

      it('reuses a null check for a property read on an index read', () => {
        expect(
          unnarrowed(guard('shapeFor', 'people[0].name'), 'shapeFor')
        ).toEqual([]);
        expect(
          unnarrowed(
            guard('shapeFor', 'people[0].name', 'people[1].name'),
            'shapeFor'
          )
        ).toHaveLength(1);
      });

      it('reuses a null check for the same index read', () => {
        expect(unnarrowed(guard('shapeFor', 'items[0]'), 'shapeFor')).toEqual(
          []
        );
      });

      it('does not match different index reads', () => {
        expect(
          unnarrowed(guard('shapeFor', 'items[0]', 'items[1]'), 'shapeFor')
        ).toHaveLength(1);
      });

      it('does not match different property reads', () => {
        expect(
          unnarrowed(guard('shapeAt', 'config.size', 'config.depth'), 'shapeAt')
        ).toHaveLength(1);
      });
    });

    describe('nested calls', () => {
      it('reuses a null check when a nested call is stable', () => {
        expect(
          unnarrowed(guard('shapeAt', 'count()'), 'shapeAt', 'count')
        ).toEqual([]);
      });

      it('does not reuse a null check when a nested call is not stable', () => {
        expect(unnarrowed(guard('shapeAt', 'count()'), 'shapeAt')).toHaveLength(
          1
        );
      });
    });

    describe('arguments without a stable identity', () => {
      it('does not match lambda arguments', () => {
        expect(
          unnarrowed(guard('shapeFor', '(x) -> x'), 'shapeFor')
        ).toHaveLength(1);
      });

      it('does not match if-expression arguments', () => {
        expect(
          unnarrowed(guard('shapeFor', 'if (true) 1 else 2'), 'shapeFor')
        ).toHaveLength(1);
      });
    });

    describe('method calls', () => {
      const guarded = (second: string) =>
        `if (currentCircle().labelAt(1) != null) 'label: ' + currentCircle().labelAt(${second}) else ''`;
      const runtime = stableRuntime(['currentCircle'], ['labelAt']);

      it('reuses a null check for the same receiver and arguments', () => {
        expect(
          diagnosticsWith(NULLABLE_STRING_PLUS, guarded('1'), runtime)
        ).toEqual([]);
      });

      it('does not reuse a null check for a different argument', () => {
        expect(
          diagnosticsWith(NULLABLE_STRING_PLUS, guarded('2'), runtime)
        ).toHaveLength(1);
      });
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
