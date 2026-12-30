import { resolveSchemaReference } from './linter/schema';
import { describeSignature } from './linter/semantics';
import type { OpelCallable, OpelRuntime, OpelSchema } from './types';

export function deprecationNotice(deprecated: OpelCallable['deprecated']) {
  if (!deprecated) {
    return undefined;
  }
  return typeof deprecated === 'string'
    ? `Deprecated: ${deprecated}`
    : 'Deprecated';
}

export function schemaMetadata(
  schema: OpelSchema,
  runtime: OpelRuntime,
  root = schema
) {
  let description: string | undefined;
  let deprecated: OpelCallable['deprecated'];
  let callable: OpelCallable | undefined;
  // Use this schema's metadata first.
  // Follow references to fill in any value that is missing.
  resolveSchemaReference(schema, root, runtime, {
    readOnly: true,
    visit(current) {
      if (typeof current !== 'boolean') {
        description ??= current.description;
        deprecated ??= current.deprecated;
        callable ??= current.callable;
      }
    },
  });
  return { description, deprecated, callable };
}

export function callableDetails(
  name: string,
  callable: OpelCallable,
  runtime: OpelRuntime
): string[] {
  return [
    ...callable.signatures.map((signature) => {
      const text = describeSignature(name, signature, runtime);
      const notice = deprecationNotice(signature.deprecated);
      return notice ? `${text} (${notice})` : text;
    }),
    callable.description,
    deprecationNotice(callable.deprecated),
  ].filter((line): line is string => Boolean(line));
}
