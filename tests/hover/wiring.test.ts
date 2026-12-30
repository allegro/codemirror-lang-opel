import { describe, expect, it, vi } from 'vitest';
import type { OpelRuntime } from '../../src';
import { opel, opelExtensions } from '../../src';
import { opelHover } from '../../src/hover';

vi.mock('../../src/hover', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/hover')>();
  return { ...actual, opelHover: vi.fn(actual.opelHover) };
});

describe('symbol hover wiring', () => {
  const runtime: OpelRuntime = { globals: { ctx: true } };

  it.each([
    ['opel()', () => opel({ runtime })],
    [
      'opelExtensions() with the linter disabled',
      () => opelExtensions({ runtime, enableLinter: false }),
    ],
    [
      'opelExtensions() with the linter enabled',
      () => opelExtensions({ runtime }),
    ],
  ])('is installed by %s', (_name, create) => {
    vi.mocked(opelHover).mockClear();
    create();
    expect(opelHover).toHaveBeenCalledTimes(1);
  });
});
