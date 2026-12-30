import { parser } from '../generated/parser';
import {
  continuedIndent,
  indentNodeProp,
  delimitedIndent,
  foldNodeProp,
  foldInside,
  LRLanguage,
  LanguageSupport,
} from '@codemirror/language';
import { autocompletion } from '@codemirror/autocomplete';
import { EditorState, Prec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { opelCompletions } from '../autocomplete';
import { opelHover } from '../hover';
import { createRuntimeContext } from '../runtime';
import type { RuntimeContext } from '../runtime';
import { OPEL_NODE_NAMES as NODE } from '../syntax/nodes';
import type { OpelOptions } from '../types';

/// A language provider based on the OPEL
/// parser, extended with highlighting and indentation information.
/// OPEL is used for writing expressions in configuration and templating contexts.
export const opelLanguage = LRLanguage.define({
  name: 'opel',
  parser: parser.configure({
    props: [
      indentNodeProp.add({
        // OPEL-specific indentation rules
        [NODE.IfExpression]: continuedIndent({ except: /^\s*(else\b)/ }),
        [NODE.FunctionInstantiation]: continuedIndent(),
        [NODE.BlockExpression]: delimitedIndent({ closing: '}' }),
        [NODE.MapInstantiation]: delimitedIndent({ closing: '}' }),
        [NODE.ListInstantiation]: delimitedIndent({ closing: ']' }),
        [NODE.FunctionCall]: continuedIndent(),
        [NODE.MethodCall]: continuedIndent(),
        [NODE.Declaration]: continuedIndent({ except: /^\s*(val\b)/ }),
        [NODE.PostfixExpression]: continuedIndent(),
        // Add indentation for complex expressions
        [NODE.OrExpression]: continuedIndent(),
        [NODE.AndExpression]: continuedIndent(),
        [NODE.AdditionSubtractionExpression]: continuedIndent(),
        [NODE.MultiplicationDivisionExpression]: continuedIndent(),
      }),
      foldNodeProp.add({
        // OPEL structures that can be folded
        [`${NODE.BlockExpression} ${NODE.MapInstantiation} ${NODE.ListInstantiation} ${NODE.FunctionInstantiation}`]:
          foldInside,
        // Allow folding of complex if expressions
        [NODE.IfExpression]: foldInside,
      }),
    ],
  }),
  languageData: {
    // Indent trigger patterns
    indentOnInput: /^\s*(?:else\b|val\b|\}|\]|\)|;)$/,
    // Auto-close brackets, braces, and quotes
    closeBrackets: {
      brackets: ['(', '[', '{', "'", '"'],
      // Don't auto-close before certain characters
      before: ')]};\n\t ',
    },
    // Word characters for OPEL identifiers (includes $ and _)
    wordChars: '$_',
  },
});

const completionInfoTheme = Prec.lowest(
  EditorView.theme({
    '.cm-completionInfo': { overflowWrap: 'anywhere' },
  })
);

const singleSelection = Prec.highest(
  EditorState.transactionFilter.of((transaction) => {
    const selection = transaction.newSelection;
    return selection.ranges.length > 1
      ? [transaction, { selection: selection.asSingle(), sequential: true }]
      : transaction;
  })
);

export function createOpelLanguageSupport(runtimeContext: RuntimeContext) {
  return new LanguageSupport(opelLanguage, [
    opelLanguage.data.of({ autocomplete: opelCompletions(runtimeContext) }),
    autocompletion(),
    completionInfoTheme,
    singleSelection,
    opelHover(runtimeContext),
  ]);
}

/// OPEL language support with autocomplete and symbol hover.
export function opel(options: OpelOptions = {}) {
  return createOpelLanguageSupport(
    createRuntimeContext(options.runtime, options.onRuntimeIssues)
  );
}
