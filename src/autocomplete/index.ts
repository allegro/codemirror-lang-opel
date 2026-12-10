import { syntaxTree } from '@codemirror/language';
import { pickedCompletion } from '@codemirror/autocomplete';
import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { SyntaxNode, Tree } from '@lezer/common';
import type {
  Completion,
  CompletionContext,
  CompletionResult,
} from '@codemirror/autocomplete';
import {
  completionSchemaDescription,
  visibleBindingsAt,
} from '../linter/semantics';
import {
  getSchemaTypes,
  resolveSchemaReference,
  withIsolatedSchemaRoots,
} from '../linter/schema';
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

    let charBeforeWord: string | null = null;
    for (let i = word.from - 1; i >= 0; i--) {
      const char = context.state.sliceDoc(i, i + 1);
      if (!/\s/.test(char)) {
        charBeforeWord = char;
        break;
      }
    }
    if (charBeforeWord === '.' || nodeBefore.name === NODE.Dot) {
      return {
        from: word.from,
        options: [],
      };
    }

    const source = context.state.doc.toString();
    const suffix = /^[\w$]+/.exec(source.slice(word.to))?.[0];
    const existingName = suffix ? word.text + suffix : undefined;
    return withIsolatedSchemaRoots(() => {
      const bindings = visibleBindingsAt(
        tree,
        source,
        context.pos,
        runtimeContext
      );
      const localCompletions = Array.from(bindings.values(), (binding) => {
        if (binding.value.callable) {
          return functionCompletion(
            binding.name,
            binding.value.callable,
            runtime
          );
        }
        return variableCompletion(binding.name, {
          detail: completionBaseType(binding.value, runtime),
        });
      });
      return {
        from: word.from,
        options: [
          ...OPEL_KEYWORD_COMPLETIONS,
          ...localCompletions,
          ...runtimeCompletions.filter(({ label }) => !bindings.has(label)),
        ].filter(({ label }) => label !== existingName),
      };
    });
  };
}

function variableCompletion(
  label: string,
  options: Pick<Completion, 'detail' | 'info'>
): Completion {
  return { label, type: 'variable', ...options };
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
  // Use this schema's description and deprecation first.
  // Follow references to fill in either value if it is missing.
  resolveSchemaReference(schema, schema, runtime, {
    readOnly: true,
    visit(current) {
      if (typeof current !== 'boolean') {
        description ??= current.description;
        deprecated ??= current.deprecated;
      }
    },
  });

  const baseType = withIsolatedSchemaRoots(() =>
    completionBaseType({ schema }, runtime)
  );
  return variableCompletion(name, {
    detail: deprecated ? `${baseType} (Deprecated)` : baseType,
    info:
      [description, deprecationNotice(deprecated)].filter(Boolean).join('\n') ||
      undefined,
  });
}

function completionBaseType(
  {
    schema,
    root = schema,
    mayReadNull,
  }: { schema: OpelSchema; root?: OpelSchema; mayReadNull?: boolean },
  runtime: OpelRuntime
): string {
  const types = getSchemaTypes(schema, root, runtime);
  if (types.length === 0) {
    return 'unknown';
  }
  if (mayReadNull && !types.includes('null')) {
    types.push('null');
  }
  return types
    .filter((type) => type !== 'never' || types.length === 1)
    .sort()
    .join(' | ');
}

function functionCompletion(
  name: string,
  callable: OpelCallable,
  runtime: OpelRuntime
): Completion {
  const deprecated =
    callable.deprecated ||
    (callable.signatures.length > 0 &&
      callable.signatures.every((signature) => signature.deprecated));

  let info: string | undefined;
  return {
    label: name,
    type: 'function',
    detail: deprecated ? 'Deprecated' : undefined,
    get info() {
      info ??= [
        ...callable.signatures.map((signature) => {
          const parameters = signature.parameters.map(
            ({ name, schema, optional }) => {
              const type = completionSchemaDescription(schema, runtime);
              if (typeof name === 'string' && name) {
                return `${name}${optional ? '?' : ''}: ${type}`;
              }
              return optional ? `[${type}]` : type;
            }
          );
          const text = `${name}(${parameters.join(', ')}): ${completionSchemaDescription(signature.returns, runtime, signature)}`;
          const notice = deprecationNotice(signature.deprecated);
          return notice ? `${text} (${notice})` : text;
        }),
        callable.description,
        deprecationNotice(callable.deprecated),
      ]
        .filter(Boolean)
        .join('\n');
      return info || undefined;
    },
    apply: insertFunctionCall,
  };
}

function canInsertCall(source: string, tree: Tree, position: number) {
  let node: SyntaxNode | null = tree.resolveInner(position, -1);
  for (; node; node = node.parent) {
    if (
      node.name === NODE.StringLiteral ||
      node.name === NODE.VariableName ||
      node.name === NODE.LambdaParams ||
      (node.name === NODE.Declaration &&
        position < (node.getChild(NODE.Assign)?.to ?? Infinity))
    ) {
      return false;
    }
  }

  // The parser recovers an unfinished string as an expression after the quote.
  let quote: string | undefined;
  for (let i = 0; i < position; i++) {
    const character = source[i];
    if (quote) {
      if (character === '\\') {
        i++;
      } else if (
        character === quote ||
        character === '\n' ||
        character === '\r'
      ) {
        quote = undefined;
      }
    } else if (character === "'" || character === '"') {
      quote = character;
    }
  }
  return quote === undefined;
}

function insertFunctionCall(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number
) {
  const { state } = view;
  const tree = syntaxTree(state);
  const source = state.doc.toString();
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

    const tail = /^([\w$]*)(\s*\()?/.exec(source.slice(end));
    const suffixLength = tail?.[1].length ?? 0;
    const opening = tail?.[2];
    const call = canInsertCall(source, tree, end);
    const changes = [{ from: start, to: end, insert: completion.label }];
    if (call && !opening) {
      const nameEnd = end + suffixLength;
      changes.push({ from: nameEnd, to: nameEnd, insert: '()' });
    }
    return {
      changes,
      range: EditorSelection.cursor(
        start +
          completion.label.length +
          (call ? suffixLength + (opening?.length ?? 1) : 0)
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
