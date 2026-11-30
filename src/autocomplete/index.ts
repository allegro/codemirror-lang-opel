import { syntaxTree } from '@codemirror/language';
import type {
  Completion,
  CompletionContext,
  CompletionResult,
} from '@codemirror/autocomplete';
import { visibleBindingsAt } from '../linter/semantics';
import type { RuntimeContext } from '../runtime';
import { OPEL_KEYWORD_COMPLETIONS } from '../syntax/constants';
import { OPEL_NODE_NAMES as NODE } from '../syntax/nodes';

/**
 * Creates an autocomplete extension for OPEL
 */
export function opelCompletions(runtimeContext: RuntimeContext) {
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
      // After a dot, suggest methods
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
    const names: Completion[] = [];
    for (const binding of bindings.values()) {
      names.push({
        label: binding.name,
        type: 'variable',
        detail: binding.kind === 'val' ? 'declared variable' : binding.kind,
      });
    }
    for (const name of Object.keys(runtimeContext.runtime.globals ?? {})) {
      if (!bindings.has(name)) {
        names.push({ label: name, type: 'variable', detail: 'runtime global' });
      }
    }
    return {
      from: word.from,
      options: [...OPEL_KEYWORD_COMPLETIONS, ...names],
    };
  };
}
