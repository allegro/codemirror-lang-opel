import { describe, expect, it, vi } from 'vitest';
import { Compartment, EditorState } from '@codemirror/state';
import type { Extension, TransactionSpec } from '@codemirror/state';
import { CompletionContext } from '@codemirror/autocomplete';
import type { CompletionSource } from '@codemirror/autocomplete';
import type { EditorView } from '@codemirror/view';
import { opel, opelExtensions, opelLanguage, opelLinter } from '../../src';
import type { OpelRuntime } from '../../src';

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

  it('uses the nearest lambda and only declarations before the cursor', async () => {
    expect(await labels('item -> it│')).toContain('item');
    expect(await labels('(item, index) -> { val local = 1; │ }')).toEqual(
      expect.arrayContaining(['item', 'index', 'local'])
    );
    const sibling = await labels('val f = item -> item; other -> it│');
    expect(sibling).toEqual(expect.arrayContaining(['f', 'other']));
    expect(sibling).not.toContain('item');

    const initializer = await labels('val pick = it│; val item = 1; pick');
    expect(initializer).not.toContain('item');
    expect(initializer).not.toContain('pick');
    expect(await labels('val item = 1; │')).toContain('item');
    expect(await labels('val item = it│')).not.toContain('item');
    expect(await labels('val item = 1 val next = item; │')).toEqual(
      expect.arrayContaining(['item', 'next'])
    );
  });

  it('keeps scope inside an unfinished and an unreachable if branch', async () => {
    expect(
      await labels('val local = 1; item -> if (item != null) lo│')
    ).toEqual(expect.arrayContaining(['local', 'item']));
    expect(await labels('val local = 1; item -> if (true) 0 else │')).toEqual(
      expect.arrayContaining(['local', 'item'])
    );
  });

  it('registers language data alongside the editor’s own source', () => {
    const ownSource: CompletionSource = ({ pos }) => ({
      from: pos,
      options: [{ label: 'custom' }],
    });
    const state = prepare('│', [
      opel(),
      opelLanguage.data.of({ autocomplete: ownSource }),
    ]);
    expect(state.languageDataAt('autocomplete', 0)).toEqual(
      expect.arrayContaining([ownSource, expect.any(Function)])
    );
    expect(state.languageDataAt('autocomplete', 0)).toHaveLength(2);
  });
});

describe('runtime name completions', () => {
  const runtime: OpelRuntime = { globals: { axisScale: { type: 'number' } } };

  it('suggests globals with opel(options) and prefers a local with the same name', async () => {
    const support = opel({ runtime });
    expect(await labels('axi│', support)).toContain('axisScale');
    const result = await complete('val axisScale = 1; axi│', support);
    expect(
      result?.options.filter(({ label }) => label === 'axisScale')
    ).toEqual([
      { label: 'axisScale', type: 'variable', detail: 'declared variable' },
    ]);
  });

  it.each([true, false])(
    'updates the source when a runtime is replaced (lint enabled: %s)',
    async (enableLinter) => {
      const compartment = new Compartment();
      const oldState = prepare(
        'axi│',
        compartment.of(opelExtensions({ runtime, enableLinter }))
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
        detail: 'runtime global',
      });
      const newLabels = (await completeState(newState))?.options.map(
        ({ label }) => label
      );
      expect(newLabels).toContain('axisAngle');
      expect(newLabels).not.toContain('axisScale');
    }
  );

  it('reads locals independently in editors sharing extensions', async () => {
    const extensions = opelExtensions({ runtime });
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
    { name: 'valid', runtime, reports: 0, hasGlobal: true },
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
    const lint = opelLinter({ runtime });
    const state = prepare('axisScale', opelLanguage);
    expect(lint({ state } as EditorView)).toEqual([]);
    expect(state.languageDataAt('autocomplete', 0)).toEqual([]);
  });
});

describe('runtime function completions', () => {
  const runtime: OpelRuntime = {
    globals: {
      direct: { $ref: 'Alias', description: 'Local description' },
      inherited: { $ref: 'Alias' },
      localRef: {
        $ref: '#/$defs/Local',
        $defs: { Local: { description: 'Local schema description' } },
      },
    },
    schemas: {
      Alias: { $ref: 'Shape', description: 'Alias description' },
      Shape: {
        type: 'object',
        description: 'Shape description',
        deprecated: 'Use Vector',
      },
    },
    functions: {
      sketch: {
        description: 'Draws <shape>.',
        signatures: [
          {
            parameters: [
              { name: 'preset', schema: { type: 'integer' } },
              { name: 'label', schema: { type: 'string' }, optional: true },
            ],
            returns: { $ref: 'Shape' },
          },
          {
            parameters: [
              { schema: { type: 'string' } },
              { schema: { type: 'number' }, optional: true },
            ],
            returns: true,
            deprecated: 'Use a preset number',
          },
        ],
      },
      oldCall: {
        deprecated: 'Use sketch',
        signatures: [{ parameters: [], returns: true }],
      },
      oldOverloads: {
        signatures: [{ parameters: [], returns: true, deprecated: true }],
      },
    },
  };
  const support = opel({ runtime });

  it('lists each function once with signatures and deprecation information', async () => {
    const options = (await complete('ske│', support))?.options;
    const sketches = options?.filter(({ label }) => label === 'sketch');
    expect(sketches).toHaveLength(1);
    expect(sketches?.[0]).toMatchObject({
      type: 'function',
      info: [
        'sketch(preset: integer, label?: string): Shape',
        'sketch(string, [number]): unknown (Deprecated: Use a preset number)',
        'Draws <shape>.',
      ].join('\n'),
    });
    expect(sketches?.[0].detail).toBeUndefined();
    expect(options?.find(({ label }) => label === 'oldCall')).toMatchObject({
      detail: 'Deprecated',
      info: 'oldCall(): unknown\nDeprecated: Use sketch',
    });
    expect(
      options?.find(({ label }) => label === 'oldOverloads')
    ).toMatchObject({
      detail: 'Deprecated',
      info: 'oldOverloads(): unknown (Deprecated)',
    });
  });

  it('shows globals’ closest description and inherited deprecation notice', async () => {
    const options = (await complete('│', support))?.options;
    expect(options?.find(({ label }) => label === 'direct')).toMatchObject({
      type: 'variable',
      detail: 'Deprecated',
      info: 'Local description\nDeprecated: Use Vector',
    });
    expect(options?.find(({ label }) => label === 'inherited')?.info).toBe(
      'Alias description\nDeprecated: Use Vector'
    );
    expect(options?.find(({ label }) => label === 'localRef')?.info).toBe(
      'Local schema description'
    );
  });

  it('retains signatures under a local alias and honors shadowing', async () => {
    const alias = await complete('val draw = sketch; if (true) dr│', support);
    expect(alias?.options.find(({ label }) => label === 'draw')).toMatchObject({
      type: 'function',
      info: expect.stringContaining(
        'draw(preset: integer, label?: string): Shape'
      ),
    });
    const shadow = await complete('val sketch = 1; ske│', support);
    expect(shadow?.options.filter(({ label }) => label === 'sketch')).toEqual([
      { label: 'sketch', type: 'variable', detail: 'declared variable' },
    ]);
  });

  it.each([
    ['ske│', 'sketch(│)'],
    ['val draw = ske│; draw', 'val draw = sketch(│); draw'],
    ['ske│(1)', 'sketch(│1)'],
    ['ske│()', 'sketch(│)'],
    ['ske│tch(1)', 'sketch(│1)'],
    ['outer(ske│)', 'outer(sketch(│))'],
  ])(
    'applies sketch at %s with the caret in its call',
    async (input, expected) => {
      const state = prepare(input, support);
      const result = await completeState(state);
      const sketch = result?.options.find(({ label }) => label === 'sketch');
      if (!result || typeof sketch?.apply !== 'function') {
        throw new Error('Expected a sketch completion with an apply function');
      }
      let updated = state;
      sketch.apply(
        {
          state,
          dispatch: (spec: TransactionSpec) => {
            updated = state.update(spec).state;
          },
        } as EditorView,
        sketch,
        result.from,
        result.to ?? state.selection.main.head
      );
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

  it('formats recursive local return types without repeating the reference', async () => {
    const extensions = opel({
      runtime: {
        functions: {
          recursive: {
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
      },
    });
    const result = await complete('rec│', extensions);
    expect(
      result?.options.find(({ label }) => label === 'recursive')?.info
    ).toBe('recursive(): recursive type[]');
  });
});
