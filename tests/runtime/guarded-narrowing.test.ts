import { describe, expect, it } from 'vitest';
import { opelLanguage } from '../../src/language';
import { analyzeRuntimeSemantics } from '../../src/linter/semantics';
import type { OpelRuntime, OpelSchema } from '../../src/types';
import { lint } from '../support/test-utils';

const shapeSchemas = {
  Shape: {
    oneOf: [{ $ref: 'Circle' }, { $ref: 'Square' }, { type: 'null' }],
  },
  NonNullShape: { oneOf: [{ $ref: 'Circle' }, { $ref: 'Square' }] },
  Circle: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      kind: { type: 'string', const: 'circle' },
      radius: { type: 'number' },
    },
    required: ['id', 'kind', 'radius'],
    additionalProperties: false,
  },
  Square: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      kind: { type: 'string', const: 'square' },
      side: { type: 'number' },
    },
    required: ['id', 'kind', 'side'],
    additionalProperties: false,
  },
} satisfies Record<string, OpelSchema>;

const geometryRuntime: OpelRuntime = {
  functions: {
    sketch: {
      signatures: [
        {
          parameters: [
            { name: 'preset', schema: { type: 'integer', enum: [1, 2] } },
          ],
          returns: { $ref: 'Shape' },
        },
        {
          parameters: [{ name: 'description', schema: { type: 'string' } }],
          returns: true,
        },
      ],
    },
    nonNullShape: {
      signatures: [{ parameters: [], returns: { $ref: 'NonNullShape' } }],
    },
  },
  schemas: shapeSchemas,
  methods: {
    Circle: {
      circleMethod: {
        signatures: [{ parameters: [], returns: { type: 'string' } }],
      },
    },
  },
};

function diagnosticsWith(
  message: string,
  source: string,
  runtime = geometryRuntime
) {
  return lint(source, { runtime }).filter((diagnostic) =>
    diagnostic.message.includes(message)
  );
}

describe('null-guarded semantic analysis', () => {
  it('uses the schema of a surviving route with no explicit child guard', () => {
    const shape = (
      kind: string,
      member: string,
      nullable: boolean
    ): OpelSchema => {
      const payload = {
        type: 'object',
        nullable,
        properties: { [member]: { type: 'number' } },
        required: [member],
        additionalProperties: false,
      } as const;
      return {
        type: 'object',
        properties: {
          kind: { const: kind },
          details: {
            type: 'object',
            properties: { payload },
            required: ['payload'],
            additionalProperties: false,
          },
        },
        required: ['kind', 'details'],
        additionalProperties: false,
      };
    };
    const source = `val p = shape.details.payload;
      if ((shape.kind == 'circle' && p != null) || shape.kind != 'circle')
        if (shape.kind != 'oval') p.radius else null
      else null`;
    const runtime = (nullableSquare: boolean): OpelRuntime => ({
      globals: {
        shape: {
          oneOf: [
            shape('circle', 'radius', true),
            shape('square', 'radius', nullableSquare),
            shape('oval', 'diameter', true),
          ],
        },
      },
    });
    expect(lint(source, { runtime: runtime(false) })).toEqual([]);
    expect(lint(source, { runtime: runtime(true) })).toEqual([
      expect.objectContaining({
        severity: 'warning',
        message: expect.stringContaining(
          'Property "radius" is only defined for some variants'
        ),
      }),
    ]);
  });

  it('uses the matching child fact when a parent guard follows a correlated OR', () => {
    const payload = {
      type: 'object',
      nullable: true,
      properties: { radius: { type: 'number' } },
      required: ['radius'],
      additionalProperties: false,
    } as const;
    const runtime: OpelRuntime = {
      ...geometryRuntime,
      globals: { flag: { type: 'boolean' } },
      schemas: {
        ...shapeSchemas,
        Circle: {
          ...shapeSchemas.Circle,
          properties: { ...shapeSchemas.Circle.properties, payload },
          required: [...shapeSchemas.Circle.required, 'payload'],
        },
        Square: {
          ...shapeSchemas.Square,
          properties: { ...shapeSchemas.Square.properties, payload },
          required: [...shapeSchemas.Square.required, 'payload'],
        },
      },
    };
    const withTriangle: OpelRuntime = {
      ...runtime,
      schemas: {
        ...runtime.schemas,
        NonNullShape: {
          oneOf: [{ $ref: 'Circle' }, { $ref: 'Square' }, { $ref: 'Triangle' }],
        },
        Triangle: {
          type: 'object',
          properties: {
            kind: { const: 'triangle' },
            payload: {
              ...payload,
              properties: { height: { type: 'number' } },
              required: ['height'],
            },
          },
          required: ['kind', 'payload'],
          additionalProperties: false,
        },
      },
    };
    const withNestedPayload: OpelRuntime = {
      ...withTriangle,
      schemas: {
        ...withTriangle.schemas,
        ...Object.fromEntries(
          ['Circle', 'Square', 'Triangle'].map((name) => {
            const schema = withTriangle.schemas?.[name];
            if (!schema || schema === true) {
              throw new Error(`Expected a shape schema for ${name}`);
            }
            return [
              name,
              {
                ...schema,
                properties: {
                  ...schema.properties,
                  details: {
                    type: 'object',
                    properties: { payload: schema.properties?.payload ?? true },
                    required: ['payload'],
                    additionalProperties: false,
                  },
                },
                required: [...(schema.required ?? []), 'details'],
              },
            ];
          })
        ),
      },
    };
    for (const [declaration, child] of [
      ['', 'shape.payload'],
      ['val p = shape.payload;', 'p'],
    ]) {
      const source = `val shape = nonNullShape(); ${declaration}
        if ((shape.kind == 'circle' && ${child} != null) ||
            (shape.kind == 'square' && ${child} == null))
          if (shape.kind == 'circle') ${child}.radius else null
        else null`;
      expect(lint(source, { runtime }), source).toEqual([]);
      const multipleParents = source.replace(
        "shape.kind == 'circle' &&",
        "shape.kind != 'square' &&"
      );
      expect(lint(multipleParents, { runtime: withTriangle })).toEqual([]);
      const partiallyOverlapping = multipleParents
        .replace(
          `shape.kind == 'square' && ${child} == null`,
          `shape.kind != 'circle' && ${child} != null`
        )
        .replace(
          "if (shape.kind == 'circle')",
          "if (shape.kind != 'triangle')"
        );
      expect(lint(partiallyOverlapping, { runtime: withTriangle })).toEqual([]);
      const nested = partiallyOverlapping.replace(
        /shape\.payload/g,
        'shape.details.payload'
      );
      expect(lint(nested, { runtime: withNestedPayload })).toEqual([]);

      for (const guards of [
        `(shape.kind == 'circle' && ${child} != null) || shape.kind == 'square'`,
        `shape.kind == 'square' || (shape.kind == 'circle' && ${child} != null)`,
      ]) {
        const missingChildFact = `val shape = nonNullShape(); ${declaration}
          if (${guards})
            if (shape.kind == 'circle') ${child}.radius else null
          else null`;
        expect(lint(missingChildFact, { runtime }), missingChildFact).toEqual(
          []
        );
      }
      const overlapping = source.replace("shape.kind == 'square'", 'flag');
      expect(lint(overlapping, { runtime })).toEqual([
        expect.objectContaining({
          severity: 'warning',
          message: expect.stringContaining(
            'Property "radius" is only defined for some variants'
          ),
        }),
      ]);
    }
  });

  it('combines a child null check with an ancestor guard in either order', () => {
    const nullablePayload = (member: string): OpelSchema => ({
      type: 'object',
      nullable: true,
      properties: { [member]: { type: 'number' } },
      required: [member],
      additionalProperties: false,
    });
    const runtime: OpelRuntime = {
      ...geometryRuntime,
      globals: { flag: { type: 'boolean' } },
      schemas: {
        ...shapeSchemas,
        Circle: {
          ...shapeSchemas.Circle,
          properties: {
            ...shapeSchemas.Circle.properties,
            payload: nullablePayload('radius'),
          },
          required: [...shapeSchemas.Circle.required, 'payload'],
        },
        Square: {
          ...shapeSchemas.Square,
          properties: {
            ...shapeSchemas.Square.properties,
            payload: nullablePayload('side'),
          },
          required: [...shapeSchemas.Square.required, 'payload'],
        },
      },
    };
    for (const [declaration, payload] of [
      ['', 'shape.payload'],
      ['val p = shape.payload;', 'p'],
    ]) {
      const guards = [`${payload} != null`, "shape.kind == 'circle'"];
      for (const order of [guards, [...guards].reverse()]) {
        const source = `val shape = nonNullShape(); ${declaration}
          if (${order.join(' && ')}) ${payload}.radius else null`;
        expect(lint(source, { runtime }), source).toEqual([]);
        expect(lint(source.replace('.radius', '.side'), { runtime })).toEqual([
          expect.objectContaining({
            severity: 'error',
            message: expect.stringContaining('Property "side" is not defined'),
          }),
        ]);
      }
    }
    const joined = `val shape = nonNullShape(); val p = shape.payload;
      if ((p != null && flag) || (!flag && p != null))
        if (shape.kind == 'circle') p.radius else p.side
      else null`;
    expect(lint(joined, { runtime })).toEqual([]);
  });

  it('keeps both negation outcomes through a long chain of saved guards', () => {
    const guardCount = 16_385;
    const aliases = Array.from(
      { length: guardCount },
      (_, index) => `val guard${index + 1} = !guard${index};`
    ).join('\n');
    const source = `val item = sketch(1); val guard0 = item != null;
      ${aliases}
      if (guard${guardCount}) null else if (guard${guardCount - 1}) item.id else missing`;
    const tree = opelLanguage.parser.parse(source);
    expect(
      analyzeRuntimeSemantics(tree.topNode, source, {
        runtime: geometryRuntime,
      })
    ).toEqual([]);
  });

  it('applies a saved guard in the current scope with either operand order', () => {
    const declarations = 'val a = sketch(1); val b = sketch(2); ';
    for (const condition of ['a != null && hasB', 'hasB && a != null']) {
      expect(
        lint(
          declarations +
            `val hasB = b != null; if (${condition}) a.id + b.id else null`,
          { runtime: geometryRuntime }
        )
      ).toEqual([]);
    }
    expect(
      lint(
        'val a = sketch(1); val hasA = !(a == null || false); if (a == null && hasA) missing else null',
        { runtime: geometryRuntime }
      )
    ).toEqual([]);
  });

  it('reuses the outcomes of repeated saved guards within a scope', () => {
    const aliases = Array.from(
      { length: 20 },
      (_, index) => `val guard${index + 1} = guard${index} && guard${index};`
    ).join(' ');
    expect(
      lint(
        `val a = sketch(1); val b = sketch(2); val guard0 = b != null; ${aliases}
         if (a != null && guard20) a.id + b.id else null`,
        { runtime: geometryRuntime }
      )
    ).toEqual([]);
  });

  it('preserves incoming refinements when repeated guards reach many distinct scopes', () => {
    const aliases = Array.from({ length: 14 }, (_, index) => {
      const item = `item${index}`;
      const guard = `guard${index}`;
      return `val ${item} = sketch(1);
        val guard${index + 1} = (${item} == null && ${guard}) || (${item} != null && ${guard});`;
    }).join(' ');
    const source = `val guard0 = flag; ${aliases}
      val item = sketch(1); if (item != null && guard14) item.id else null`;
    expect(
      lint(source, {
        runtime: { ...geometryRuntime, globals: { flag: { type: 'boolean' } } },
      })
    ).toEqual([]);
  });

  it('rejects a named method on the null outcome and preserves it on the non-null outcome', () => {
    const runtime: OpelRuntime = {
      globals: { item: { $ref: 'Circle' } },
      schemas: { Circle: { ...shapeSchemas.Circle, nullable: true } },
      methods: geometryRuntime.methods,
    };
    expect(
      lint('if (item == null) item.circleMethod() else null', { runtime })
    ).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: expect.stringContaining('Invalid method "circleMethod"'),
      }),
    ]);
    expect(
      lint('if (item != null) item.circleMethod() else null', { runtime })
    ).toEqual([]);
    expect(lint('item.circleMethod()', { runtime })).toEqual([
      expect.objectContaining({
        severity: 'warning',
        message: expect.stringContaining('some receiver variants'),
      }),
    ]);
    const nullOnly = {
      ...runtime,
      schemas: { Circle: { type: 'null' } },
    } as const;
    expect(lint('item.circleMethod()', { runtime: nullOnly })).toEqual([
      expect.objectContaining({
        severity: 'error',
        message:
          'Invalid method "circleMethod" on type null. Available methods: none.',
      }),
    ]);
  });
  it('keeps unguarded nullable access warning and clears it in either null-check order', () => {
    const unguarded = 'val item = sketch(1); item.id';
    const warning = diagnosticsWith(
      'Property "id" is only defined for some variants',
      unguarded
    );
    expect(warning).toHaveLength(1);
    expect(warning[0]).toMatchObject({
      from: unguarded.indexOf('.id'),
      to: unguarded.indexOf('.id') + 3,
      severity: 'warning',
    });

    for (const source of [
      'val item = sketch(1); if (item != null) item.id else null',
      'val item = sketch(1); if (null != item) item.id else null',
      'val item = sketch(1); if (!(item == null)) item.id else null',
      'val item = sketch(1); if ((item) != null) item.id else null',
      'val item = sketch(1); if (null != (item)) item.id else null',
      "val item = sketch(1); if (item != null && item.id == 'x') item.id else null",
      "val item = sketch(1); if (item == null || item.id == 'x') null else item.id",
      'val item = sketch(1); if (item != null && item == null) item.id else null',
    ]) {
      expect(
        diagnosticsWith(
          'Property "id" is only defined for some variants',
          source
        )
      ).toEqual([]);
    }
  });

  const optionalOwnerRuntime: OpelRuntime = {
    globals: {
      holder: {
        type: 'object',
        properties: { owner: { $ref: 'Owner' } },
        additionalProperties: false,
      },
    },
    schemas: {
      Owner: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    methods: {
      Owner: {
        greet: {
          signatures: [{ parameters: [], returns: { type: 'string' } }],
        },
      },
    },
  };

  it.each([
    ['.id', 'Property "id" is only defined for some variants'],
    ['.greet()', 'Method "greet" can only be called on some receiver variants'],
  ])(
    'warns on %s through an optional receiver except on its guarded path',
    (member, message) => {
      const options = { runtime: optionalOwnerRuntime };
      for (const [prefix, owner] of [
        ['', 'holder.owner'],
        ['val owner = holder.owner; ', 'owner'],
      ]) {
        const read = `${owner}${member}`;
        const guarded = `if (${owner} != null) ${read} else null`;
        const unguarded = prefix + read;
        const afterGuard = `${prefix}val guarded = ${guarded}; [guarded, ${read}]`;
        for (const source of [unguarded, afterGuard]) {
          const from = source.lastIndexOf(member);
          expect(lint(source, options), source).toEqual([
            expect.objectContaining({
              from,
              to: from + member.length,
              severity: 'warning',
              message: expect.stringContaining(message),
            }),
          ]);
        }
        expect(lint(prefix + guarded, options)).toEqual([]);
      }

      expect(
        lint(
          `val owner = holder.owner; if (holder['owner'] != null) owner${member} else null`,
          options
        )
      ).toEqual([]);
    }
  );

  it.each(['.id', '.greet()'])(
    'reports only the invalid property when %s follows it',
    (member) => {
      for (const source of [
        `holder.missing${member}`,
        `val invalid = holder.owner.missing; if (holder.owner != null) invalid${member} else null`,
        `val invalid = if (true) holder.missing else holder.owner; invalid${member}`,
      ]) {
        const from = source.indexOf('.missing');
        expect(lint(source, { runtime: optionalOwnerRuntime }), source).toEqual(
          [
            expect.objectContaining({
              from,
              to: from + '.missing'.length,
              severity: 'error',
              message: expect.stringContaining(
                'Property "missing" is not defined'
              ),
            }),
          ]
        );
      }
    }
  );

  it('keeps aliases stable but does not reuse facts for another call or shadow', () => {
    const alias =
      'val item = sketch(1); val alias = item; if (item != null) alias.id else null';
    expect(
      diagnosticsWith('Property "id" is only defined for some variants', alias)
    ).toEqual([]);

    const shadow =
      'val item = sketch(1); if (item != null) (inner -> { val item = sketch(1); item.id })(0) else null';
    expect(
      diagnosticsWith('Property "id" is only defined for some variants', shadow)
    ).toHaveLength(1);

    const calls = 'if (sketch(1) != null) sketch(1).id else null';
    expect(
      diagnosticsWith('Property "id" is only defined for some variants', calls)
    ).toHaveLength(1);
  });

  it('uses branch facts while linting an unfinished if without hiding its syntax error', () => {
    const source = 'val item = sketch(1); if (item != null) item.id';
    const diagnostics = lint(source, { runtime: geometryRuntime });
    expect(
      diagnostics.some((diagnostic) =>
        diagnostic.message.includes(
          'Property "id" is only defined for some variants'
        )
      )
    ).toBe(false);
    expect(
      diagnostics.some((diagnostic) => diagnostic.severity === 'error')
    ).toBe(true);
  });

  it('keeps unconstrained nullable values unknown rather than null-only', () => {
    const runtime: OpelRuntime = {
      globals: { unknownNullable: { nullable: true } },
    };
    const source = 'val marker = 1; if (unknownNullable != null) marker else 0';
    expect(
      lint(source, { runtime }).some((diagnostic) =>
        diagnostic.message.includes(
          'Variable "marker" is declared but never used'
        )
      )
    ).toBe(false);
  });

  it('drops impossible null and discriminator outcomes from conditional results', () => {
    const runtime: OpelRuntime = {
      ...geometryRuntime,
      functions: {
        ...geometryRuntime.functions,
        squareOnly: {
          signatures: [{ parameters: [], returns: { $ref: 'Square' } }],
        },
        acceptInteger: {
          signatures: [
            { parameters: [{ schema: { type: 'integer' } }], returns: true },
          ],
        },
      },
      globals: { anything: true },
    };
    const discriminator =
      "val item = squareOnly(); acceptInteger(if (item.kind == 'circle') anything else 'text')";
    const contradictoryNull =
      'val item = sketch(1); acceptInteger(if (item != null && item == null) anything else "text")';
    for (const source of [discriminator, contradictoryNull]) {
      expect(
        diagnosticsWith('Type mismatch: argument', source, runtime)
      ).toHaveLength(1);
    }
  });

  it('normalizes dotted and literal bracket paths for nullable properties', () => {
    const runtime: OpelRuntime = {
      globals: {
        holder: {
          type: 'object',
          properties: {
            owner: {
              type: 'object',
              nullable: true,
              properties: { id: { type: 'string' } },
              required: ['id'],
              additionalProperties: false,
            },
          },
          required: ['owner'],
          additionalProperties: false,
        },
        typedHolder: {
          type: ['object', 'null'],
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
      },
    };
    expect(
      diagnosticsWith(
        'Property "id" is only defined for some variants',
        "if (holder.owner != null) holder['owner'].id else null",
        runtime
      )
    ).toEqual([]);

    const typedArray = 'if (typedHolder != null) typedHolder.id else null';
    expect(
      diagnosticsWith(
        'Property "id" is only defined for some variants',
        typedArray,
        runtime
      )
    ).toEqual([]);
    expect(
      diagnosticsWith(
        'Property "id" is only defined for some variants',
        'typedHolder.id',
        runtime
      )
    ).toHaveLength(1);

    const computedKey =
      "val key = 'owner'; if (holder[key] != null) holder[key].id else null";
    expect(
      diagnosticsWith(
        'Property "id" is only defined for some variants',
        computedKey,
        runtime
      )
    ).toHaveLength(1);
  });

  const requiredTag: OpelSchema = {
    type: 'object',
    properties: { tag: { type: 'string' } },
    required: ['tag'],
    additionalProperties: false,
  };

  it.each<[string, OpelSchema]>([
    ['an optional field', { ...requiredTag, required: [] }],
    ['a nullable receiver', { ...requiredTag, nullable: true }],
    [
      'an explicit null receiver variant',
      { oneOf: [requiredTag, { type: 'null' }] },
    ],
    [
      'a receiver variant without the field',
      { oneOf: [requiredTag, { type: 'object', additionalProperties: false }] },
    ],
    [
      'a typed additional property',
      { type: 'object', additionalProperties: { type: 'string' } },
    ],
  ])('checks both null guard outcomes for %s', (_label, item) => {
    const runtime: OpelRuntime = { globals: { item } };
    for (const access of ['item.tag', "item['tag']"]) {
      const source = `if (${access} == null) missingNull else missingNonNull`;
      expect(diagnosticsWith('Unknown symbol', source, runtime)).toEqual([
        expect.objectContaining({ message: 'Unknown symbol "missingNull".' }),
        expect.objectContaining({
          message: 'Unknown symbol "missingNonNull".',
        }),
      ]);
    }
  });

  it('still skips the null branch for a required field on a non-null receiver', () => {
    const runtime: OpelRuntime = { globals: { item: requiredTag } };
    expect(
      lint('if (item.tag == null) missing else true', { runtime })
    ).toEqual([]);
  });

  it('keeps the null outcome when indexing a nullable or optional list', () => {
    const list = { type: 'array', items: { type: 'string' } } as const;
    const runtime: OpelRuntime = {
      globals: {
        items: { ...list, nullable: true },
        item: { type: 'object', properties: { list } },
      },
    };
    for (const access of ['items[0]', 'item.list[0]']) {
      expect(
        diagnosticsWith(
          'Unknown symbol',
          `if (${access} == null) missing else true`,
          runtime
        )
      ).toEqual([
        expect.objectContaining({ message: 'Unknown symbol "missing".' }),
      ]);
    }
  });

  it.each<[string, OpelSchema]>([
    [
      'oneOf',
      {
        oneOf: [
          { type: 'array', items: { type: 'string' } },
          { type: 'object', additionalProperties: false },
        ],
      },
    ],
    [
      'type array',
      {
        type: ['array', 'object'],
        items: { type: 'string' },
        additionalProperties: false,
      },
    ],
  ])(
    'keeps null guard outcomes and list item types for mixed reads with %s',
    (_label, items) => {
      const runtime: OpelRuntime = {
        globals: { items, index: { type: 'integer' } },
      };
      for (const index of ['0', 'index']) {
        const source = `if (items[${index}] == null) missingNull else missingNonNull`;
        expect(lint(source, { runtime })).toEqual([
          expect.objectContaining({ message: 'Unknown symbol "missingNull".' }),
          expect.objectContaining({
            message: 'Unknown symbol "missingNonNull".',
          }),
        ]);
        expect(lint(`items[${index}] - 1`, { runtime })).toEqual([
          expect.objectContaining({
            severity: 'error',
            message: expect.stringContaining("Operator '-' cannot be applied"),
          }),
        ]);
      }
    }
  );

  it.each<[string, OpelSchema]>([
    [
      'oneOf',
      {
        oneOf: [
          { type: 'array', items: { type: 'null' } },
          { type: 'object', additionalProperties: { type: 'string' } },
        ],
      },
    ],
    [
      'type array',
      {
        type: ['array', 'object'],
        items: { type: 'null' },
        additionalProperties: { type: 'string' },
      },
    ],
  ])('includes typed map values in a mixed read with %s', (_label, items) => {
    const runtime: OpelRuntime = {
      globals: { items },
      functions: {
        acceptInteger: {
          signatures: [
            { parameters: [{ schema: { type: 'integer' } }], returns: true },
          ],
        },
      },
    };
    const source = 'if (items[0] == null) missingNull else missingNonNull';
    expect(lint(source, { runtime })).toEqual([
      expect.objectContaining({ message: 'Unknown symbol "missingNull".' }),
      expect.objectContaining({ message: 'Unknown symbol "missingNonNull".' }),
    ]);
    expect(lint('acceptInteger(items[0])', { runtime })).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: expect.stringContaining('Type mismatch: argument'),
      }),
    ]);
  });

  it('keeps possible string keys when an index has an untyped alternative', () => {
    const runtime: OpelRuntime = {
      globals: {
        key: { oneOf: [{ type: 'integer' }, {}] },
        box: {
          oneOf: [
            { type: 'array', items: { type: 'null' } },
            {
              type: 'object',
              properties: { field: { type: 'string' } },
              required: ['field'],
              additionalProperties: false,
            },
          ],
        },
      },
    };
    expect(
      lint('if (box[key] != null) missing else true', { runtime })
    ).toEqual([
      expect.objectContaining({ message: 'Unknown symbol "missing".' }),
    ]);
  });

  it('keeps an untyped discriminator alternative after checking for null-only values', () => {
    const runtime: OpelRuntime = {
      globals: {
        item: {
          type: 'object',
          properties: { tag: { oneOf: [{ type: 'null' }, {}] } },
          required: ['tag'],
          additionalProperties: false,
        },
      },
    };
    expect(lint("if (item.tag == 'x') missing else true", { runtime })).toEqual(
      [expect.objectContaining({ message: 'Unknown symbol "missing".' })]
    );
  });

  const mixedLiteralRuntime: OpelRuntime = {
    globals: {
      flag: { type: 'boolean' },
      name: { type: 'string' },
      index: { type: 'integer' },
    },
    functions: {
      num: {
        signatures: [
          {
            parameters: [{ schema: { type: ['integer', 'null'] } }],
            returns: true,
          },
        ],
      },
    },
  };

  it.each([
    ["1: 'x'", '0'],
    ["0.0: 'x'", '0'],
    ["true: 'x'", '0'],
    ["name: 'x'", 'index'],
    ["index: 'x', 0: 2", '0'],
    ["0: 'x', 0: 2", 'index'],
  ])(
    'skips nonmatching or overwritten map values from {%s} at [%s]',
    (entries, key) => {
      const source = `val box = if (flag) [1] else {${entries}}; num(box[${key}])`;
      expect(lint(source, { runtime: mixedLiteralRuntime })).toEqual([]);
    }
  );

  it.each([
    ["0: 'x'", '0'],
    ["0.0: 'x'", '0.0'],
    ["0: 2, index: 'x'", '0'],
  ])('keeps matching map values from {%s} at [%s]', (entries, key) => {
    const source = `val box = if (flag) [1] else {${entries}}; num(box[${key}])`;
    expect(lint(source, { runtime: mixedLiteralRuntime })).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: expect.stringContaining('Type mismatch: argument'),
      }),
    ]);
  });

  const optionalReadRuntime: OpelRuntime = {
    globals: {
      item: {
        type: 'object',
        properties: { detail: { type: 'string', const: 'x' } },
        additionalProperties: false,
      },
      index: { type: 'integer' },
    },
    functions: {
      acceptString: {
        signatures: [
          { parameters: [{ schema: { type: 'string' } }], returns: true },
        ],
      },
    },
  };

  it.each([
    ["val box = {'detail': item.detail};", 'box.detail'],
    ['val box = [item.detail];', 'box[0]'],
    ['val read = () -> item.detail;', 'read()'],
  ])('retains the possible null read through %s', (declaration, read) => {
    const source = `${declaration} if (${read} == null) missingNull else missingNonNull`;
    expect(
      diagnosticsWith('Unknown symbol', source, optionalReadRuntime)
    ).toEqual([
      expect.objectContaining({ message: 'Unknown symbol "missingNull".' }),
      expect.objectContaining({ message: 'Unknown symbol "missingNonNull".' }),
    ]);
    expect(
      diagnosticsWith(
        'Type mismatch',
        `${declaration} acceptString(${read})`,
        optionalReadRuntime
      )
    ).toEqual([]);
  });

  it('tracks which list indices can read a stored null', () => {
    const declaration = "val box = [item.detail, 'always'];";
    const knownNonNull = `${declaration} if (box[1] == null) missing else true`;
    expect(lint(knownNonNull, { runtime: optionalReadRuntime })).toEqual([]);

    const unknownIndex = `${declaration} if (box[index] == null) missing else true`;
    expect(lint(unknownIndex, { runtime: optionalReadRuntime })).toEqual([
      expect.objectContaining({ message: 'Unknown symbol "missing".' }),
    ]);
  });

  it('keeps a boxed optional discriminator reachable on inequality', () => {
    const source =
      "val box = {'detail': item.detail}; if (box.detail != 'x') missing else true";
    expect(
      diagnosticsWith('Unknown symbol', source, optionalReadRuntime)
    ).toEqual([
      expect.objectContaining({ message: 'Unknown symbol "missing".' }),
    ]);
  });

  it('keeps the dynamic-key warning and both null guard outcomes', () => {
    const runtime: OpelRuntime = {
      globals: {
        item: { ...requiredTag, required: [] },
        key: { type: 'string' },
      },
    };
    expect(
      lint('if (item[key] == null) missingNull else missingNonNull', {
        runtime,
      })
    ).toEqual([
      expect.objectContaining({
        severity: 'warning',
        message: expect.stringContaining(
          'Dynamic property access is discouraged'
        ),
      }),
      expect.objectContaining({ message: 'Unknown symbol "missingNull".' }),
      expect.objectContaining({ message: 'Unknown symbol "missingNonNull".' }),
    ]);
  });

  it('removes absence from an optional property after a saved null guard', () => {
    const runtime: OpelRuntime = {
      globals: {
        item: {
          type: 'object',
          properties: {
            detail: {
              type: 'object',
              properties: { id: { type: 'string' } },
              required: ['id'],
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
      },
    };
    const source = `val detail = item.detail; val present = detail != null;
      if (present) (if (item.detail == null) unreachable else detail.id) else missing`;
    expect(lint(source, { runtime })).toEqual([
      expect.objectContaining({ message: 'Unknown symbol "missing".' }),
    ]);
  });

  it('only treats an optional function property as callable when present', () => {
    const runtime: OpelRuntime = {
      globals: {
        item: {
          type: 'object',
          properties: {
            run: {
              type: 'object',
              callable: { signatures: [{ parameters: [], returns: true }] },
            },
          },
        },
      },
    };
    const source = 'val run = item.run; if (run == null) run() else run()';
    const diagnostics = lint(source, { runtime });
    expect(diagnostics).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: expect.stringContaining('is not callable'),
      }),
    ]);
    expect(diagnostics[0].from).toBeLessThan(source.indexOf('else'));
  });

  it('does not use a true-only fact after a conditional or in the opposite branch', () => {
    const after =
      'val item = sketch(1); val guarded = if (item != null) item.id else null; item.id';
    const warning = diagnosticsWith(
      'Property "id" is only defined for some variants',
      after
    );
    expect(warning).toHaveLength(1);
    expect(warning[0].from).toBe(after.lastIndexOf('.id'));

    const opposite =
      'val item = sketch(1); if (item == null) null else item.id';
    expect(
      diagnosticsWith(
        'Property "id" is only defined for some variants',
        opposite
      )
    ).toEqual([]);
  });
});

describe('discriminator narrowing', () => {
  const taggedItem: OpelSchema = {
    type: 'object',
    properties: { tag: { type: 'string', const: 'x' } },
    required: ['tag'],
    additionalProperties: false,
  };

  it('skips a discriminator match after an optional tag is proven null', () => {
    const runtime: OpelRuntime = {
      globals: { item: { ...taggedItem, required: [] } },
    };
    const sources = [
      "if (item.tag == null && item.tag == 'x') missing else true",
      `val tag = item.tag; val absent = tag == null;
        if (absent && 'x' == item['tag']) missing else true`,
    ];
    for (const source of sources) {
      expect(lint(source, { runtime })).toEqual([]);
    }

    expect(
      diagnosticsWith(
        'Unknown symbol',
        "if (item.tag == null && item.tag != 'x') missing else true",
        runtime
      )
    ).toEqual([
      expect.objectContaining({ message: 'Unknown symbol "missing".' }),
    ]);
  });

  it.each<[string, OpelSchema]>([
    ['nullable', { ...taggedItem, nullable: true }],
    ['type array', { ...taggedItem, type: ['object', 'null'] }],
    ['union', { oneOf: [taggedItem, { type: 'null' }] }],
  ])(
    'handles null receivers for a discriminator on a %s schema',
    (_label, item) => {
      const runtime: OpelRuntime = { globals: { item } };
      const source = `if (item.tag == 'x')
      (if (item == null) unreachableEqual else true)
      else (if (item != null) unreachableUnequal else missing)`;
      expect(diagnosticsWith('Unknown symbol', source, runtime)).toEqual([
        expect.objectContaining({ message: 'Unknown symbol "missing".' }),
      ]);
    }
  );

  it('keeps the saved child shape when a long refinement cannot be replayed', () => {
    const tags = Array.from({ length: 129 }, (_, index) => `tag${index}`);
    const keep = {
      type: 'object',
      properties: { tag: { const: 'keep' }, radius: { type: 'number' } },
      required: ['tag', 'radius'],
    } as const;
    const circle = {
      ...shapeSchemas.Circle,
      required: [...shapeSchemas.Circle.required, 'payload'],
      properties: {
        ...shapeSchemas.Circle.properties,
        payload: {
          oneOf: [
            keep,
            ...tags.map(
              (tag): OpelSchema => ({
                type: 'object',
                properties: { tag: { const: tag }, side: { type: 'number' } },
                required: ['tag', 'side'],
                additionalProperties: false,
              })
            ),
          ],
        },
      },
    };
    const square = {
      ...shapeSchemas.Square,
      required: [...shapeSchemas.Square.required, 'payload'],
      properties: { ...shapeSchemas.Square.properties, payload: keep },
    };
    const runtime: OpelRuntime = {
      ...geometryRuntime,
      schemas: { ...shapeSchemas, Circle: circle, Square: square },
    };
    const guards = tags.map((tag) => `p.tag != '${tag}'`).join(' && ');
    const source = `val shape = nonNullShape(); val p = shape.payload;
      if (${guards} && shape.kind == 'circle') p.radius else null`;
    const tree = opelLanguage.parser.parse(source);
    expect(analyzeRuntimeSemantics(tree.topNode, source, { runtime })).toEqual(
      []
    );
  });

  it('preserves which child variants matched on each side of an OR guard', () => {
    const payload = (tag: string, member: string): OpelSchema => ({
      type: 'object',
      properties: { tag: { const: tag }, [member]: { type: 'number' } },
      required: ['tag', member],
      additionalProperties: false,
    });
    const shape = (kind: string, variants: OpelSchema[]): OpelSchema => ({
      type: 'object',
      properties: {
        kind: { const: kind },
        payload: { oneOf: variants },
      },
      required: ['kind', 'payload'],
      additionalProperties: false,
    });
    const runtime: OpelRuntime = {
      globals: {
        shape: {
          oneOf: [
            shape('circle', [payload('a', 'radius'), payload('b', 'side')]),
            shape('square', [payload('b', 'radius'), payload('d', 'side')]),
          ],
        },
      },
    };
    const source = `if ((shape.kind == 'circle' && shape.payload.tag == 'a') ||
        (shape.kind == 'square' && shape.payload.tag == 'b'))
      shape.payload.radius
    else null`;
    expect(lint(source, { runtime })).toEqual([]);
  });

  it('uses the current receiver when comparing an aliased tag', () => {
    const source =
      "val item = nonNullShape(); val kind = item['kind']; if (item.kind == 'circle' && kind != 'circle') missing else null";
    expect(lint(source, { runtime: geometryRuntime })).toEqual([]);
  });

  it('refreshes nested tag aliases and saved comparisons after an ancestor narrows', () => {
    const taggedPayload = (tag: string): OpelSchema => ({
      type: 'object',
      properties: { tag: { const: tag } },
      required: ['tag'],
      additionalProperties: false,
    });
    const runtime: OpelRuntime = {
      ...geometryRuntime,
      schemas: {
        ...shapeSchemas,
        Circle: {
          ...shapeSchemas.Circle,
          required: [...shapeSchemas.Circle.required, 'payload'],
          properties: {
            ...shapeSchemas.Circle.properties,
            payload: taggedPayload('circle details'),
          },
        },
        Square: {
          ...shapeSchemas.Square,
          required: [...shapeSchemas.Square.required, 'payload'],
          properties: {
            ...shapeSchemas.Square.properties,
            payload: taggedPayload('square details'),
          },
        },
      },
    };
    const unknownPayloadRuntime: OpelRuntime = {
      ...runtime,
      schemas: {
        ...runtime.schemas,
        Square: {
          ...shapeSchemas.Square,
          required: [...shapeSchemas.Square.required, 'payload'],
          properties: { ...shapeSchemas.Square.properties, payload: true },
        },
      },
    };
    for (const configuredRuntime of [runtime, unknownPayloadRuntime]) {
      for (const [declaration, condition] of [
        ['val tag = item.payload.tag;', "tag == 'square details'"],
        ["val isSquare = item.payload.tag == 'square details';", 'isSquare'],
      ]) {
        const source = `val item = nonNullShape(); ${declaration}
          if (item.kind == 'circle' && ${condition}) missing else null`;
        expect(lint(source, { runtime: configuredRuntime })).toEqual([]);
      }
    }
  });

  it('decodes escaped strings the same way in tag comparisons and literal folding', () => {
    const guarded = String.raw`val item = nonNullShape(); if (item.kind == 'ci\rcle') item.radius else item.side`;
    expect(lint(guarded, { runtime: geometryRuntime })).toEqual([]);
    const folded = String.raw`if ('\n' == 'n') missing else true`;
    expect(lint(folded)).toEqual([
      expect.objectContaining({ message: 'Unknown symbol "missing".' }),
    ]);
  });
  it('narrows required literal tags in either operand order and with bracket paths', () => {
    const cases = [
      "val item = nonNullShape(); if ('circle' == item['kind']) item.radius else item.side",
      "val item = nonNullShape(); if (item.kind != 'circle') item.side else item.radius",
      "val item = nonNullShape(); if ('circle' != item.kind) item.side else item.radius",
      "val item = nonNullShape(); if (item.kind == 'circle') item.radius else item.side",
      "val item = nonNullShape(); val alias = item; if (alias.kind == 'circle') alias.radius else alias.side",
    ];
    for (const source of cases) {
      expect(lint(source, { runtime: geometryRuntime })).toEqual([]);
    }
  });

  it('keeps unknown and overlapping tag alternatives in every possible outcome', () => {
    const runtime: OpelRuntime = {
      ...geometryRuntime,
      functions: {
        ...geometryRuntime.functions,
        nonNullShape: {
          signatures: [{ parameters: [], returns: { $ref: 'TaggedShape' } }],
        },
      },
      schemas: {
        ...shapeSchemas,
        TaggedShape: {
          oneOf: [
            { $ref: 'Circle' },
            { $ref: 'Square' },
            { $ref: 'UnknownTag' },
          ],
        },
        UnknownTag: {
          type: 'object',
          properties: {
            kind: { type: 'string' },
            label: { type: 'string' },
          },
          required: ['kind'],
          additionalProperties: false,
        },
        OverlapShape: {
          oneOf: [
            {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['circle', 'round'] },
                radius: { type: 'number' },
              },
              required: ['kind'],
              additionalProperties: false,
            },
            { $ref: 'Square' },
          ],
        },
      },
      globals: { flag: { type: 'boolean' } },
    };

    const unknown =
      "val item = nonNullShape(); if (item.kind == 'circle') item.radius else null";
    expect(
      diagnosticsWith(
        'Property "radius" is only defined for some variants',
        unknown,
        runtime
      )
    ).toHaveLength(1);

    const overlapRuntime: OpelRuntime = {
      ...runtime,
      functions: {
        ...runtime.functions,
        nonNullShape: {
          signatures: [{ parameters: [], returns: { $ref: 'OverlapShape' } }],
        },
      },
    };
    const overlap =
      "val item = nonNullShape(); if (item.kind != 'circle') item.side else item.radius";
    expect(
      diagnosticsWith(
        'Property "side" is only defined for some variants',
        overlap,
        overlapRuntime
      )
    ).toHaveLength(1);

    const partialOr =
      "val item = nonNullShape(); if (item.kind == 'circle' || flag) item.radius else null";
    expect(
      diagnosticsWith(
        'Property "radius" is only defined for some variants',
        partialOr,
        runtime
      )
    ).toHaveLength(1);
  });

  it('keeps an optional singleton tag in the unequal branch', () => {
    const runtime: OpelRuntime = {
      ...geometryRuntime,
      functions: {
        ...geometryRuntime.functions,
        nonNullShape: {
          signatures: [
            { parameters: [], returns: { $ref: 'OptionalTagShape' } },
          ],
        },
      },
      schemas: {
        ...shapeSchemas,
        OptionalTagShape: {
          oneOf: [
            {
              type: 'object',
              properties: {
                kind: { type: 'string', const: 'circle' },
                radius: { type: 'number' },
              },
              required: ['radius'],
              additionalProperties: false,
            },
            { $ref: 'Square' },
          ],
        },
      },
    };
    const source =
      "val item = nonNullShape(); if (item.kind != 'circle') item.radius else null";
    expect(
      diagnosticsWith(
        'Property "radius" is only defined for some variants',
        source,
        runtime
      )
    ).toHaveLength(1);
  });

  it('keeps a nullable singleton tag in the unequal branch', () => {
    const runtime: OpelRuntime = {
      ...geometryRuntime,
      functions: {
        ...geometryRuntime.functions,
        nonNullShape: {
          signatures: [
            { parameters: [], returns: { $ref: 'NullableTagShape' } },
          ],
        },
      },
      schemas: {
        ...shapeSchemas,
        NullableTagShape: {
          oneOf: [
            {
              type: 'object',
              properties: {
                kind: {
                  type: 'string',
                  const: 'circle',
                  nullable: true,
                },
                radius: { type: 'number' },
              },
              required: ['kind', 'radius'],
              additionalProperties: false,
            },
            { $ref: 'Square' },
          ],
        },
      },
    };
    const source =
      "val item = nonNullShape(); if (item.kind != 'circle') item.radius else null";
    expect(
      diagnosticsWith(
        'Property "radius" is only defined for some variants',
        source,
        runtime
      )
    ).toHaveLength(1);
  });

  it('intersects explicit and every matching pattern discriminator schema', () => {
    const runtime: OpelRuntime = {
      ...geometryRuntime,
      functions: {
        ...geometryRuntime.functions,
        nonNullShape: {
          signatures: [{ parameters: [], returns: { $ref: 'PatternShape' } }],
        },
      },
      schemas: {
        ...shapeSchemas,
        PatternShape: {
          oneOf: [{ $ref: 'PatternCircle' }, { $ref: 'Square' }],
        },
        PatternCircle: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['circle', 'square'] },
            radius: { type: 'number' },
          },
          patternProperties: {
            '^kind$': { type: 'string', const: 'circle' },
            '^k': { type: 'string', enum: ['circle', 'round'] },
          },
          required: ['kind', 'radius'],
          additionalProperties: false,
        },
      },
    };
    const source =
      "val item = nonNullShape(); if (item.kind != 'circle') item.side else item.radius";
    expect(lint(source, { runtime })).toEqual([]);
  });

  it('preserves narrowed named method receivers and warns on the unguarded union', () => {
    const guarded =
      "val item = nonNullShape(); if (item.kind == 'circle') item.circleMethod() else null";
    expect(lint(guarded, { runtime: geometryRuntime })).toEqual([]);

    const unguarded = 'nonNullShape().circleMethod()';
    expect(
      diagnosticsWith('only be called on some receiver variants', unguarded)
    ).toHaveLength(1);
  });

  it('resolves discriminator literals through chained schema references', () => {
    const runtime: OpelRuntime = {
      ...geometryRuntime,
      schemas: {
        ...shapeSchemas,
        Circle: {
          ...shapeSchemas.Circle,
          properties: {
            ...shapeSchemas.Circle.properties,
            kind: { $ref: 'CircleTagAlias' },
          },
        },
        CircleTagAlias: { $ref: 'CircleTag' },
        CircleTag: { type: 'string', const: 'circle' },
      },
    };
    const source =
      "val item = nonNullShape(); if (item.kind == 'circle') item.circleMethod() else item.side";
    expect(lint(source, { runtime })).toEqual([]);
  });

  it('narrows an unfinished discriminator branch while retaining the missing-else error', () => {
    const source =
      "val item = nonNullShape(); if (item.kind == 'circle') item.radius";
    const diagnostics = lint(source, { runtime: geometryRuntime });
    expect(
      diagnostics.some((diagnostic) =>
        diagnostic.message.includes(
          'Property "radius" is only defined for some variants'
        )
      )
    ).toBe(false);
    expect(
      diagnostics.some((diagnostic) => diagnostic.severity === 'error')
    ).toBe(true);
  });

  it('narrows a nullable union through a null check and kind check combined with &&, retaining the unguarded warning', () => {
    const guarded =
      "val item = sketch(1); if (item != null && item.kind == 'circle') item.radius else null";
    expect(lint(guarded, { runtime: geometryRuntime })).toEqual([]);

    expect(
      diagnosticsWith(
        'Property "radius" is only defined for some variants',
        'val item = sketch(1); item.radius'
      )
    ).toHaveLength(1);
  });
});

describe('numeric equality guards', () => {
  const numericRuntime: OpelRuntime = {
    ...geometryRuntime,
    globals: { item: { $ref: 'NonNullShape' } },
    schemas: {
      ...shapeSchemas,
      Circle: {
        ...shapeSchemas.Circle,
        properties: {
          ...shapeSchemas.Circle.properties,
          kind: { type: 'integer', const: 1 },
        },
      },
      Square: {
        ...shapeSchemas.Square,
        properties: {
          ...shapeSchemas.Square.properties,
          kind: { type: 'number', enum: [2, 3.5] },
        },
      },
    },
  };

  it.each([
    'if (item.kind == 1) item.radius else null',
    "if (1.0 == item['kind']) item.circleMethod() else null",
    'val tag = item.kind; if (tag == 3.5) item.side else null',
    'if (item.kind != 1) null else item.radius',
    'if (!(1 != item.kind)) item.circleMethod() else null',
    'if (item.kind == 1 && item.kind == 2) missing else true',
  ])('narrows numeric discriminator variants in %s', (source) => {
    expect(lint(source, { runtime: numericRuntime })).toEqual([]);
  });

  it('keeps equal magnitudes on the unequal outcome when tag scale is unknown', () => {
    const source = 'if (item.kind == 1) item.radius else item.side';
    const diagnostics = lint(source, { runtime: numericRuntime });
    expect(diagnostics).toEqual([
      expect.objectContaining({
        severity: 'warning',
        message: expect.stringContaining('Property "side" is only defined'),
      }),
    ]);
  });

  it.each([
    'if (item.kind == 1.00000001) missing else true',
    'if (item.kind != 1.5) true else missing',
    'if (item.kind != 200) true else missing',
  ])(
    'keeps a possible rounding or failed-conversion outcome in %s',
    (source) => {
      expect(lint(source, { runtime: numericRuntime })).toEqual([
        expect.objectContaining({ message: 'Unknown symbol "missing".' }),
      ]);
    }
  );

  it('can rule out equality with a fractional literal on the left of inequality', () => {
    const source = 'if (1.5 != item.kind) true else missing';
    expect(lint(source, { runtime: numericRuntime })).toEqual([]);
  });

  it('respects OPEL BigDecimal scale when folding numeric literal comparisons', () => {
    expect(lint('if (1.0 == 1) missingNumericBranch else true')).toEqual([]);
    expect(lint('if (1.0 == 1.0) true else missingNumericBranch')).toEqual([]);
  });
});

describe('collection equality guards', () => {
  it.each([
    'if ([1.0] == [1]) true else missing',
    'if ([1.0] != [1]) missing else true',
    "if ({'a': 1, 'b': 2} == {'b': 2, 'a': 1}) missing else true",
    "if ({'a': 1, 'b': 2} != {'b': 2, 'a': 1}) true else missing",
  ])('keeps the branch with the unknown symbol reachable in %s', (source) => {
    expect(lint(source)).toEqual([
      expect.objectContaining({ message: 'Unknown symbol "missing".' }),
    ]);
  });
});
