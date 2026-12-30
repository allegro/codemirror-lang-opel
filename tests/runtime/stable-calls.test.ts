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

const nullableShapeRadius = expect.objectContaining({
  message: expect.stringContaining(
    'Property "radius" is only defined for some variants'
  ),
});
const idOnNullShape = expect.objectContaining({
  message: expect.stringContaining('Property "id" is not defined'),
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
    otherShape: {
      signatures: [{ parameters: [], returns: { $ref: 'Shape' } }],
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

  describe('deeply nested calls', () => {
    const runtime = stableRuntime(['shapeFor']);
    const nested = (depth: number) =>
      'shapeFor('.repeat(depth) + '1' + ')'.repeat(depth);

    it('matches calls nested a few levels deep', () => {
      expect(
        lint(`if (${nested(3)} != null) 'id: ' + ${nested(3)}.id else ''`, {
          runtime,
        })
      ).not.toContainEqual(nullableShapeId);
    });

    it('matches extremely nested calls without growing their identity', () => {
      expect(
        lint(`if (${nested(60)} != null) 'id: ' + ${nested(60)}.id else ''`, {
          runtime,
        })
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not match extremely nested calls that differ in the innermost argument', () => {
      expect(
        lint(
          `if (${nested(60)} != null) 'id: ' + ${nested(60).replace('1', '2')}.id else ''`,
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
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

  describe('arithmetic arguments', () => {
    const runtime = stableRuntime(['shapeAt', 'shapeNamed', 'shapeFor']);

    it('reuses a null check for the same expression', () => {
      expect(
        lint(
          "val n = 1; if (shapeAt(n + 1) != null) 'id: ' + shapeAt(n + 1).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not reuse a null check for a different expression', () => {
      expect(
        lint(
          "val n = 1; if (shapeAt(n + 1) != null) 'id: ' + shapeAt(n + 2).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('matches multiplication with the operands swapped', () => {
      expect(
        lint(
          "if (shapeAt(config.size * 2) != null) 'id: ' + shapeAt(2 * config.size).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('matches addition of numbers with the operands swapped', () => {
      expect(
        lint(
          "if (shapeAt(config.size + 1) != null) 'id: ' + shapeAt(1 + config.size).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not match string concatenation with the operands swapped', () => {
      expect(
        lint(
          "if (shapeNamed(axisScale + 'x') != null) 'id: ' + shapeNamed('x' + axisScale).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('matches string concatenation in the same order', () => {
      expect(
        lint(
          "if (shapeNamed(axisScale + 'x') != null) 'id: ' + shapeNamed(axisScale + 'x').id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not match addition with an operand of unknown type swapped', () => {
      expect(
        lint(
          "if (shapeFor(selector + 1) != null) 'id: ' + shapeFor(1 + selector).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('matches addition with an operand of unknown type in the same order', () => {
      expect(
        lint(
          "if (shapeFor(selector + 1) != null) 'id: ' + shapeFor(selector + 1).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it.each([['-'], ['/']])(
      'does not match %s with the operands swapped',
      (operator) => {
        expect(
          lint(
            `if (shapeFor(config.size ${operator} config.depth) != null) 'id: ' + shapeFor(config.depth ${operator} config.size).id else ''`,
            { runtime }
          )
        ).toContainEqual(nullableShapeId);
      }
    );

    it('does not re-associate a chain', () => {
      expect(
        lint(
          "if (shapeFor((config.size + config.depth) + 1) != null) 'id: ' + shapeFor(config.size + (config.depth + 1)).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('matches an expression over a stable nested call', () => {
      expect(
        lint(
          "if (shapeAt(count() + 1) != null) 'id: ' + shapeAt(count() + 1).id else ''",
          { runtime: stableRuntime(['shapeAt', 'count']) }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not match an expression over an unstable nested call', () => {
      expect(
        lint(
          "if (shapeAt(count() + 1) != null) 'id: ' + shapeAt(count() + 1).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });
  });

  describe('comparison and logical arguments', () => {
    const runtime = stableRuntime(['shapeFor']);

    it('reuses a null check for the same comparison', () => {
      expect(
        lint(
          "if (shapeFor(config.size < config.depth) != null) 'id: ' + shapeFor(config.size < config.depth).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not match an ordering comparison with the operands swapped', () => {
      expect(
        lint(
          "if (shapeFor(config.size < config.depth) != null) 'id: ' + shapeFor(config.depth < config.size).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it.each([['=='], ['!=']])(
      'matches %s with the operands swapped',
      (operator) => {
        expect(
          lint(
            `if (shapeFor(config.size ${operator} config.depth) != null) 'id: ' + shapeFor(config.depth ${operator} config.size).id else ''`,
            { runtime }
          )
        ).not.toContainEqual(nullableShapeId);
      }
    );

    it.each([['=='], ['!=']])(
      'matches %s with the operands swapped when both are strings',
      (operator) => {
        expect(
          lint(
            `if (shapeFor(axisScale ${operator} 'x') != null) 'id: ' + shapeFor('x' ${operator} axisScale).id else ''`,
            { runtime }
          )
        ).not.toContainEqual(nullableShapeId);
      }
    );

    it('matches == with the operands swapped when both are booleans', () => {
      expect(
        lint(
          "if (shapeFor((config.size == 1) == (config.depth == 1)) != null) 'id: ' + shapeFor((config.depth == 1) == (config.size == 1)).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it.each([['=='], ['!=']])(
      'does not match %s with the operands swapped when their types differ',
      (operator) => {
        expect(
          lint(
            `if (shapeFor(axisScale ${operator} 1) != null) 'id: ' + shapeFor(1 ${operator} axisScale).id else ''`,
            { runtime }
          )
        ).toContainEqual(nullableShapeId);
      }
    );

    it('does not match == with the operands swapped when one type is unknown', () => {
      expect(
        lint(
          "if (shapeFor(selector == 1) != null) 'id: ' + shapeFor(1 == selector).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('does not match == with !=', () => {
      expect(
        lint(
          "if (shapeFor(config.size == config.depth) != null) 'id: ' + shapeFor(config.size != config.depth).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it.each([['&&'], ['||']])(
      'matches %s in the same order and not swapped',
      (operator) => {
        expect(
          lint(
            `if (shapeFor(selector ${operator} config.size == 1) != null) 'id: ' + shapeFor(selector ${operator} config.size == 1).id else ''`,
            { runtime }
          )
        ).not.toContainEqual(nullableShapeId);
        expect(
          lint(
            `if (shapeFor(selector ${operator} config.size == 1) != null) 'id: ' + shapeFor(config.size == 1 ${operator} selector).id else ''`,
            { runtime }
          )
        ).toContainEqual(nullableShapeId);
      }
    );
  });

  describe('unary arguments', () => {
    const runtime = stableRuntime(['shapeFor']);

    it('reuses a null check for the same negation', () => {
      expect(
        lint(
          "if (shapeFor(!selector) != null) 'id: ' + shapeFor(!selector).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not match a negation with its operand', () => {
      expect(
        lint(
          "if (shapeFor(!selector) != null) 'id: ' + shapeFor(selector).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('reuses a null check for the same numeric negation', () => {
      expect(
        lint(
          "if (shapeFor(-config.size) != null) 'id: ' + shapeFor(-config.size).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not match a numeric negation with its operand', () => {
      expect(
        lint(
          "if (shapeFor(-config.size) != null) 'id: ' + shapeFor(config.size).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('matches a few nested negations', () => {
      expect(
        lint(
          "if (shapeFor(!!!selector) != null) 'id: ' + shapeFor(!!!selector).id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('matches an extremely nested expression without growing its identity', () => {
      const negations = '!'.repeat(200);
      expect(
        lint(
          `if (shapeFor(${negations}selector) != null) 'id: ' + shapeFor(${negations}selector).id else ''`,
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not match extremely nested expressions of different depth', () => {
      expect(
        lint(
          `if (shapeFor(${'!'.repeat(200)}selector) != null) 'id: ' + shapeFor(${'!'.repeat(201)}selector).id else ''`,
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('matches a negation of a stable nested call', () => {
      expect(
        lint(
          "if (shapeFor(-count()) != null) 'id: ' + shapeFor(-count()).id else ''",
          { runtime: stableRuntime(['shapeFor', 'count']) }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not match a negation of an unstable nested call', () => {
      expect(
        lint(
          "if (shapeFor(-count()) != null) 'id: ' + shapeFor(-count()).id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });
  });

  describe('narrowing parity', () => {
    const runtime = stableRuntime(['currentShape', 'otherShape']);

    it('refines a property read on a stable call by an earlier check', () => {
      expect(
        lint(
          "if (currentShape() != null && currentShape().kind == 'circle') currentShape().radius else 0",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeRadius);
    });

    it('does not refine a property without a check on it', () => {
      expect(
        lint('if (currentShape() != null) currentShape().radius else 0', {
          runtime,
        })
      ).toContainEqual(nullableShapeRadius);
    });

    it('narrows the right side of && by the left side', () => {
      expect(
        lint("currentShape() != null && currentShape().id == 'a'", { runtime })
      ).not.toContainEqual(nullableShapeId);
    });

    it('narrows the right side of || by the negated left side', () => {
      expect(
        lint("currentShape() == null || currentShape().id == 'a'", { runtime })
      ).not.toContainEqual(nullableShapeId);
    });

    it('narrows the else branch of a null-equality check', () => {
      expect(
        lint("if (currentShape() == null) '' else currentShape().id", {
          runtime,
        })
      ).not.toContainEqual(nullableShapeId);
    });

    it('narrows the else branch of a not-null check to null', () => {
      expect(
        lint("if (currentShape() != null) 'a' else currentShape().id", {
          runtime,
        })
      ).toContainEqual(idOnNullShape);
    });

    it('drops narrowing after the if expression has ended', () => {
      expect(
        lint("(if (currentShape() != null) 'a' else 'b') + currentShape().id", {
          runtime,
        })
      ).toContainEqual(nullableShapeId);
    });

    it('does not carry narrowing from one val initializer into the next', () => {
      expect(
        lint(
          'val a = if (currentShape() != null) 1 else 2; val b = currentShape().id; a + b',
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('does not carry narrowing from a val initializer into the body', () => {
      expect(
        lint(
          'val a = if (currentShape() != null) 1 else 2; currentShape().id',
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('keeps narrowing when both sides of || narrow the same call', () => {
      expect(
        lint(
          "if ((currentShape() != null && selector) || (currentShape() != null && !selector)) currentShape().id else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('drops narrowing when only one side of || narrows the call', () => {
      expect(
        lint(
          "if ((currentShape() != null && selector) || selector) currentShape().id else ''",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('narrows each of two stable calls by its own check', () => {
      expect(
        lint(
          "if (currentShape() == null || otherShape() == null) '' else currentShape().id + otherShape().id",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not narrow a second stable call by the check on the first', () => {
      expect(
        lint(
          "if (currentShape() == null) '' else currentShape().id + otherShape().id",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('keeps narrowing when every route into the else branch narrows the call', () => {
      expect(
        lint(
          "if ((currentShape() == null || selector) && (currentShape() == null || !selector)) 'x' else currentShape().id",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('drops narrowing when one route into the else branch does not narrow the call', () => {
      expect(
        lint(
          "if ((currentShape() == null || selector) && selector) 'x' else currentShape().id",
          { runtime }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('narrows the else branch of an || condition', () => {
      expect(
        lint(
          "if (currentShape() == null || selector) 'x' else currentShape().id",
          {
            runtime,
          }
        )
      ).not.toContainEqual(nullableShapeId);
    });

    it('does not narrow the then branch of an || condition', () => {
      expect(
        lint(
          "if (currentShape() == null || selector) currentShape().id else ''",
          {
            runtime,
          }
        )
      ).toContainEqual(nullableShapeId);
    });

    it('narrows a call inside a nested if from an outer branch check', () => {
      expect(
        lint(
          "if (selector) (if (currentShape() == null) '' else currentShape().id) else ''",
          { runtime }
        )
      ).not.toContainEqual(nullableShapeId);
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
