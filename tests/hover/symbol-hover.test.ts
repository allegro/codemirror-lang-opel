import { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import { opelExtensions } from '../../src';
import { createOpelHoverSource } from '../../src/hover';
import { createRuntimeContext } from '../../src/runtime';
import type { OpelRuntime } from '../../src';
import { geometryRuntime } from '../support/geometry-runtime';

function hover(input: string, runtime?: OpelRuntime, side: -1 | 1 = 1) {
  const state = EditorState.create({
    doc: input.replace('│', ''),
    extensions: opelExtensions({ runtime, enableLinter: false }),
  });
  const content = { textContent: '' };
  const view = {
    state,
    dom: { ownerDocument: { createElement: () => content } },
  } as unknown as EditorView;
  const source = createOpelHoverSource(createRuntimeContext(runtime));
  const tooltip = source(view, input.indexOf('│'), side);
  return (
    tooltip && {
      symbol: state.sliceDoc(tooltip.pos, tooltip.end),
      text: tooltip.create(view).dom.textContent,
    }
  );
}

describe('symbol hover', () => {
  it.each([
    ['val cou│nt = 2; count', 'count', 'count: integer'],
    ['val count = 2; count -> cou│nt', 'count', 'count: unknown'],
    ['val count = 2; value -> cou│nt', 'count', 'count: integer'],
    [
      'val f = (value, other) -> { val local = 1; local }; │f(1, 2)',
      'f',
      'f(value: unknown, other: unknown): integer',
    ],
  ])('shows the scoped type in %s', (input, symbol, text) => {
    expect(hover(input)).toEqual({ symbol, text });
  });

  it('shows all runtime overloads and preserves documentation as text', () => {
    expect(hover('sk│etch(1)', geometryRuntime)).toEqual({
      symbol: 'sketch',
      text: [
        'sketch(preset: 1 | 2): Shape (null | object)',
        'sketch(description: string): unknown',
        'Draws <shape>.',
      ].join('\n'),
    });
  });

  it('keeps the null alternative in a runtime global type', () => {
    const runtime: OpelRuntime = {
      globals: {
        profile: {
          type: 'object',
          nullable: true,
          properties: { id: { type: 'integer' } },
          required: ['id'],
          description: 'The current user profile.',
        },
      },
    };
    expect(hover('pro│file', runtime)).toEqual({
      symbol: 'profile',
      text: 'profile: null | { id: integer }\nThe current user profile.',
    });
  });

  it('uses the schema root to describe an optional dot property', () => {
    const runtime: OpelRuntime = {
      globals: {
        user: {
          type: 'object',
          properties: { name: { $ref: '#/$defs/DisplayName' } },
          $defs: {
            DisplayName: {
              type: 'string',
              description: 'Public display name.',
            },
          },
          additionalProperties: false,
        },
      },
    };
    expect(hover('user.na│me', runtime)).toEqual({
      symbol: 'name',
      text: 'name: null | string\nPublic display name.',
    });
    expect(hover('user.miss│ing', runtime)).toBeNull();
  });

  it('uses the inferred type of a chained receiver', () => {
    const runtime: OpelRuntime = {
      methods: {
        string: {
          trim: {
            signatures: [{ parameters: [], returns: { type: 'string' } }],
          },
          length: {
            description: 'Counts the characters in a string.',
            signatures: [{ parameters: [], returns: { type: 'integer' } }],
          },
        },
      },
    };
    expect(hover("'hi'.trim().len│gth()", runtime)).toEqual({
      symbol: 'length',
      text: 'length(): integer\nCounts the characters in a string.',
    });
  });

  it('uses short-circuit guards when resolving method signatures on unions', () => {
    const runtime: OpelRuntime = {
      ...geometryRuntime,
      methods: {
        Circle: {
          report: {
            signatures: [{ parameters: [], returns: { type: 'boolean' } }],
          },
        },
        Square: {
          report: {
            signatures: [{ parameters: [], returns: { type: 'string' } }],
          },
        },
      },
    };
    const expression = 'val shape = nonNullShape();';
    expect(hover(`${expression} shape.re│port()`, runtime)?.text).toBe(
      'report(): boolean\nreport(): string'
    );
    expect(
      hover(`${expression} shape.kind == 'circle' && shape.re│port()`, runtime)
        ?.text
    ).toBe('report(): boolean');
  });

  it('shows narrowed types inside an if branch', () => {
    const runtime: OpelRuntime = {
      globals: {
        user: {
          type: 'object',
          properties: { name: { type: ['string', 'null'] } },
        },
      },
    };
    expect(hover('user.na│me', runtime)?.text).toBe('name: string | null');
    expect(
      hover('if (user.name != null) user.na│me else null', runtime)?.text
    ).toBe('name: string');
    expect(
      hover('if (user.name == null) user.na│me else null', runtime)?.text
    ).toBe('name: null');
    expect(hover('user.name != null && user.na│me', runtime)?.text).toBe(
      'name: string'
    );
  });

  it('shows deprecation messages on runtime globals', () => {
    const runtime: OpelRuntime = {
      globals: {
        legacy: {
          type: 'string',
          description: 'Old value.',
          deprecated: 'Use current.',
        },
      },
    };
    expect(hover('le│gacy', runtime)?.text).toBe(
      'legacy: string\nOld value.\nDeprecated: Use current.'
    );
  });

  it('does not use a neighboring token or an unresolved name', () => {
    const input = 'val axis = 1; axis│ + 2';
    expect(hover(input, undefined, -1)?.symbol).toBe('axis');
    expect(hover(input)).toBeNull();
    expect(hover("'ske│tch'", geometryRuntime)).toBeNull();
    expect(hover('val other = lat│er; val later = 1; other')).toBeNull();
  });
});
