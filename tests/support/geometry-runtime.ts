import type { OpelRuntime } from '../../src/types';

export const geometryRuntime = {
  globals: {
    selector: true,
    axisScale: { type: 'string' },
    items: {
      oneOf: [{ type: 'array', items: { type: 'integer' } }, { type: 'array' }],
    },
  },
  functions: {
    sketch: {
      description: 'Draws <shape>.',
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
    currentShape: {
      signatures: [{ parameters: [], returns: { $ref: 'Shape' } }],
    },
    nonNullShape: {
      signatures: [{ parameters: [], returns: { $ref: 'NonNullShape' } }],
    },
    acceptInteger: {
      signatures: [
        { parameters: [{ schema: { type: 'integer' } }], returns: true },
      ],
    },
    acceptString: {
      signatures: [
        { parameters: [{ schema: { type: 'string' } }], returns: true },
      ],
    },
  },
  schemas: {
    Shape: {
      description: 'Shape description',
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
  },
  methods: {
    Circle: {
      circleMethod: {
        signatures: [{ parameters: [], returns: { type: 'string' } }],
      },
    },
  },
} satisfies OpelRuntime;
