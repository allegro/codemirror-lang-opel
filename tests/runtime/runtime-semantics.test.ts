import { describe, expect, it } from 'vitest';
import { lint } from '../support/test-utils';

const runtime = {
  globals: {
    user: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        name: { type: 'string', deprecated: 'use displayName' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    choice: {
      oneOf: [
        { type: 'object', properties: { name: { type: 'string' } } },
        { type: 'object', properties: { id: { type: 'integer' } } },
      ],
    },
  },
  functions: {
    lookup: {
      signatures: [
        {
          parameters: [{ name: 'id', schema: { type: 'integer' } }],
          returns: { type: 'string' },
        },
      ],
    },
  },
  methods: {
    string: {
      length: {
        signatures: [{ parameters: [], returns: { type: 'integer' } }],
      },
    },
  },
} as const;

const integerSubstrOptions = {
  runtime: {
    functions: {
      substr: {
        signatures: [
          {
            parameters: [
              { name: 'text', schema: { type: 'string' } },
              { name: 'start', schema: { type: 'integer' } },
            ],
            returns: { type: 'string' },
          },
        ],
      },
    },
    methods: {
      string: {
        length: {
          signatures: [{ parameters: [], returns: { type: 'integer' } }],
        },
      },
    },
  },
} as const;

const possibleNumberSubstrOptions = {
  runtime: {
    ...integerSubstrOptions.runtime,
    globals: {
      possibleNumber: { anyOf: [{ type: 'integer' }, {}] },
    },
  },
} as const;

describe('runtime-aware semantics', () => {
  it('reports unknown symbols and functions with or without runtime metadata', () => {
    expect(
      lint('missing', { runtime }).some((d) =>
        d.message.includes('Unknown symbol')
      )
    ).toBe(true);
    expect(
      lint('missing() ', { runtime }).some((d) =>
        d.message.includes('Unknown function')
      )
    ).toBe(true);
    expect(
      lint('missing').some((d) => d.message.includes('Unknown symbol'))
    ).toBe(true);
  });

  it('suggests visible local and runtime names for unknown symbols', () => {
    const runtimeTypo = lint('userr', { runtime });
    expect(runtimeTypo).toHaveLength(1);
    expect(runtimeTypo[0].message).toContain('Did you mean: user?');

    const localTypo = lint("val user = 'x'; useer", { runtime });
    const localUnknown = localTypo.filter((diagnostic) =>
      diagnostic.message.includes('Unknown symbol')
    );
    expect(localUnknown).toHaveLength(1);
    expect(localUnknown[0].message).toContain('Did you mean: user?');
  });

  it('suggests a similar property without printing its expanded schema', () => {
    const diagnostics = lint('pageSettings().banners', {
      runtime: {
        functions: {
          pageSettings: {
            signatures: [
              {
                parameters: [],
                returns: {
                  type: 'object',
                  properties: {
                    banner: {
                      type: 'object',
                      properties: {
                        headline: { type: 'string' },
                        imagePath: { type: 'string' },
                        backgroundColor: { type: 'string' },
                      },
                    },
                    compactMode: { type: 'boolean' },
                    foregroundColor: { type: 'string' },
                  },
                },
              },
            ],
          },
        },
      },
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].severity).toBe('warning');
    expect(diagnostics[0].message).toContain(
      'Property "banners" is not defined. Did you mean "banner"?'
    );
    expect(diagnostics[0].message).toContain(
      'Available properties: "banner", "compactMode", "foregroundColor".'
    );
    expect(diagnostics[0].message).not.toContain('headline');
  });

  it('uses the registered reference name in property diagnostics', () => {
    const diagnostics = lint("settings('dashboard').themee", {
      runtime: {
        functions: {
          settings: {
            signatures: [
              {
                parameters: [
                  {
                    name: 'kind',
                    schema: { type: 'string', const: 'dashboard' },
                  },
                ],
                returns: { $ref: 'schemas/site-settings' },
              },
            ],
          },
        },
        schemas: {
          'schemas/site-settings': {
            type: 'object',
            properties: {
              theme: {
                type: 'object',
                properties: { colors: { type: 'object' } },
              },
            },
            additionalProperties: false,
          },
        },
      },
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].severity).toBe('error');
    expect(diagnostics[0].message).toContain(
      'Property "themee" is not defined in schema "schemas/site-settings".'
    );
    expect(diagnostics[0].message).toContain('Did you mean "theme"?');
    expect(diagnostics[0].message).not.toContain('colors');
  });

  it.each([
    ['banners', 'Property "banners" is not defined in schema "page-settings".'],
    [
      'banner',
      'Property "banner" is only defined for some variants of schema "page-settings".',
    ],
  ])(
    'distinguishes missing and partially defined properties: %s',
    (property, message) => {
      const diagnostics = lint(`settings.${property}`, {
        runtime: {
          globals: { settings: { $ref: 'page-settings' } },
          schemas: {
            'page-settings': {
              oneOf: [
                { type: 'object', properties: { banner: { type: 'string' } } },
                { type: 'object', properties: { theme: { type: 'string' } } },
              ],
            },
          },
        },
      });

      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toMatchObject({ severity: 'warning' });
      expect(diagnostics[0].message).toContain(message);
    }
  );

  it.each([
    { type: 'object', additionalProperties: true },
    { type: 'object', additionalProperties: { type: 'string' } },
    {
      type: 'object',
      patternProperties: { '^custom_': { type: 'string' } },
      additionalProperties: false,
    },
  ] as const)('recognizes explicit dynamic property support: %j', (schema) => {
    expect(
      lint('settings.custom_label', {
        runtime: { globals: { settings: schema } },
      })
    ).toHaveLength(0);

    const diagnostics = lint('settings.custom_label', {
      runtime: {
        globals: {
          settings: {
            oneOf: [
              schema,
              {
                type: 'object',
                properties: { banner: { type: 'string' } },
                additionalProperties: false,
              },
            ],
          },
        },
      },
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ severity: 'warning' });
    expect(diagnostics[0].message).toContain(
      'Property "custom_label" is only defined for some variants.'
    );
  });

  it('says when a property is missing only because the value can be null', () => {
    expect(
      lint('maybeUser.id', {
        runtime: {
          globals: {
            maybeUser: {
              oneOf: [
                {
                  type: 'object',
                  properties: { id: { type: 'integer' } },
                  required: ['id'],
                  additionalProperties: false,
                },
                { type: 'null' },
              ],
            },
          },
        },
      })
    ).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining(
          'Property "id" is only defined for some variants (the value can be null).'
        ),
      })
    );
  });

  it('does not blame null when another variant also lacks the property', () => {
    expect(lint('choice.name', { runtime })).not.toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining('(the value can be null)'),
      })
    );
  });

  it('does not duplicate used-before-declaration diagnostics', () => {
    const diagnostics = lint("val a = foo; val foo = 'x'; a", { runtime });

    expect(
      diagnostics.filter((diagnostic) =>
        diagnostic.message.includes('used before declaration')
      )
    ).toHaveLength(1);
    expect(
      diagnostics.some((diagnostic) =>
        diagnostic.message.includes('Unknown symbol')
      )
    ).toBe(false);
  });

  it('checks inferred argument types without requiring literals', () => {
    const diagnostics = lint('lookup(text)', {
      runtime: {
        ...runtime,
        globals: { ...runtime.globals, text: { type: 'string' } },
      },
    });

    expect(
      diagnostics.some((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toBe(true);
  });

  it('lists and truncates parameter values when no overload matches', () => {
    const names = [
      'first',
      'second',
      'third',
      'fourth',
      'fifth',
      'sixth',
      'seventh',
      'eighth',
      'ninth',
      'tenth',
      'eleventh',
      'twelfth',
    ];
    const diagnostics = lint("lookup('unknown')", {
      runtime: {
        functions: {
          lookup: {
            signatures: names.map((name) => ({
              parameters: [{ name: 'name', schema: { const: name } }],
              returns: true,
            })),
          },
        },
      },
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain(
      'any of the available values (12): "first", "second", "third" (+9 more)'
    );
  });

  it('validates arguments in every part of an if expression', () => {
    const diagnostics = lint(
      "if(lookup('first') != null) lookup('second') else lookup('third')",
      { runtime }
    );

    expect(
      diagnostics.filter((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toHaveLength(3);
  });

  it('accepts valid arguments in every part of an if expression', () => {
    expect(
      lint('if(lookup(1) != null) lookup(2) else lookup(3)', { runtime })
    ).toHaveLength(0);
  });

  it('preserves local schema reference roots through chained access', () => {
    const diagnostics = lint('acceptInteger(user.child.name)', {
      runtime: {
        globals: {
          user: {
            type: 'object',
            definitions: {
              Child: {
                type: 'object',
                properties: { name: { type: 'string' } },
              },
            },
            properties: { child: { $ref: '#/definitions/Child' } },
          },
        },
        functions: {
          acceptInteger: {
            signatures: [
              { parameters: [{ schema: { type: 'integer' } }], returns: true },
            ],
          },
        },
      },
    });

    expect(
      diagnostics.some((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toBe(true);
  });

  it('rejects contradictory allOf schemas during compatibility checks', () => {
    const diagnostics = lint('acceptString(value)', {
      runtime: {
        globals: {
          value: { allOf: [{ type: 'number' }, { type: 'string' }] },
        },
        functions: {
          acceptString: {
            signatures: [
              {
                parameters: [{ schema: { type: 'string' } }],
                returns: true,
              },
            ],
          },
        },
      },
    });

    expect(
      diagnostics.some((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toBe(true);
  });

  it('resolves parameter-local references against each parameter schema', () => {
    const diagnostics = lint('accept(text, text)', {
      runtime: {
        globals: { text: { type: 'string' } },
        functions: {
          accept: {
            signatures: [
              {
                parameters: [
                  {
                    schema: {
                      $ref: '#/definitions/Text',
                      definitions: { Text: { type: 'string' } },
                    },
                  },
                  {
                    schema: {
                      $ref: '#/definitions/Count',
                      definitions: { Count: { type: 'integer' } },
                    },
                  },
                ],
                returns: true,
              },
            ],
          },
        },
      },
    });

    expect(
      diagnostics.filter((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toHaveLength(1);
  });

  it('checks non-literal const, enum, object, required, and item constraints', () => {
    const options = {
      runtime: {
        globals: {
          constValue: { const: 'actual' },
          enumValue: { enum: ['actual'] },
          objectValue: {
            type: 'object',
            properties: { id: { type: 'string' } },
          },
          itemsValue: { type: 'array', items: { type: 'string' } },
        },
        functions: {
          acceptConst: {
            signatures: [
              {
                parameters: [{ schema: { const: 'expected' } }],
                returns: true,
              },
            ],
          },
          acceptEnum: {
            signatures: [
              {
                parameters: [{ schema: { enum: ['expected'] } }],
                returns: true,
              },
            ],
          },
          acceptObject: {
            signatures: [
              {
                parameters: [
                  {
                    schema: {
                      type: 'object',
                      properties: { id: { type: 'string' } },
                      required: ['name'],
                    },
                  },
                ],
                returns: true,
              },
            ],
          },
          acceptItems: {
            signatures: [
              {
                parameters: [
                  { schema: { type: 'array', items: { type: 'integer' } } },
                ],
                returns: true,
              },
            ],
          },
        },
      },
    } as const;
    for (const expression of [
      'acceptConst(constValue)',
      'acceptEnum(enumValue)',
      'acceptObject(objectValue)',
      'acceptItems(itemsValue)',
    ]) {
      expect(
        lint(expression, options).filter((diagnostic) =>
          diagnostic.message.includes('Type mismatch: argument')
        ),
        expression
      ).toHaveLength(1);
    }
  });

  it('preserves allOf alternatives and merged object properties', () => {
    const options = {
      runtime: {
        globals: {
          value: {
            allOf: [
              {
                oneOf: [
                  { type: 'object', properties: { name: { type: 'string' } } },
                  { type: 'object', properties: { id: { type: 'integer' } } },
                ],
              },
              {
                type: 'object',
                properties: { common: { type: 'boolean' } },
              },
            ],
            additionalProperties: false,
          },
        },
      },
    } as const;
    const commonDiagnostics = lint('value.common', options);
    const nameDiagnostics = lint('value.name', options);
    const idDiagnostics = lint('value.id', options);

    expect(
      commonDiagnostics.filter(
        (diagnostic) =>
          diagnostic.message.includes('is not defined') ||
          diagnostic.message.includes('is only defined for some variants')
      )
    ).toHaveLength(0);
    expect(
      nameDiagnostics.filter((diagnostic) =>
        diagnostic.message.includes('is not defined')
      )
    ).toHaveLength(0);
    expect(
      nameDiagnostics.filter((diagnostic) =>
        diagnostic.message.includes('is only defined for some variants')
      )
    ).toHaveLength(1);
    expect(
      idDiagnostics.filter((diagnostic) =>
        diagnostic.message.includes('is not defined')
      )
    ).toHaveLength(0);
    expect(
      idDiagnostics.filter((diagnostic) =>
        diagnostic.message.includes('is only defined for some variants')
      )
    ).toHaveLength(1);
  });

  it('infers quoted object keys and requires present non-literal properties', () => {
    const options = {
      runtime: {
        globals: { text: { type: 'string' } },
        functions: {
          acceptInteger: {
            signatures: [
              {
                parameters: [
                  {
                    schema: {
                      type: 'object',
                      properties: { id: { type: 'integer' } },
                    },
                  },
                ],
                returns: true,
              },
            ],
          },
          acceptRequired: {
            signatures: [
              {
                parameters: [
                  {
                    schema: {
                      type: 'object',
                      properties: { id: { type: 'string' } },
                      required: ['id'],
                    },
                  },
                ],
                returns: true,
              },
            ],
          },
        },
      },
    } as const;

    expect(lint("acceptInteger({'id': text})", options)).toHaveLength(1);
    expect(lint("acceptRequired({'id': text})", options)).toHaveLength(0);
    const missingRequiredProperty = lint('acceptRequired({})', options);
    expect(
      missingRequiredProperty.some((diagnostic) =>
        diagnostic.message.includes('Property "id" is missing from type')
      )
    ).toBe(true);
  });

  it('rejects broad schemas for const and enum parameters', () => {
    const options = {
      runtime: {
        globals: { text: { type: 'string' } },
        functions: {
          acceptConst: {
            signatures: [
              { parameters: [{ schema: { const: 'x' } }], returns: true },
            ],
          },
          acceptEnum: {
            signatures: [
              { parameters: [{ schema: { enum: ['x'] } }], returns: true },
            ],
          },
        },
      },
    } as const;

    expect(lint('acceptConst(text)', options)).toHaveLength(1);
    expect(lint('acceptEnum(text)', options)).toHaveLength(1);
  });

  it('checks pattern properties and typed additional properties', () => {
    const options = {
      runtime: {
        globals: { text: { type: 'string' } },
        functions: {
          acceptPattern: {
            signatures: [
              {
                parameters: [
                  {
                    schema: {
                      type: 'object',
                      patternProperties: { '^x-': { type: 'string' } },
                      additionalProperties: false,
                    },
                  },
                ],
                returns: true,
              },
            ],
          },
          acceptTyped: {
            signatures: [
              {
                parameters: [
                  {
                    schema: {
                      type: 'object',
                      additionalProperties: { type: 'integer' },
                    },
                  },
                ],
                returns: true,
              },
            ],
          },
        },
      },
    } as const;

    expect(lint("acceptPattern({'x-id': text})", options)).toHaveLength(0);
    expect(lint("acceptTyped({'count': 'x'})", options)).toHaveLength(1);
  });

  it('requires properties to satisfy every matching pattern', () => {
    const diagnostics = lint('acceptInteger(value.x)', {
      runtime: {
        globals: {
          value: {
            type: 'object',
            patternProperties: {
              '^x': { type: 'integer' },
              x$: { type: 'string' },
            },
          },
        },
        functions: {
          acceptInteger: {
            signatures: [
              { parameters: [{ schema: { type: 'integer' } }], returns: true },
            ],
          },
        },
      },
    });

    expect(
      diagnostics.some((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toBe(true);
  });

  it('enforces pattern constraints alongside explicit properties', () => {
    const diagnostics = lint('acceptString(value.name)', {
      runtime: {
        globals: {
          value: {
            type: 'object',
            properties: { name: { type: 'string' } },
            patternProperties: { '^name$': { type: 'integer' } },
          },
        },
        functions: {
          acceptString: {
            signatures: [
              { parameters: [{ schema: { type: 'string' } }], returns: true },
            ],
          },
        },
      },
    });

    expect(
      diagnostics.some((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toBe(true);
  });

  it('does not treat unrestricted extra properties as compatible', () => {
    const closedDiagnostics = lint('acceptClosed(open)', {
      runtime: {
        globals: {
          open: { type: 'object', additionalProperties: true },
        },
        functions: {
          acceptClosed: {
            signatures: [
              {
                parameters: [
                  { schema: { type: 'object', additionalProperties: false } },
                ],
                returns: true,
              },
            ],
          },
        },
      },
    });
    expect(
      closedDiagnostics.filter((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toHaveLength(1);

    const typedDiagnostics = lint('acceptTyped(open)', {
      runtime: {
        globals: {
          open: { type: 'object', additionalProperties: true },
        },
        functions: {
          acceptTyped: {
            signatures: [
              {
                parameters: [
                  {
                    schema: {
                      type: 'object',
                      additionalProperties: { type: 'string' },
                    },
                  },
                ],
                returns: true,
              },
            ],
          },
        },
      },
    });
    expect(
      typedDiagnostics.filter((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toHaveLength(1);
  });

  it('keeps branch-specific additional property constraints in allOf', () => {
    const patternPropertyDiagnostics = lint('acceptPatternProperty(source)', {
      runtime: {
        globals: {
          source: {
            type: 'object',
            patternProperties: { '^x': { type: 'string' } },
          },
        },
        functions: {
          acceptPatternProperty: {
            signatures: [
              {
                parameters: [
                  {
                    schema: {
                      type: 'object',
                      properties: { x: { type: 'integer' } },
                    },
                  },
                ],
                returns: true,
              },
            ],
          },
        },
      },
    });
    expect(
      patternPropertyDiagnostics.filter((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toHaveLength(1);

    const extraDiagnostics = lint('acceptExtra(source)', {
      runtime: {
        globals: {
          source: {
            type: 'object',
            additionalProperties: { type: 'string' },
          },
        },
        functions: {
          acceptExtra: {
            signatures: [
              {
                parameters: [
                  {
                    schema: {
                      type: 'object',
                      properties: { x: { type: 'integer' } },
                    },
                  },
                ],
                returns: true,
              },
            ],
          },
        },
      },
    });
    expect(
      extraDiagnostics.filter((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toHaveLength(1);

    const closedDiagnostics = lint('closedValue.extra', {
      runtime: {
        globals: {
          closedValue: {
            allOf: [
              { additionalProperties: false },
              {
                type: 'object',
                properties: { extra: { type: 'integer' } },
              },
            ],
          },
        },
      },
    });
    expect(
      closedDiagnostics.filter((diagnostic) =>
        diagnostic.message.includes('is not defined')
      )
    ).toHaveLength(1);

    const typedDiagnostics = lint('acceptInteger(typedValue.extra)', {
      runtime: {
        globals: {
          typedValue: {
            allOf: [
              { additionalProperties: { type: 'string' } },
              {
                type: 'object',
                properties: { extra: { type: 'integer' } },
              },
            ],
          },
        },
        functions: {
          acceptInteger: {
            signatures: [
              {
                parameters: [{ schema: { type: 'integer' } }],
                returns: true,
              },
            ],
          },
        },
      },
    });
    expect(
      typedDiagnostics.filter((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toHaveLength(1);
  });

  it('checks source pattern properties against target patterns', () => {
    const diagnostics = lint('accept(source)', {
      runtime: {
        globals: {
          source: {
            type: 'object',
            patternProperties: { '^x': { type: 'string' } },
          },
        },
        functions: {
          accept: {
            signatures: [
              {
                parameters: [
                  {
                    schema: {
                      type: 'object',
                      patternProperties: { '^x': { type: 'integer' } },
                    },
                  },
                ],
                returns: true,
              },
            ],
          },
        },
      },
    });

    expect(
      diagnostics.some((diagnostic) =>
        diagnostic.message.includes('Type mismatch: argument')
      )
    ).toBe(true);
  });

  it('filters impossible enum members from allOf intersections', () => {
    const diagnostics = lint('accept(value)', {
      runtime: {
        globals: {
          value: {
            allOf: [{ enum: ['valid', 1] }, { type: 'string' }],
          },
        },
        functions: {
          accept: {
            signatures: [
              { parameters: [{ schema: { enum: ['valid'] } }], returns: true },
            ],
          },
        },
      },
    });

    expect(diagnostics).toHaveLength(0);
  });

  it('keeps the character after a backslash in object literal keys', () => {
    const diagnostics = lint("accept({'a\\nb': 1})", {
      runtime: {
        functions: {
          accept: {
            signatures: [
              {
                parameters: [
                  {
                    schema: {
                      type: 'object',
                      properties: { anb: { type: 'integer' } },
                      required: ['anb'],
                    },
                  },
                ],
                returns: true,
              },
            ],
          },
        },
      },
    });

    expect(diagnostics).toHaveLength(0);
  });

  it('preserves required, items, and repeated const constraints in allOf', () => {
    const options = {
      runtime: {
        globals: {
          requiredValue: {
            allOf: [
              { required: ['id'] },
              { type: 'object', properties: { id: { type: 'string' } } },
            ],
          },
          itemsValue: {
            allOf: [{ items: { type: 'string' } }, { type: 'array' }],
          },
          constValue: { allOf: [{ const: 'x' }, { const: 'x' }] },
        },
        functions: {
          acceptRequired: {
            signatures: [
              {
                parameters: [
                  {
                    schema: {
                      type: 'object',
                      properties: { id: { type: 'string' } },
                      required: ['id'],
                    },
                  },
                ],
                returns: true,
              },
            ],
          },
          acceptItems: {
            signatures: [
              {
                parameters: [
                  { schema: { type: 'array', items: { type: 'integer' } } },
                ],
                returns: true,
              },
            ],
          },
          acceptConst: {
            signatures: [
              { parameters: [{ schema: { const: 'y' } }], returns: true },
            ],
          },
        },
      },
    } as const;

    expect(lint('acceptRequired(requiredValue)', options)).toHaveLength(0);
    expect(lint('acceptItems(itemsValue)', options)).toHaveLength(1);
    expect(lint('acceptConst(constValue)', options)).toHaveLength(1);
  });

  const primitiveTypes = [
    'string',
    'number',
    'integer',
    'boolean',
    'array',
    'null',
  ] as const;

  it.each(primitiveTypes)(
    'rejects property access on a function returning %s',
    (type) => {
      const diagnostics = lint("lookup('name').arbitrary", {
        runtime: {
          functions: {
            lookup: {
              signatures: [
                {
                  parameters: [{ name: 'name', schema: { type: 'string' } }],
                  returns: { type },
                },
              ],
            },
          },
        },
      });

      expect(
        diagnostics.some((diagnostic) =>
          diagnostic.message.includes('Property "arbitrary" is not defined')
        )
      ).toBe(true);
    }
  );

  it.each(primitiveTypes)(
    'rejects property access on a global of type %s',
    (type) => {
      const diagnostics = lint('value.arbitrary', {
        runtime: { globals: { value: { type } } },
      });

      expect(
        diagnostics.some((diagnostic) =>
          diagnostic.message.includes('Property "arbitrary" is not defined')
        )
      ).toBe(true);
    }
  );

  it('rejects property access on a function returning multiple types when none of them is an object', () => {
    const diagnostics = lint("lookup('name').arbitrary", {
      runtime: {
        functions: {
          lookup: {
            signatures: [
              {
                parameters: [{ name: 'name', schema: { type: 'string' } }],
                returns: { type: ['integer', 'null'] },
              },
            ],
          },
        },
      },
    });

    expect(
      diagnostics.some((diagnostic) =>
        diagnostic.message.includes('Property "arbitrary" is not defined')
      )
    ).toBe(true);
  });

  it('rejects property access on a global with multiple types when none of them is an object', () => {
    const diagnostics = lint('value.arbitrary', {
      runtime: { globals: { value: { type: ['integer', 'null'] } } },
    });

    expect(
      diagnostics.some((diagnostic) =>
        diagnostic.message.includes('Property "arbitrary" is not defined')
      )
    ).toBe(true);
  });

  it.each([
    ["'actual'", 'argument "actual"'],
    ['1', 'argument 1'],
    ['1.5', 'argument 1.5'],
    ['true', 'argument true'],
    ['null', 'argument null'],
    ["{'key': 'value'}", "argument of type '{ key: string }'"],
    ['[1]', "argument of type 'integer[]'"],
  ])(
    'describes the passed literal %s in mismatch diagnostics',
    (literal, expected) => {
      const diagnostics = lint(`accept(${literal})`, {
        runtime: {
          functions: {
            accept: {
              signatures: [
                {
                  parameters: [{ schema: { const: 'expected' } }],
                  returns: true,
                },
              ],
            },
          },
        },
      });

      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0].message).toContain(expected);
    }
  );

  it('checks object members, deprecation, arguments, methods, and access ranges', () => {
    const deprecated = lint('user.name', { runtime });
    const unknownProperty = lint('user.missing', { runtime });
    const mismatch = lint("lookup('x')", { runtime });
    const method = lint("'abc'.length()", { runtime });
    expect(deprecated.some((d) => d.message.includes('use displayName'))).toBe(
      true
    );
    expect(
      unknownProperty.find((d) => d.message.includes('is not defined'))
    ).toMatchObject({ from: 4, to: 12 });
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0].message).toContain(
      'Type mismatch: argument "x" is not assignable to parameter of type \'integer\''
    );
    expect(method.some((d) => d.message.includes('Invalid method'))).toBe(
      false
    );
    expect(
      [...deprecated, ...unknownProperty, ...mismatch, ...method].every(
        (d) => d.from >= 0 && d.to >= d.from
      )
    ).toBe(true);
  });

  it('validates arithmetic with an empty runtime', () => {
    expect(
      lint('true + false').some((diagnostic) =>
        diagnostic.message.includes("Operator '+' cannot be applied")
      )
    ).toBe(true);
  });

  it('preserves integer addition, subtraction, and multiplication for integer parameters', () => {
    expect(
      lint(
        "val text = 'sample'; substr(text, text.length() - 3)",
        integerSubstrOptions
      )
    ).toEqual([]);
    expect(
      lint(
        "val text = 'sample'; substr(text, text.length() + 3)",
        integerSubstrOptions
      )
    ).toEqual([]);
    expect(
      lint(
        "val text = 'sample'; substr(text, text.length() * 3)",
        integerSubstrOptions
      )
    ).toEqual([]);
    expect(
      lint("substr('sample', 2 + 3 * 4 - 1)", integerSubstrOptions)
    ).toEqual([]);
  });

  it('rejects fractional results and division for integer parameters', () => {
    for (const operator of ['-', '+', '*', '/']) {
      const fractionalStart = lint(
        `val text = 'sample'; substr(text, text.length() ${operator} 3.5)`,
        integerSubstrOptions
      );
      expect(fractionalStart).toHaveLength(1);
      expect(fractionalStart[0].message).toContain(
        'not assignable to parameter of type \'integer\''
      );
    }

    const dividedStart = lint(
      "val text = 'sample'; substr(text, text.length() / 3)",
      integerSubstrOptions
    );
    expect(dividedStart).toHaveLength(1);
    expect(dividedStart[0].message).toContain(
      'not assignable to parameter of type \'integer\''
    );
  });

  it('rejects a high-precision fractional literal for an integer parameter', () => {
    const diagnostics = lint(
      "val text = 'sample'; substr(text, text.length() - 1.00000000000000001)",
      integerSubstrOptions
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain(
      'not assignable to parameter of type \'integer\''
    );
  });

  it.each(['possibleNumber - 1', '-possibleNumber', '-possibleNumber - 1'])(
    'does not preserve integer type with an unconstrained alternative in %s',
    (expression) => {
      const diagnostics = lint(
        `substr('sample', ${expression})`,
        possibleNumberSubstrOptions
      );

      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0].message).toContain(
        'not assignable to parameter of type \'integer\''
      );
    }
  );

  it('rejects a negated number or string for an integer parameter', () => {
    expect(
      lint("substr('sample', -(x + 1))", {
        runtime: {
          ...integerSubstrOptions.runtime,
          globals: { x: { anyOf: [{ type: 'integer' }, {}] } },
        },
      })
    ).toEqual([
      expect.objectContaining({
        message:
          "Type mismatch: argument of type 'number' is not assignable to parameter of type 'integer'.",
      }),
    ]);
  });

  it('preserves the integer type when negating a known integer result', () => {
    expect(
      lint("substr('sample', -(x + 1))", {
        runtime: {
          ...integerSubstrOptions.runtime,
          globals: { x: { type: 'integer' } },
        },
      })
    ).toEqual([]);
  });

  it.each(['-idx', '-settings.start', '-null'])(
    'infers integer when negating an integer or null in %s',
    (expression) => {
      const options = {
        runtime: {
          ...integerSubstrOptions.runtime,
          globals: {
            idx: { type: 'integer', nullable: true },
            settings: {
              type: 'object',
              properties: { start: { type: 'integer' } },
            },
          },
        },
      } as const;
      expect(lint(`substr('sample', ${expression})`, options)).toEqual([]);
      expect(lint(`substr(${expression}, 0)`, options)).toEqual([
        expect.objectContaining({
          message:
            "Type mismatch: argument of type 'integer' is not assignable to parameter of type 'string'.",
        }),
      ]);
    }
  );

  it.each([
    ['numeric(possibleNumber + 1 - 1)', 'number | string'],
    ['numeric((possibleNumber + 1) - 1)', 'number | string'],
    ["numeric(selector + '!' - 1)", 'string'],
    ["numeric((selector + '!') - 1)", 'string'],
  ])(
    'rejects subtraction when the intermediate result may be a string in %s',
    (source, intermediateType) => {
      const from = source.lastIndexOf('-');
      expect(
        lint(source, {
          runtime: {
            globals: {
              ...possibleNumberSubstrOptions.runtime.globals,
              selector: true,
            },
            functions: {
              numeric: {
                signatures: [
                  { parameters: [{ schema: { type: 'number' } }], returns: true },
                ],
              },
            },
          },
        })
      ).toEqual([
        {
          from,
          to: from + 1,
          severity: 'error',
          message: `Operator '-' cannot be applied to types '${intermediateType}' and 'integer'. Expected both sides to be numbers.`,
        },
      ]);
    }
  );

  it.each([
    ['substr(possibleNumber + 1, 0)', 'string'],
    ["substr('sample', possibleNumber + 1)", 'integer'],
  ])(
    'keeps both numeric and string results possible in %s',
    (expression, parameterType) => {
      expect(lint(expression, possibleNumberSubstrOptions)).toEqual([
        expect.objectContaining({
          message: `Type mismatch: argument of type 'number | string' is not assignable to parameter of type '${parameterType}'.`,
        }),
      ]);
    }
  );

  it.each([
    "y + '2'",
    "'2' + y",
    "y + ('1' + '2')",
    'y + numericText',
    'y + text',
    "y + '1E2147483648'",
    "y + '1.0E2147483649'",
    "y + '1E٢١٤٧٤٨٣٦٤٨'",
  ])(
    'keeps a numeric result possible in %s without accepting it as a number',
    (expression) => {
      expect(
        lint(`numeric(${expression})`, {
          runtime: {
            globals: {
              y: { anyOf: [{ type: 'string' }, true] },
              numericText: { enum: ['!', '2'] },
              text: { type: 'string' },
            },
            functions: {
              numeric: {
                signatures: [
                  { parameters: [{ schema: { type: 'number' } }], returns: true },
                ],
              },
            },
          },
        })
      ).toEqual([
        expect.objectContaining({
          message:
            "Type mismatch: argument of type 'number | string' is not assignable to parameter of type 'number'.",
        }),
      ]);
    }
  );

  it.each(["y + 'p2'", "y + ('p' + '2')"])(
    'infers a string for the nondecimal concatenation %s',
    (expression) => {
      expect(
        lint(`substr(${expression}, 0)`, {
          runtime: {
            ...integerSubstrOptions.runtime,
            globals: { y: { anyOf: [{ type: 'string' }, true] } },
          },
        })
      ).toEqual([]);
    }
  );

  it.each([
    "y + '1E2147483649'",
    "'1E2147483649' + y",
    "y + '1.2E-2147483647'",
    "y + '1E٢١٤٧٤٨٣٦٤٩'",
  ])('infers a string when the decimal scale overflows in %s', (expression) => {
    expect(
      lint(`substr(${expression}, 0)`, {
        runtime: {
          ...integerSubstrOptions.runtime,
          globals: { y: { anyOf: [{ type: 'string' }, true] } },
        },
      })
    ).toEqual([]);
  });

  it.each(["2 + '2'", "'2' + 2"])(
    'rejects known mixed operand types in %s',
    (expression) => {
      expect(lint(expression)).toEqual([
        expect.objectContaining({
          message: expect.stringContaining("Operator '+' cannot be applied"),
        }),
      ]);
    }
  );

  it('reports arithmetic applied to booleans on either side', () => {
    for (const expression of ['true + false', 'true + 1', '1 + false']) {
      const diagnostics = lint(expression, { runtime });
      expect(
        diagnostics.some((diagnostic) =>
          diagnostic.message.includes("Operator '+' cannot be applied")
        )
      ).toBe(true);
    }

    for (const [expression, operator] of [
      ['true - 1', '-'],
      ['1 - false', '-'],
      ['true * 2', '*'],
      ['2 * false', '*'],
      ['true / 2', '/'],
      ['2 / false', '/'],
    ] as const) {
      const diagnostics = lint(expression, { runtime });
      expect(
        diagnostics.some((diagnostic) =>
          diagnostic.message.includes(
            `Operator '${operator}' cannot be applied`
          )
        )
      ).toBe(true);
    }
  });

  describe('arithmetic with function values', () => {
    const sketch = {
      signatures: [{ parameters: [], returns: { type: 'integer' } }],
    } as const;
    const arithmeticRuntime = {
      globals: {
        callbacks: {
          type: 'object',
          properties: { callback: { $ref: 'Callback' } },
          required: ['callback'],
        },
        unknownValue: true,
      },
      schemas: { Callback: { callable: sketch } },
      functions: { sketch },
    } as const;
    const options = { runtime: arithmeticRuntime };

    it.each([
      ['sketch - sketch', '-'],
      ['sketch + sketch', '+'],
      ['sketch * 2', '*'],
      ['2 / sketch', '/'],
      ['sketch - unknownValue', '-'],
      ['val draw = sketch; draw - 2', '-'],
      ['val identity = x -> x; identity + 2', '+'],
      ['callbacks.callback - 2', '-'],
      ['-sketch', '-'],
    ])('rejects %s', (source, operator) => {
      const diagnostics = lint(source, options).filter(
        (diagnostic) => diagnostic.severity === 'error'
      );
      const from = source.lastIndexOf(operator);
      expect(diagnostics).toEqual([
        {
          from,
          to: from + 1,
          severity: 'error',
          message: `Operator '${operator}' cannot be applied to a function value.`,
        },
      ]);
    });

    it.each(['-sketch() + sketch() * 2', 'unknownValue - 2'])(
      'accepts %s',
      (source) => {
        expect(lint(source, options)).toEqual([]);
      }
    );
  });

  it.each([
    ['lookup < lookup', '<'],
    ['lookup <= 1', '<='],
    ['1 > lookup', '>'],
    ['val callback = lookup; callback >= 1', '>='],
    ['1 < 2 < lookup', '<'],
    ['lookup >= null', '>='],
    ['val unset = null; unset < lookup', '<'],
  ])('rejects ordering on a function value in %s', (source, operator) => {
    const from = source.lastIndexOf(operator);
    expect(lint(source, { runtime })).toEqual([
      {
        from,
        to: from + operator.length,
        severity: 'error',
        message: `Operator '${operator}' cannot be applied to a function value.`,
      },
    ]);
  });

  it.each(['lookup(1) <= lookup(2)', 'lookup(1) >= null'])(
    'accepts ordering in %s',
    (source) => {
      expect(lint(source, { runtime })).toEqual([]);
    }
  );

  it('rejects logical negation of a function value', () => {
    expect(lint('!lookup', { runtime })).toEqual([
      {
        from: 0,
        to: 1,
        severity: 'error',
        message: "Operator '!' cannot be applied to a function value.",
      },
    ]);
  });

  it.each([
    ['lookup && true', 'lookup'],
    ['true && lookup', 'lookup'],
    ['lookup || false', 'lookup'],
    ['false || lookup', 'lookup'],
    ['null || lookup', 'lookup'],
    ['if (lookup) true else false', 'lookup'],
    ['val callback = lookup; if (callback) true else false', 'callback'],
    [
      'val guard = user.id > 0 && lookup; if (user.id > 0 && guard) true else false',
      'lookup',
    ],
  ])('rejects a function value in a boolean context in %s', (source, name) => {
    const from = source.lastIndexOf(name);
    expect(lint(source, { runtime })).toEqual([
      {
        from,
        to: from + name.length,
        severity: 'error',
        message: 'A function value cannot be used as a boolean condition.',
      },
    ]);
  });

  it.each([
    'lookup == lookup',
    'lookup != lookup',
    'if (lookup == lookup) true else false',
  ])('accepts function equality in %s', (source) => {
    expect(lint(source, { runtime })).toEqual([]);
  });

  it.each([
    'false && lookup',
    'true || lookup',
    'null && lookup',
    'val unset = null; unset && lookup',
    'false && !lookup',
    'true || (lookup < lookup)',
    'if (false) lookup && true else true',
    'if (null) lookup + 1 else true',
    'if (true) true else !lookup',
  ])('skips the unevaluated function operand in %s', (source) => {
    expect(lint(source, { runtime })).toEqual([]);
  });

  it.each([
    'if (flag == null) (if (flag) lookup + 1 else true) else true',
    'val guard = flag && true; if (flag == null && guard) lookup + 1 else true',
  ])('skips the true branch for a value narrowed to null in %s', (source) => {
    const runtimeWithNullableFlag = {
      ...runtime,
      globals: { ...runtime.globals, flag: { type: ['boolean', 'null'] } },
    } as const;
    expect(lint(source, { runtime: runtimeWithNullableFlag })).toEqual([]);
  });

  it.each(['if (maybe) missing else true', 'maybe && missing'])(
    'keeps untyped alternatives reachable in %s',
    (source) => {
      const options = {
        runtime: { globals: { maybe: { oneOf: [{ type: 'null' }, {}] } } },
      } as const;
      expect(lint(source, options)).toEqual([
        expect.objectContaining({ message: 'Unknown symbol "missing".' }),
      ]);
    }
  );

  it.each(['item.detail && lookup', 'if (item.detail) lookup + 1 else true'])(
    'treats a property that must be absent as null in %s',
    (source) => {
      const runtimeWithAbsentDetail = {
        ...runtime,
        globals: {
          ...runtime.globals,
          item: {
            type: 'object',
            properties: { detail: false },
            additionalProperties: false,
          },
        },
      } as const;
      expect(lint(source, { runtime: runtimeWithAbsentDetail })).toEqual([]);
    }
  );

  it('enforces required properties and strict local lambda arity', () => {
    const diagnostics = lint('val f = x -> x; f(1, 2)');
    expect(diagnostics.some((d) => d.message.includes('arity'))).toBe(true);

    const userSchema = {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        name: { type: 'string' },
      },
      required: ['id', 'name'],
    } as const;
    const missingRequiredProperty = lint("acceptUser({'id': 1})", {
      runtime: {
        functions: {
          acceptUser: {
            signatures: [
              { parameters: [{ schema: userSchema }], returns: true },
            ],
          },
        },
      },
    });
    expect(
      missingRequiredProperty.some((d) =>
        d.message.includes('Property "name" is missing from type')
      )
    ).toBe(true);
  });
});
