import { PRIMITIVE_METHOD_RECEIVERS } from './method-receivers';
import type {
  OpelCallable,
  OpelMethodReceiver,
  OpelPrimitiveMethodReceiver,
  OpelRuntime,
  OpelRuntimeIssue,
  OpelSchema,
} from './types';

const EMPTY_RUNTIME: OpelRuntime = Object.freeze({});
export const MAX_SCHEMA_DEPTH = 128;

export interface RuntimeContext {
  readonly runtime: OpelRuntime;
}

const PRESENTATION_KEYS = new Set(['title', 'description']);
const SCHEMA_MAP_KEYS = [
  'properties',
  'patternProperties',
  'definitions',
  '$defs',
] as const;
const SCHEMA_CHILD_KEYS = ['items', 'additionalProperties'] as const;
const SCHEMA_COMPOSITION_KEYS = ['oneOf', 'anyOf', 'allOf'] as const;
const ISSUE_CODES = new Set([
  'invalid-runtime-entry',
  'duplicate-symbol',
  'invalid-schema',
  'unresolved-reference',
  'invalid-pattern',
  'invalid-signature',
  'invalid-metadata',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      freeze(child);
    }
  }
  return value;
}

function pointerSegment(value: string | number): string {
  return String(value).replace(/~/g, '~0').replace(/\//g, '~1');
}

function unescapePointer(value: string): string {
  return value.replace(/~1/g, '/').replace(/~0/g, '~');
}

function issue(
  code: OpelRuntimeIssue['code'],
  path: string,
  message: string,
  severity: OpelRuntimeIssue['severity'] = 'error'
): OpelRuntimeIssue {
  return { code, path, message, severity };
}

function addMetadataIssues(
  value: Record<string, unknown>,
  path: string,
  issues: OpelRuntimeIssue[]
) {
  for (const key of PRESENTATION_KEYS) {
    if (key in value && typeof value[key] !== 'string') {
      issues.push(
        issue(
          'invalid-metadata',
          `${path}/${key}`,
          `${key} must be a string`,
          'warning'
        )
      );
      delete value[key];
    }
  }
  if (
    'deprecated' in value &&
    typeof value.deprecated !== 'boolean' &&
    typeof value.deprecated !== 'string'
  ) {
    issues.push(
      issue(
        'invalid-metadata',
        `${path}/deprecated`,
        'deprecated must be a boolean or string',
        'warning'
      )
    );
    delete value.deprecated;
  }
}

function validateSchema(
  schema: unknown,
  path: string,
  root: Record<string, unknown>,
  schemas: Record<string, unknown>,
  issues: OpelRuntimeIssue[],
  active = new Set<unknown>(),
  expanding = new Set<unknown>(),
  isGlobalValue = false
): void {
  if (schema === true || schema === false) {
    return;
  }
  if (!isRecord(schema)) {
    issues.push(
      issue('invalid-schema', path, 'schema must be a boolean or object')
    );
    return;
  }
  if (expanding.has(schema)) {
    issues.push(
      issue('invalid-schema', path, 'schema composition contains a cycle')
    );
    return;
  }
  // Property and item recursion is valid; active nodes stop that traversal.
  if (active.has(schema)) {
    return;
  }
  if (active.size >= MAX_SCHEMA_DEPTH) {
    issues.push(
      issue(
        'invalid-schema',
        path,
        `schema exceeds maximum depth of ${MAX_SCHEMA_DEPTH}`
      )
    );
    return;
  }
  active.add(schema);
  expanding.add(schema);
  addMetadataIssues(schema, path, issues);

  if ('$ref' in schema) {
    if (typeof schema.$ref !== 'string') {
      issues.push(
        issue('invalid-schema', `${path}/$ref`, '$ref must be a string')
      );
    } else if (schema.$ref.startsWith('#/')) {
      const parts = schema.$ref.slice(2).split('/').map(unescapePointer);
      const definitions =
        parts[0] === 'definitions'
          ? root.definitions
          : parts[0] === '$defs'
            ? root.$defs
            : undefined;
      const target =
        isRecord(definitions) &&
        Object.prototype.hasOwnProperty.call(definitions, parts[1])
          ? definitions[parts[1]]
          : undefined;
      if (parts.length !== 2 || target === undefined) {
        issues.push(
          issue(
            'unresolved-reference',
            `${path}/$ref`,
            `unresolved reference ${schema.$ref}`
          )
        );
      } else {
        validateSchema(
          target,
          `${path}/$ref`,
          root,
          schemas,
          issues,
          active,
          expanding,
          isGlobalValue
        );
      }
    } else if (!Object.prototype.hasOwnProperty.call(schemas, schema.$ref)) {
      issues.push(
        issue(
          'unresolved-reference',
          `${path}/$ref`,
          `unresolved reference ${schema.$ref}`
        )
      );
    } else {
      validateSchema(
        schemas[schema.$ref],
        `${path}/$ref`,
        schemas[schema.$ref] as Record<string, unknown>,
        schemas,
        issues,
        active,
        expanding,
        isGlobalValue
      );
    }
  }

  validateSchemaKeywords(schema, path, issues);
  if ('callable' in schema) {
    if (isGlobalValue) {
      issues.push(
        issue(
          'invalid-runtime-entry',
          `${path}/callable`,
          'declare global functions in runtime.functions'
        )
      );
    }
    validateCallable(
      schema.callable,
      `${path}/callable`,
      schemas,
      issues,
      active
    );
  }
  validateSchemaChildren(
    schema,
    path,
    root,
    schemas,
    issues,
    active,
    expanding,
    isGlobalValue
  );
  expanding.delete(schema);
  active.delete(schema);
}

function validateSchemaKeywords(
  schema: Record<string, unknown>,
  path: string,
  issues: OpelRuntimeIssue[]
): void {
  if ('enum' in schema && !Array.isArray(schema.enum)) {
    issues.push(
      issue('invalid-schema', `${path}/enum`, 'enum must be an array')
    );
  }
  if ('type' in schema) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (
      types.some(
        (type) =>
          typeof type !== 'string' ||
          ![
            'string',
            'number',
            'integer',
            'boolean',
            'array',
            'object',
            'null',
          ].includes(type)
      )
    ) {
      issues.push(
        issue(
          'invalid-schema',
          `${path}/type`,
          'type contains an unsupported value'
        )
      );
    }
  }
  for (const key of SCHEMA_MAP_KEYS) {
    if (key in schema && !isRecord(schema[key])) {
      issues.push(
        issue('invalid-schema', `${path}/${key}`, `${key} must be an object`)
      );
    }
  }
  if (
    'required' in schema &&
    (!Array.isArray(schema.required) ||
      schema.required.some((name) => typeof name !== 'string'))
  ) {
    issues.push(
      issue(
        'invalid-schema',
        `${path}/required`,
        'required must be an array of strings'
      )
    );
  }
  if (isRecord(schema.patternProperties)) {
    for (const pattern of Object.keys(schema.patternProperties)) {
      try {
        new RegExp(pattern);
      } catch {
        issues.push(
          issue(
            'invalid-pattern',
            `${path}/patternProperties/${pointerSegment(pattern)}`,
            `invalid pattern ${pattern}`
          )
        );
      }
    }
  }
}

function validateSchemaChildren(
  schema: Record<string, unknown>,
  path: string,
  root: Record<string, unknown>,
  schemas: Record<string, unknown>,
  issues: OpelRuntimeIssue[],
  active: Set<unknown>,
  expanding: Set<unknown>,
  isGlobalValue: boolean
): void {
  for (const key of SCHEMA_MAP_KEYS) {
    if (isRecord(schema[key])) {
      for (const [name, child] of Object.entries(schema[key])) {
        validateSchema(
          child,
          `${path}/${key}/${pointerSegment(name)}`,
          root,
          schemas,
          issues,
          active,
          new Set()
        );
      }
    }
  }
  for (const key of SCHEMA_CHILD_KEYS) {
    if (!(key in schema)) {
      continue;
    }
    const value = schema[key];
    if (!isRecord(value) && typeof value !== 'boolean') {
      issues.push(
        issue(
          'invalid-schema',
          `${path}/${key}`,
          `${key} must be a boolean or schema object`
        )
      );
      continue;
    }
    validateSchema(
      value,
      `${path}/${key}`,
      root,
      schemas,
      issues,
      active,
      new Set()
    );
  }
  // Composed schemas describe the same value as their parent schema.
  for (const key of SCHEMA_COMPOSITION_KEYS) {
    if (key in schema && !Array.isArray(schema[key])) {
      issues.push(
        issue('invalid-schema', `${path}/${key}`, `${key} must be an array`)
      );
    }
    if (Array.isArray(schema[key])) {
      schema[key].forEach((child, index) =>
        validateSchema(
          child,
          `${path}/${key}/${index}`,
          root,
          schemas,
          issues,
          active,
          expanding,
          isGlobalValue
        )
      );
    }
  }
}

function validateCallable(
  value: unknown,
  path: string,
  schemas: Record<string, unknown>,
  issues: OpelRuntimeIssue[],
  active = new Set<unknown>()
) {
  if (!isRecord(value) || !Array.isArray(value.signatures)) {
    issues.push(
      issue('invalid-runtime-entry', path, 'callable must contain signatures')
    );
    return;
  }
  addMetadataIssues(value, path, issues);
  value.signatures.forEach((signature, index) => {
    const signaturePath = `${path}/signatures/${index}`;
    if (
      !isRecord(signature) ||
      !Array.isArray(signature.parameters) ||
      !('returns' in (signature ?? {}))
    ) {
      issues.push(
        issue(
          'invalid-signature',
          signaturePath,
          'signature must contain parameters and returns'
        )
      );
      return;
    }
    addMetadataIssues(signature, signaturePath, issues);
    if ('stable' in signature && typeof signature.stable !== 'boolean') {
      issues.push(
        issue(
          'invalid-metadata',
          `${signaturePath}/stable`,
          'stable must be a boolean',
          'warning'
        )
      );
      delete signature.stable;
    }
    let optional = false;
    signature.parameters.forEach((parameter, parameterIndex) => {
      const parameterPath = `${signaturePath}/parameters/${parameterIndex}`;
      if (!isRecord(parameter) || !('schema' in parameter)) {
        issues.push(
          issue(
            'invalid-signature',
            parameterPath,
            'parameter must contain schema'
          )
        );
        return;
      }
      if ('optional' in parameter && typeof parameter.optional !== 'boolean') {
        issues.push(
          issue(
            'invalid-signature',
            `${parameterPath}/optional`,
            'optional must be a boolean'
          )
        );
      }
      if (parameter.optional) {
        optional = true;
      } else if (optional) {
        issues.push(
          issue(
            'invalid-signature',
            parameterPath,
            'required parameters must precede optional parameters'
          )
        );
      }
      validateSchema(
        parameter.schema,
        `${parameterPath}/schema`,
        parameter.schema as Record<string, unknown>,
        schemas,
        issues,
        active
      );
    });
    validateSchema(
      signature.returns,
      `${signaturePath}/returns`,
      signature.returns as Record<string, unknown>,
      schemas,
      issues,
      active
    );
  });
}

type RuntimeCopies = {
  callables: WeakMap<OpelCallable, OpelCallable>;
  documents: WeakMap<object, OpelSchema>;
};

function cloneCallableSchemas(
  callable: OpelCallable,
  copies: RuntimeCopies
): OpelCallable {
  const cached = copies.callables.get(callable);
  if (cached) {
    return cached;
  }
  // Dispatch uses callable identity, and a return can refer back to its callable.
  const copy = { ...callable };
  copies.callables.set(callable, copy);
  copy.signatures = callable.signatures.map((signature) => ({
    ...signature,
    parameters: signature.parameters.map((parameter) => ({
      ...parameter,
      schema: cloneSchemaDocument(parameter.schema, copies),
    })),
    returns: cloneSchemaDocument(signature.returns, copies),
  }));
  return copy;
}

function cloneSchemaDocument(
  root: OpelSchema,
  copies: RuntimeCopies
): OpelSchema {
  if (typeof root === 'boolean') {
    return root;
  }
  const cached = copies.documents.get(root);
  if (cached !== undefined) {
    return cached;
  }

  // A shared child can resolve local references differently under each root.
  const schemas = new WeakMap<object, OpelSchema>();

  function clone(schema: OpelSchema): OpelSchema {
    if (typeof schema === 'boolean') {
      return schema;
    }
    const cached = schemas.get(schema);
    if (cached !== undefined) {
      return cached;
    }
    const copy = { ...schema };
    schemas.set(schema, copy);
    if (schema === root) {
      copies.documents.set(root, copy);
    }
    for (const key of SCHEMA_MAP_KEYS) {
      const children = schema[key];
      if (children) {
        copy[key] = Object.fromEntries(
          Object.entries(children).map(([name, child]) => [name, clone(child)])
        );
      }
    }
    for (const key of SCHEMA_CHILD_KEYS) {
      const child = schema[key];
      if (child !== undefined) {
        copy[key] = clone(child);
      }
    }
    for (const key of SCHEMA_COMPOSITION_KEYS) {
      const children = schema[key];
      if (children) {
        copy[key] = children.map(clone);
      }
    }
    if (schema.callable) {
      copy.callable = cloneCallableSchemas(schema.callable, copies);
    }
    return copy;
  }

  return clone(root);
}

/**
 * Clones and validates caller metadata before exposing an immutable runtime snapshot.
 * Only `undefined` means no runtime; every other root must be cloneable and object-shaped.
 * Why: Treating invalid roots as an empty runtime keeps linting safe without silently accepting malformed configuration.
 */
export function createRuntimeContext(
  input: OpelRuntime | undefined,
  onIssues?: (issues: readonly OpelRuntimeIssue[]) => void
): RuntimeContext {
  if (input === undefined) {
    return { runtime: EMPTY_RUNTIME };
  }
  const issues: OpelRuntimeIssue[] = [];
  let runtime: unknown;
  try {
    runtime = structuredClone(input);
  } catch {
    issues.push(
      issue('invalid-runtime-entry', '/', 'runtime must be a cloneable object')
    );
    onIssues?.(issues);
    return { runtime: EMPTY_RUNTIME };
  }
  if (!isRecord(runtime)) {
    issues.push(
      issue('invalid-runtime-entry', '/', 'runtime must be an object')
    );
    onIssues?.(issues);
    return { runtime: EMPTY_RUNTIME };
  }

  const globals = isRecord(runtime.globals) ? runtime.globals : {};
  const functions = isRecord(runtime.functions) ? runtime.functions : {};
  const schemas = isRecord(runtime.schemas) ? runtime.schemas : {};
  const methods = isRecord(runtime.methods) ? runtime.methods : {};
  if ('globals' in runtime && !isRecord(runtime.globals)) {
    issues.push(
      issue('invalid-runtime-entry', '/globals', 'globals must be an object')
    );
  }
  if ('functions' in runtime && !isRecord(runtime.functions)) {
    issues.push(
      issue(
        'invalid-runtime-entry',
        '/functions',
        'functions must be an object'
      )
    );
  }
  if ('schemas' in runtime && !isRecord(runtime.schemas)) {
    issues.push(
      issue('invalid-runtime-entry', '/schemas', 'schemas must be an object')
    );
  }
  if ('methods' in runtime && !isRecord(runtime.methods)) {
    issues.push(
      issue('invalid-runtime-entry', '/methods', 'methods must be an object')
    );
  }

  for (const name of Object.keys(schemas)) {
    validateSchema(
      schemas[name],
      `/schemas/${pointerSegment(name)}`,
      schemas[name] as Record<string, unknown>,
      schemas,
      issues
    );
  }
  for (const name of Object.keys(globals)) {
    validateSchema(
      globals[name],
      `/globals/${pointerSegment(name)}`,
      globals[name] as Record<string, unknown>,
      schemas,
      issues,
      new Set(),
      new Set(),
      true
    );
  }
  for (const name of Object.keys(functions)) {
    validateCallable(
      functions[name],
      `/functions/${pointerSegment(name)}`,
      schemas,
      issues
    );
  }
  for (const receiver of Object.keys(methods)) {
    if (
      !PRIMITIVE_METHOD_RECEIVERS.includes(
        receiver as OpelPrimitiveMethodReceiver
      ) &&
      !Object.prototype.hasOwnProperty.call(schemas, receiver)
    ) {
      issues.push(
        issue(
          'unresolved-reference',
          `/methods/${pointerSegment(receiver)}`,
          `unresolved method receiver "${receiver}"`
        )
      );
    }
    if (!isRecord(methods[receiver])) {
      issues.push(
        issue(
          'invalid-runtime-entry',
          `/methods/${pointerSegment(receiver)}`,
          'methods must be an object'
        )
      );
      continue;
    }
    for (const name of Object.keys(
      methods[receiver] as Record<string, unknown>
    )) {
      validateCallable(
        (methods[receiver] as Record<string, unknown>)[name],
        `/methods/${pointerSegment(receiver)}/${pointerSegment(name)}`,
        schemas,
        issues
      );
    }
  }
  for (const name of Object.keys(globals)) {
    if (Object.prototype.hasOwnProperty.call(functions, name)) {
      issues.push(
        issue(
          'duplicate-symbol',
          `/globals/${pointerSegment(name)}`,
          `symbol ${name} exists as both global and function`
        )
      );
    }
  }

  const semanticErrors = issues.some((entry) => entry.severity === 'error');
  if (issues.length > 0) {
    onIssues?.(issues);
  }
  if (semanticErrors) {
    return { runtime: EMPTY_RUNTIME };
  }

  const copies: RuntimeCopies = {
    callables: new WeakMap(),
    documents: new WeakMap(),
  };
  for (const definitions of new Set([schemas, globals])) {
    for (const name of Object.keys(definitions)) {
      definitions[name] = cloneSchemaDocument(
        definitions[name] as OpelSchema,
        copies
      );
    }
  }
  const methodGroups = Object.values(methods) as Record<string, unknown>[];
  for (const callables of new Set([functions, ...methodGroups])) {
    for (const name of Object.keys(callables)) {
      callables[name] = cloneCallableSchemas(
        callables[name] as OpelCallable,
        copies
      );
    }
  }
  return { runtime: freeze(runtime as OpelRuntime) };
}

export function isRuntimeSchema(schema: unknown): schema is OpelSchema {
  return schema === true || schema === false || isRecord(schema);
}

export function receiverForTypes(
  types: readonly string[]
): OpelMethodReceiver[] {
  return types.filter((type): type is OpelMethodReceiver =>
    PRIMITIVE_METHOD_RECEIVERS.includes(type as OpelPrimitiveMethodReceiver)
  );
}

export const runtimeIssueCodes = ISSUE_CODES;
