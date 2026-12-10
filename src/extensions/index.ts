import { linter, lintGutter } from '@codemirror/lint';
import type { Extension } from '@codemirror/state';
import { createOpelLanguageSupport } from '../language';
import { createOpelLintSource } from '../linter';
import { createRuntimeContext } from '../runtime';
import type { OpelExtensionsOptions } from '../types';

/// OPEL language and lint extensions configured from one shared options object.
export function opelExtensions(
  options: OpelExtensionsOptions = {}
): Extension[] {
  const { enableLinter = true, includeLintGutter = true } = options;
  const runtimeContext = createRuntimeContext(
    options.runtime,
    options.onRuntimeIssues
  );
  const extensions: Extension[] = [createOpelLanguageSupport(runtimeContext)];

  if (enableLinter) {
    if (includeLintGutter) {
      extensions.push(lintGutter());
    }

    extensions.push(
      linter(
        createOpelLintSource(runtimeContext, options.warnOnLambdaDefinitions)
      )
    );
  }

  return extensions;
}
