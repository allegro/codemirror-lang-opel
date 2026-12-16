import { describe, expect, it, vi } from 'vitest';
import { Compartment, EditorState } from '@codemirror/state';
import type { Extension, TransactionSpec } from '@codemirror/state';
import { CompletionContext } from '@codemirror/autocomplete';
import type { CompletionSource } from '@codemirror/autocomplete';
import type { EditorView } from '@codemirror/view';
import { opel, opelExtensions, opelLanguage, opelLinter } from '../../src';
import type { OpelRuntime } from '../../src';
import { createOpelLanguageSupport } from '../../src/language';
import { createOpelLintSource } from '../../src/linter';
import { createRuntimeContext } from '../../src/runtime';
import { geometryRuntime } from '../support/geometry-runtime';

function prepare(input: string, extensions: Extension = opel()) {
  const pos = input.indexOf('│');
  const state = EditorState.create({
    doc: input.replace('│', ''),
    selection: { anchor: pos < 0 ? input.length : pos },
    extensions,
  });
  return state;
}

function completeState(state: EditorState) {
  const pos = state.selection.main.head;
  const [source] = state.languageDataAt<CompletionSource>('autocomplete', pos);
  const context = new CompletionContext(state, pos, true);
  return source(context);
}

async function complete(input: string, extensions?: Extension) {
  return completeState(prepare(input, extensions));
}

async function labels(input: string, extensions?: Extension) {
  return (await complete(input, extensions))?.options.map(({ label }) => label);
}

async function applyCompletion(state: EditorState, name: string) {
  const result = await completeState(state);
  const option = result?.options.find(({ label }) => label === name);
  if (!result || typeof option?.apply !== 'function') {
    throw new Error(`Expected an apply function for ${name}`);
  }
  let updated = state;
  option.apply(
    {
      state,
      dispatch: (spec: TransactionSpec) => {
        updated = state.update(spec).state;
      },
    } as EditorView,
    option,
    result.from,
    result.to ?? state.selection.main.head
  );
  return updated;
}

describe('autocomplete context awareness', () => {
  it('suggests keywords and declared variables in normal expression context', async () => {
    const result = await complete(`val user = 'alice';
us`);

    expect(result).not.toBeNull();
    expect(result?.options.some((option) => option.label === 'if')).toBe(true);
    expect(result?.options.some((option) => option.label === 'user')).toBe(
      true
    );
  });

  it('omits a variable that matches the whole identifier under the caret', async () => {
    const options = await labels(
      'val context = 1; val continuation = 2; con│text'
    );
    expect(options).not.toContain('context');
    expect(options).toContain('continuation');
  });

  it('does not suggest global completions after dot access', async () => {
    const result = await complete(`val user = 'alice';
user.`);

    expect(result).not.toBeNull();
    expect(result?.options).toHaveLength(0);
  });

  it('does not suggest global completions while typing after dot access', async () => {
    const result = await complete(`val user = 'alice';
user.na`);

    expect(result).not.toBeNull();
    expect(result?.options).toHaveLength(0);
  });

  it.each(['data[│]', 'data[ind│]', 'data[│'])(
    'suggests names inside bracket access at %s',
    async (access) => {
      expect(await labels(`val index = 1; ${access}`)).toContain('index');
    }
  );

  it('suggests parameters and local declarations inside a lambda body', async () => {
    const single = await complete('item -> it│');
    expect(single?.options.find(({ label }) => label === 'item')).toEqual({
      label: 'item',
      type: 'variable',
      detail: 'unknown',
    });
    const multiple = await complete('(item, index) -> { val local = 1; │ }');
    expect(multiple?.options).toEqual(
      expect.arrayContaining([
        { label: 'item', type: 'variable', detail: 'unknown' },
        { label: 'index', type: 'variable', detail: 'unknown' },
        { label: 'local', type: 'variable', detail: 'integer' },
      ])
    );
  });

  it('excludes parameters from sibling lambdas', async () => {
    const sibling = await labels('val f = item -> item; other -> it│');
    expect(sibling).toEqual(expect.arrayContaining(['f', 'other']));
    expect(sibling).not.toContain('item');
  });

  it('suggests val names only after their initializers', async () => {
    const initializer = await labels('val pick = it│; val item = 1; pick');
    expect(initializer).not.toContain('item');
    expect(initializer).not.toContain('pick');
    expect(await labels('val item = 1; │')).toContain('item');
    expect(await labels('val item = it│')).not.toContain('item');
    expect(await labels('val item = 1 val next = item; │')).toEqual(
      expect.arrayContaining(['item', 'next'])
    );
  });

  it('suggests locals and parameters inside an unfinished if branch', async () => {
    expect(
      await labels('val local = 1; item -> if (item != null) lo│')
    ).toEqual(expect.arrayContaining(['local', 'item']));
  });

  it('suggests locals and parameters inside an unreachable else branch', async () => {
    expect(await labels('val local = 1; item -> if (true) 0 else │')).toEqual(
      expect.arrayContaining(['local', 'item'])
    );
  });

  it('provides OPEL suggestions alongside the editor’s own suggestions', async () => {
    const ownSource: CompletionSource = ({ pos }) => ({
      from: pos,
      options: [{ label: 'custom' }],
    });
    const state = prepare('│', [
      opel(),
      opelLanguage.data.of({ autocomplete: ownSource }),
    ]);
    const sources = state.languageDataAt<CompletionSource>('autocomplete', 0);
    expect(sources).toHaveLength(2);
    const context = new CompletionContext(state, 0, true);
    const results = await Promise.all(sources.map((source) => source(context)));
    const suggestions = results.flatMap(
      (result) => result?.options.map(({ label }) => label) ?? []
    );
    expect(suggestions).toEqual(expect.arrayContaining(['if', 'custom']));
  });
});

describe('runtime name completions', () => {
  it('suggests globals with opel(options) and prefers a local with the same name', async () => {
    const support = opel({ runtime: geometryRuntime });
    expect(await labels('axi│', support)).toContain('axisScale');
    const result = await complete('val axisScale = 1; axi│', support);
    expect(
      result?.options.filter(({ label }) => label === 'axisScale')
    ).toEqual([{ label: 'axisScale', type: 'variable', detail: 'integer' }]);
  });

  it.each([
    ['val item = selector; it│', 'unknown'],
    ['val item = sketch(1); it│', 'null | object'],
    ['val item = sketch(1); if (item != null) it│ else null', 'object'],
    ['val item = record.note; it│', 'null | string'],
  ])('shows the inferred local type at %s', async (input, detail) => {
    const extensions = opel({
      runtime: {
        ...geometryRuntime,
        globals: {
          ...geometryRuntime.globals,
          record: {
            properties: { note: { $ref: '#/$defs/Note' } },
            $defs: { Note: { type: 'string' } },
          },
        },
      },
    });
    const result = await complete(input, extensions);
    expect(result?.options.find(({ label }) => label === 'item')).toEqual({
      label: 'item',
      type: 'variable',
      detail,
    });
  });

  it.each([
    { label: 'lint enabled', enableLinter: true },
    { label: 'lint disabled', enableLinter: false },
  ])(
    'updates the source when a runtime is replaced ($label)',
    async ({ enableLinter }) => {
      const compartment = new Compartment();
      const oldState = prepare(
        'axi│',
        compartment.of(
          opelExtensions({ runtime: geometryRuntime, enableLinter })
        )
      );
      const newState = oldState.update({
        effects: compartment.reconfigure(
          opelExtensions({
            runtime: { globals: { axisAngle: true } },
            enableLinter,
          })
        ),
      }).state;
      const oldResult = await completeState(oldState);
      expect(
        oldResult?.options.find(({ label }) => label === 'axisScale')
      ).toMatchObject({
        type: 'variable',
        detail: 'string',
      });
      const newOptions = (await completeState(newState))?.options;
      expect(
        newOptions?.find(({ label }) => label === 'axisAngle')
      ).toMatchObject({ type: 'variable', detail: 'unknown' });
      expect(newOptions?.map(({ label }) => label)).not.toContain('axisScale');
    }
  );

  it('reads locals independently in editors sharing extensions', async () => {
    const extensions = opelExtensions({ runtime: geometryRuntime });
    const first = prepare('val first = 1; │', extensions);
    const second = prepare('val second = 2; │', extensions);
    for (const [state, local, other] of [
      [first, 'first', 'second'],
      [second, 'second', 'first'],
      [first, 'first', 'second'],
    ] as const) {
      const options = (await completeState(state))?.options.map(
        ({ label }) => label
      );
      expect(options).toEqual(expect.arrayContaining([local, 'axisScale']));
      expect(options).not.toContain(other);
    }
  });

  it.each([
    { name: 'valid', runtime: geometryRuntime, reports: 0, hasGlobal: true },
    {
      name: 'warning',
      runtime: { globals: { axisScale: { description: 1 } } },
      reports: 1,
      hasGlobal: true,
    },
    {
      name: 'rejected',
      runtime: { globals: { axisScale: { $ref: 'missing' } } },
      reports: 1,
      hasGlobal: false,
    },
    { name: 'missing', runtime: undefined, reports: 0, hasGlobal: false },
  ])(
    'validates a $name runtime once per setup across completion requests',
    async (example) => {
      for (const enableLinter of [true, false]) {
        const onRuntimeIssues = vi.fn();
        const extensions = opelExtensions({
          runtime: example.runtime as OpelRuntime | undefined,
          onRuntimeIssues,
          enableLinter,
        });
        const state = prepare('val local = 1; axis│', extensions);
        for (let i = 0; i < 3; i++) {
          const options = (await completeState(state))?.options.map(
            ({ label }) => label
          );
          expect(options).toEqual(expect.arrayContaining(['val', 'local']));
          expect(options?.includes('axisScale')).toBe(example.hasGlobal);
        }
        expect(onRuntimeIssues).toHaveBeenCalledTimes(example.reports);
      }
    }
  );

  it('keeps standalone linting configurable without autocomplete', () => {
    const lint = opelLinter({ runtime: geometryRuntime });
    const state = prepare('axisScale', opelLanguage);
    expect(lint({ state } as EditorView)).toEqual([]);
    expect(state.languageDataAt('autocomplete', 0)).toEqual([]);
  });
});

describe('runtime function completions', () => {
  const runtime = {
    ...geometryRuntime,
    globals: {
      ...geometryRuntime.globals,
      direct: { $ref: 'Alias', description: 'Local description' },
      inherited: { $ref: 'Alias' },
      localRef: {
        $ref: '#/$defs/Local',
        $defs: {
          Local: { type: 'boolean', description: 'Local schema description' },
        },
      },
    },
    schemas: {
      ...geometryRuntime.schemas,
      Alias: { $ref: 'Shape', description: 'Alias description' },
      ShapeList: {
        $ref: '#/$defs/Entries',
        $defs: { Entries: { type: 'array', items: { $ref: 'Shape' } } },
      },
      Shape: {
        ...geometryRuntime.schemas.Shape,
        deprecated: 'Use Vector',
      },
    },
    functions: {
      ...geometryRuntime.functions,
      sketchBatch: {
        signatures: [
          {
            parameters: [{ name: 'shape', schema: { $ref: 'Shape' } }],
            returns: { $ref: 'ShapeList' },
          },
        ],
      },
      sketch: {
        ...geometryRuntime.functions.sketch,
        signatures: [
          ...geometryRuntime.functions.sketch.signatures,
          {
            parameters: [
              { name: 'filled', schema: { type: 'boolean' } },
              { name: 'label', schema: { type: 'string' }, optional: true },
              { schema: { type: 'number' }, optional: true },
            ],
            returns: true,
            deprecated: 'Use a preset number',
          },
        ],
      },
      deprecatedGlobalFunction: {
        deprecated: 'Use sketch',
        signatures: [{ parameters: [], returns: true }],
      },
      deprecatedSignature: {
        signatures: [{ parameters: [], returns: true, deprecated: true }],
      },
      recursiveFunction: {
        signatures: [
          {
            parameters: [],
            returns: {
              $ref: '#/$defs/Tree',
              $defs: {
                Tree: { type: 'array', items: { $ref: '#/$defs/Tree' } },
              },
            },
          },
        ],
      },
    },
  } satisfies OpelRuntime;
  const support = opel({ runtime });

  it('lists each function once with signatures and deprecation information', async () => {
    const options = (await complete('ske│', support))?.options;
    const sketches = options?.filter(({ label }) => label === 'sketch');
    expect(sketches).toHaveLength(1);
    expect(sketches?.[0]).toMatchObject({
      type: 'function',
      info: [
        'sketch(preset: 1 | 2): Shape (null | object)',
        'sketch(description: string): unknown',
        'sketch(filled: boolean, label?: string, [number]): unknown (Deprecated: Use a preset number)',
        'Draws <shape>.',
      ].join('\n'),
    });
    expect(sketches?.[0].detail).toBeUndefined();
    expect(
      options?.find(({ label }) => label === 'deprecatedGlobalFunction')
    ).toMatchObject({
      detail: 'Deprecated',
      info: 'deprecatedGlobalFunction(): unknown\nDeprecated: Use sketch',
    });
    expect(
      options?.find(({ label }) => label === 'deprecatedSignature')
    ).toMatchObject({
      detail: 'Deprecated',
      info: 'deprecatedSignature(): unknown (Deprecated)',
    });
  });

  it('resolves the base type of a named return through a local reference', async () => {
    const options = (await complete('sketchB│', support))?.options;
    expect(options?.find(({ label }) => label === 'sketchBatch')?.info).toBe(
      'sketchBatch(shape: Shape): ShapeList (array)'
    );
  });

  it.each([
    ['optionalNote', 'null | string'],
    ['requiredNote', 'string'],
    ['optionalDetails', 'null | { title: string }'],
  ])('shows the type of %s in a lambda return', async (field, detail) => {
    const extensions = opel({
      runtime: {
        globals: {
          record: {
            properties: {
              optionalNote: { $ref: '#/$defs/Note' },
              requiredNote: { $ref: '#/$defs/Note' },
              optionalDetails: {
                type: 'object',
                nullable: true,
                properties: { title: { type: 'string' } },
                required: ['title'],
              },
            },
            $defs: { Note: { type: 'string' } },
            required: ['requiredNote'],
          },
        },
      },
    });
    const result = await complete(
      `val get = x -> record.${field}; ge│`,
      extensions
    );
    expect(result?.options.find(({ label }) => label === 'get')?.info).toBe(
      `get(x: unknown): ${detail}`
    );
  });

  it('shows globals’ resolved types, closest descriptions and inherited deprecation', async () => {
    const options = (await complete('│', support))?.options;
    expect(options?.find(({ label }) => label === 'direct')).toMatchObject({
      type: 'variable',
      detail: 'null | object (Deprecated)',
      info: 'Local description\nDeprecated: Use Vector',
    });
    expect(options?.find(({ label }) => label === 'inherited')).toMatchObject({
      detail: 'null | object (Deprecated)',
      info: 'Alias description\nDeprecated: Use Vector',
    });
    expect(options?.find(({ label }) => label === 'localRef')).toMatchObject({
      detail: 'boolean',
      info: 'Local schema description',
    });
  });

  it('retains signatures under a local alias and honors shadowing', async () => {
    const alias = await complete('val draw = sketch; if (true) dr│', support);
    expect(alias?.options.find(({ label }) => label === 'draw')).toMatchObject({
      type: 'function',
      info: expect.stringContaining(
        'draw(preset: 1 | 2): Shape (null | object)'
      ),
    });
    const shadow = await complete('val sketch = 1; ske│', support);
    expect(shadow?.options.filter(({ label }) => label === 'sketch')).toEqual([
      { label: 'sketch', type: 'variable', detail: 'integer' },
    ]);
  });

  it.each([
    ['ske│', 'sketch(│)'],
    ['sketch│', 'sketch(│)'],
    ['val draw = ske│; draw', 'val draw = sketch(│); draw'],
    ['ske│(1)', 'sketch(│1)'],
    ['ske│()', 'sketch(│)'],
    ['ske│Outline', 'sketchOutline(│)'],
    ['ske│Outline(1)', 'sketchOutline(│1)'],
    ['outer(ske│)', 'outer(sketch(│))'],
  ])(
    'applies the correct function at %s with the caret in its call',
    async (input, expected) => {
      const updated = await applyCompletion(prepare(input, support), 'sketch');
      const pos = updated.selection.main.head;
      expect(updated.sliceDoc(0, pos) + '│' + updated.sliceDoc(pos)).toBe(
        expected
      );
      if (expected === 'sketch(│1)') {
        expect(
          opelLinter({ runtime })({ state: updated } as EditorView)
        ).toEqual([]);
      }
    }
  );

  it.each(['ske│tch', 'ske│tch(1)'])(
    'omits a function that matches the whole identifier at %s',
    async (input) => {
      expect(await labels(input, support)).not.toContain('sketch');
    }
  );

  it.each([
    { input: "'ske│'", expected: "'sketch'", extensions: support },
    { input: "'ske│", expected: "'sketch", extensions: support },
    {
      input: 'val ske│Outline = 1; sketchOutline',
      expected: 'val sketchOutline = 1; sketchOutline',
      extensions: support,
    },
    {
      input: 'val sketch = x -> x; (ske│, x) -> x',
      expected: 'val sketch = x -> x; (sketch, x) -> x',
    },
  ])(
    'inserts a plain name at $input',
    async ({ input, expected, extensions }) => {
      const updated = await applyCompletion(
        prepare(input, extensions),
        'sketch'
      );
      expect(updated.doc.toString()).toBe(expected);
    }
  );

  it('formats recursive local return types without repeating the reference', async () => {
    const result = await complete('rec│', support);
    expect(
      result?.options.find(({ label }) => label === 'recursiveFunction')?.info
    ).toBe('recursiveFunction(): recursive type[]');
  });

  it('opens an editor with recursive intersections and formats their signatures', async () => {
    const runtime: OpelRuntime = {
      functions: {
        recursiveIntersection: {
          signatures: [
            {
              parameters: [],
              returns: {
                $ref: '#/$defs/Node',
                $defs: {
                  Node: {
                    allOf: [
                      {
                        type: 'object',
                        properties: { child: { $ref: '#/$defs/Node' } },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
        typedIntersection: {
          signatures: [
            { parameters: [], returns: { type: 'integer', allOf: [true] } },
          ],
        },
        arrayOfIntersections: {
          signatures: [
            {
              parameters: [],
              returns: {
                type: 'array',
                items: { allOf: [{ enum: [1, 2] }, { enum: [2, 3] }] },
              },
            },
          ],
        },
      },
    };
    const onRuntimeIssues = vi.fn();
    for (const enableLinter of [true, false]) {
      const extensions = opelExtensions({
        runtime,
        enableLinter,
        onRuntimeIssues,
      });
      expect(prepare('0', extensions).doc.toString()).toBe('0');
      const result = await complete('rec│', extensions);
      expect(
        result?.options.find(({ label }) => label === 'recursiveIntersection')
          ?.info
      ).toBe('recursiveIntersection(): { child?: recursive type }');
      expect(
        result?.options.find(({ label }) => label === 'typedIntersection')?.info
      ).toBe('typedIntersection(): integer');
      expect(
        result?.options.find(({ label }) => label === 'arrayOfIntersections')
          ?.info
      ).toBe('arrayOfIntersections(): ((1 | 2) & (2 | 3))[]');
      expect(
        await labels(
          'val tree = recursiveIntersection(); val leaf = tree.child; │',
          extensions
        )
      ).toContain('leaf');
      expect(
        await labels(
          'val tree = recursiveIntersection(); if (tree != null) │',
          extensions
        )
      ).toContain('tree');
    }
    expect(onRuntimeIssues).not.toHaveBeenCalled();
  });

  it('keeps local reference roots intact when completion and lint share a runtime', async () => {
    const shared = {
      $ref: '#/$defs/Value',
      $defs: { Value: { type: 'string' } },
    } as const;
    const onRuntimeIssues = vi.fn();
    const context = createRuntimeContext(
      {
        ...geometryRuntime,
        globals: {
          ...geometryRuntime.globals,
          wrapper: {
            $ref: '#/$defs/Shared',
            $defs: { Shared: shared, Value: { type: 'integer' } },
          },
        },
        functions: {
          ...geometryRuntime.functions,
          sharedValue: { signatures: [{ parameters: [], returns: shared }] },
        },
      },
      onRuntimeIssues
    );
    const extensions = createOpelLanguageSupport(context);
    const lint = createOpelLintSource(context);
    const result = await complete(
      'val preceding = wrapper.missing; val alias = sharedValue; ali│',
      extensions
    );
    expect(
      result?.options.find(({ label }) => label === 'sharedValue')?.info
    ).toBe('sharedValue(): string');
    expect(
      result?.options.find(({ label }) => label === 'wrapper')?.detail
    ).toBe('integer');
    expect(result?.options.find(({ label }) => label === 'alias')?.info).toBe(
      'alias(): string'
    );
    expect(
      lint({
        state: prepare('acceptString(sharedValue())', extensions),
      } as EditorView)
    ).toEqual([]);
    expect(
      lint({
        state: prepare('acceptInteger(sharedValue())', extensions),
      } as EditorView)
    ).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining('Type mismatch'),
      })
    );
    expect(onRuntimeIssues).not.toHaveBeenCalled();
  });
});
