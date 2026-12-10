import { syntaxTree } from '@codemirror/language';
import { pickedCompletion } from '@codemirror/autocomplete';
import { EditorSelection, Text } from '@codemirror/state';
import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { SyntaxNode, Tree } from '@lezer/common';
import type {
  Completion,
  CompletionContext,
  CompletionResult,
} from '@codemirror/autocomplete';
import {
  completionBaseType,
  completionSchemaDescription,
  receiverMembersAt,
  visibleBindingsAt,
} from '../linter/semantics';
import {
  resolveSchemaReference,
  withIsolatedSchemaRoots,
} from '../linter/schema';
import type { SchemaResolution } from '../linter/schema';
import type { RuntimeContext } from '../runtime';
import { OPEL_KEYWORD_COMPLETIONS } from '../syntax/constants';
import { OPEL_NODE_NAMES as NODE } from '../syntax/nodes';
import type { OpelCallable, OpelRuntime, OpelSchema } from '../types';

const KEYWORDS = new Set<string>(
  OPEL_KEYWORD_COMPLETIONS.map(({ label }) => label)
);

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
      callableCompletion(name, [callable], runtime)
    ),
  ];
  return (context: CompletionContext): CompletionResult | null => {
    const word = context.matchBefore(/[\w$]*/);
    if (!word) {
      return null;
    }

    const { state } = context;
    const dotPosition = dotBefore(state, word.from);
    if (dotPosition !== undefined) {
      const dot = memberDot(syntaxTree(state), dotPosition);
      const receiver = dot?.parent?.parent?.parent?.getChild(NODE.Primary);
      const source = state.doc.toString();
      if (!dot || !receiver || insideString(source, dotPosition)) {
        return { from: word.from, options: [] };
      }
      const suffix = memberSuffix(source, dot, word.to);
      const existingName = suffix ? word.text + suffix : undefined;
      return withIsolatedSchemaRoots(() => {
        const { fields, methods } = receiverMembersAt(
          receiver,
          dotPosition,
          source,
          runtimeContext
        );
        return {
          from: word.from,
          options: [
            ...fields
              .filter(({ name }) => name !== existingName || !canUseDot(name))
              .map(({ name, definitions }) =>
                fieldCompletion(name, definitions, runtime)
              ),
            ...methods
              .filter(({ name }) => name !== existingName && canUseDot(name))
              .map(({ name, callables }) =>
                callableCompletion(name, callables, runtime, 'method')
              ),
          ],
        };
      });
    }
    if (word.from === word.to && !context.explicit) {
      return null;
    }

    const source = state.doc.toString();
    const suffix = /^[\w$]+/.exec(source.slice(word.to))?.[0];
    const existingName = suffix ? word.text + suffix : undefined;
    return withIsolatedSchemaRoots(() => {
      const bindings = visibleBindingsAt(
        syntaxTree(state),
        source,
        context.pos,
        runtimeContext
      );
      const localCompletions = Array.from(bindings.values(), (binding) => {
        if (binding.value.callable) {
          return callableCompletion(
            binding.name,
            [binding.value.callable],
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

function dotBefore(state: EditorState, from: number): number | undefined {
  for (let position = from - 1; position >= 0; position--) {
    const character = state.sliceDoc(position, position + 1);
    if (!/\s/.test(character)) {
      return character === '.' ? position : undefined;
    }
  }
  return undefined;
}

function memberDot(
  tree: Tree,
  position: number | undefined
): SyntaxNode | undefined {
  if (position === undefined) {
    return undefined;
  }
  const node = tree.resolveInner(position + 1, -1);
  if (
    node.name === NODE.Dot &&
    node.from === position &&
    node.parent?.parent?.name === NODE.Postfix
  ) {
    return node;
  }
  return undefined;
}

function canUseDot(name: string) {
  return /^[A-Za-z_$][\w$]*$/.test(name) && !KEYWORDS.has(name);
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

function schemaDetails(
  schema: OpelSchema,
  root: OpelSchema,
  runtime: OpelRuntime
) {
  let description: string | undefined;
  let deprecated: OpelCallable['deprecated'];
  // Use this schema's description and deprecation first.
  // Follow references to fill in either value if it is missing.
  resolveSchemaReference(schema, root, runtime, {
    readOnly: true,
    visit(current) {
      if (typeof current !== 'boolean') {
        description ??= current.description;
        deprecated ??= current.deprecated;
      }
    },
  });
  return { description, deprecated };
}

function globalCompletion(
  name: string,
  schema: OpelSchema,
  runtime: OpelRuntime
): Completion {
  const { description, deprecated } = schemaDetails(schema, schema, runtime);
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

function fieldCompletion(
  name: string,
  definitions: SchemaResolution[],
  runtime: OpelRuntime
): Completion {
  const baseType = completionBaseType(definitions, runtime);
  const details = definitions.map(({ schema, root }) =>
    schemaDetails(schema, root, runtime)
  );
  const descriptions = new Set(
    details.map(({ description }) => description).filter(Boolean)
  );
  const notices = new Set(
    details
      .map(({ deprecated }) => deprecationNotice(deprecated))
      .filter(Boolean)
  );
  return {
    label: name,
    type: 'property',
    detail: notices.size ? `${baseType} (Deprecated)` : baseType,
    info:
      [...[...descriptions].sort(), ...[...notices].sort()].join('\n') ||
      undefined,
    apply: insertCompletion,
  };
}

function callableCompletion(
  name: string,
  callables: readonly OpelCallable[],
  runtime: OpelRuntime,
  type: 'function' | 'method' = 'function'
): Completion {
  const deprecated = callables.every(
    (callable) =>
      callable.deprecated ||
      (callable.signatures.length > 0 &&
        callable.signatures.every((signature) => signature.deprecated))
  );

  let info: string | undefined;
  return {
    label: name,
    type,
    detail: deprecated
      ? 'Deprecated'
      : type === 'method'
        ? 'method'
        : undefined,
    get info() {
      info ??= [
        callables
          .flatMap(({ signatures }) => signatures)
          .map((signature) => {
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
        callables.map(({ description }) => description),
        callables.map(({ deprecated }) => deprecationNotice(deprecated)),
      ]
        .flatMap((lines) =>
          type === 'method' ? [...new Set(lines)].sort() : lines
        )
        .filter(Boolean)
        .join('\n');
      return info || undefined;
    },
    apply: insertCompletion,
  };
}

function memberSuffix(source: string, dot: SyntaxNode, end: number) {
  const name = dot.nextSibling;
  if (!name || name.from > end) {
    return '';
  }
  const suffix = source.slice(end, name.to);
  return /^[\w$]+$/.test(suffix) ? suffix : '';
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

  return !insideString(source, position);
}

// The parser recovers an unfinished string as an expression after the quote.
function insideString(source: string, position: number) {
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
  return quote !== undefined;
}

function insertCompletion(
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
  const { label, type } = completion;
  const field = type === 'property';
  const bracket = field && !canUseDot(label);
  const fieldText = bracket
    ? `['${label.replace(/[\\'\r\n]/g, '\\$&')}']`
    : label;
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

    let suffixLength: number;
    if (field || type === 'method') {
      const dot = memberDot(tree, dotBefore(state, start));
      if (!dot || insideString(source, dot.from)) {
        return { range };
      }
      suffixLength = memberSuffix(source, dot, end).length;
      if (field) {
        const insertFrom = bracket ? dot.from : start;
        const replaceEnd = bracket ? end + suffixLength : end;
        const separator =
          !bracket && suffixLength === 0 && /[\w$]/.test(source.charAt(end))
            ? ' '
            : '';
        // Keep escaped carriage returns in quoted keys as literal characters.
        const insert = Text.of((fieldText + separator).split('\n'));
        return {
          changes: { from: insertFrom, to: replaceEnd, insert },
          range: EditorSelection.cursor(
            insertFrom + insert.length - separator.length
          ),
        };
      }
    } else {
      suffixLength = /^[\w$]+/.exec(source.slice(end))?.[0].length ?? 0;
    }
    const nameEnd = end + suffixLength;
    const opening = /^\s*\(/.exec(source.slice(nameEnd))?.[0];
    const call = canInsertCall(source, tree, end);
    const changes = [{ from: start, to: end, insert: label }];
    if (call && !opening) {
      changes.push({ from: nameEnd, to: nameEnd, insert: '()' });
    }
    return {
      changes,
      range: EditorSelection.cursor(
        start +
          label.length +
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
