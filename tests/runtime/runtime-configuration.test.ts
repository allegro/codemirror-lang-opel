import { describe, expect, it } from 'vitest';
import type { OpelRuntimeIssue, OpelSchema } from '../../src';
import { lint } from '../support/test-utils';

describe('runtime configuration', () => {
  it('reports duplicate symbols and disables runtime semantics', () => {
    const issues: { code: string; path: string; severity: string }[] = [];
    const diagnostics = lint('available', {
      runtime: {
        globals: {
          same: { type: 'string' },
          available: { type: 'string' },
        },
        functions: {
          same: { signatures: [{ parameters: [], returns: true }] },
        },
      },
      onRuntimeIssues: (next) => issues.push(...next),
    });

    expect(issues.some((issue) => issue.code === 'duplicate-symbol')).toBe(
      true
    );
    expect(issues.every((issue) => issue.path.startsWith('/'))).toBe(true);
    expect(
      diagnostics.some(
        (diagnostic) =>
          diagnostic.message.includes('Unknown symbol') &&
          diagnostic.message.includes('available')
      )
    ).toBe(true);
    expect(
      diagnostics.some((diagnostic) =>
        diagnostic.message.includes('duplicate-symbol')
      )
    ).toBe(false);
  });

  const callableSchema = {
    callable: { signatures: [{ parameters: [], returns: true }] },
  } satisfies OpelSchema;

  it.each<{ name: string; schema: OpelSchema; path: string }>([
    { name: 'direct', schema: callableSchema, path: '' },
    { name: 'named reference', schema: { $ref: 'Alias' }, path: '/$ref/$ref' },
    {
      name: 'local reference',
      schema: { $ref: '#/$defs/Callback', $defs: { Callback: callableSchema } },
      path: '/$ref',
    },
    ...(['anyOf', 'oneOf', 'allOf'] as const).map((keyword) => ({
      name: keyword,
      schema: { [keyword]: [callableSchema] },
      path: `/${keyword}/0`,
    })),
  ])('rejects a callable global schema ($name)', ({ schema, path }) => {
    const issues: OpelRuntimeIssue[] = [];
    const diagnostics = lint('available', {
      runtime: {
        globals: { callback: schema, available: { type: 'string' } },
        schemas: { Alias: { $ref: 'Callback' }, Callback: callableSchema },
      },
      onRuntimeIssues: (next) => issues.push(...next),
    });

    expect(issues).toEqual([
      expect.objectContaining({
        code: 'invalid-runtime-entry',
        path: `/globals/callback${path}/callable`,
        severity: 'error',
        message: expect.stringContaining('runtime.functions'),
      }),
    ]);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ message: 'Unknown symbol "available".' })
    );
  });

  it('clones the runtime metadata and warns once for malformed presentation metadata', () => {
    const issues: {
      code: string;
      severity: string;
      message: string;
      path: string;
    }[] = [];
    const runtime = {
      globals: {
        user: { type: 'string' as const, title: 42 as unknown as string },
      },
    };

    lint('user', {
      runtime,
      onRuntimeIssues: (next) => issues.push(...next),
    });

    expect(runtime.globals.user.title as unknown).toBe(42);
    runtime.globals.user.title = 'updated';
    expect(runtime.globals.user.title).toBe('updated');

    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe('invalid-metadata');
    expect(issues[0].severity).toBe('warning');
  });
});
