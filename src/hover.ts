import { syntaxTree } from '@codemirror/language';
import { EditorView, hoverTooltip } from '@codemirror/view';
import type { Tooltip } from '@codemirror/view';
import { schemaAllowsType, withIsolatedSchemaRoots } from './linter/schema';
import { describeSymbolType, inspectSymbol } from './linter/semantics';
import type { RuntimeContext } from './runtime';
import {
  callableDetails,
  deprecationNotice,
  schemaMetadata,
} from './symbol-details';
import { OPEL_NODE_NAMES as NODE } from './syntax/nodes';

const hoverTheme = EditorView.baseTheme({
  '.cm-opel-hover': {
    padding: '4px 8px',
    maxWidth: '60ch',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
});

export function opelHover(runtimeContext: RuntimeContext) {
  return [
    hoverTooltip(createOpelHoverSource(runtimeContext), { hideOnChange: true }),
    hoverTheme,
  ];
}

export function createOpelHoverSource(runtimeContext: RuntimeContext) {
  const { runtime } = runtimeContext;
  return (view: EditorView, pos: number, side: -1 | 1): Tooltip | null => {
    const { state } = view;
    const node = syntaxTree(state).resolveInner(pos, side);
    if (node.name !== NODE.Identifier || node.from === node.to) {
      return null;
    }

    const name = state.sliceDoc(node.from, node.to);
    const details = withIsolatedSchemaRoots(() => {
      const symbol = inspectSymbol(node, state.doc.toString(), runtimeContext);
      if (!symbol) {
        return;
      }
      if ('callables' in symbol) {
        return symbol.callables.flatMap((callable) =>
          callableDetails(name, callable, runtime)
        );
      }

      const { schema, root = schema, mayReadNull } = symbol.value;
      const metadata = schemaMetadata(schema, runtime, root);
      const callable = symbol.value.callable ?? metadata.callable;
      let lines: string[];
      if (callable) {
        lines = callableDetails(name, callable, runtime);
      } else {
        const type = describeSymbolType(schema, runtime, root);
        const nullable =
          mayReadNull && !schemaAllowsType(schema, 'null', root, runtime);
        lines = [`${name}: ${type}${nullable ? ' | null' : ''}`];
      }
      return [
        ...lines,
        metadata.description,
        deprecationNotice(metadata.deprecated),
      ];
    });
    const text = details && [...new Set(details.filter(Boolean))].join('\n');
    if (!text) {
      return null;
    }

    return {
      pos: node.from,
      end: node.to,
      above: true,
      create(view) {
        const dom = view.dom.ownerDocument.createElement('div');
        dom.className = 'cm-opel-hover';
        dom.textContent = text;
        return { dom };
      },
    };
  };
}
