import { describe, expect, it } from 'vitest';
import { Compartment, EditorState } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import { CompletionContext } from '@codemirror/autocomplete';
import type { CompletionSource } from '@codemirror/autocomplete';
import type { EditorView } from '@codemirror/view';
import { vi } from 'vitest';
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
      expect(await completeState(oldState)).toMatchObject({
        options: expect.arrayContaining([
          { label: 'axisScale', type: 'variable', detail: 'runtime global' },
        ]),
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
