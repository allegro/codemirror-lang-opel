import { startCompletion } from '@codemirror/autocomplete';
import { EditorView } from '@codemirror/view';
import type { Meta, StoryObj } from '@storybook/html';
import type { OpelRuntime, OpelSchema } from '../../../src';
import { createEditorStory } from './editor';

const meta: Meta = {
  title: 'OPEL/Runtime configurations',
  tags: ['autodocs'],
};
export default meta;

const userRuntime = {
  globals: {
    user: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        name: { type: 'string' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
} satisfies OpelRuntime;

export const GlobalObject: StoryObj = {
  name: 'Global object schema',
  ...createEditorStory({
    doc: 'user.name',
    runtime: userRuntime,
  }),
};

export const ClosedObject: StoryObj = {
  name: 'Closed object member error',
  ...createEditorStory({
    doc: 'user.email',
    runtime: userRuntime,
  }),
};

export const FunctionSignature: StoryObj = {
  name: 'Function signature mismatch',
  ...createEditorStory({
    doc: 'lookup(\'id\')',
    runtime: {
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
    },
  }),
};

export const Methods: StoryObj = {
  name: 'Configured methods',
  ...createEditorStory({
    doc: "'hello'.length()",
    runtime: {
      methods: {
        string: {
          length: {
            signatures: [{ parameters: [], returns: { type: 'integer' } }],
          },
        },
      },
    },
  }),
};

export const SymbolHover: StoryObj = {
  name: 'Symbol hover',
  ...createEditorStory({
    doc: 'val profile = lookup(viewerId);\nprofile.name.length()',
    enableLinter: false,
    runtime: {
      globals: { viewerId: { type: 'integer', description: 'The current user ID.' } },
      functions: {
        lookup: {
          description: 'Looks up a profile by ID.',
          signatures: [
            {
              parameters: [{ name: 'id', schema: { type: 'integer' } }],
              returns: { $ref: 'Profile' },
            },
          ],
        },
      },
      schemas: { Profile: userRuntime.globals.user },
      methods: {
        string: {
          length: {
            description: 'Counts the characters in a string.',
            signatures: [{ parameters: [], returns: { type: 'integer' } }],
          },
        },
      },
    },
  }),
};

export const ExternalSchema: StoryObj = {
  name: 'External schema reference',
  ...createEditorStory({
    doc: 'user.name',
    runtime: {
      schemas: {
        'catalog/user/1.0': {
          type: 'object',
          properties: { name: { type: 'string' } },
        },
      },
      globals: {
        user: { $ref: 'catalog/user/1.0' },
      },
    },
  }),
};

export const UnionMemberWarning: StoryObj = {
  name: 'Property defined in some variants',
  ...createEditorStory({
    doc: 'choice.id',
    runtime: {
      globals: {
        choice: {
          oneOf: [
            { type: 'object', properties: { id: { type: 'integer' } } },
            { type: 'object', properties: { name: { type: 'string' } } },
          ],
        },
      },
    },
  }),
};

const geometryRuntime: OpelRuntime = {
  globals: {
    selector: true,
    axisScale: { type: 'string' },
  },
  functions: {
    sketch: {
      signatures: [
        {
          parameters: [{ name: 'preset', schema: { type: 'integer', enum: [1, 2] } }],
          returns: { $ref: 'Shape' },
        },
        {
          parameters: [{ name: 'description', schema: { type: 'string' } }],
          returns: true,
        },
      ],
    },
  },
  schemas: {
    Shape: {
      oneOf: [{ $ref: 'Circle' }, { $ref: 'Square' }, { type: 'null' }],
    },
    Radius: { type: 'number' },
    Circle: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        kind: { type: 'string', const: 'circle' },
        radius: { $ref: 'Radius' },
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
      describe: {
        signatures: [{ parameters: [], returns: { type: 'string' } }],
      },
    },
  },
};

export const UnconstrainedCallResult: StoryObj = {
  name: 'Unconstrained overload result',
  ...createEditorStory({
    doc: 'sketch(selector).missing',
    runtime: geometryRuntime,
  }),
};

export const RuntimeGlobalShadowing: StoryObj = {
  name: 'Local shadows a runtime global',
  ...createEditorStory({
    doc: 'val axisScale = 1; axisScale - axisScale',
    runtime: geometryRuntime,
  }),
};

export const RuntimeFunctionRedeclaration: StoryObj = {
  name: 'Local redeclares a runtime function',
  ...createEditorStory({
    doc: 'val sketch = 1; sketch',
    runtime: geometryRuntime,
  }),
};

export const NullableShapeGuard: StoryObj = {
  name: 'Guard a nullable runtime result',
  ...createEditorStory({
    doc: `val item = sketch(1);
if (item != null) item.id else null`,
    runtime: geometryRuntime,
  }),
};

export const ShortCircuitShapeGuard: StoryObj = {
  name: 'Narrow through a short-circuit guard',
  ...createEditorStory({
    doc: `val item = sketch(1);
if (item != null && item.kind == 'circle') item.radius else null`,
    runtime: geometryRuntime,
  }),
};

export const SavedShapeGuard: StoryObj = {
  name: 'Reuse a saved null guard',
  ...createEditorStory({
    doc: `val first = sketch(1);
val second = sketch(2);
val hasSecond = second != null;

if (first != null && hasSecond)
  first.id + second.id
else
  null`,
    runtime: geometryRuntime,
  }),
};

export const UnguardedNullableShape: StoryObj = {
  name: 'Warn on unguarded nullable access',
  ...createEditorStory({
    doc: `val item = sketch(1);
item.id`,
    runtime: geometryRuntime,
  }),
};

export const DiscriminatedShapeMembers: StoryObj = {
  name: 'Narrow union members by kind',
  ...createEditorStory({
    doc: `val item = sketch(1);
if (item == null)
  null
else if (item.kind == 'circle')
  item.radius
else
  item.side`,
    runtime: geometryRuntime,
  }),
};

export const DiscriminatedShapeMethod: StoryObj = {
  name: 'Call a method on the matching variant',
  ...createEditorStory({
    doc: `val item = sketch(1);
if (item == null)
  null
else if (item.kind == 'circle')
  item.describe()
else
  item.side`,
    runtime: geometryRuntime,
  }),
};

export const DotCompletion: StoryObj = {
  name: 'Dot completion',
  ...createEditorStory({
    doc: `val item = sketch(1);
if (item != null && item.kind == 'circle')
  item.
else
  null`,
    enableLinter: false,
    runtime: geometryRuntime,
  }),
  play({ canvasElement }) {
    const editor = canvasElement.querySelector<HTMLElement>('.cm-editor');
    const view = editor && EditorView.findFromDOM(editor);
    if (view) {
      view.dispatch({ selection: { anchor: view.state.doc.line(3).to } });
      view.focus();
      startCompletion(view);
    }
  },
};

export const NestedShapeAlias: StoryObj = {
  name: 'Narrow a nested alias through its parent',
  ...createEditorStory({
    doc: `val dimensions = shape.details.dimensions;

if (shape.kind == 'circle')
  dimensions.radius
else
  dimensions.side`,
    runtime: {
      globals: {
        shape: {
          oneOf: [shapeWithDimension('circle', 'radius'), shapeWithDimension('square', 'side')],
        },
      },
    },
  }),
};

export const CorrelatedShapeGuard: StoryObj = {
  name: 'Narrow after a correlated OR guard',
  ...createEditorStory({
    doc: `val payload = shape.payload;

if ((shape.kind == 'circle' && payload != null) ||
    (shape.kind == 'square' && payload == null))
  if (shape.kind == 'circle') payload.radius else null
else
  null`,
    runtime: {
      globals: {
        shape: {
          oneOf: ['circle', 'square'].map<OpelSchema>((kind) => ({
            type: 'object',
            properties: {
              kind: { const: kind },
              payload: {
                type: 'object',
                nullable: true,
                properties: { radius: { type: 'number' } },
                required: ['radius'],
                additionalProperties: false,
              },
            },
            required: ['kind', 'payload'],
            additionalProperties: false,
          })),
        },
      },
    },
  }),
};

function shapeWithDimension(kind: string, dimension: string): OpelSchema {
  return {
    type: 'object',
    properties: {
      kind: { const: kind },
      details: {
        type: 'object',
        properties: {
          dimensions: {
            type: 'object',
            properties: { [dimension]: { type: 'number' } },
            required: [dimension],
            additionalProperties: false,
          },
        },
        required: ['dimensions'],
      },
    },
    required: ['kind', 'details'],
  };
}

const complexSettingsSchema: OpelSchema = {
  type: 'object',
  properties: {
              banner: {
                type: 'object',
                properties: {
                  headline: { type: 'string' },
                  summary: { type: 'string' },
                  image: {
                    type: 'object',
                    properties: {
                      desktopPath: { type: 'string' },
                      mobilePath: { type: 'string' },
                      alternativeText: { type: 'string' },
                    },
                  },
                  action: {
                    type: 'object',
                    properties: {
                      label: { type: 'string' },
                      destination: { type: 'string' },
                      trackingKey: { type: 'string' },
                    },
                  },
                },
              },
              navigation: {
                type: 'object',
                properties: {
                  logoPath: { type: 'string' },
                  links: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        label: { type: 'string' },
                        destination: { type: 'string' },
                        visible: { type: 'boolean' },
                      },
                    },
                  },
                },
              },
              cards: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    description: { type: 'string' },
                    image: {
                      type: 'object',
                      properties: {
                        path: { type: 'string' },
                        altText: { type: 'string' },
                        aspectRatio: { type: 'number' },
                      },
                    },
                    labels: { type: 'array', items: { type: 'string' } },
                    action: {
                      type: 'object',
                      properties: {
                        label: { type: 'string' },
                        destination: { type: 'string' },
                        openInNewTab: { type: 'boolean' },
                      },
                    },
                  },
                },
              },
              theme: {
                type: 'object',
                properties: {
                  colors: {
                    type: 'object',
                    properties: {
                      background: { type: 'string' },
                      foreground: { type: 'string' },
                      accent: { type: 'string' },
                      muted: { type: 'string' },
                    },
                  },
                  typography: {
                    type: 'object',
                    properties: {
                      fontFamily: { type: 'string' },
                      baseSize: { type: 'number' },
                      headingScale: { type: 'number' },
                      lineHeight: { type: 'number' },
                    },
                  },
                },
              },
              layout: {
                type: 'object',
                properties: {
                  contentWidth: { type: 'number' },
                  columnCount: { type: 'integer' },
                  gutterSize: { type: 'number' },
                  stickyHeader: { type: 'boolean' },
                },
              },
              accessibility: {
                type: 'object',
                properties: {
                  skipLinkLabel: { type: 'string' },
                  highContrast: { type: 'boolean' },
                  reducedMotion: { type: 'boolean' },
                  focusOutline: {
                    type: 'object',
                    properties: {
                      color: { type: 'string' },
                      width: { type: 'number' },
                      offset: { type: 'number' },
                    },
                  },
                },
              },
              localization: {
                type: 'object',
                properties: {
                  locale: { type: 'string' },
                  dateFormat: { type: 'string' },
                  direction: { type: 'string' },
                  translations: {
                    type: 'object',
                    additionalProperties: { type: 'string' },
                  },
                },
              },
              telemetry: {
                type: 'object',
                properties: {
                  enabled: { type: 'boolean' },
                  namespace: { type: 'string' },
                  events: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        category: { type: 'string' },
                        includePagePath: { type: 'boolean' },
                      },
                    },
                  },
                },
              },
              experiments: {
                type: 'object',
                additionalProperties: {
                  type: 'object',
                  properties: {
                    active: { type: 'boolean' },
                    variant: { type: 'string' },
                    allocation: { type: 'number' },
                  },
                },
              },
              responsive: {
                type: 'object',
                properties: {
                  breakpoints: {
                    type: 'object',
                    properties: {
                      compact: { type: 'number' },
                      regular: { type: 'number' },
                      wide: { type: 'number' },
                    },
                  },
                  imageQuality: { type: 'integer' },
                  hideDecorativeImages: { type: 'boolean' },
                },
              },
              footer: {
                type: 'object',
                properties: {
                  sections: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        heading: { type: 'string' },
                        links: {
                          type: 'array',
                          items: {
                            type: 'object',
                            properties: {
                              label: { type: 'string' },
                              destination: { type: 'string' },
                            },
                          },
                        },
                      },
                    },
                  },
                  legalNotice: { type: 'string' },
                },
              },
              search: {
                type: 'object',
                properties: {
                  placeholder: { type: 'string' },
                  suggestionsEnabled: { type: 'boolean' },
                  maximumSuggestions: { type: 'integer' },
                  filters: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        key: { type: 'string' },
                        label: { type: 'string' },
                        defaultValue: { type: 'string' },
                      },
                    },
                  },
                },
              },
              account: {
                type: 'object',
                properties: {
                  signInLabel: { type: 'string' },
                  profilePath: { type: 'string' },
                  menuItems: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        label: { type: 'string' },
                        destination: { type: 'string' },
                        requiresSession: { type: 'boolean' },
                      },
                    },
                  },
                },
              },
              legal: {
                type: 'object',
                properties: {
                  privacyPath: { type: 'string' },
                  termsPath: { type: 'string' },
                  consent: {
                    type: 'object',
                    properties: {
                      required: { type: 'boolean' },
                      rememberChoice: { type: 'boolean' },
                      categories: {
                        type: 'array',
                        items: { type: 'string' },
                      },
                    },
                  },
                },
              },
              featureFlags: {
                type: 'object',
                additionalProperties: { type: 'boolean' },
              },
              assets: {
                type: 'object',
                properties: {
                  basePath: { type: 'string' },
                  preload: { type: 'array', items: { type: 'string' } },
                  fonts: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        family: { type: 'string' },
                        source: { type: 'string' },
                        weight: { type: 'integer' },
                      },
                    },
                  },
                },
              },
  },
};

const complexSettingsRuntime: OpelRuntime = {
  schemas: {
    'page-settings': complexSettingsSchema,
  },
  functions: {
    pageSettings: {
      signatures: [
        {
          parameters: [],
          returns: { $ref: 'page-settings' },
        },
      ],
    },
  },
};

export const SimilarPropertySuggestion: StoryObj = {
  name: 'Large schema typo: property not defined',
  ...createEditorStory({
    doc: 'pageSettings().banners',
    runtime: complexSettingsRuntime,
  }),
};
