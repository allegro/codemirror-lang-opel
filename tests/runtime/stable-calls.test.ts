import { describe, expect, it, vi } from 'vitest';
import type { OpelCallable, OpelRuntime, OpelSchema } from '../../src/types';
import { geometryRuntime } from '../support/geometry-runtime';
import { lint } from '../support/test-utils';

// What a repeated call reports when the earlier null check did not narrow it.
const nullableShapeId = expect.objectContaining({
  message: expect.stringContaining(
    'Property "id" is only defined for some variants'
  ),
});
const nullableStringPlus = expect.objectContaining({
  message: expect.stringContaining(
    "Operator '+' cannot be applied to types 'string' and 'string | null'"
  ),
});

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
    const source =
      "if (currentShape() != null) 'id: ' + currentShape().id else ''";

    it('reuses a null check for a repeated stable call', () => {
      const runtime = stableRuntime(['currentShape']);
      expect(lint(source, { runtime })).not.toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check when the call is not marked stable', () => {
      expect(lint(source, { runtime: baseRuntime })).toContainEqual(
        nullableShapeId
      );
    });

    it('does not reuse a null check from a different stable function', () => {
      const runtime = stableRuntime(['currentShape', 'nonNullShape']);
      expect(
        lint("if (nonNullShape() != null) 'id: ' + currentShape().id else ''", {
          runtime,
        })
      ).toContainEqual(nullableShapeId);
    });
  });

  describe('literal arguments', () => {
    it('reuses a null check for the same literal', () => {
      const runtime = stableRuntime(['shapeAt']);
      expect(
        lint("if (shapeAt(1) != null) 'id: ' + shapeAt(1).id else ''", {
          runtime,
        })
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check for a different literal', () => {
      const runtime = stableRuntime(['shapeAt']);
      expect(
        lint("if (shapeAt(1) != null) 'id: ' + shapeAt(2).id else ''", {
          runtime,
        })
      ).toContainEqual(nullableShapeId);
    });

    it('ignores the quote style of a string literal', () => {
      const runtime = stableRuntime(['shapeNamed']);
      expect(
        lint(
          `if (shapeNamed('a') != null) 'id: ' + shapeNamed("a").id else ''`,
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check for a different string literal', () => {
      const runtime = stableRuntime(['shapeNamed']);
      expect(
        lint(
          "if (shapeNamed('a') != null) 'id: ' + shapeNamed('b').id else ''",
          {
            runtime,
          }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check between an integer and a decimal literal', () => {
      const runtime = stableRuntime(['shapeScaled']);
      expect(
        lint(
          "if (shapeScaled(1) != null) 'id: ' + shapeScaled(1.0).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('reuses a null check for the same decimal literal', () => {
      const runtime = stableRuntime(['shapeScaled']);
      expect(
        lint(
          "if (shapeScaled(1.5) != null) 'id: ' + shapeScaled(1.5).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check between decimals written with a different scale', () => {
      const runtime = stableRuntime(['shapeScaled']);
      expect(
        lint(
          "if (shapeScaled(1.5) != null) 'id: ' + shapeScaled(1.50).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check between a number and a string literal', () => {
      const runtime = stableRuntime(['shapeFor']);
      expect(
        lint("if (shapeFor(1) != null) 'id: ' + shapeFor('1').id else ''", {
          runtime,
        })
      ).toContainEqual(nullableShapeId);
    });
  });

  describe('binding and global arguments', () => {
    it('reuses a null check for the same binding', () => {
      const runtime = stableRuntime(['shapeAt']);
      expect(
        lint(
          "val n = 1; if (shapeAt(n) != null) 'id: ' + shapeAt(n).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('reuses a null check between bindings that hold the same literal', () => {
      const runtime = stableRuntime(['shapeAt']);
      expect(
        lint(
          "val a = 1; val b = 1; if (shapeAt(a) != null) 'id: ' + shapeAt(b).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('reuses a null check between a binding and the literal it holds', () => {
      const runtime = stableRuntime(['shapeAt']);
      expect(
        lint(
          "val n = 1; if (shapeAt(n) != null) 'id: ' + shapeAt(1).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check between bindings that hold different literals', () => {
      const runtime = stableRuntime(['shapeAt']);
      expect(
        lint(
          "val a = 1; val b = 2; if (shapeAt(a) != null) 'id: ' + shapeAt(b).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check for a lambda parameter that shadows a binding', () => {
      const runtime = stableRuntime(['shapeAt']);
      expect(
        lint(
          "val n = 1; if (shapeAt(n) != null) ((n) -> 'id: ' + shapeAt(n).id)(2) else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('reuses a null check for the same global', () => {
      const runtime = stableRuntime(['shapeNamed']);
      expect(
        lint(
          "if (shapeNamed(axisScale) != null) 'id: ' + shapeNamed(axisScale).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });
  });

  describe('property and index arguments', () => {
    it('reuses a null check for the same property read', () => {
      const runtime = stableRuntime(['shapeAt']);
      expect(
        lint(
          "if (shapeAt(config.size) != null) 'id: ' + shapeAt(config.size).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check for a different property read', () => {
      const runtime = stableRuntime(['shapeAt']);
      expect(
        lint(
          "if (shapeAt(config.size) != null) 'id: ' + shapeAt(config.depth).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('reuses a null check for the same index read', () => {
      const runtime = stableRuntime(['shapeFor']);
      expect(
        lint(
          "if (shapeFor(items[0]) != null) 'id: ' + shapeFor(items[0]).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check for a different index read', () => {
      const runtime = stableRuntime(['shapeFor']);
      expect(
        lint(
          "if (shapeFor(items[0]) != null) 'id: ' + shapeFor(items[1]).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('reuses a null check for a property read on an index read', () => {
      const runtime = stableRuntime(['shapeFor']);
      expect(
        lint(
          "if (shapeFor(people[0].name) != null) 'id: ' + shapeFor(people[0].name).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check for a property read on a different index', () => {
      const runtime = stableRuntime(['shapeFor']);
      expect(
        lint(
          "if (shapeFor(people[0].name) != null) 'id: ' + shapeFor(people[1].name).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });
  });

  describe('nested call arguments', () => {
    const source =
      "if (shapeAt(count()) != null) 'id: ' + shapeAt(count()).id else ''";

    it('reuses a null check when the nested call is stable', () => {
      const runtime = stableRuntime(['shapeAt', 'count']);
      expect(lint(source, { runtime })).not.toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check when the nested call is not stable', () => {
      const runtime = stableRuntime(['shapeAt']);
      expect(lint(source, { runtime })).toContainEqual(nullableShapeId);
    });
  });

  describe('arguments without a stable identity', () => {
    const runtime = stableRuntime(['shapeFor']);

    it('does not reuse a null check for lambda arguments', () => {
      expect(
        lint(
          "if (shapeFor((x) -> x) != null) 'id: ' + shapeFor((x) -> x).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check for if-expression arguments', () => {
      expect(
        lint(
          "if (shapeFor(if (true) 1 else 2) != null) 'id: ' + shapeFor(if (true) 1 else 2).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });
  });

  describe('method calls with arguments', () => {
    const runtime = stableRuntime(['currentCircle'], ['labelAt']);

    it('reuses a null check for the same receiver and arguments', () => {
      expect(
        lint(
          "if (currentCircle().labelAt(1) != null) 'label: ' + currentCircle().labelAt(1) else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableStringPlus);
    });

    it('does not reuse a null check for a different argument', () => {
      expect(
        lint(
          "if (currentCircle().labelAt(1) != null) 'label: ' + currentCircle().labelAt(2) else ''",
          { runtime }
        )
      ).toContainEqual(nullableStringPlus);
    });
  });

  describe('repeated method calls', () => {
    const source =
      "if (currentCircle().label() != null) 'label: ' + currentCircle().label() else ''";

    it('reuses a null check through a stable receiver chain', () => {
      const runtime = stableRuntime(['currentCircle'], ['label']);
      expect(lint(source, { runtime })).not.toContainEqual(nullableStringPlus);
    });

    it('does not reuse a null check when the method is not stable', () => {
      const runtime = stableRuntime(['currentCircle']);
      expect(lint(source, { runtime })).toContainEqual(nullableStringPlus);
    });

    it('does not reuse a null check when the receiver is not stable', () => {
      const runtime = stableRuntime([], ['label']);
      expect(lint(source, { runtime })).toContainEqual(nullableStringPlus);
    });
  });

  describe('overloads', () => {
    const source =
      "if (currentShape() != null) 'id: ' + currentShape().id else ''";

    it('narrows a call when every signature it could match is stable', () => {
      const runtime = withCurrentShapeSignatures([
        { parameters: [], returns: { $ref: 'Shape' }, stable: true },
        { parameters: [], returns: { $ref: 'Shape' }, stable: true },
      ]);
      expect(lint(source, { runtime })).not.toContainEqual(nullableShapeId);
    });

    it('does not narrow a call when one signature it could match is not stable', () => {
      const runtime = withCurrentShapeSignatures([
        { parameters: [], returns: { $ref: 'Shape' }, stable: true },
        { parameters: [], returns: { $ref: 'Shape' } },
      ]);
      expect(lint(source, { runtime })).toContainEqual(nullableShapeId);
    });
  });

  describe('runtime validation', () => {
    const source =
      "if (currentShape() != null) 'id: ' + currentShape().id else ''";

    it.each([['yes'], [1], [null]])(
      'warns about a non-boolean stable value %j and treats the call as unstable',
      (stable) => {
        const onRuntimeIssues = vi.fn();
        const runtime = withCurrentShapeSignatures([
          { parameters: [], returns: { $ref: 'Shape' }, stable },
        ]);

        expect(lint(source, { runtime, onRuntimeIssues })).toContainEqual(
          nullableShapeId
        );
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
        lint(source, { runtime, onRuntimeIssues });
        expect(onRuntimeIssues).not.toHaveBeenCalled();
      }
    );
  });
});
