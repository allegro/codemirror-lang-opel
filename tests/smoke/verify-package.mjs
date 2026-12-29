import { EditorState } from '@codemirror/state';
import { CompletionContext } from '@codemirror/autocomplete';
import {
  opel,
  opelLanguage,
  opelExtensions,
  opelLinter,
} from '@allegro/codemirror-lang-opel';

if (typeof opel !== 'function') {
  throw new Error('opel export is not callable');
}

if (typeof opelLanguage !== 'object') {
  throw new Error('opelLanguage export is not available');
}

if (typeof opelExtensions !== 'function') {
  throw new Error('opelExtensions export is not callable');
}

if (typeof opelLinter !== 'function') {
  throw new Error('opelLinter export is not callable');
}

for (const [support, name, doc, explicit] of [
  [opel(), 'if', '', true],
  [opel({ runtime: { globals: { axisScale: true } } }), 'axisScale', '', true],
  [opel(), 'key', "{'key': 1}.", false],
]) {
  const state = EditorState.create({ doc, extensions: support });
  const pos = state.doc.length;
  const [source] = state.languageDataAt('autocomplete', pos);
  const result = source(new CompletionContext(state, pos, explicit));
  if (!result?.options.some((option) => option.label === name)) {
    throw new Error(`expected opel() to suggest ${name}`);
  }
}

const extensions = opelExtensions();
if (!Array.isArray(extensions) || extensions.length === 0) {
  throw new Error('opelExtensions did not return any extensions');
}

const state = EditorState.create({
  doc: 'val x = 1; x + 1',
  extensions: [opelLanguage, ...extensions],
});

const tree = opelLanguage.parser.parse(state.doc.toString());
if (tree.length === 0) {
  throw new Error('parser did not produce a syntax tree');
}

const diagnostics = opelLinter()({
  state,
});

if (!Array.isArray(diagnostics)) {
  throw new Error('opelLinter did not return diagnostics');
}

if (diagnostics.length !== 0) {
  throw new Error('expected no diagnostics for valid code');
}
