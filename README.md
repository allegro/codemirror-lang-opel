# @allegro/codemirror-lang-opel

OPEL language support for CodeMirror — syntax highlighting, indentation, folding, autocomplete, and linting.

## Installation

```sh
npm install @allegro/codemirror-lang-opel
```

## Usage

### Quick start

```ts
import { opelExtensions } from '@allegro/codemirror-lang-opel';

const extensions = opelExtensions();
```

### With `EditorView`

```ts
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { opelExtensions } from '@allegro/codemirror-lang-opel';

const state = EditorState.create({
  doc: 'val context = ctx; context',
  extensions: opelExtensions({
    enableLinter: true,
    includeLintGutter: true,
    warnOnLambdaDefinitions: true,
    runtime: {
      globals: { ctx: true, env: true },
    },
  }),
});

new EditorView({
  state,
  parent: document.querySelector('#editor')!,
});
```

Available options:

- `enableLinter` (default: `true`)
- `includeLintGutter` (default: `true`)
- `warnOnLambdaDefinitions` (default: `true`) — emits a linter warning for each lambda definition.
- `runtime` (default: absent) — validated runtime metadata used by linting and autocomplete.

`runtimeGlobals` was removed. Migrate each name to `runtime.globals`, for example `{ runtime: { globals: { ctx: true } } }`.

### Runtime metadata

Runtime functions and methods are declared with callable signatures. Use `schema: true` for an unconstrained value and `optional: true` for an optional trailing parameter:

```ts
import { opelExtensions } from '@allegro/codemirror-lang-opel';
import type { OpelRuntime } from '@allegro/codemirror-lang-opel';

const runtime = {
  functions: {
    readSetting: {
      description: 'Reads the named setting, with an optional fallback.',
      signatures: [
        {
          parameters: [
            { name: 'name', schema: { type: 'string' } },
            { name: 'fallback', schema: true, optional: true },
          ],
          returns: { type: 'string' },
        },
      ],
    },
    now: {
      signatures: [{ parameters: [], returns: { $ref: 'CalendarInstant' } }],
    },
  },
  schemas: {
    CalendarInstant: {},
  },
  methods: {
    string: {
      length: {
        signatures: [{ parameters: [], returns: { type: 'integer' } }],
      },
    },
    CalendarInstant: {
      plusDays: {
        signatures: [
          {
            parameters: [{ name: 'days', schema: { type: 'integer' } }],
            returns: { $ref: 'CalendarInstant' },
          },
        ],
      },
      formatIso: {
        signatures: [
          {
            parameters: [{ name: 'pattern', schema: { type: 'string' } }],
            returns: { type: 'string' },
          },
        ],
      },
    },
  },
} satisfies OpelRuntime;

const extensions = opelExtensions({
  runtime,
  onRuntimeIssues: (issues) => console.error(issues),
});
```

Use `[opel({ runtime })]` with `opel` imported from the package to offer runtime autocompletion in an editor with lint disabled.

After a dot, autocomplete suggests fields and methods shared by the value’s possible non-null types. Selecting a method inserts a call. Fields that need quoting are inserted as bracket reads, such as `labels['x-axis']`.

The named receiver above makes these expressions type-check:

```text
now().plusDays(1).formatIso('yyyy-MM-dd')
'hello'.length()
readSetting('theme', 'dark')
```

A method receiver can be a primitive type such as `string` or `integer`, or the exact name of a schema in `runtime.schemas`. Returning the same `$ref` preserves the named type for chained calls.

For union receivers, the linter checks method availability and arguments separately for each alternative. A call supported by every alternative is accepted, one supported by only some warns, and one supported by none errors. Unknown receiver types remain permissive. Successful alternatives contribute their return schemas independently of metadata order. Named aliases take precedence over primitive registrations, and integer registrations take precedence over number registrations within each alternative.

Calls on resolved values with unknown callability remain permissive; known non-callable values produce errors. Precise signatures are not inferred for functions returned by lambdas or selected by conditionals. The linter keeps the exact result for unary `-` on numeric literals, `!` on boolean literals, and `+` on two string literals. For other arithmetic, it infers only the type.

Declare global functions in `runtime.functions`. Callable global schemas, including those reached through a reference, are configuration errors. Non-array `enum` values and invalid callable definitions nested in schemas also cause configuration errors. These errors are reported through `onRuntimeIssues` during setup and disable the entire runtime snapshot.

Schema validation allows recursive `$ref` properties but rejects paths deeper than 128 schema objects. Compatibility comparisons beyond 128 distinct recursive pairs are treated as unknown.

### Stable calls

By default the linter treats every call as if it could return a different value each time. After `if (currentShape() != null)`, a second `currentShape()` is still typed as possibly null. Mark a signature `stable` to let the linter reuse a null check for repeated identical calls:

```ts
const runtime = {
  functions: {
    currentShape: {
      signatures: [
        { parameters: [], returns: { $ref: 'Shape' }, stable: true },
      ],
    },
    randomShape: {
      signatures: [{ parameters: [], returns: { $ref: 'Shape' } }],
    },
  },
  schemas: {
    Shape: {
      oneOf: [
        {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
  },
} satisfies OpelRuntime;
```

```text
if (currentShape() != null) currentShape().id else null   // no warning
if (randomShape() != null) randomShape().id else null     // warns: Property "id" is only defined for some variants of schema "Shape" (the value can be null). …
```

`stable` is a promise from the runtime author: within one expression evaluation, the same callee called on the same receiver with the same arguments returns the same value. The library does not verify this. If the promise is wrong, the linter narrows values that can still be null at runtime. The flag only affects linting. It does not appear in completions or hover. A non-boolean `stable` produces an `invalid-metadata` warning and is ignored.

A call is stable when every signature that could match it is marked `stable`. Two calls are the same call when they have the same callee, the same receiver, the same arguments and the same matching signatures. A method call is matched on its receiver as well, as in `currentCircle().label()`. The receiver must be a global, a binding, a property read or a stable call, and exactly one method must match it. A method called on an index read, such as `circles[0].label()`, or on a receiver with several possible types is not matched.

An argument has a stable identity when it is one of:

- a literal: strings are compared by value and ignore quote style, and numbers keep their scale, so `1`, `1.0` and `1.50` are three different arguments, as at runtime
- a binding or global, a property read such as `config.size`, or an index read with a literal index such as `items[0]`; a binding that holds a literal is the same as that literal, so `val n = 1; shapeAt(n)` matches `shapeAt(1)`
- another stable call
- an arithmetic, comparison, logical or unary operation on stable arguments

Lambdas, `if` expressions, unmarked calls and list or map literals have no stable identity. A call that uses one as an argument is never matched.

Operand order is ignored for `*`, for `+` when both sides are numbers (`a + b` with two integers), and for `==` and `!=` when both sides have the same type, such as two strings. Any other operator is order-sensitive. `+` on strings concatenates, so `a + b` and `b + a` stay different unless both are numbers. Mixed-type equality is also order-sensitive, because the runtime converts the right operand to the type of the left one. Chains such as `a + b + c` are not re-associated.

Matching uses the existing narrowing rules, so a check on a stable call works through `&&`, `||` and `else` in the same way as a check on a variable, and is dropped when the `if` ends. A check in one `val` initializer does not narrow calls in another.

## Development

### Prerequisites

Node ≥ 24.19.0 and npm ≥ 11.17.0 for development. The published package supports Node ≥ 24.19.0.

### Start dev mode

```sh
npm run dev
```

This command:

1. Regenerates the Lezer parser from `src/grammar/opel.grammar` once at startup.
2. Starts Storybook at [http://localhost:6006](http://localhost:6006) for an interactive playground.
3. Watches `src/grammar/opel.grammar` — any grammar change automatically reruns `generate-parser`, which Vite hot-reloads into the running stories.

### Grammar-only watcher

```sh
npm run generate-parser:watch
```

### Build

```sh
npm run build
```

Runs parser generation, TypeScript type-check, and Rollup bundling. Output goes to `dist/`.

### Stories

Stories live in `examples/storybook/stories/` and import directly from `src/`, so parser changes are immediately reflected without a separate build step.
Each story category file also generates its own Docs page (`autodocs`), so `OPEL/Basic Expressions`, `OPEL/If Else`, etc. have separate category-level documentation.

| Story group           | What it shows                                 |
| --------------------- | --------------------------------------------- |
| Basic Expressions     | Arithmetic, string concat, comparisons        |
| Variable Declarations | `val` declarations, scope, duplicate warning  |
| If Else               | Conditional expressions, nesting              |
| Linting               | Syntax errors, undeclared variables, warnings |
