import { syntaxTree } from '@codemirror/language';
import { pickedCompletion } from '@codemirror/autocomplete';
import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type {
  Completion,
  CompletionContext,
  CompletionResult,
} from '@codemirror/autocomplete';
import {
  schemaDescription,
  schemaDisplayName,
  visibleBindingsAt,
} from '../linter/semantics';
import { resolveSchemaReference } from '../linter/schema';
import type { RuntimeContext } from '../runtime';
import { OPEL_KEYWORD_COMPLETIONS } from '../syntax/constants';
import { OPEL_NODE_NAMES as NODE } from '../syntax/nodes';
import type { OpelCallable, OpelRuntime, OpelSchema } from '../types';

/**
 * Creates an autocomplete extension for OPEL
 */
export function opelCompletions(runtimeContext: RuntimeContext) {
  const { runtime } = runtimeContext;
  const runtimeCompletions = [
    ...Object.entries(runtime.globals ?? {}).map(([name, schema]) =>
      globalCompletion(name, schema, runtime)
    ),
    ...Object.entries(runtime.functions ?? {}).map(([name, callable]) =>
      functionCompletion(name, callable, runtime)
    ),
  ];
  return (context: CompletionContext): CompletionResult | null => {
    const word = context.matchBefore(/[\w$]*/);
    if (!word || (word.from === word.to && !context.explicit)) {
      return null;
    }

    const tree = syntaxTree(context.state);
    const nodeBefore = tree.resolveInner(context.pos, -1);

    // Check context to determine what to suggest
    const parent = nodeBefore.parent;
    let charBeforeWord: string | null = null;
    for (let i = word.from - 1; i >= 0; i--) {
      const char = context.state.sliceDoc(i, i + 1);
      if (!/\s/.test(char)) {
        charBeforeWord = char;
        break;
      }
    }
    const isAfterDot =
      charBeforeWord === '.' ||
      nodeBefore.name === NODE.Dot ||
      parent?.name === NODE.PostfixExpression ||
      parent?.name === NODE.FieldAccess ||
      parent?.name === NODE.MethodCall;

    if (isAfterDot) {
      return {
        from: word.from,
        options: [],
      };
    }

    const bindings = visibleBindingsAt(
      tree,
      context.state.doc.toString(),
      context.pos,
      runtimeContext
    );
    const localCompletions = Array.from(bindings.values(), (binding) =>
      binding.value.callable
        ? functionCompletion(binding.name, binding.value.callable, runtime)
        : {
            label: binding.name,
            type: 'variable',
            detail: binding.kind === 'val' ? 'declared variable' : binding.kind,
          }
    );
    return {
      from: word.from,
      options: [
        ...OPEL_KEYWORD_COMPLETIONS,
        ...localCompletions,
        ...runtimeCompletions.filter(({ label }) => !bindings.has(label)),
      ],
    };
  };
}

function deprecationNotice(deprecated: OpelCallable['deprecated']) {
  if (!deprecated) {
    return undefined;
  }
  return typeof deprecated === 'string'
    ? `Deprecated: ${deprecated}`
    : 'Deprecated';
}

function globalCompletion(
  name: string,
  schema: OpelSchema,
  runtime: OpelRuntime
): Completion {
  let description: string | undefined;
  let deprecated: OpelCallable['deprecated'];
  resolveSchemaReference(schema, schema, runtime, (current) => {
    if (typeof current !== 'boolean') {
      description ??= current.description;
      deprecated ??= current.deprecated;
    }
  });

  return {
    label: name,
    type: 'variable',
    detail: deprecated ? 'Deprecated' : 'runtime global',
    info:
      [description, deprecationNotice(deprecated)].filter(Boolean).join('\n') ||
      undefined,
  };
}

function functionCompletion(
  name: string,
  callable: OpelCallable,
  runtime: OpelRuntime
): Completion {
  const describe = (schema: OpelSchema) =>
    schemaDisplayName(schema, runtime) ??
    schemaDescription(schema, schema, runtime);
  const signatures = callable.signatures.map((signature) => {
    const parameters = signature.parameters.map(
      ({ name, schema, optional }) => {
        const type = describe(schema);
        if (typeof name === 'string' && name) {
          return `${name}${optional ? '?' : ''}: ${type}`;
        }
        return optional ? `[${type}]` : type;
      }
    );
    const text = `${name}(${parameters.join(', ')}): ${describe(signature.returns)}`;
    const notice = deprecationNotice(signature.deprecated);
    return notice ? `${text} (${notice})` : text;
  });
  const deprecated =
    callable.deprecated ||
    (callable.signatures.length > 0 &&
      callable.signatures.every((signature) => signature.deprecated));

  return {
    label: name,
    type: 'function',
    detail: deprecated ? 'Deprecated' : undefined,
    info:
      [
        ...signatures,
        callable.description,
        deprecationNotice(callable.deprecated),
      ]
        .filter(Boolean)
        .join('\n') || undefined,
    apply: insertFunctionCall,
  };
}

function insertFunctionCall(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number
) {
  const { state } = view;
  const { main } = state.selection;
  const prefix = state.sliceDoc(from, to);
  const changes = state.changeByRange((range) => {
    const start = range.from + from - main.from;
    const end = to === main.from ? range.to : range.from + to - main.from;
    if (
      range !== main &&
      (start < 0 ||
        end > state.doc.length ||
        state.sliceDoc(start, start + prefix.length) !== prefix)
    ) {
      return { range };
    }

    const tail = /^([\w$]*)(\s*\()?/.exec(state.sliceDoc(end));
    const trailingName = tail?.[1] ?? '';
    const opening = tail?.[2];
    const insert = opening ? completion.label : `${completion.label}()`;
    return {
      changes: { from: start, to: end + trailingName.length, insert },
      range: EditorSelection.cursor(
        start + completion.label.length + (opening?.length ?? 1)
      ),
    };
  });
  view.dispatch({
    ...changes,
    annotations: pickedCompletion.of(completion),
    scrollIntoView: true,
    userEvent: 'input.complete',
  });
}
