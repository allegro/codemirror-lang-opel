import type { Diagnostic } from '@codemirror/lint';
import type { SyntaxNode, Tree } from '@lezer/common';
import type {
  OpelCallable,
  OpelMethodReceiver,
  OpelPrimitiveMethodReceiver,
  OpelPrimitive,
  OpelParameter,
  OpelRuntime,
  OpelSchema,
  OpelSignature,
} from '../types';
import type { RuntimeContext } from '../runtime';
import { PRIMITIVE_METHOD_RECEIVERS } from '../method-receivers';
import { OPEL_NODE_NAMES as NODE } from '../syntax/nodes';
import { findSimilarTerms } from './similar-terms';
import type { SchemaValue } from './schema-compatibility';
import { isValueCompatibleWithSchema as isSchemaValueCompatible } from './schema-compatibility';
import {
  isRecord,
  schemaObject,
  schemaBranchRoot,
  schemaRootFor,
  createUnionSchema,
  createMapLiteralSchema,
  mapPropertyMayReadNull,
  schemaForAdditionalProperty,
  schemaForNumericMapKey,
  combineSchemaValues,
  resolveSchemaReference,
  resolveSchemaVariants,
  getSchemaTypes,
  withIsolatedSchemaRoots,
  schemaAllowsType,
  valueType,
  matchingPatternProperties,
  literalEqual,
} from './schema';
import type { SchemaResolution } from './schema';

const EXPRESSION_NODES = new Set<string>([
  NODE.Expression,
  NODE.OrExpression,
  NODE.AndExpression,
  NODE.EqualityExpression,
  NODE.RelationalExpression,
  NODE.AdditionSubtractionExpression,
  NODE.MultiplicationDivisionExpression,
  NODE.UnaryExpression,
  NODE.Primary,
  NODE.Atom,
  NODE.PostfixExpression,
]);

// Unknown and impossible values use ANY_VALUE_SCHEMA and NO_VALUES_SCHEMA.
// Undefined literals are unavailable; errors suppress dependent diagnostics.
type StablePath = { root: string; segments: string[] };
const LAMBDA_RETURN_ROOTS = new WeakMap<OpelSignature, OpelSchema>();
type Value = SchemaValue & {
  callable?: OpelCallable;
  // Set by call analysis when every matching signature is marked stable.
  // The call site turns it into a path and clears it.
  stableSignatureKey?: string;
  // Identity of a pure expression over operands that all have a stable identity.
  operandKey?: string;
  error?: boolean;
  // A read can produce null outside its inferred schema, such as for an absent key.
  mayReadNull?: boolean;
  path?: StablePath;
  // A computed string can identify a repeated map key without enabling guard narrowing.
  computedPropertyPath?: StablePath;
  propertyPath?: { parent: Value; name: string };
  condition?: {
    evaluate: (env: Environment) => ConditionResult;
    negated?: boolean;
  };
  numericText?: string;
};

type NarrowedSchema = {
  schema: OpelSchema;
  root: OpelSchema;
  mayReadNull?: boolean;
};
type ReplayBudget = { remaining: number };
const UNREFINED_PROPERTY = Symbol('unrefined property');
type ReplayResult = NarrowedSchema | typeof UNREFINED_PROPERTY | undefined;
type NarrowingReplay = (
  value: Value,
  budget: ReplayBudget,
  useSnapshot: boolean
) => ReplayResult;
type PropertyRefinement = {
  parent?: NarrowedSchema;
  dependsOnHigherAncestors?: boolean;
  replay: NarrowingReplay;
};
type NarrowedValue = NarrowedSchema & {
  path: StablePath;
  conditional?: boolean;
  recheck?: NarrowingReplay;
  property?: PropertyRefinement;
};
// Schema refinements keyed by the stable paths they apply to.
type PathNarrowings = ReadonlyMap<string, NarrowedValue>;
type ConditionResult = {
  canBeTrue: boolean;
  canBeFalse: boolean;
  whenTrue: PathNarrowings;
  whenFalse: PathNarrowings;
};

type Binding = {
  name: string;
  from: number;
  to: number;
  value: Value;
  used: boolean;
};

type Environment = Map<string, Binding>;
// Each analysis uses fresh environments, so branch refinements stay editor-local.
const ENVIRONMENT_NARROWINGS = new WeakMap<Environment, PathNarrowings>();

// Boolean schemas: true accepts any value; false accepts no values.
const ANY_VALUE_SCHEMA = true;
const NO_VALUES_SCHEMA = false;
const NULL_VALUE_SCHEMA: OpelSchema = { type: 'null' };
// Inferred containers and lambdas keep guard information alongside their types.
const NULLABLE_LIST_INDICES = new WeakMap<object, ReadonlySet<number>>();
const LAMBDA_RETURN_MAY_READ_NULL = new WeakSet<OpelSignature>();
const MAX_SAVED_GUARD_REPLAYS = 128;
const MAX_PROPERTY_REFINEMENT_STEPS = 128;

function createEnvironment(
  bindings?: Iterable<readonly [string, Binding]>,
  narrowings: PathNarrowings = new Map()
): Environment {
  const environment = new Map(bindings) as Environment;
  ENVIRONMENT_NARROWINGS.set(environment, narrowings);
  return environment;
}

function environmentNarrowings(env: Environment): PathNarrowings {
  let narrowings = ENVIRONMENT_NARROWINGS.get(env);
  if (!narrowings) {
    narrowings = new Map();
    ENVIRONMENT_NARROWINGS.set(env, narrowings);
  }
  return narrowings;
}

function cloneEnvironment(
  env: Environment,
  narrowings = environmentNarrowings(env)
) {
  return createEnvironment(env, narrowings);
}

function stablePathKey(path: StablePath): string {
  return JSON.stringify([path.root, ...path.segments]);
}

// Derived values resolve local references against the document that introduced them.
function schemaRootForValue(value: Value): OpelSchema {
  return value.root ?? value.schema;
}

function valueTypeAlternatives(value: Value, runtime: OpelRuntime) {
  const types = value.mayReadNull ? ['null'] : [];
  let hasUnknown = false;
  const variants = resolveSchemaVariants(
    value.schema,
    schemaRootForValue(value),
    runtime
  );
  for (const variant of variants) {
    if (variant.schema === false) {
      continue;
    }
    const variantTypes = getSchemaTypes(variant.schema, variant.root, runtime);
    hasUnknown ||= variantTypes.length === 0;
    types.push(...variantTypes);
  }
  return { types, hasUnknown };
}

function valueHasOnlyTypes(
  value: Value,
  runtime: OpelRuntime,
  allowedTypes: readonly string[]
): boolean {
  const { types, hasUnknown } = valueTypeAlternatives(value, runtime);
  return (
    !hasUnknown &&
    types.length > 0 &&
    types.every((type) => allowedTypes.includes(type))
  );
}

function narrowingSchema(value: Value): NarrowedSchema {
  return {
    schema: value.schema,
    root: schemaRootForValue(value),
    mayReadNull: value.mayReadNull,
  };
}

function withNarrowedSchema(value: Value, narrowed: NarrowedSchema): Value {
  return {
    ...value,
    ...narrowingSchema(narrowed),
    callable:
      narrowed.schema === NULL_VALUE_SCHEMA ? undefined : value.callable,
  };
}

type SemanticContext = {
  source: string;
  runtime: OpelRuntime;
  diagnostics: Diagnostic[];
  deprecated: Set<string>;
  suppressUnknownIdentifierAt: ReadonlySet<number>;
  remainingGuardReplays: number;
  // Interned identities of stable calls and operators, shared across one analysis.
  identityIds: Map<string, string>;
};

function isImpossibleValue(value: Value, ctx: SemanticContext): boolean {
  const types = getSchemaTypes(
    value.schema,
    schemaRootForValue(value),
    ctx.runtime
  );
  return types.length > 0 && types.every((type) => type === 'never');
}

type SemanticAnalysisOptions = {
  suppressUnknownIdentifierAt?: ReadonlySet<number>;
};

export function analyzeRuntimeSemantics(
  tree: SyntaxNode,
  source: string,
  context: RuntimeContext,
  options: SemanticAnalysisOptions = {}
): Diagnostic[] {
  const ctx = createSemanticContext(source, context, options);
  const body = tree.getChild(NODE.Body);
  if (body) {
    analyzeScopeBody(body, createEnvironment(), ctx);
  }
  return ctx.diagnostics;
}

function createSemanticContext(
  source: string,
  context: RuntimeContext,
  options: SemanticAnalysisOptions = {}
): SemanticContext {
  return {
    source,
    runtime: context.runtime,
    diagnostics: [],
    deprecated: new Set(),
    suppressUnknownIdentifierAt:
      options.suppressUnknownIdentifierAt ?? new Set(),
    remainingGuardReplays: MAX_SAVED_GUARD_REPLAYS,
    identityIds: new Map(),
  };
}

export function visibleBindingsAt(
  tree: Tree,
  source: string,
  position: number,
  context: RuntimeContext
) {
  const ctx = createSemanticContext(source, context);
  // Lezer can end an unfinished expression before the whitespace at the cursor.
  const anchor = source.slice(0, position).trimEnd().length;
  const env = environmentAt(tree.resolveInner(anchor, -1), position, ctx);
  for (const [name, binding] of env) {
    env.set(name, { ...binding, value: valueInScope(env, binding.value, ctx) });
  }
  return env;
}

function environmentAt(
  anchor: SyntaxNode,
  position: number,
  ctx: SemanticContext
): Environment {
  const path: SyntaxNode[] = [];
  for (let node: SyntaxNode | null = anchor; node; node = node.parent) {
    path.push(node);
  }

  let env = createEnvironment();
  for (const [index, node] of path.reverse().entries()) {
    if (node.name === NODE.Body) {
      bindDeclarations(node, env, ctx, position);
    } else if (node.name === NODE.FunctionInstantiation) {
      const arrow = node.getChild(NODE.Arrow);
      if (arrow && arrow.to <= position) {
        env = cloneEnvironment(env);
        bindLambdaParameters(node, env, ctx);
      }
    } else if (node.name === NODE.IfExpression) {
      const test = node.getChild(NODE.Expression);
      const close = node.getChild(NODE.RParen);
      if (test && close && close.to <= position) {
        const condition = conditionFromValue(
          analyzeBooleanOperand(test, env, ctx),
          env,
          ctx.runtime
        );
        const otherwise = node.getChild(NODE.Else);
        env = cloneEnvironment(
          env,
          otherwise && otherwise.to <= position
            ? condition.whenFalse
            : condition.whenTrue
        );
      }
    } else if (
      node.name === NODE.AndExpression ||
      node.name === NODE.OrExpression
    ) {
      const operand = path[index + 1];
      if (!operand) {
        continue;
      }
      const isAnd = node.name === NODE.AndExpression;
      const preceding = node
        .getChildren(isAnd ? NODE.EqualityExpression : NODE.AndExpression)
        .filter((child) => child.to <= operand.from);
      if (preceding.length === 0) {
        continue;
      }
      const condition = evaluateLogicalCondition(
        preceding.length,
        env,
        isAnd ? 'and' : 'or',
        ctx,
        (operandIndex, scope) =>
          analyzeBooleanOperand(preceding[operandIndex], scope, ctx)
      );
      env = cloneEnvironment(
        env,
        isAnd ? condition.whenTrue : condition.whenFalse
      );
    }
  }
  return env;
}

export function receiverMembersAt(
  receiver: SyntaxNode,
  position: number,
  source: string,
  context: RuntimeContext
) {
  const ctx = createSemanticContext(source, context);
  const env = environmentAt(receiver, position, ctx);
  const value = analyzeExpression(receiver, env, ctx);
  const alternatives = value.error
    ? []
    : receiverAlternatives(value, ctx.runtime).filter(
        ({ type }) => type !== 'null'
      );
  const [first] = alternatives;
  if (!first) {
    return { fields: [], methods: [] };
  }

  const objectsByAlternative = alternatives.map(({ schema, root, type }) => ({
    root,
    object:
      type === 'object' || type === 'unknown' ? schemaObject(schema) : null,
  }));
  const fieldNames = new Set(
    objectsByAlternative.flatMap(({ object }) => {
      const properties = object?.properties;
      const required = object?.required;
      return [
        ...(isRecord(properties) ? Object.keys(properties) : []),
        ...(Array.isArray(required)
          ? required.filter((name) => typeof name === 'string')
          : []),
      ];
    })
  );
  const fields = [...fieldNames].sort().flatMap((name) => {
    const definitions = objectsByAlternative.map(({ object, root }) => {
      if (!object) {
        return undefined;
      }
      const property =
        resolveExplicitProperty(object, name, root, ctx.runtime) ??
        resolveAdditionalProperty(object, name, root, ctx);
      return property || undefined;
    });
    return definitions.every((field) => field !== undefined)
      ? [{ name, definitions }]
      : [];
  });

  const methodNames = new Set(
    first.receivers.flatMap((receiver) =>
      Object.keys(methodRegistrations(ctx.runtime, receiver) ?? {})
    )
  );
  const methods = [...methodNames].sort().flatMap((name) => {
    const callables = alternatives.map(({ receivers }) =>
      registeredMethod(ctx.runtime, receivers, name)
    );
    return callables.every((callable) => callable !== undefined)
      ? [{ name, callables: [...new Set(callables)] }]
      : [];
  });
  return { fields, methods };
}

function analyzeScopeBody(
  body: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  const bindings = bindDeclarations(body, env, ctx);
  const expression = body.getChild(NODE.Expression);
  const result = expression
    ? analyzeExpression(expression, env, ctx)
    : { schema: ANY_VALUE_SCHEMA };
  addUnusedBindingDiagnostics(bindings, ctx);
  return result;
}

// Infer each initializer before inserting its binding; declarations are visible in source order.
function bindDeclarations(
  body: SyntaxNode,
  env: Environment,
  ctx: SemanticContext,
  position?: number
): Binding[] {
  const bindings: Binding[] = [];
  const declarations = body.getChild(NODE.Declarations);
  if (declarations) {
    for (const declaration of declarations.getChildren(NODE.Declaration)) {
      const expression = declaration.getChild(NODE.Expression);
      if (
        position !== undefined &&
        (declaration.to > position ||
          (declaration.to === position &&
            !declaration.getChild(NODE.Semicolon) &&
            (!expression || expression.to === position)))
      ) {
        break;
      }
      const nameNode = declaration
        .getChild(NODE.VariableName)
        ?.getChild(NODE.Identifier);
      let value = expression
        ? analyzeExpression(expression, env, ctx)
        : { schema: ANY_VALUE_SCHEMA };
      if (nameNode) {
        const name = ctx.source.slice(nameNode.from, nameNode.to);
        value = value.path
          ? value
          : {
              ...value,
              path: { root: `binding:${nameNode.from}`, segments: [] },
            };
        const isRuntimeGlobal = Object.prototype.hasOwnProperty.call(
          ctx.runtime.globals ?? {},
          name
        );
        const isRuntimeFunction = Object.prototype.hasOwnProperty.call(
          ctx.runtime.functions ?? {},
          name
        );
        if (!env.has(name) && (isRuntimeGlobal || isRuntimeFunction)) {
          addDiagnostic(
            nameNode,
            'error',
            isRuntimeFunction
              ? `Cannot redeclare runtime global function '${name}'`
              : `Cannot redeclare runtime global '${name}'`,
            ctx.diagnostics
          );
        }
        const binding: Binding = {
          name,
          from: nameNode.from,
          to: nameNode.to,
          value,
          used: false,
        };
        bindings.push(binding);
        env.set(name, binding);
      }
    }
  }
  return bindings;
}

function addUnusedBindingDiagnostics(
  bindings: Binding[],
  ctx: SemanticContext
): void {
  for (const binding of bindings) {
    if (!binding.used) {
      ctx.diagnostics.push({
        from: binding.from,
        to: binding.to,
        severity: 'warning',
        message: `Variable "${binding.name}" is declared but never used.`,
      });
    }
  }
}

function analyzeExpression(
  node: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  switch (node.name) {
    case NODE.Expression:
      return analyzeExpression(node.firstChild ?? node, env, ctx);
    case NODE.IfExpression:
      return analyzeConditional(node, env, ctx);
    case NODE.FunctionCall:
      return analyzeFunctionCall(node, env, ctx);
    case NODE.FunctionInstantiation:
      return analyzeLambda(node, env, ctx);
    case NODE.PostfixExpression:
      return analyzePostfixExpression(node, env, ctx);
    case NODE.Primary: {
      const postfixExpression = node.getChild(NODE.PostfixExpression);
      if (postfixExpression) {
        return analyzeExpression(postfixExpression, env, ctx);
      }
      const atom = node.getChild(NODE.Atom);
      return atom
        ? analyzeExpression(atom, env, ctx)
        : { schema: ANY_VALUE_SCHEMA };
    }
    case NODE.Atom:
      return analyzeAtom(node, env, ctx);
    case NODE.NamedValue:
    case NODE.Number:
    case NODE.StringLiteral: {
      const literal = readLiteralValue(node, ctx.source);
      if (literal.hasLiteralValue) {
        const numericText =
          node.name === NODE.Number
            ? ctx.source.slice(node.from, node.to)
            : undefined;
        return {
          schema: {
            type: (numericText
              ? numericLiteralType(numericText)
              : valueType(literal.value)) as OpelPrimitive,
          },
          literal: literal.value,
          ...(numericText ? { numericText } : {}),
        };
      }
      break;
    }
    case NODE.BlockExpression: {
      const body = node.getChild(NODE.Body);
      return body
        ? analyzeScopeBody(body, cloneEnvironment(env), ctx)
        : { schema: ANY_VALUE_SCHEMA };
    }
    case NODE.FunctionBody:
      return node.firstChild
        ? analyzeExpression(node.firstChild, env, ctx)
        : { schema: ANY_VALUE_SCHEMA };
    case NODE.UnaryExpression:
      return analyzeUnary(node, env, ctx);
  }
  return analyzeOperators(node, env, ctx);
}

function analyzeUnary(
  node: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  const operand: Value = node.lastChild
    ? analyzeExpression(node.lastChild, env, ctx)
    : { schema: ANY_VALUE_SCHEMA };
  const operator = node.firstChild;
  if (operator?.name !== NODE.Not && operator?.name !== NODE.Minus) {
    return operand;
  }
  const invalidFunction = hasInvalidFunctionOperand([operand], ctx.runtime);
  if (invalidFunction) {
    addInvalidFunctionOperandDiagnostic(operator, ctx);
  }
  if (operator.name === NODE.Not) {
    const condition = operand.condition;
    return {
      schema: { type: 'boolean' },
      literal:
        typeof operand.literal === 'boolean' ? !operand.literal : undefined,
      error: invalidFunction || operand.error,
      condition: condition
        ? { evaluate: condition.evaluate, negated: !condition.negated }
        : undefined,
      operandKey: operatorKey(ctx, 'not', [operand]),
    };
  }
  if (invalidFunction) {
    return { schema: ANY_VALUE_SCHEMA, error: true };
  }
  if (typeof operand.literal === 'number') {
    const literal = -operand.literal;
    const numericText = operand.numericText
      ? `-${operand.numericText}`
      : undefined;
    return {
      schema: {
        type: (numericText
          ? numericLiteralType(numericText)
          : valueType(literal)) as OpelPrimitive,
      },
      literal,
      error: operand.error,
      numericText,
    };
  }
  let schema: OpelSchema = true;
  const { types, hasUnknown } = valueTypeAlternatives(operand, ctx.runtime);
  // Negation treats null as zero.
  if (
    hasUnknown ||
    types.some(
      (type) => type === 'integer' || type === 'number' || type === 'null'
    )
  ) {
    const isInteger =
      !hasUnknown &&
      types.every((type) => type === 'integer' || type === 'null');
    schema = {
      type: isInteger ? 'integer' : 'number',
    };
  }
  return {
    schema,
    error: operand.error,
    operandKey: operatorKey(ctx, 'negate', [operand]),
  };
}

function analyzeConditional(
  node: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  // The expressions are condition, then-branch, and else-branch; while editing,
  // the unfinished expression may not contain the else-branch yet.
  const expressions = node.getChildren(NODE.Expression);
  if (expressions.length >= 2) {
    const test = analyzeBooleanOperand(expressions[0], env, ctx);
    const condition = conditionFromValue(test, env, ctx.runtime);
    const values: Value[] = [];
    if (condition.canBeTrue) {
      values.push(
        analyzeExpression(
          expressions[1],
          cloneEnvironment(env, condition.whenTrue),
          ctx
        )
      );
    }
    if (expressions[2] && condition.canBeFalse) {
      values.push(
        analyzeExpression(
          expressions[2],
          cloneEnvironment(env, condition.whenFalse),
          ctx
        )
      );
    }
    return values.length === 0
      ? { schema: NO_VALUES_SCHEMA }
      : {
          schema: createUnionSchema(
            values.map((value) => value.schema),
            values.map(schemaRootForValue)
          ),
          mayReadNull: values.some((value) => value.mayReadNull),
          error: test.error,
        };
  }
  return analyzeOperators(node, env, ctx);
}

type Narrowing = NarrowedSchema & { possible: boolean };
type NarrowingFilter = (value: Value) => Narrowing;

function isSameSchema(left: NarrowedSchema, right: NarrowedSchema): boolean {
  return left.schema === right.schema && left.root === right.root;
}

function isSameNarrowing(left: NarrowedSchema, right: NarrowedSchema): boolean {
  return (
    isSameSchema(left, right) && !!left.mayReadNull === !!right.mayReadNull
  );
}

// Reproject a retained route only if the current parent has a subset of the
// same resolved alternatives. Different identities may overlap.
function isSchemaSubset(
  value: Value,
  original: NarrowedSchema,
  runtime: OpelRuntime
): boolean {
  if (value.mayReadNull && !original.mayReadNull) {
    return false;
  }
  const candidates = resolveSchemaVariants(
    value.schema,
    schemaRootForValue(value),
    runtime
  );
  const alternatives = resolveSchemaVariants(
    original.schema,
    original.root,
    runtime
  );
  return candidates.every((candidate) => {
    const references = candidate.references ?? [];
    return alternatives.some(
      (alternative) =>
        isSameSchema(candidate, alternative) &&
        references.length === (alternative.references?.length ?? 0) &&
        references.every(
          (reference, index) => reference === alternative.references?.[index]
        )
    );
  });
}

function unionOfNarrowings(values: NarrowedSchema[]): NarrowedSchema {
  return {
    schema: createUnionSchema(
      values.map((value) => value.schema),
      values.map((value) => value.root)
    ),
    root: values[0].root,
    mayReadNull: values.some((value) => value.mayReadNull),
  };
}

// Replaying guards through many joins can revisit the same paths.
function replayNarrowing(
  replay: NarrowingReplay,
  value: Value,
  budget: ReplayBudget,
  useSnapshot = false
): ReplayResult {
  if (budget.remaining === 0) {
    return undefined;
  }
  budget.remaining--;
  return replay(value, budget, useSnapshot);
}

function replayAlternatives<T>(
  alternatives: T[],
  run: (alternative: T) => ReplayResult
): ReplayResult {
  const results: NarrowedSchema[] = [];
  for (const alternative of alternatives) {
    const result = run(alternative);
    if (!result || result === UNREFINED_PROPERTY) {
      return result;
    }
    results.push(result);
  }
  return unionOfNarrowings(results);
}

// Join facts from reachable routes, retaining conditional child facts only
// when a later parent guard can rule out the unrefined routes.
function joinNarrowings(
  paths: PathNarrowings[],
  ctx: SemanticContext
): PathNarrowings {
  if (paths.length === 0) {
    return new Map();
  }
  if (paths.every((path) => path === paths[0])) {
    return paths[0];
  }
  const joined = new Map<string, NarrowedValue>();
  const keys = new Set(paths.flatMap((path) => [...path.keys()]));
  for (const key of keys) {
    const values = paths.map((narrowings) => narrowings.get(key));
    const present = values.filter((value) => value !== undefined);
    const first = present[0];
    if (values.every((value) => value === first)) {
      joined.set(key, first);
      continue;
    }
    const conditional =
      present.length !== paths.length ||
      present.some((value) => value.conditional);
    const merged: NarrowedValue = {
      ...(conditional
        ? { schema: ANY_VALUE_SCHEMA, root: first.root }
        : unionOfNarrowings(present)),
      path: first.path,
      conditional,
    };
    const rechecks = present.map((value) => value.recheck);
    if (!conditional && rechecks.every((recheck) => recheck !== undefined)) {
      merged.recheck = (value, budget) =>
        replayAlternatives(rechecks, (recheck) =>
          replayNarrowing(recheck, value, budget)
        );
    }
    if (first.path.segments.length > 0) {
      merged.property = joinPropertyRoutes(first.path, paths, values, ctx);
    }
    if (!conditional || merged.property) {
      joined.set(key, merged);
    }
  }
  return joined;
}

function joinPropertyRoutes(
  path: StablePath,
  paths: PathNarrowings[],
  values: (NarrowedValue | undefined)[],
  ctx: SemanticContext
): PropertyRefinement | undefined {
  const routes = paths.map((narrowings, index) => ({
    property: values[index]?.property,
    guards: ancestorRechecks(path, narrowings),
  }));
  if (
    routes.some(
      ({ property, guards }, index) =>
        !property &&
        (values[index] || guards.every((guard) => guard === undefined))
    )
  ) {
    return undefined;
  }
  const parent = routes[0].property?.parent;
  const firstGuards = routes[0].guards;
  const sameParent =
    parent !== undefined &&
    routes.every(
      ({ property }) =>
        property?.parent && isSameNarrowing(parent, property.parent)
    );
  // Keep child facts associated with their original parent. Replay uses a
  // fresh projection only when it fits that route's original schema.
  return {
    parent: sameParent ? parent : undefined,
    dependsOnHigherAncestors: routes.some(
      ({ property, guards }) =>
        property?.dependsOnHigherAncestors ||
        // A higher guard shared by all routes cannot distinguish one route.
        guards.some((guard, index) => index > 0 && guard !== firstGuards[index])
    ),
    replay: (value, budget, useSnapshot) =>
      replayAlternatives(routes, ({ property, guards }) => {
        const match = checkAncestors(value, guards, budget, ctx);
        if (match === undefined) {
          return undefined;
        }
        if (match === false) {
          return { schema: NO_VALUES_SCHEMA, root: schemaRootForValue(value) };
        }
        const access = value.propertyPath;
        const projected =
          access && match.parent && match.parent !== access.parent
            ? resolvePropertyAccess(
                match.parent,
                access.name,
                undefined,
                undefined,
                ctx
              )
            : value;
        const result = property
          ? replayNarrowing(
              property.replay,
              projected,
              budget,
              useSnapshot || !sameParent
            )
          : UNREFINED_PROPERTY;
        // "Unrefined" refers to this route's projection. Keep a narrower
        // projection instead of returning the entire joined input.
        if (
          result === UNREFINED_PROPERTY &&
          projected !== value &&
          isSchemaSubset(projected, narrowingSchema(value), ctx.runtime)
        ) {
          return narrowingSchema(projected);
        }
        return result;
      }),
  };
}

function conditionFromValue(
  value: Value,
  env: Environment,
  runtime: OpelRuntime
): ConditionResult {
  if (value.condition) {
    const result = value.condition.evaluate(env);
    return value.condition.negated ? invertCondition(result) : result;
  }
  const narrowings = environmentNarrowings(env);
  // Logical operators and if treat null as false.
  return {
    canBeTrue:
      value.literal !== false &&
      value.literal !== null &&
      !(
        value.literal === undefined &&
        valueHasOnlyTypes(value, runtime, ['null'])
      ),
    canBeFalse: value.literal !== true,
    whenTrue: narrowings,
    whenFalse: narrowings,
  };
}

function analyzeBooleanOperand(
  node: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  const value = analyzeExpression(node, env, ctx);
  if (!hasInvalidFunctionOperand([value], ctx.runtime)) {
    return value;
  }
  addDiagnostic(
    node,
    'error',
    'A function value cannot be used as a boolean condition.',
    ctx.diagnostics
  );
  return { ...value, error: true };
}

function invertCondition(condition: ConditionResult): ConditionResult {
  return {
    canBeTrue: condition.canBeFalse,
    canBeFalse: condition.canBeTrue,
    whenTrue: condition.whenFalse,
    whenFalse: condition.whenTrue,
  };
}

function combineAnd(
  left: ConditionResult,
  right: ConditionResult,
  ctx: SemanticContext
): ConditionResult {
  const falsePaths = [
    { reachable: left.canBeFalse, narrowings: left.whenFalse },
    {
      reachable: left.canBeTrue && right.canBeFalse,
      narrowings: right.whenFalse,
    },
  ].filter((path) => path.reachable);
  return {
    canBeTrue: left.canBeTrue && right.canBeTrue,
    canBeFalse: falsePaths.length > 0,
    whenTrue: right.whenTrue,
    whenFalse: joinNarrowings(
      falsePaths.map((path) => path.narrowings),
      ctx
    ),
  };
}

function combineOr(
  left: ConditionResult,
  right: ConditionResult,
  ctx: SemanticContext
): ConditionResult {
  const truePaths = [
    { reachable: left.canBeTrue, narrowings: left.whenTrue },
    {
      reachable: left.canBeFalse && right.canBeTrue,
      narrowings: right.whenTrue,
    },
  ].filter((path) => path.reachable);
  return {
    canBeTrue: truePaths.length > 0,
    canBeFalse: left.canBeFalse && right.canBeFalse,
    whenTrue: joinNarrowings(
      truePaths.map((path) => path.narrowings),
      ctx
    ),
    whenFalse: right.whenFalse,
  };
}

// Shared skeleton: `decide` returns the variant to keep, a replacement, or undefined to drop it.
function narrowVariants(
  value: Value,
  ctx: SemanticContext,
  decide: (variant: SchemaResolution) => SchemaResolution | undefined
): Narrowing {
  const root = schemaRootForValue(value);
  const variants = resolveSchemaVariants(value.schema, root, ctx.runtime);
  const kept: SchemaResolution[] = [];
  for (const variant of variants) {
    if (variant.schema === true) {
      kept.push(variant);
      continue;
    }
    if (variant.schema === false) {
      continue;
    }
    const decided = decide(variant);
    if (decided) {
      kept.push(decided);
    }
  }
  if (
    kept.length === variants.length &&
    kept.every((variant, index) => variant === variants[index])
  ) {
    return { schema: value.schema, root, possible: true };
  }
  const schema =
    kept.length === 0
      ? false
      : createUnionSchema(
          kept.map((variant) => variant.schema),
          kept.map((variant) => variant.root),
          kept.map((variant) => variant.references)
        );
  return { schema, root: kept[0]?.root ?? root, possible: schema !== false };
}

function filterNull(
  value: Value,
  wantNull: boolean,
  ctx: SemanticContext
): Narrowing {
  if (wantNull && value.mayReadNull) {
    return {
      schema: NULL_VALUE_SCHEMA,
      root: NULL_VALUE_SCHEMA,
      possible: true,
    };
  }
  return narrowVariants(value, ctx, (variant) => {
    const types = getSchemaTypes(variant.schema, variant.root, ctx.runtime);
    if (types.length === 0) {
      return variant;
    }
    if (wantNull) {
      return types.includes('null')
        ? { schema: NULL_VALUE_SCHEMA, root: NULL_VALUE_SCHEMA }
        : undefined;
    }
    return withoutNull(variant, types);
  });
}

function withoutNull(
  variant: SchemaResolution,
  types: string[]
): SchemaResolution | undefined {
  const object = schemaObject(variant.schema);
  if (!object || !types.includes('null')) {
    return variant;
  }
  const nonNullTypes = types.filter((type) => type !== 'null');
  if (nonNullTypes.length === 0) {
    return undefined;
  }
  const narrowed = { ...object };
  delete narrowed.nullable;
  if (object.type !== undefined) {
    narrowed.type = nonNullTypes as OpelPrimitive[];
  }
  if (Array.isArray(object.enum)) {
    narrowed.enum = object.enum.filter((item) => item !== null);
  }
  return { ...variant, schema: narrowed as OpelSchema };
}

// OPEL compares parsed BigDecimals with scale-sensitive equals.
function decimalLiteralParts(source: string): {
  scale: number;
  unscaled: string;
} {
  const minusSigns = source.match(/^-+/)?.[0].length ?? 0;
  const negative = minusSigns % 2 === 1;
  const unsigned = source.slice(minusSigns);
  const point = unsigned.indexOf('.');
  const scale = point < 0 ? 0 : unsigned.length - point - 1;
  const digits = unsigned.replace('.', '').replace(/^0+(?=\d)/, '');
  const normalized = digits || '0';
  return {
    scale,
    unscaled:
      normalized === '0' ? normalized : `${negative ? '-' : ''}${normalized}`,
  };
}

function numericLiteralKey(value: Value): string | undefined {
  if (value.numericText === undefined) {
    return undefined;
  }
  const { scale, unscaled } = decimalLiteralParts(value.numericText);
  return `${scale}:${unscaled}`;
}

function scalarComparison(
  candidate: unknown,
  other: unknown,
  candidateNumericText?: string,
  otherNumericText?: string
): boolean | undefined {
  if (candidate === null || other === null) {
    return candidate === other;
  }
  if (typeof candidate === 'number' || typeof other === 'number') {
    if (
      typeof candidate !== 'number' ||
      typeof other !== 'number' ||
      candidateNumericText === undefined ||
      otherNumericText === undefined
    ) {
      return undefined;
    }
    const left = decimalLiteralParts(candidateNumericText);
    const right = decimalLiteralParts(otherNumericText);
    return left.scale === right.scale && left.unscaled === right.unscaled;
  }
  if (
    (typeof candidate === 'string' && typeof other === 'string') ||
    (typeof candidate === 'boolean' && typeof other === 'boolean')
  ) {
    return candidate === other;
  }
  // Leave collection equality unknown. OPEL distinguishes nested decimals
  // by scale and compares maps by their entries regardless of key order.
  return undefined;
}

function compareNumericDiscriminator(
  literal: number,
  source: string | undefined,
  tag: number,
  checkLiteralConversion: boolean
): false | undefined {
  if (
    source === undefined ||
    !Number.isFinite(literal) ||
    !Number.isFinite(tag)
  ) {
    return undefined;
  }
  // Schema numbers lack scale. Allow for Float rounding on both operands.
  // 2 ** -126 is the smallest normal Float, and 2 ** -22 is twice the
  // spacing above 1. Together they give a floor of two subnormal steps.
  const magnitude = Math.max(2 ** -126, Math.abs(literal), Math.abs(tag));
  if (Math.abs(literal - tag) <= magnitude * 2 ** -22) {
    return undefined;
  }
  if (checkLiteralConversion && Number.isInteger(tag)) {
    // OPEL returns false for != too if converting the right operand fails.
    // The schema does not identify which Java integral type holds the tag.
    const mayOverflow = [2 ** 7, 2 ** 15, 2 ** 31].some(
      (limit) =>
        tag >= -limit && tag < limit && (literal < -limit || literal >= limit)
    );
    if (
      !Number.isSafeInteger(literal) ||
      /\.\d*[1-9]/.test(source) ||
      mayOverflow
    ) {
      return undefined;
    }
  }
  return false;
}

type DiscriminatorComparison = (tag: unknown) => boolean | undefined;

function schemaScalarValues(object: Record<string, unknown>): unknown[] | null {
  if (object.const !== undefined) {
    return [object.const];
  }
  return Array.isArray(object.enum) ? object.enum : null;
}

function propertyComparisonPossibilities(
  schema: OpelSchema,
  root: OpelSchema,
  compare: DiscriminatorComparison,
  ctx: SemanticContext
): { equal: boolean; unequal: boolean } {
  let equal = false;
  let unequal = false;
  let unknown = false;
  for (const variant of resolveSchemaVariants(schema, root, ctx.runtime)) {
    if (variant.schema === false) {
      continue;
    }
    const object = schemaObject(variant.schema);
    if (variant.schema === true || !object) {
      unknown = true;
      continue;
    }
    const values = schemaScalarValues(object);
    if (!values) {
      unknown = true;
      continue;
    }
    for (const value of values) {
      const comparison = compare(value);
      if (comparison === true) {
        equal = true;
      } else if (comparison === false) {
        unequal = true;
      } else {
        unknown = true;
      }
    }
    if (
      getSchemaTypes(variant.schema, variant.root, ctx.runtime).includes('null')
    ) {
      unequal = true;
    }
  }
  return { equal: equal || unknown, unequal: unequal || unknown };
}

function filterDiscriminator(
  value: Value,
  property: string,
  compare: DiscriminatorComparison,
  wantEqual: boolean,
  ctx: SemanticContext
): Narrowing {
  const narrowed = narrowVariants(value, ctx, (variant) => {
    const object = schemaObject(variant.schema);
    if (!object) {
      return variant;
    }
    const types = getSchemaTypes(variant.schema, variant.root, ctx.runtime);
    const canBeNull = types.includes('null');
    if (canBeNull && types.length === 1) {
      return wantEqual ? undefined : variant;
    }
    const properties = isRecord(object.properties) ? object.properties : {};
    const hasProperty = Object.prototype.hasOwnProperty.call(
      properties,
      property
    );
    const propertySchemas = [
      ...(hasProperty ? [properties[property] as OpelSchema] : []),
      ...matchingPatternProperties(object, property),
    ];
    if (propertySchemas.length === 0) {
      const additionalSchema = schemaForAdditionalProperty(object, property);
      if (additionalSchema === false) {
        return wantEqual ? undefined : variant;
      }
      if (additionalSchema !== undefined) {
        propertySchemas.push(additionalSchema);
      }
    }
    const propertySchema =
      propertySchemas.length === 1
        ? propertySchemas[0]
        : propertySchemas.length > 1
          ? combineSchemaValues(propertySchemas, variant.root, ctx.runtime)
          : undefined;
    const required =
      Array.isArray(object.required) && object.required.includes(property);
    const possibilities =
      propertySchema !== undefined
        ? propertyComparisonPossibilities(
            propertySchema,
            schemaRootFor(propertySchema, variant.root),
            compare,
            ctx
          )
        : { equal: true, unequal: true };
    if (wantEqual) {
      return possibilities.equal ? withoutNull(variant, types) : undefined;
    }
    if (
      !required ||
      possibilities.unequal ||
      mapPropertyMayReadNull(object, property)
    ) {
      return variant;
    }
    return canBeNull
      ? { schema: NULL_VALUE_SCHEMA, root: NULL_VALUE_SCHEMA }
      : undefined;
  });
  if (!wantEqual && value.mayReadNull) {
    return narrowed.possible
      ? { ...narrowed, mayReadNull: true }
      : { schema: NULL_VALUE_SCHEMA, root: NULL_VALUE_SCHEMA, possible: true };
  }
  return narrowed;
}

function narrowingsForValue(
  env: Environment,
  value: Value,
  narrowing: Narrowing,
  filter: NarrowingFilter,
  ctx: SemanticContext
): PathNarrowings {
  const current = environmentNarrowings(env);
  if (
    !value.path ||
    !narrowing.possible ||
    isSameNarrowing(narrowingSchema(value), narrowing)
  ) {
    return current;
  }
  const key = stablePathKey(value.path);
  const parent = value.propertyPath?.parent;
  const previous = current.get(key);
  const priorRefinement = previous?.property;
  const priorRecheck = previous?.recheck;
  const snapshot = narrowingSchema(narrowing);
  const entry: NarrowedValue = {
    ...snapshot,
    path: value.path,
    recheck: (candidate, budget) => {
      if (!priorRecheck) {
        return filter(candidate);
      }
      const prior = replayNarrowing(priorRecheck, candidate, budget);
      return applyFilterAfterReplay(filter, candidate, prior);
    },
  };
  if (parent && (!previous || priorRefinement)) {
    const parentSchema = narrowingSchema(parent);
    entry.property = {
      parent:
        priorRefinement && !priorRefinement.parent ? undefined : parentSchema,
      dependsOnHigherAncestors: priorRefinement?.dependsOnHigherAncestors,
      replay: (projected, budget, useSnapshot) => {
        if (!priorRefinement) {
          const currentParent = projected.propertyPath?.parent;
          if (
            useSnapshot &&
            (!currentParent ||
              !isSchemaSubset(currentParent, parentSchema, ctx.runtime))
          ) {
            return snapshot;
          }
          return filter(projected);
        }
        const prior = replayNarrowing(
          priorRefinement.replay,
          projected,
          budget,
          useSnapshot
        );
        return applyFilterAfterReplay(filter, projected, prior);
      },
    };
  }
  const narrowings = new Map(current);
  narrowings.set(key, entry);
  return narrowings;
}

function applyFilterAfterReplay(
  filter: NarrowingFilter,
  value: Value,
  prior: ReplayResult
): ReplayResult {
  if (prior === undefined) {
    return undefined;
  }
  return filter(
    prior === UNREFINED_PROPERTY ? value : withNarrowedSchema(value, prior)
  );
}

// Keep the guards that proved this route's parent and ancestor schemas.
function ancestorRechecks(
  path: StablePath,
  narrowings: PathNarrowings
): (NarrowingReplay | undefined)[] {
  const rechecks: (NarrowingReplay | undefined)[] = [];
  for (let depth = path.segments.length - 1; depth >= 0; depth--) {
    const ancestor = {
      root: path.root,
      segments: path.segments.slice(0, depth),
    };
    rechecks.push(narrowings.get(stablePathKey(ancestor))?.recheck);
  }
  return rechecks;
}

function checkAncestors(
  value: Value,
  rechecks: (NarrowingReplay | undefined)[],
  budget: ReplayBudget,
  ctx: SemanticContext
): { parent?: Value } | false | undefined {
  const ancestors: Value[] = [];
  for (
    let ancestor = value.propertyPath?.parent;
    ancestor && ancestors.length < rechecks.length;
    ancestor = ancestor.propertyPath?.parent
  ) {
    ancestors.push(ancestor);
  }
  let parent: Value | undefined;
  for (let index = ancestors.length - 1; index >= 0; index--) {
    let ancestor = ancestors[index];
    const access = ancestor.propertyPath;
    if (access && parent && parent !== access.parent) {
      if (budget.remaining === 0) {
        return undefined;
      }
      budget.remaining--;
      const projected = resolvePropertyAccess(
        parent,
        access.name,
        undefined,
        undefined,
        ctx
      );
      // Keep restrictions already present in the current scope. A raw read
      // through the narrowed ancestor can lack those property restrictions.
      if (isSchemaSubset(projected, narrowingSchema(ancestor), ctx.runtime)) {
        ancestor = projected;
      }
    }
    const recheck = rechecks[index];
    if (recheck) {
      const result = replayNarrowing(recheck, ancestor, budget);
      if (!result) {
        return undefined;
      }
      if (result !== UNREFINED_PROPERTY) {
        if (result.schema === NO_VALUES_SCHEMA) {
          return false;
        }
        if (!isSameNarrowing(result, narrowingSchema(ancestor))) {
          ancestor = withNarrowedSchema(ancestor, result);
        }
      }
    }
    parent = ancestor;
  }
  return { parent };
}

// Pick the operand compared against null; with `null == null`, prefer the side with a path.
function operandComparedWithNull(left: Value, right: Value): Value | null {
  if (left.literal === null && right.literal === null) {
    return left.path ? left : right;
  }
  if (left.literal === null) {
    return right;
  }
  if (right.literal === null) {
    return left;
  }
  return null;
}

// Pick the narrowing for each outcome by `equality` and build the condition.
function narrowedCondition(
  env: Environment,
  value: Value,
  equality: boolean,
  equalFilter: NarrowingFilter,
  unequalFilter: NarrowingFilter,
  ctx: SemanticContext
): ConditionResult {
  const trueFilter = equality ? equalFilter : unequalFilter;
  const falseFilter = equality ? unequalFilter : equalFilter;
  const trueNarrowing = trueFilter(value);
  const falseNarrowing = falseFilter(value);
  return {
    canBeTrue: trueNarrowing.possible,
    canBeFalse: falseNarrowing.possible,
    whenTrue: narrowingsForValue(env, value, trueNarrowing, trueFilter, ctx),
    whenFalse: narrowingsForValue(env, value, falseNarrowing, falseFilter, ctx),
  };
}

function comparisonCondition(
  operator: string,
  left: Value,
  right: Value,
  env: Environment,
  ctx: SemanticContext
): ConditionResult {
  const base = environmentNarrowings(env);
  const equality = operator === NODE.EqualityOp;
  const checkedValue = operandComparedWithNull(left, right);
  if (checkedValue) {
    return narrowedCondition(
      env,
      checkedValue,
      equality,
      (value) => filterNull(value, true, ctx),
      (value) => filterNull(value, false, ctx),
      ctx
    );
  }

  const pathValue = left.propertyPath ? left : right;
  const property = pathValue.propertyPath;
  const candidateValue = pathValue === left ? right : left;
  const candidate = candidateValue.literal;
  if (
    property &&
    (typeof candidate === 'string' ||
      typeof candidate === 'boolean' ||
      typeof candidate === 'number')
  ) {
    // A null guard can narrow the property without changing the parent schema.
    if (valueHasOnlyTypes(pathValue, ctx.runtime, ['null'])) {
      return {
        canBeTrue: !equality,
        canBeFalse: equality,
        whenTrue: base,
        whenFalse: base,
      };
    }
    const compare: DiscriminatorComparison = (tag) =>
      typeof candidate === 'number' && typeof tag === 'number'
        ? compareNumericDiscriminator(
            candidate,
            candidateValue.numericText,
            tag,
            !equality && pathValue === left
          )
        : scalarComparison(candidate, tag);
    const parent = valueInScope(env, property.parent, ctx);
    return narrowedCondition(
      env,
      parent,
      equality,
      (value) => filterDiscriminator(value, property.name, compare, true, ctx),
      (value) => filterDiscriminator(value, property.name, compare, false, ctx),
      ctx
    );
  }

  if (left.literal !== undefined && right.literal !== undefined) {
    const comparison = scalarComparison(
      left.literal,
      right.literal,
      left.numericText,
      right.numericText
    );
    if (comparison !== undefined) {
      const result = equality ? comparison : !comparison;
      return {
        canBeTrue: result,
        canBeFalse: !result,
        whenTrue: base,
        whenFalse: base,
      };
    }
  }
  return {
    canBeTrue: true,
    canBeFalse: true,
    whenTrue: base,
    whenFalse: base,
  };
}

function analyzeFunctionCall(
  node: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  const nameNode = node.getChild(NODE.Identifier);
  const name = nameNode ? ctx.source.slice(nameNode.from, nameNode.to) : '';
  const value = lookupIdentifier(name, env, ctx);
  if (!value) {
    addDiagnostic(
      node,
      'error',
      `Unknown function "${name}".`,
      ctx.diagnostics
    );
    return { schema: ANY_VALUE_SCHEMA, error: true };
  }
  const argNodes = node.getChild(NODE.Args)?.getChildren(NODE.Expression) ?? [];
  const args = argNodes.map((arg) => analyzeExpression(arg, env, ctx));
  if (!value.callable) {
    if (isKnownNonCallable(value, ctx)) {
      addDiagnostic(
        node,
        'error',
        `Symbol "${name}" is not callable.`,
        ctx.diagnostics
      );
      return { schema: ANY_VALUE_SCHEMA, error: true };
    }
    return { schema: ANY_VALUE_SCHEMA };
  }

  const result = analyzeCall(value.callable, args, node, ctx, argNodes);
  // Only runtime functions are identified by name; a local binding may shadow one.
  const callee =
    !value.path && !env.has(name)
      ? { root: 'function', segments: [name] }
      : undefined;
  return withStableCallPath(env, ctx, result, callee, args);
}

// Parameters remain unknown; calls check arity but do not specialize the body.
function analyzeLambda(
  node: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  const body = node.getChild(NODE.FunctionBody);
  const localEnvironment = cloneEnvironment(env);
  const bindings = bindLambdaParameters(node, localEnvironment, ctx);
  const returnValue = body?.firstChild
    ? analyzeExpression(body.firstChild, localEnvironment, ctx)
    : { schema: ANY_VALUE_SCHEMA };
  addUnusedBindingDiagnostics(bindings, ctx);
  const signature: OpelSignature = {
    parameters: bindings.map(
      ({ name }): OpelParameter => ({ name, schema: ANY_VALUE_SCHEMA })
    ),
    returns: returnValue.schema,
  };
  if (returnValue.mayReadNull) {
    LAMBDA_RETURN_MAY_READ_NULL.add(signature);
  }
  LAMBDA_RETURN_ROOTS.set(signature, schemaRootForValue(returnValue));
  return callableValue({ signatures: [signature] });
}

function bindLambdaParameters(
  node: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Binding[] {
  const params = node.getChild(NODE.LambdaParams);
  const singleParam = params
    ?.getChild(NODE.SingleParam)
    ?.getChild(NODE.Identifier);
  const paramNodes = singleParam
    ? [singleParam]
    : ((params?.getChild(NODE.MultiParam) ?? params)?.getChildren(
        NODE.Identifier
      ) ?? []);
  const bindings = paramNodes.map(
    (param): Binding => ({
      name: ctx.source.slice(param.from, param.to),
      from: param.from,
      to: param.to,
      value: {
        schema: ANY_VALUE_SCHEMA,
        path: { root: `binding:${param.from}`, segments: [] },
      },
      used: false,
    })
  );
  for (const binding of bindings) {
    env.set(binding.name, binding);
  }
  return bindings;
}

function analyzePostfixExpression(
  node: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  const primaries = node.getChildren(NODE.Primary);
  let value = primaries[0]
    ? analyzeExpression(primaries[0], env, ctx)
    : { schema: ANY_VALUE_SCHEMA };
  for (const postfix of node.getChildren(NODE.Postfix)) {
    const method = postfix.getChild(NODE.MethodCall);
    const field = postfix.getChild(NODE.FieldAccess);
    const group = postfix.getChild(NODE.CallGroup);
    if (method) {
      const nameNode = method.getChild(NODE.Identifier);
      const name = nameNode ? ctx.source.slice(nameNode.from, nameNode.to) : '';
      const argNodes =
        method.getChild(NODE.Args)?.getChildren(NODE.Expression) ?? [];
      const args = argNodes.map((arg) => analyzeExpression(arg, env, ctx));
      const receiver = value;
      value = withStableCallPath(
        env,
        ctx,
        analyzeMethodCall(receiver, name, args, method, ctx, argNodes),
        receiver.path && {
          root: receiver.path.root,
          segments: [...receiver.path.segments, name],
        },
        args
      );
    } else if (field) {
      const dot = field.getChild(NODE.Identifier);
      if (dot) {
        value = resolvePropertyAccess(
          value,
          ctx.source.slice(dot.from, dot.to),
          field,
          env,
          ctx
        );
      } else {
        const expression = field.getChild(NODE.Expression);
        const key = expression
          ? analyzeExpression(expression, env, ctx)
          : { schema: ANY_VALUE_SCHEMA };
        const receiverRoot = schemaRootForValue(value);
        const receiverTypes = getSchemaTypes(
          value.schema,
          receiverRoot,
          ctx.runtime
        );
        const hasArray = receiverTypes.includes('array');
        const hasMap = receiverTypes.includes('object');
        const listIndex =
          typeof key.literal === 'number' &&
          Number.isInteger(key.literal) &&
          key.literal >= 0
            ? key.literal
            : undefined;
        const keyIsNumeric =
          listIndex !== undefined ||
          (hasArray &&
            hasMap &&
            key.literal === undefined &&
            valueHasOnlyTypes(key, ctx.runtime, ['integer', 'number']));
        // A map alternative can accept keys that are invalid list indices.
        if (hasArray && (!hasMap || keyIsNumeric)) {
          if (key.literal !== undefined && listIndex === undefined) {
            addDiagnostic(
              field,
              'error',
              `Invalid list index: list index must be an integer; received '${valueDescription(key, ctx)}'.`,
              ctx.diagnostics
            );
          } else {
            const numericKey = numericLiteralKey(key);
            let mayReadNull =
              !!value.mayReadNull || receiverTypes.includes('null') || hasMap;
            const itemValues = resolveSchemaVariants(
              value.schema,
              receiverRoot,
              ctx.runtime
            ).flatMap((resolution) => {
              const types = getSchemaTypes(
                resolution.schema,
                resolution.root,
                ctx.runtime
              );
              const object = schemaObject(resolution.schema);
              const schemas: OpelSchema[] = [];
              if (types.includes('object') && object) {
                const extra = schemaForNumericMapKey(object, numericKey);
                if (extra !== false) {
                  schemas.push(extra ?? ANY_VALUE_SCHEMA);
                }
              }
              if (types.length === 0 || types.includes('array')) {
                const nullableIndices = object
                  ? NULLABLE_LIST_INDICES.get(object)
                  : undefined;
                mayReadNull ||=
                  nullableIndices !== undefined &&
                  (listIndex === undefined || nullableIndices.has(listIndex));
                const items = object?.items as OpelSchema | undefined;
                schemas.push(items ?? ANY_VALUE_SCHEMA);
              }
              return schemas.map((schema) => ({
                schema,
                root: schemaRootFor(schema, resolution.root),
              }));
            });
            const itemSchema = createUnionSchema(
              itemValues.map((item) => item.schema),
              itemValues.map((item) => item.root)
            );
            // A literal index identifies a repeated read without enabling narrowing.
            const receiverIdentity = value.computedPropertyPath ?? value.path;
            value = {
              schema: itemSchema,
              root: itemValues[0]?.root ?? receiverRoot,
              mayReadNull,
              ...(receiverIdentity && listIndex !== undefined
                ? {
                    computedPropertyPath: {
                      root: receiverIdentity.root,
                      segments: [
                        ...receiverIdentity.segments,
                        `[${listIndex}]`,
                      ],
                    },
                  }
                : {}),
            };
          }
        } else if (
          key.literal !== undefined &&
          typeof key.literal === 'string'
        ) {
          value = resolvePropertyAccess(
            value,
            key.literal,
            field,
            env,
            ctx,
            !!expression &&
              staticStringKey(expression, ctx.source) !== undefined
          );
        } else if (
          hasMap &&
          !hasArray &&
          schemaObject(value.schema)?.additionalProperties === false
        ) {
          addDiagnostic(
            field,
            'warning',
            `Dynamic property access is discouraged on closed object type ${schemaDescription(value.schema, schemaRootForValue(value), ctx.runtime)}; use a known property name.`,
            ctx.diagnostics
          );
          value = { schema: ANY_VALUE_SCHEMA };
        } else if (isImpossibleValue(value, ctx)) {
          value = { schema: NO_VALUES_SCHEMA, root: receiverRoot };
        } else {
          value = { schema: ANY_VALUE_SCHEMA };
        }
      }
    } else if (group) {
      const argNodes =
        group.getChild(NODE.Args)?.getChildren(NODE.Expression) ?? [];
      const args = argNodes.map((arg) => analyzeExpression(arg, env, ctx));
      if (!value.callable) {
        if (isKnownNonCallable(value, ctx)) {
          addDiagnostic(
            group,
            'error',
            `This expression is not callable. Type '${valueDescription(value, ctx)}' has no call signatures.`,
            ctx.diagnostics
          );
          value = { schema: ANY_VALUE_SCHEMA, error: true };
        } else {
          value = { schema: ANY_VALUE_SCHEMA };
        }
      } else {
        value = analyzeCall(value.callable, args, group, ctx, argNodes);
      }
    }
  }
  return value;
}

function analyzeAtom(
  node: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  const conditional = node.getChild(NODE.IfExpression);
  if (conditional) {
    return analyzeExpression(conditional, env, ctx);
  }
  const named = node.getChild(NODE.NamedValue);
  if (named) {
    const literal = readLiteralValue(named, ctx.source);
    if (literal.hasLiteralValue) {
      return {
        schema: { type: valueType(literal.value) as OpelPrimitive },
        literal: literal.value,
      };
    }
    const identifier = named.getChild(NODE.Identifier);
    const name = identifier
      ? ctx.source.slice(identifier.from, identifier.to)
      : '';
    const value = resolveIdentifier(name, identifier ?? named, env, ctx);
    let memberUse = false;
    let ancestor = named.parent;
    while (ancestor && ancestor.name !== NODE.Expression) {
      if (
        ancestor.name === NODE.FieldAccess ||
        ancestor.name === NODE.MethodCall
      ) {
        memberUse = true;
        break;
      }
      ancestor = ancestor.parent;
    }
    if (!memberUse) {
      addDeprecation(
        ctx,
        identifier ?? named,
        schemaObject(value.schema)?.deprecated as boolean | string | undefined
      );
    }
    return value;
  }
  const number = node.getChild(NODE.Number);
  if (number) {
    const value = readLiteralValue(number, ctx.source).value;
    const numericText = ctx.source.slice(number.from, number.to);
    return {
      schema: { type: numericLiteralType(numericText) as OpelPrimitive },
      literal: value,
      numericText,
    };
  }
  const string = node.getChild(NODE.StringLiteral);
  if (string) {
    const value = readLiteralValue(string, ctx.source).value;
    return { schema: { type: 'string' }, literal: value };
  }
  const list = node.getChild(NODE.ListInstantiation);
  if (list) {
    return analyzeList(list, env, ctx);
  }
  const map = node.getChild(NODE.MapInstantiation);
  if (map) {
    return analyzeMap(map, env, ctx);
  }
  const parenthesized = node.getChild(NODE.ParenthesizedExpression);
  if (parenthesized) {
    const expression = parenthesized.getChild(NODE.Expression);
    return expression
      ? analyzeExpression(expression, env, ctx)
      : { schema: ANY_VALUE_SCHEMA };
  }
  const functionCall = node.getChild(NODE.FunctionCall);
  if (functionCall) {
    return analyzeExpression(functionCall, env, ctx);
  }
  const lambda = node.getChild(NODE.FunctionInstantiation);
  if (lambda) {
    return analyzeExpression(lambda, env, ctx);
  }
  return analyzeOperators(node, env, ctx);
}

function analyzeList(
  list: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  const args = list.getChild(NODE.Args);
  const values = args
    ? args
        .getChildren(NODE.Expression)
        .map((arg) => analyzeExpression(arg, env, ctx))
    : [];
  const schema = {
    type: 'array' as const,
    items: createUnionSchema(
      values.map((value) => value.schema),
      values.map(schemaRootForValue)
    ),
  };
  const nullableIndices = new Set<number>();
  for (const [index, value] of values.entries()) {
    if (value.mayReadNull) {
      nullableIndices.add(index);
    }
  }
  if (nullableIndices.size > 0) {
    NULLABLE_LIST_INDICES.set(schema, nullableIndices);
  }
  return values.every((value) => value.literal !== undefined)
    ? {
        schema,
        literal: values.map((value) => value.literal),
        literalItems: values,
      }
    : { schema };
}

type MapKeyNames = {
  // Finite string names tracked as named properties.
  names: Set<string> | undefined;
  // Undefined allows any string; a set may coexist with non-string keys.
  possibleNames: Set<string> | undefined;
};

function mapKeyNames(key: Value, ctx: SemanticContext): MapKeyNames {
  if (typeof key.literal === 'string') {
    const names = new Set([key.literal]);
    return { names, possibleNames: names };
  }
  if (key.literal !== undefined) {
    return { names: undefined, possibleNames: new Set() };
  }
  const names = new Set<string>();
  let finiteStringNames = true;
  let allowsAnyString = false;
  for (const variant of resolveSchemaVariants(
    key.schema,
    schemaRootForValue(key),
    ctx.runtime
  )) {
    if (variant.schema === false) {
      continue;
    }
    const object = schemaObject(variant.schema);
    const constant = object?.const;
    const enumValues = object?.enum;
    const candidates =
      constant !== undefined
        ? [constant]
        : Array.isArray(enumValues)
          ? enumValues
          : undefined;
    const allowsString = schemaAllowsType(
      variant.schema,
      'string',
      variant.root,
      ctx.runtime
    );
    if (!candidates) {
      finiteStringNames = false;
      allowsAnyString ||= allowsString;
      continue;
    }
    const matchesEnum =
      constant === undefined ||
      !Array.isArray(enumValues) ||
      enumValues.some((value) => literalEqual(value, constant));
    for (const name of candidates) {
      if (typeof name !== 'string') {
        finiteStringNames = false;
        continue;
      }
      if (allowsString && matchesEnum) {
        names.add(name);
      }
    }
  }
  return {
    names: finiteStringNames && names.size > 0 ? names : undefined,
    // Prepare overlap checks once, including string choices in mixed domains.
    // An undefined set allows any string, regardless of alternative order.
    possibleNames: allowsAnyString ? undefined : names,
  };
}

function mapNumericKey(
  key: Value,
  ctx: SemanticContext
): string | null | undefined {
  if (key.literal !== undefined) {
    return typeof key.literal === 'number' ? numericLiteralKey(key) : null;
  }
  return schemaAllowsType(
    key.schema,
    'integer',
    schemaRootForValue(key),
    ctx.runtime
  )
    ? undefined
    : null;
}

function analyzeMap(
  map: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  const entries: (MapKeyNames & {
    value: Value;
    identity: string | null | undefined;
    numericKey: string | null | undefined;
    mayUseNullKey: boolean;
    guaranteedName: string | undefined;
  })[] = [];
  const lastEntryByIdentity = new Map<string | null, number>();
  const pairs = map.getChild(NODE.Pairs);
  for (const pair of pairs ? pairs.getChildren(NODE.Pair) : []) {
    const key = pair.firstChild;
    const valueNode = pair.getChild(NODE.Expression);
    if (!key || !valueNode) {
      continue;
    }
    const keyValue = analyzeExpression(key, env, ctx);
    const value = analyzeExpression(valueNode, env, ctx);
    const propertyRoot = schemaRootForValue(value);
    const propertySchema = createUnionSchema(
      [value.callable ? { callable: value.callable } : value.schema],
      [propertyRoot]
    );
    const identifier = key
      .getChild(NODE.Atom)
      ?.getChild(NODE.NamedValue)
      ?.getChild(NODE.Identifier);
    const name = identifier
      ? ctx.source.slice(identifier.from, identifier.to)
      : undefined;
    const keyNames = mapKeyNames(keyValue, ctx);
    const isNullKey =
      keyValue.literal !== undefined
        ? keyValue.literal === null
        : keyNames.possibleNames?.size === 0 &&
          valueHasOnlyTypes(keyValue, ctx.runtime, ['null']);
    const path = keyValue.computedPropertyPath ?? keyValue.path;
    const pathIdentity = path ? stablePathKey(path) : name;
    const identity = isNullKey ? null : pathIdentity;
    if (identity !== undefined) {
      lastEntryByIdentity.set(identity, entries.length);
    }
    const mayUseNullKey =
      keyNames.names !== undefined &&
      (!!keyValue.mayReadNull ||
        (keyValue.literal === undefined &&
          schemaAllowsType(
            keyValue.schema,
            'null',
            schemaRootForValue(keyValue),
            ctx.runtime
          )));
    entries.push({
      value: { ...value, schema: propertySchema, root: propertyRoot },
      ...keyNames,
      identity,
      numericKey: mapNumericKey(keyValue, ctx),
      mayUseNullKey,
      guaranteedName:
        !mayUseNullKey && keyNames.names?.size === 1
          ? keyNames.names.values().next().value
          : undefined,
    });
  }
  // Analyze overwritten entries too, then omit them from the resulting shape.
  const remaining = entries.filter(
    (entry, index) =>
      entry.identity === undefined ||
      lastEntryByIdentity.get(entry.identity) === index
  );
  const properties: Record<string, OpelSchema> = Object.create(null);
  const required: string[] = [];
  const nullableProperties = new Set<string>();
  const names = new Set(
    remaining.flatMap((entry) => (entry.names ? [...entry.names] : []))
  );
  for (const name of names) {
    const values: Value[] = [];
    let guaranteed = false;
    for (const entry of remaining) {
      if (entry.guaranteedName === name) {
        values.length = 0;
        values.push(entry.value);
        guaranteed = true;
      } else if (
        entry.possibleNames === undefined ||
        entry.possibleNames.has(name)
      ) {
        values.push(entry.value);
      }
    }
    properties[name] = createUnionSchema(
      values.map((value) => value.schema),
      values.map(schemaRootForValue)
    );
    if (guaranteed) {
      required.push(name);
      if (values.some((value) => value.mayReadNull)) {
        nullableProperties.add(name);
      }
    }
  }
  const lastNullEntry = remaining.findIndex((entry) => entry.identity === null);
  // Keep the null alternative of named keys until a definite null key overwrites it.
  const additionalEntries = remaining
    .filter(
      (entry, index) =>
        entry.names === undefined ||
        (entry.mayUseNullKey && index > lastNullEntry)
    )
    .map(({ names, possibleNames, numericKey, value }) => ({
      possibleNames: names === undefined ? possibleNames : new Set<string>(),
      numericKey: names === undefined ? numericKey : null,
      schema: value.schema,
      root: schemaRootForValue(value),
    }));
  const literal: Record<string, unknown> = Object.create(null);
  const literalProperties = new Map<string, SchemaValue>();
  let hasLiteral = true;
  for (const entry of remaining) {
    const name = entry.guaranteedName;
    if (name === undefined || entry.value.literal === undefined) {
      hasLiteral = false;
    } else {
      literal[name] = entry.value.literal;
      literalProperties.set(name, entry.value);
    }
  }
  return {
    schema: createMapLiteralSchema(
      properties,
      required,
      additionalEntries,
      nullableProperties
    ),
    ...(hasLiteral ? { literal, literalProperties } : {}),
  };
}

// Wrapper nodes forward their operand; actual operators infer a result without evaluation.
function analyzeOperators(
  node: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  const parts = expressionChildren(node);
  if (
    node.name === NODE.AndExpression &&
    node.getChildren(NODE.LogicalAnd).length > 0
  ) {
    return analyzeLogicalOperator(parts, env, ctx, 'and');
  }
  if (
    node.name === NODE.OrExpression &&
    node.getChildren(NODE.LogicalOr).length > 0
  ) {
    return analyzeLogicalOperator(parts, env, ctx, 'or');
  }
  if (parts.length > 0) {
    const values = parts.map((part) => analyzeExpression(part, env, ctx));
    if (
      node.name === NODE.AdditionSubtractionExpression ||
      node.name === NODE.MultiplicationDivisionExpression
    ) {
      return analyzeArithmetic(node, values, ctx);
    }
    if (node.name === NODE.RelationalExpression) {
      const operators = [
        ...node.getChildren(NODE.GreaterThan),
        ...node.getChildren(NODE.GreaterThanOrEqual),
        ...node.getChildren(NODE.LessThan),
        ...node.getChildren(NODE.LessThanOrEqual),
      ].sort((left, right) => left.from - right.from);
      if (operators.length > 0) {
        return analyzeOrderingComparison(operators, values, ctx);
      }
    }
    if (node.name === NODE.EqualityExpression) {
      const equalityOperators = [
        ...node.getChildren(NODE.EqualityOp),
        ...node.getChildren(NODE.InequalityOp),
      ].sort((left, right) => left.from - right.from);
      const condition =
        equalityOperators.length === 1 && values.length === 2
          ? (scope: Environment) =>
              comparisonCondition(
                equalityOperators[0].name,
                valueInScope(scope, values[0], ctx),
                valueInScope(scope, values[1], ctx),
                scope,
                ctx
              )
          : undefined;
      if (equalityOperators.length > 0) {
        return {
          schema: { type: 'boolean' },
          ...(condition ? { condition: { evaluate: condition } } : {}),
          operandKey:
            equalityOperators.length === 1 && values.length === 2
              ? operatorKey(
                  ctx,
                  equalityOperators[0].name,
                  values,
                  haveSameKnownType(values[0], values[1], ctx)
                )
              : undefined,
        };
      }
    }
    return values[values.length - 1];
  }
  return { schema: ANY_VALUE_SCHEMA };
}

function analyzeOrderingComparison(
  operators: SyntaxNode[],
  values: Value[],
  ctx: SemanticContext
): Value {
  const result: Value = { schema: { type: 'boolean' } };
  const invalidOperator = operators.find((_, index) => {
    // Chained comparisons use the preceding comparison's boolean result.
    const left = index === 0 ? values[0] : result;
    const right = values[index + 1];
    return (
      right !== undefined &&
      hasInvalidFunctionOperand([left, right], ctx.runtime)
    );
  });
  if (invalidOperator) {
    addInvalidFunctionOperandDiagnostic(invalidOperator, ctx);
  }
  return {
    ...result,
    error: invalidOperator !== undefined,
    operandKey:
      operators.length === 1 && values.length === 2
        ? operatorKey(ctx, operators[0].name, values)
        : undefined,
  };
}

function analyzeLogicalOperator(
  parts: SyntaxNode[],
  env: Environment,
  ctx: SemanticContext,
  operator: 'and' | 'or'
): Value {
  const operands: Value[] = [];
  const result = evaluateLogicalCondition(
    parts.length,
    env,
    operator,
    ctx,
    (index, scope) => {
      const operand = analyzeBooleanOperand(parts[index], scope, ctx);
      operands.push(operand);
      return operand;
    }
  );
  const results = new WeakMap([[environmentNarrowings(env), result]]);
  // A saved guard reuses resolved operands so it never relints its initializer.
  function evaluate(scope: Environment): ConditionResult {
    const narrowings = environmentNarrowings(scope);
    const cached = results.get(narrowings);
    if (cached) {
      return cached;
    }
    // A shared guard can be reached under exponentially many distinct scopes.
    // After the replay budget, keep the incoming refinements and both outcomes.
    if (ctx.remainingGuardReplays === 0) {
      return conditionFromValue(
        { schema: ANY_VALUE_SCHEMA },
        scope,
        ctx.runtime
      );
    }
    ctx.remainingGuardReplays--;
    const condition = evaluateLogicalCondition(
      parts.length,
      scope,
      operator,
      ctx,
      (index, operandScope) => {
        const operand = operands[index];
        return operand && valueInScope(operandScope, operand, ctx);
      }
    );
    results.set(narrowings, condition);
    return condition;
  }
  const operandKey =
    operands.length === parts.length
      ? operatorKey(ctx, operator, operands)
      : undefined;
  return {
    schema: { type: 'boolean' },
    condition: { evaluate },
    error: operands.some((operand) => operand.error),
    ...(operandKey === undefined ? {} : { operandKey }),
  };
}

function evaluateLogicalCondition(
  operandCount: number,
  env: Environment,
  operator: 'and' | 'or',
  ctx: SemanticContext,
  readOperand: (index: number, env: Environment) => Value | undefined
): ConditionResult {
  const unknown = { schema: ANY_VALUE_SCHEMA };
  const first = operandCount > 0 ? readOperand(0, env) : undefined;
  let condition = conditionFromValue(first ?? unknown, env, ctx.runtime);
  for (let index = 1; index < operandCount; index++) {
    const reachable =
      operator === 'and' ? condition.canBeTrue : condition.canBeFalse;
    if (!reachable) {
      break;
    }
    const narrowings =
      operator === 'and' ? condition.whenTrue : condition.whenFalse;
    const childEnv = cloneEnvironment(env, narrowings);
    const child = conditionFromValue(
      readOperand(index, childEnv) ?? unknown,
      childEnv,
      ctx.runtime
    );
    condition =
      operator === 'and'
        ? combineAnd(condition, child, ctx)
        : combineOr(condition, child, ctx);
  }
  return condition;
}

function analyzeArithmetic(
  node: SyntaxNode,
  values: Value[],
  ctx: SemanticContext
): Value {
  const operators = [
    ...node.getChildren(NODE.Plus),
    ...node.getChildren(NODE.Minus),
    ...node.getChildren(NODE.Multiply),
    ...node.getChildren(NODE.Divide),
  ].sort((left, right) => left.from - right.from);

  // Operators at the same precedence use the preceding result as their left operand.
  let result = values[0];
  for (let index = 0; index < operators.length; index++) {
    const operator = operators[index];
    const left = result;
    const right = values[index + 1];
    if (!right) {
      break;
    }
    if (
      result.error ||
      right.error ||
      hasInvalidArithmeticOperands(operator, result, right, ctx)
    ) {
      return { schema: ANY_VALUE_SCHEMA, error: true };
    }
    if (
      operator.name === NODE.Plus &&
      typeof result.literal === 'string' &&
      typeof right.literal === 'string'
    ) {
      result = {
        schema: { type: 'string' },
        literal: result.literal + right.literal,
      };
    } else {
      result = {
        schema: arithmeticResultSchema(
          operator.name,
          result,
          right,
          ctx.runtime
        ),
        operandKey: arithmeticOperandKey(operator.name, left, right, ctx),
      };
    }
  }

  return result;
}

// Every pair of known union alternatives must accept the operator; unknown types stay permissive.
function hasInvalidArithmeticOperands(
  operator: SyntaxNode,
  left: Value,
  right: Value,
  ctx: SemanticContext
): boolean {
  if (hasInvalidFunctionOperand([left, right], ctx.runtime)) {
    addInvalidFunctionOperandDiagnostic(operator, ctx);
    return true;
  }

  const knownTypes = (value: Value) =>
    getSchemaTypes(value.schema, schemaRootForValue(value), ctx.runtime).filter(
      (type) => type !== 'never'
    );
  const leftTypes = knownTypes(left);
  const rightTypes = knownTypes(right);
  if (
    leftTypes.every((leftType) =>
      rightTypes.every((rightType) =>
        isValidArithmeticPair(operator.name, leftType, rightType)
      )
    )
  ) {
    return false;
  }

  const operatorText = ctx.source.slice(operator.from, operator.to);
  const expected =
    operator.name === NODE.Plus
      ? 'both sides to be numbers or both strings (hint: use toString() on one side if needed)'
      : 'both sides to be numbers';
  addDiagnostic(
    operator,
    'error',
    `Operator '${operatorText}' cannot be applied to types '${valueDescription(left, ctx)}' and '${valueDescription(right, ctx)}'. Expected ${expected}.`,
    ctx.diagnostics
  );
  return true;
}

function arithmeticResultSchema(
  operatorName: string,
  left: Value,
  right: Value,
  runtime: OpelRuntime
): OpelSchema {
  if (operatorName === NODE.Divide) {
    return { type: 'number' };
  }

  const operands = [left, right];
  const operandTypes = operands.map((value) =>
    valueTypeAlternatives(value, runtime)
  );
  if (operatorName === NODE.Plus) {
    const hasUnknown = operandTypes.some((operand) => operand.hasUnknown);
    if (hasUnknown) {
      const stringOperand = operands.find((_, index) => {
        const { types, hasUnknown } = operandTypes[index];
        return (
          !hasUnknown &&
          types.length > 0 &&
          types.every((type) => type === 'string')
        );
      });
      if (stringOperand) {
        // Opbox can add a decimal string numerically in either operand position.
        return {
          type: couldBeDecimalString(stringOperand, runtime)
            ? ['number', 'string']
            : 'string',
        };
      }
    }

    if (operandTypes.some(({ types }) => types.length === 0)) {
      return ANY_VALUE_SCHEMA;
    }
    if (hasUnknown) {
      return { type: ['number', 'string'] };
    }
    if (operandTypes.every(({ types }) => types.includes('string'))) {
      return { type: 'string' };
    }
  }

  const bothIntegers = operandTypes.every(
    ({ types, hasUnknown }) =>
      !hasUnknown &&
      types.length > 0 &&
      types.every((type) => type === 'integer')
  );
  return { type: bothIntegers ? 'integer' : 'number' };
}

const DECIMAL_STRING = new RegExp(
  '^[+-]?(?:\\p{Nd}+(?:\\.(\\p{Nd}*))?|\\.(\\p{Nd}+))(?:[eE]([+-]?\\p{Nd}+))?$',
  'u'
);
const DECIMAL_DIGIT = new RegExp('\\p{Nd}', 'u');
const DECIMAL_SCALE_LIMIT = 2 ** 31;

function isConvertibleDecimalString(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const decimal = DECIMAL_STRING.exec(value);
  // BigDecimal reads UTF-16 code units and rejects supplementary digits.
  if (!decimal || /[\uD800-\uDFFF]/.test(value)) {
    return false;
  }
  const [, fractionAfterInteger, fractionOnly, exponentText = '0'] = decimal;
  const fractionLength = (fractionAfterInteger ?? fractionOnly ?? '').length;
  // Each run of Unicode decimal digits is made up of consecutive sets of ten.
  const exponent = Number(
    exponentText.replace(/[^0-9+-]/g, (digit) => {
      const code = digit.charCodeAt(0);
      let start = code;
      while (DECIMAL_DIGIT.test(String.fromCharCode(start - 1))) {
        start--;
      }
      return String((code - start) % 10);
    })
  );
  const scale = fractionLength - exponent;
  return scale >= -DECIMAL_SCALE_LIMIT && scale < DECIMAL_SCALE_LIMIT;
}

function couldBeDecimalString(value: Value, runtime: OpelRuntime): boolean {
  if (value.literal !== undefined) {
    return isConvertibleDecimalString(value.literal);
  }
  return resolveSchemaVariants(
    value.schema,
    schemaRootForValue(value),
    runtime
  ).some(({ schema }) => {
    const constraints = schemaObject(schema);
    if (!constraints) {
      return schema === true;
    }
    if (constraints.const !== undefined) {
      return isConvertibleDecimalString(constraints.const);
    }
    return (
      !Array.isArray(constraints.enum) ||
      constraints.enum.some(isConvertibleDecimalString)
    );
  });
}

function hasInvalidFunctionOperand(
  operands: Value[],
  runtime: OpelRuntime
): boolean {
  return (
    operands.every(
      (value) => !value.error && value.schema !== NO_VALUES_SCHEMA
    ) && operands.some((value) => isKnownFunctionValue(value, runtime))
  );
}

function addInvalidFunctionOperandDiagnostic(
  operator: SyntaxNode,
  ctx: SemanticContext
): void {
  const operatorText = ctx.source.slice(operator.from, operator.to);
  addDiagnostic(
    operator,
    'error',
    `Operator '${operatorText}' cannot be applied to a function value.`,
    ctx.diagnostics
  );
}

function isKnownFunctionValue(value: Value, runtime: OpelRuntime): boolean {
  return (
    value.callable !== undefined ||
    (typeof value.schema !== 'boolean' &&
      resolveSchemaVariants(
        value.schema,
        schemaRootForValue(value),
        runtime
      ).every((variant) => Boolean(schemaObject(variant.schema)?.callable)))
  );
}

function isValidArithmeticPair(
  operatorName: string,
  leftType: string,
  rightType: string
): boolean {
  const numeric = (type: string) => type === 'number' || type === 'integer';
  if (operatorName === NODE.Plus) {
    return (
      (numeric(leftType) && numeric(rightType)) ||
      (leftType === 'string' && rightType === 'string')
    );
  }
  return numeric(leftType) && numeric(rightType);
}

function addDiagnostic(
  node: SyntaxNode,
  severity: Diagnostic['severity'],
  message: string,
  diagnostics: Diagnostic[],
  from = node.from,
  to = node.to
) {
  diagnostics.push({ from, to, severity, message });
}

function quoted(value: unknown): string {
  if (value !== null && typeof value === 'object') {
    return valueType(value);
  }
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

type CompletionValue = Pick<Value, 'schema' | 'root' | 'mayReadNull'>;

export function completionBaseType(
  value: CompletionValue | readonly CompletionValue[],
  runtime: OpelRuntime
): string {
  const values = 'schema' in value ? [value] : value;
  const types = new Set<string>();
  for (const alternative of values) {
    const { types: resolved, hasUnknown } = valueTypeAlternatives(
      alternative,
      runtime
    );
    if (hasUnknown) {
      return 'unknown';
    }
    for (const type of resolved) {
      types.add(type);
    }
  }
  return [...types].sort().join(' | ') || (values.length ? 'never' : 'unknown');
}

// Show inline compositions without expanding intersections.
export function completionSchemaDescription(
  schema: OpelSchema,
  runtime: OpelRuntime,
  returnSignature?: OpelSignature
): string {
  const root =
    (returnSignature && LAMBDA_RETURN_ROOTS.get(returnSignature)) ?? schema;
  const mayReadNull =
    returnSignature !== undefined &&
    LAMBDA_RETURN_MAY_READ_NULL.has(returnSignature);
  const name = schemaDisplayName(schema, runtime);
  if (name === undefined) {
    const description = schemaDescription(schema, root, runtime, new Set(), {
      remaining: 128,
    });
    if (!mayReadNull || description === 'unknown') {
      return description;
    }
    if (description === 'never') {
      return 'null';
    }
    const alreadyNullable = withIsolatedSchemaRoots(() =>
      schemaAllowsType(schema, 'null', root, runtime)
    );
    return alreadyNullable ? description : `null | ${description}`;
  }
  if (!returnSignature) {
    return name;
  }

  const type = withIsolatedSchemaRoots(() =>
    completionBaseType({ schema, root, mayReadNull }, runtime)
  );
  return `${name} (${type})`;
}

// Keep cycle detection local to each path.
function schemaDescription(
  schema: OpelSchema,
  root: OpelSchema,
  runtime: OpelRuntime,
  seen: ReadonlySet<OpelSchema> = new Set(),
  displayBudget?: { remaining: number }
): string {
  if (displayBudget && displayBudget.remaining-- <= 0) {
    return '…';
  }
  if (schema === true) {
    return 'unknown';
  }
  if (schema === false) {
    return 'never';
  }
  if (seen.has(schema)) {
    return 'recursive type';
  }
  const nextSeen = new Set(seen).add(schema);

  const describe = (child: OpelSchema, childRoot: OpelSchema) =>
    schemaDescription(child, childRoot, runtime, nextSeen, displayBudget);
  const branches = displayBudget
    ? [resolveSchemaReference(schema, root, runtime, { readOnly: true })]
    : resolveSchemaVariants(schema, root, runtime);
  if (branches.length > 1) {
    return branches
      .map((branch) => describe(branch.schema, branch.root))
      .join(' | ');
  }

  const [resolved] = branches;
  if (!resolved) {
    return 'never';
  }
  if (resolved.schema === true) {
    return 'unknown';
  }
  if (resolved.schema === false) {
    return 'never';
  }
  if (seen.has(resolved.schema)) {
    return 'recursive type';
  }
  const object = schemaObject(resolved.schema);
  if (!object) {
    return 'unknown';
  }
  nextSeen.add(resolved.schema);
  if (displayBudget) {
    const union = object.oneOf ?? object.anyOf;
    if (Array.isArray(union)) {
      const members = union.map((child, index) =>
        describe(child, schemaBranchRoot(object, index, resolved.root))
      );
      return (
        members.filter((member) => member !== 'never').join(' | ') || 'never'
      );
    }
    if (Array.isArray(object.allOf)) {
      const { allOf, ...own } = object;
      const members = [...allOf, own]
        .map((child) => describe(child, resolved.root))
        .filter((member) => member !== 'unknown');
      if (members.includes('never')) {
        return 'never';
      }
      return members.length > 1
        ? members
            .map((member) => (member.includes(' | ') ? `(${member})` : member))
            .join(' & ')
        : (members[0] ?? 'unknown');
    }
  }
  if (object.const !== undefined) {
    return quoted(object.const);
  }
  if (Array.isArray(object.enum)) {
    return object.enum.map(quoted).join(' | ');
  }

  const typeNames = Array.isArray(object.type)
    ? object.type.map(String)
    : object.type
      ? [String(object.type)]
      : [];
  if (object.nullable) {
    typeNames.push('null');
  }
  if (typeNames.length === 1 && typeNames[0] === 'array') {
    const item =
      object.items !== undefined
        ? describe(object.items as OpelSchema, resolved.root)
        : 'unknown';
    const element =
      displayBudget && (item.includes(' | ') || item.includes(' & '))
        ? `(${item})`
        : item;
    return `${element}[]`;
  }
  if (typeNames.length > 0 && !typeNames.includes('object')) {
    return typeNames.join(' | ');
  }

  const properties = isRecord(object.properties) ? object.properties : {};
  const required = new Set(
    Array.isArray(object.required)
      ? object.required.filter(
          (name): name is string => typeof name === 'string'
        )
      : []
  );
  const propertyText = Object.entries(properties)
    .map(
      ([name, value]) =>
        `${name}${required.has(name) ? '' : '?'}: ${describe(value as OpelSchema, resolved.root)}`
    )
    .join('; ');
  if (
    propertyText ||
    typeNames.includes('object') ||
    object.additionalProperties !== undefined ||
    object.patternProperties
  ) {
    const description = `{ ${propertyText || '[key: string]: unknown'} }`;
    return displayBudget && typeNames.includes('null')
      ? `null | ${description}`
      : description;
  }
  return 'unknown';
}

// Bound literal suggestions while retaining the full count of accepted values.
function expectedParameterDescription(
  schema: OpelSchema,
  root: OpelSchema,
  runtime: OpelRuntime
): string {
  const values: unknown[] = [];
  for (const branch of resolveSchemaVariants(schema, root, runtime)) {
    const object = schemaObject(branch.schema);
    if (!object) {
      return `parameter of type '${schemaDescription(schema, root, runtime)}'`;
    }
    if (object.const !== undefined) {
      values.push(object.const);
    } else if (Array.isArray(object.enum)) {
      values.push(...object.enum);
    } else {
      return `parameter of type '${schemaDescription(schema, root, runtime)}'`;
    }
  }
  const uniqueValues = values.filter(
    (value, index) =>
      values.findIndex((candidate) => literalEqual(candidate, value)) === index
  );
  if (uniqueValues.length < 2) {
    return `parameter of type '${schemaDescription(schema, root, runtime)}'`;
  }
  const shownValues = uniqueValues.slice(0, 3).map(quoted).join(', ');
  const remaining = uniqueValues.length - 3;
  return `any of the available values (${uniqueValues.length}): ${shownValues}${remaining > 0 ? ` (+${remaining} more)` : ''}`;
}

function argumentDescription(
  value: Value | undefined,
  ctx: SemanticContext
): string {
  if (!value) {
    return "argument of type 'unknown'";
  }
  if (value.literal !== undefined) {
    const type = valueType(value.literal);
    if (type !== 'object' && type !== 'array') {
      return `argument ${quoted(value.literal)}`;
    }
  }
  return `argument of type '${valueDescription(value, ctx)}'`;
}

function valueDescription(value: Value, ctx: SemanticContext): string {
  if (value.literal !== undefined) {
    const type = valueType(value.literal);
    if (type === 'object' || type === 'array') {
      return schemaDescription(
        value.schema,
        schemaRootForValue(value),
        ctx.runtime
      );
    }
    return type;
  }
  const namedReceiver = namedMethodReceivers(
    value.schema,
    schemaRootForValue(value),
    ctx.runtime
  )[0];
  if (namedReceiver) {
    return namedReceiver;
  }
  return schemaDescription(
    value.schema,
    schemaRootForValue(value),
    ctx.runtime
  );
}

function availableProperties(
  schema: OpelSchema,
  ctx: SemanticContext,
  root: OpelSchema = schema
): string[] {
  const names = new Set<string>();
  for (const variant of resolveSchemaVariants(schema, root, ctx.runtime)) {
    const properties = schemaObject(variant.schema)?.properties;
    if (isRecord(properties)) {
      Object.keys(properties).forEach((name) => names.add(name));
    }
  }
  return [...names].sort();
}

function schemaDisplayName(
  schema: OpelSchema,
  runtime: OpelRuntime
): string | undefined {
  const reference = schemaObject(schema)?.$ref;
  return typeof reference === 'string' &&
    runtime.schemas &&
    Object.prototype.hasOwnProperty.call(runtime.schemas, reference)
    ? reference
    : undefined;
}

// Use the same receiver kinds as dispatch, including integer-to-number inheritance.
function availableMethods(receiver: Value, ctx: SemanticContext): string[] {
  const names = new Set<string>();
  for (const type of methodReceivers(receiver, ctx.runtime)) {
    const methods = methodRegistrations(ctx.runtime, type);
    if (methods) {
      Object.keys(methods).forEach((name) => names.add(name));
    }
  }
  return [...names].sort();
}

function formatNames(names: string[]): string {
  return names.length > 0
    ? names.map((name) => `"${name}"`).join(', ')
    : 'none';
}

function formatAvailableProperties(names: string[]): string {
  if (names.length === 0) {
    return 'No properties are available.';
  }
  const shown = names.slice(0, 5);
  const remaining = names.length - shown.length;
  const more = remaining > 0 ? ` (+${remaining} more)` : '';
  return `Available properties: ${formatNames(shown)}${more}.`;
}

function propertySuggestion(name: string, names: string[]): string | null {
  const normalizedName = name.toLowerCase();
  const matches = names
    .filter((candidate) => {
      const normalizedCandidate = candidate.toLowerCase();
      return (
        normalizedCandidate !== normalizedName &&
        (normalizedName.startsWith(normalizedCandidate) ||
          normalizedCandidate.startsWith(normalizedName))
      );
    })
    .slice(0, 3);
  if (matches.length === 1) {
    return `Did you mean "${matches[0]}"?`;
  }
  return matches.length > 1
    ? `Similar properties: ${formatNames(matches)}.`
    : null;
}

function formatPropertyHint(name: string, names: string[]): string {
  const suggestion = propertySuggestion(name, names);
  const prefix = suggestion ? `${suggestion} ` : '';
  return `${prefix}${formatAvailableProperties(names)}`;
}

function readLiteralValue(
  node: SyntaxNode,
  source: string
): { hasLiteralValue: boolean; value?: unknown } {
  if (node.name === NODE.StringLiteral) {
    return {
      hasLiteralValue: true,
      // OPEL's escape consumes the backslash and keeps the next character.
      value: source
        .slice(node.from + 1, node.to - 1)
        .replace(/\\([\s\S])/g, '$1'),
    };
  }
  if (node.name === NODE.Number) {
    const value = Number(source.slice(node.from, node.to));
    return { hasLiteralValue: true, value };
  }
  if (node.name === NODE.NamedValue) {
    const value = source.slice(node.from, node.to);
    if (value === 'true') {
      return { hasLiteralValue: true, value: true };
    }
    if (value === 'false') {
      return { hasLiteralValue: true, value: false };
    }
    if (value === 'null') {
      return { hasLiteralValue: true, value: null };
    }
  }
  return { hasLiteralValue: false };
}

function numericLiteralType(source: string): 'integer' | 'number' {
  const fractionalDigits = source.match(/\.(\d+)$/)?.[1];
  return fractionalDigits && /[1-9]/.test(fractionalDigits)
    ? 'number'
    : 'integer';
}

function staticStringKey(node: SyntaxNode, source: string): string | undefined {
  let current = node;
  while (true) {
    if (current.name === NODE.StringLiteral) {
      const literal = readLiteralValue(current, source);
      return typeof literal.value === 'string' ? literal.value : undefined;
    }
    if (current.name === NODE.ParenthesizedExpression) {
      const expression = current.getChild(NODE.Expression);
      if (expression) {
        current = expression;
        continue;
      }
    }
    if (
      EXPRESSION_NODES.has(current.name) &&
      current.firstChild &&
      current.lastChild &&
      current.firstChild.from === current.lastChild.from &&
      current.firstChild.to === current.lastChild.to
    ) {
      current = current.firstChild;
      continue;
    }
    return undefined;
  }
}

function expressionChildren(node: SyntaxNode): SyntaxNode[] {
  return [...EXPRESSION_NODES].flatMap((name) => node.getChildren(name));
}

// Deduplicate by source range and metadata value within this analysis pass.
function addDeprecation(
  ctx: SemanticContext,
  node: SyntaxNode,
  value: boolean | string | undefined
) {
  if (!value) {
    return;
  }
  const key = `${node.from}:${node.to}:${String(value)}`;
  if (ctx.deprecated.has(key)) {
    return;
  }
  ctx.deprecated.add(key);
  addDiagnostic(
    node,
    'warning',
    typeof value === 'string' ? value : 'Deprecated.',
    ctx.diagnostics
  );
}

function callableValue(callable: OpelCallable): Value {
  return { schema: ANY_VALUE_SCHEMA, callable };
}

function isKnownNonCallable(value: Value, ctx: SemanticContext): boolean {
  if (value.error) {
    return false;
  }
  const variants = resolveSchemaVariants(
    value.schema,
    schemaRootForValue(value),
    ctx.runtime
  );
  return (
    variants.length > 0 &&
    variants.every(
      (variant) =>
        !schemaObject(variant.schema)?.callable &&
        getSchemaTypes(variant.schema, variant.root, ctx.runtime).length > 0
    )
  );
}

function objectConstraintMessage(
  value: Value,
  schema: OpelSchema,
  ctx: SemanticContext
): string | null {
  if (!isRecord(value.literal) || !schemaObject(schema)) {
    return null;
  }
  const object = schemaObject(schema)!;
  const required = Array.isArray(object.required) ? object.required : [];
  const missing = required.find(
    (name) => !Object.prototype.hasOwnProperty.call(value.literal, name)
  );
  if (missing) {
    return `Property "${missing}" is missing from type ${valueDescription(value, ctx)}.`;
  }
  if (object.additionalProperties === false && isRecord(object.properties)) {
    const extra = Object.keys(value.literal as Record<string, unknown>).find(
      (name) => !Object.prototype.hasOwnProperty.call(object.properties, name)
    );
    if (extra) {
      return `Object literal may only specify known properties, and "${extra}" does not exist in type ${schemaDescription(schema, schema, ctx.runtime)}.`;
    }
  }
  return null;
}

function expectedArity(signatures: readonly OpelSignature[]): string {
  const ranges = signatures.map((signature) => {
    const required = signature.parameters.filter(
      (parameter) => !parameter.optional
    ).length;
    return `${required}-${signature.parameters.length}`;
  });
  const uniqueRanges = [...new Set(ranges)];
  if (uniqueRanges.length === 1) {
    const [required, maximum] = uniqueRanges[0].split('-').map(Number);
    return required === maximum
      ? `Expected ${required} argument${required === 1 ? '' : 's'}`
      : `Expected between ${required} and ${maximum} arguments`;
  }
  return `Expected one of ${uniqueRanges.map((range) => range.replace('-', ' to ')).join(', ')} arguments`;
}

function matchCallSignatures(
  callable: OpelCallable,
  args: Value[],
  ctx: SemanticContext
) {
  const arityCompatible = callable.signatures.filter((signature) => {
    const required = signature.parameters.filter(
      (parameter) => !parameter.optional
    ).length;
    return (
      args.length >= required && args.length <= signature.parameters.length
    );
  });
  const signatures = arityCompatible.filter((signature) =>
    signature.parameters.every(
      (parameter, index) =>
        !args[index] ||
        isCompatibleOrAlreadyErrored(
          args[index],
          parameter.schema,
          parameter.schema,
          ctx.runtime
        )
    )
  );
  return { arityCompatible, signatures };
}

// Filter by arity, then argument compatibility. Report mismatches only for complete calls.
function analyzeCall(
  callable: OpelCallable,
  args: Value[],
  node: SyntaxNode,
  ctx: SemanticContext,
  argNodes: SyntaxNode[] = []
): Value {
  const { arityCompatible, signatures } = matchCallSignatures(
    callable,
    args,
    ctx
  );
  if (node.getChild(NODE.RParen) && !node.type.isError) {
    if (signatures.length === 0) {
      if (arityCompatible.length === 0) {
        addDiagnostic(
          node,
          'error',
          `Call arity mismatch. ${expectedArity(callable.signatures)}, but got ${args.length}.`,
          ctx.diagnostics
        );
      } else {
        const mismatchDetails = arityCompatible.map((signature) => {
          const mismatchIndex = argNodes.findIndex(
            (arg, index) =>
              !isCompatibleOrAlreadyErrored(
                args[index],
                signature.parameters[index].schema,
                signature.parameters[index].schema,
                ctx.runtime
              )
          );
          return { signature, mismatchIndex };
        });
        const mismatchIndex = mismatchDetails[0]?.mismatchIndex ?? -1;
        const mismatchValue =
          mismatchIndex >= 0 ? args[mismatchIndex] : undefined;
        const mismatchSchema =
          mismatchIndex >= 0 &&
          mismatchDetails.every(
            (details) => details.mismatchIndex === mismatchIndex
          )
            ? createUnionSchema(
                mismatchDetails.map(
                  ({ signature }) => signature.parameters[mismatchIndex].schema
                )
              )
            : undefined;
        const constraint =
          mismatchValue && mismatchSchema
            ? objectConstraintMessage(mismatchValue, mismatchSchema, ctx)
            : null;
        const expectedParameter = mismatchSchema
          ? expectedParameterDescription(
              mismatchSchema,
              mismatchSchema,
              ctx.runtime
            )
          : arityCompatible
              .map(
                (signature) =>
                  `(${signature.parameters
                    .map((parameter) =>
                      schemaDescription(
                        parameter.schema,
                        parameter.schema,
                        ctx.runtime
                      )
                    )
                    .join(', ')})`
              )
              .join(' or ');
        const mismatchNode =
          mismatchIndex >= 0 ? argNodes[mismatchIndex] : undefined;
        addDiagnostic(
          mismatchNode ?? node,
          'error',
          constraint ??
            (mismatchSchema
              ? `Type mismatch: ${argumentDescription(mismatchValue, ctx)} is not assignable to ${expectedParameter}.`
              : `Type mismatch: ${argumentDescription(mismatchValue, ctx)} does not match any call signature. Expected one of ${expectedParameter}.`),
          ctx.diagnostics
        );
      }
      return { schema: ANY_VALUE_SCHEMA, error: true };
    }
    if (signatures.length > 1) {
      addDiagnostic(
        node,
        'warning',
        `Multiple function signatures could match this call: ${signatures.map((signature) => `(${signature.parameters.map((parameter) => schemaDescription(parameter.schema, parameter.schema, ctx.runtime)).join(', ')})`).join(' and ')}.`,
        ctx.diagnostics
      );
    }
  }
  const signature = signatures[0];
  if (!signature) {
    return { schema: ANY_VALUE_SCHEMA };
  }
  addDeprecation(ctx, node, signature.deprecated ?? callable.deprecated);
  const resultSchema =
    signatures.length === 1
      ? signature.returns
      : createUnionSchema(
          signatures.map((item) => item.returns),
          signatures.map((item) => schemaRootFor(item.returns, item.returns))
        );
  return {
    schema: resultSchema,
    root: schemaRootFor(resultSchema, resultSchema),
    mayReadNull: signatures.some((item) =>
      LAMBDA_RETURN_MAY_READ_NULL.has(item)
    ),
    // Identical calls always match the same signatures, so the call is
    // repeatable when every matching signature is stable.
    ...(signatures.every((item) => item.stable)
      ? {
          stableSignatureKey: signatures
            .map((item) => callable.signatures.indexOf(item))
            .join(','),
        }
      : {}),
  };
}

// Identities are interned: each distinct identity gets a short id, and a
// compound identity (an operator or a call) is built from its operands' ids
// rather than their text. Keys therefore stay small however deeply expressions
// nest, and two identities share an id exactly when they are the same.
function internIdentity(ctx: SemanticContext, identity: string): string {
  let id = ctx.identityIds.get(identity);
  if (id === undefined) {
    id = `#${ctx.identityIds.size}`;
    ctx.identityIds.set(identity, id);
  }
  return id;
}

// Literals, and bindings that hold one, are keyed by kind plus value, so quote
// style is ignored while `1`, `1.0` and `'1'` stay distinct. Other bindings,
// globals, property reads and stable calls are keyed by their path. Anything
// else has no stable identity.
function stableOperandKey(
  value: Value,
  ctx: SemanticContext
): string | undefined {
  if (value.error) {
    return undefined;
  }
  // Bindings are immutable, so a binding that holds a literal is that literal.
  const { literal } = value;
  if (literal === null) {
    return internIdentity(ctx, 'null');
  }
  switch (typeof literal) {
    case 'string':
      return internIdentity(ctx, `string:${JSON.stringify(literal)}`);
    case 'boolean':
      return internIdentity(ctx, `boolean:${literal}`);
    case 'number': {
      // The runtime keeps a number's scale: `1`, `1.0` and `1.50` are different
      // arguments, and `1.50` prints as "1.50".
      const key = numericLiteralKey(value);
      return key === undefined
        ? undefined
        : internIdentity(ctx, `number:${key}`);
    }
  }
  if (value.operandKey !== undefined) {
    return value.operandKey;
  }
  const path = value.path ?? value.computedPropertyPath;
  return path ? internIdentity(ctx, `path:${stablePathKey(path)}`) : undefined;
}

// An operator over operands that all have a stable identity has one too. The
// operands of a commutative operator are ordered so swapped operands match.
function operatorKey(
  ctx: SemanticContext,
  operator: string,
  operands: readonly Value[],
  commutative = false
): string | undefined {
  const keys = operands.map((operand) => stableOperandKey(operand, ctx));
  if (keys.includes(undefined)) {
    return undefined;
  }
  return internIdentity(
    ctx,
    `operator:${operator}:${JSON.stringify(commutative ? keys.sort() : keys)}`
  );
}

const ARITHMETIC_OPERATORS: Partial<Record<string, string>> = {
  [NODE.Plus]: '+',
  [NODE.Minus]: '-',
  [NODE.Multiply]: '*',
  [NODE.Divide]: '/',
};

// The runtime converts the right operand of `==` to the left operand's type, so
// swapping operands of different types can change the result. Operands of the
// same known type compare symmetrically.
function haveSameKnownType(left: Value, right: Value, ctx: SemanticContext) {
  return [['string'], ['boolean'], ['integer', 'number']].some(
    (types) =>
      valueHasOnlyTypes(left, ctx.runtime, types) &&
      valueHasOnlyTypes(right, ctx.runtime, types)
  );
}

function arithmeticOperandKey(
  operator: string,
  left: Value,
  right: Value,
  ctx: SemanticContext
): string | undefined {
  // `+` also concatenates strings, so it commutes only for known numbers.
  const numbers = (value: Value) =>
    valueHasOnlyTypes(value, ctx.runtime, ['integer', 'number']);
  const commutative =
    operator === NODE.Multiply ||
    (operator === NODE.Plus && numbers(left) && numbers(right));
  return operatorKey(
    ctx,
    ARITHMETIC_OPERATORS[operator] ?? operator,
    [left, right],
    commutative
  );
}

// A stable call is identified by its callee, arguments and matching signatures,
// so repeated identical calls share a path and therefore share narrowing.
function withStableCallPath(
  env: Environment,
  ctx: SemanticContext,
  value: Value,
  callee: StablePath | undefined,
  args: Value[]
): Value {
  const { stableSignatureKey, ...rest } = value;
  if (stableSignatureKey === undefined) {
    return value;
  }
  const argumentKeys = args.map((arg) => stableOperandKey(arg, ctx));
  if (!callee || argumentKeys.includes(undefined)) {
    return rest;
  }
  const segments = [...callee.segments];
  const last = segments.length - 1;
  segments[last] =
    `${segments[last]}(${JSON.stringify(argumentKeys)})#${stableSignatureKey}`;
  return applyPathNarrowing(env, {
    ...rest,
    path: { root: callee.root, segments },
  });
}

function unknownRuntimeSymbolMessage(
  name: string,
  env: Environment,
  ctx: SemanticContext
): string {
  const candidates = [
    ...new Set([
      ...env.keys(),
      ...Object.keys(ctx.runtime.globals ?? {}),
      ...Object.keys(ctx.runtime.functions ?? {}),
    ]),
  ];
  const similarNames = findSimilarTerms(name, candidates);
  const message = [`Unknown symbol "${name}".`];
  if (similarNames.length > 0) {
    message.push(`Did you mean: ${similarNames.join(', ')}?`);
  }
  return message.join(' ');
}

function resolveIdentifier(
  name: string,
  node: SyntaxNode,
  env: Environment,
  ctx: SemanticContext
): Value {
  const value = lookupIdentifier(name, env, ctx);
  if (value) {
    return value;
  }
  if (!ctx.suppressUnknownIdentifierAt.has(node.from)) {
    addDiagnostic(
      node,
      'error',
      unknownRuntimeSymbolMessage(name, env, ctx),
      ctx.diagnostics
    );
  }
  return { schema: ANY_VALUE_SCHEMA, error: true };
}

function namedMethodReceivers(
  schema: OpelSchema,
  root: OpelSchema,
  runtime: OpelRuntime
): OpelMethodReceiver[] {
  return [
    ...new Set(
      resolveSchemaVariants(schema, root, runtime).flatMap((variant) => {
        if (!variant.references?.length) {
          return [];
        }
        const types = getSchemaTypes(variant.schema, variant.root, runtime);
        return types.length === 1 && types[0] === 'null'
          ? []
          : variant.references;
      })
    ),
  ].filter(
    (reference) =>
      !PRIMITIVE_METHOD_RECEIVERS.includes(
        reference as OpelPrimitiveMethodReceiver
      )
  );
}

function methodReceivers(
  receiver: Value,
  runtime: OpelRuntime
): OpelMethodReceiver[] {
  const root = schemaRootForValue(receiver);
  const ordered = namedMethodReceivers(receiver.schema, root, runtime);
  for (const type of getSchemaTypes(receiver.schema, root, runtime)) {
    ordered.push(...primitiveMethodReceivers(type));
  }
  return [...new Set(ordered)];
}

function primitiveMethodReceivers(type: string): OpelMethodReceiver[] {
  if (type === 'integer') {
    return ['integer', 'number'];
  }
  return PRIMITIVE_METHOD_RECEIVERS.includes(
    type as OpelPrimitiveMethodReceiver
  )
    ? [type]
    : [];
}

function receiverAlternatives(receiver: Value, runtime: OpelRuntime) {
  return resolveSchemaVariants(
    receiver.schema,
    schemaRootForValue(receiver),
    runtime
  ).flatMap((variant) => {
    const named = (variant.references ?? []).filter(
      (reference) =>
        !PRIMITIVE_METHOD_RECEIVERS.includes(
          reference as OpelPrimitiveMethodReceiver
        )
    );
    const types = getSchemaTypes(variant.schema, variant.root, runtime);
    return (types.length > 0 ? types : ['unknown'])
      .filter((type) => type !== 'never')
      .map((type) => ({
        ...variant,
        type,
        receivers:
          type === 'null'
            ? []
            : [...new Set([...named, ...primitiveMethodReceivers(type)])],
      }));
  });
}

function methodRegistrations(
  runtime: OpelRuntime,
  receiver: OpelMethodReceiver
) {
  return runtime.methods &&
    Object.prototype.hasOwnProperty.call(runtime.methods, receiver)
    ? runtime.methods[receiver]
    : undefined;
}

function registeredMethod(
  runtime: OpelRuntime,
  receivers: readonly OpelMethodReceiver[],
  name: string
): OpelCallable | undefined {
  for (const receiver of receivers) {
    const registrations = methodRegistrations(runtime, receiver);
    if (
      registrations &&
      Object.prototype.hasOwnProperty.call(registrations, name)
    ) {
      return registrations[name];
    }
  }
  return undefined;
}

// Undefined means unknown; null means no registration supports this alternative.
function resolveMethods(
  receiver: Value,
  name: string,
  ctx: SemanticContext
): (OpelCallable | null | undefined)[] {
  return receiverAlternatives(receiver, ctx.runtime)
    .map(({ schema, type, receivers }) => {
      if (type === 'null') {
        return { key: type, callable: null };
      }
      const unknown =
        schema === true || (type === 'unknown' && receivers.length === 0);
      const found = registeredMethod(ctx.runtime, receivers, name);
      return {
        key: JSON.stringify([...receivers, type]),
        callable: found ?? (unknown ? undefined : null),
      };
    })
    .sort((left, right) => left.key.localeCompare(right.key))
    .map(({ callable }) => callable);
}

function analyzeMethodCall(
  receiver: Value,
  name: string,
  args: Value[],
  node: SyntaxNode,
  ctx: SemanticContext,
  argNodes: SyntaxNode[]
): Value {
  if (receiver.error) {
    return { schema: ANY_VALUE_SCHEMA };
  }
  const impossible = isImpossibleValue(receiver, ctx);
  if (impossible && !receiver.mayReadNull) {
    return { schema: NO_VALUES_SCHEMA, root: schemaRootForValue(receiver) };
  }
  const dispatchReceiver = impossible
    ? { schema: NULL_VALUE_SCHEMA }
    : receiver;
  const alternatives = resolveMethods(dispatchReceiver, name, ctx);
  if (alternatives.length === 0) {
    return { schema: ANY_VALUE_SCHEMA };
  }
  const complete = node.getChild(NODE.RParen) && !node.type.isError;
  // Receiver alternatives dispatch independently; they are not ordinary overloads.
  const supported = alternatives.filter(
    (callable) =>
      callable === undefined ||
      (callable !== null &&
        (!complete ||
          matchCallSignatures(callable, args, ctx).signatures.length > 0))
  );
  if (supported.length === 0) {
    const callables = alternatives.flatMap((callable) =>
      callable ? [callable] : []
    );
    if (callables.length > 0) {
      return analyzeCall(
        { signatures: callables.flatMap((callable) => callable.signatures) },
        args,
        node,
        ctx,
        argNodes
      );
    }
    const description =
      alternatives.length === 1
        ? `type ${valueDescription(dispatchReceiver, ctx)}`
        : 'every receiver variant';
    addDiagnostic(
      node,
      'error',
      `Invalid method "${name}" on ${description}. Available methods: ${formatNames(availableMethods(dispatchReceiver, ctx))}.`,
      ctx.diagnostics
    );
    return { schema: ANY_VALUE_SCHEMA, error: true };
  }
  if (receiver.mayReadNull || supported.length < alternatives.length) {
    addDiagnostic(
      node,
      'warning',
      `Method "${name}" can only be called on some receiver variants with these arguments.`,
      ctx.diagnostics
    );
  }
  const callables = [
    ...new Set(supported.flatMap((callable) => (callable ? [callable] : []))),
  ];
  const methodContext = { ...ctx, diagnostics: [] as Diagnostic[] };
  const results = callables.map((callable) => {
    const result = analyzeCall(callable, args, node, methodContext, argNodes);
    addDeprecation(methodContext, node, callable.deprecated);
    return result;
  });
  for (const diagnostic of methodContext.diagnostics) {
    if (
      !ctx.diagnostics.some(
        (existing) =>
          existing.from === diagnostic.from &&
          existing.to === diagnostic.to &&
          existing.severity === diagnostic.severity &&
          existing.message === diagnostic.message
      )
    ) {
      ctx.diagnostics.push(diagnostic);
    }
  }
  const resultValues = results.map((result) => ({
    schema: result.schema,
    root: schemaRootForValue(result),
  }));
  if (supported.includes(undefined)) {
    // An unknown receiver alternative may return any schema, so keep that result in the join.
    resultValues.push({ schema: ANY_VALUE_SCHEMA, root: receiver.schema });
  }
  // A stable method call needs exactly one receiver alternative to identify it.
  const stableSignatureKey =
    callables.length === 1 &&
    supported.length === alternatives.length &&
    !supported.includes(undefined)
      ? results[0].stableSignatureKey
      : undefined;
  return {
    schema: createUnionSchema(
      resultValues.map((result) => result.schema),
      resultValues.map((result) => result.root)
    ),
    ...(stableSignatureKey !== undefined ? { stableSignatureKey } : {}),
  };
}

export type ResolvedProperty = SchemaResolution & {
  declaration?: SchemaResolution;
};

function resolveExplicitProperty(
  object: Record<string, unknown>,
  name: string,
  root: OpelSchema,
  runtime: OpelRuntime
): ResolvedProperty | undefined {
  const properties = object.properties;
  const declared =
    isRecord(properties) &&
    Object.prototype.hasOwnProperty.call(properties, name)
      ? (properties[name] as OpelSchema)
      : undefined;
  const schemas = [
    ...(declared === undefined ? [] : [declared]),
    ...matchingPatternProperties(object, name),
  ];
  if (schemas.length === 0) {
    return undefined;
  }
  const schema =
    schemas.length === 1
      ? schemas[0]
      : combineSchemaValues(schemas, root, runtime);
  return {
    schema,
    root: schemaRootFor(schema, root),
    declaration:
      declared === undefined
        ? undefined
        : { schema: declared, root: schemaRootFor(declared, root) },
  };
}

function resolveAdditionalProperty(
  object: Record<string, unknown>,
  name: string,
  root: OpelSchema,
  ctx: SemanticContext
): SchemaResolution | false | undefined {
  const required =
    Array.isArray(object.required) && object.required.includes(name);
  const schema =
    schemaForAdditionalProperty(object, name) ??
    (required ? ANY_VALUE_SCHEMA : undefined);
  if (schema === undefined || schema === false) {
    return schema;
  }
  const property = { schema, root: schemaRootFor(schema, root) };
  return isImpossibleValue(property, ctx) ? false : property;
}

// Distinguish explicit property support from permissive inference fallbacks.
function resolvePropertyAccess(
  receiver: Value,
  name: string,
  node: SyntaxNode | undefined,
  env: Environment | undefined,
  ctx: SemanticContext,
  canNarrow = true
): Value {
  if (receiver.error || (receiver.schema === true && !receiver.mayReadNull)) {
    return withPropertyPath(
      receiver,
      { schema: ANY_VALUE_SCHEMA },
      name,
      env,
      canNarrow
    );
  }
  if (!receiver.mayReadNull && isImpossibleValue(receiver, ctx)) {
    return withPropertyPath(
      receiver,
      { schema: NO_VALUES_SCHEMA, root: schemaRootForValue(receiver) },
      name,
      env,
      canNarrow
    );
  }
  const supports: Value[] = [];
  let hasExplicitSupport = false;
  let hasUnknownVariant = false;
  let mayReadNull = !!receiver.mayReadNull;
  let nullVariants = 0;
  let unsupported = 0;
  const receiverRoot = schemaRootForValue(receiver);
  const variants = resolveSchemaVariants(
    receiver.schema,
    receiverRoot,
    ctx.runtime
  );
  for (const resolution of variants) {
    const variant = resolution.schema;
    if (variant === true) {
      hasUnknownVariant = true;
      continue;
    }
    if (variant === false) {
      continue;
    }
    const types = getSchemaTypes(variant, resolution.root, ctx.runtime);
    if (types.includes('null')) {
      mayReadNull = true;
      nullVariants++;
    }
    if (types.some((type) => type !== 'object' && type !== 'never')) {
      unsupported++;
    }
    if (types.length > 0 && !types.includes('object')) {
      continue;
    }
    const object = schemaObject(variant);
    if (!object) {
      unsupported++;
      continue;
    }
    // OPEL field access returns null when the key is absent.
    if (
      !Array.isArray(object.required) ||
      !object.required.includes(name) ||
      mapPropertyMayReadNull(object, name)
    ) {
      mayReadNull = true;
    }
    const property = resolveExplicitProperty(
      object,
      name,
      resolution.root,
      ctx.runtime
    );
    if (property) {
      hasExplicitSupport = true;
      const { schema, root, declaration } = property;
      const callable = schemaObject(schema)?.callable as
        | OpelCallable
        | undefined;
      supports.push({
        schema,
        root,
        ...(callable ? { callable } : {}),
      });
      if (node && declaration) {
        addDeprecation(
          ctx,
          node,
          schemaObject(declaration.schema)?.deprecated as
            | boolean
            | string
            | undefined
        );
      }
      continue;
    }
    const additional = resolveAdditionalProperty(
      object,
      name,
      resolution.root,
      ctx
    );
    if (additional === false) {
      unsupported++;
      continue;
    }
    if (additional) {
      hasExplicitSupport = true;
    } else if (
      isRecord(object.properties) ||
      isRecord(object.patternProperties)
    ) {
      unsupported++;
    }
    supports.push(
      additional ?? { schema: ANY_VALUE_SCHEMA, root: resolution.root }
    );
  }
  let error = false;
  if (
    node &&
    (receiver.mayReadNull || (!hasUnknownVariant && unsupported > 0))
  ) {
    const schemaName = schemaDisplayName(receiver.schema, ctx.runtime);
    const properties = availableProperties(
      receiver.schema,
      ctx,
      schemaRootForValue(receiver)
    );
    const propertyHint = formatPropertyHint(name, properties);
    const hasPossibleSupport = hasUnknownVariant || supports.length > 0;
    error = !hasPossibleSupport;
    const onlyNullLacksProperty =
      (receiver.mayReadNull || nullVariants > 0) && unsupported <= nullVariants;
    const message =
      hasExplicitSupport || (receiver.mayReadNull && hasPossibleSupport)
        ? `Property "${name}" is only defined for some variants${schemaName ? ` of schema "${schemaName}"` : ''}${onlyNullLacksProperty ? ' (the value can be null)' : ''}.`
        : `Property "${name}" is not defined${schemaName ? ` in schema "${schemaName}"` : ''}.`;
    addDiagnostic(
      node,
      error ? 'error' : 'warning',
      `${message} ${propertyHint}`,
      ctx.diagnostics
    );
  }
  if (hasUnknownVariant) {
    return withPropertyPath(
      receiver,
      { schema: ANY_VALUE_SCHEMA, mayReadNull: receiver.mayReadNull },
      name,
      env,
      canNarrow
    );
  }
  const callable = supports.length === 1 ? supports[0].callable : undefined;
  return withPropertyPath(
    receiver,
    {
      schema: createUnionSchema(
        supports.map((value) => value.schema),
        supports.map((value) => schemaRootForValue(value))
      ),
      root: supports[0]?.root ?? receiverRoot,
      mayReadNull: !error && mayReadNull,
      error,
      ...(callable ? { callable } : {}),
    },
    name,
    env,
    canNarrow
  );
}

function withPropertyPath(
  receiver: Value,
  property: Value,
  name: string,
  env: Environment | undefined,
  canNarrow: boolean
): Value {
  const origin =
    receiver.computedPropertyPath ?? (canNarrow ? undefined : receiver.path);
  const computedPropertyPath = origin
    ? { root: origin.root, segments: [...origin.segments, name] }
    : undefined;
  if (!canNarrow || !receiver.path) {
    return computedPropertyPath
      ? { ...property, computedPropertyPath }
      : property;
  }
  const value: Value = {
    ...property,
    computedPropertyPath,
    path: {
      root: receiver.path.root,
      segments: [...receiver.path.segments, name],
    },
    propertyPath: { parent: receiver, name },
  };
  return env ? applyPathNarrowing(env, value) : value;
}

function applyPathNarrowing(env: Environment, value: Value): Value {
  if (!value.path) {
    return value;
  }
  const narrowing = environmentNarrowings(env).get(stablePathKey(value.path));
  if (!narrowing) {
    return value;
  }
  const parent = value.propertyPath?.parent;
  const property = narrowing.property;
  // Unrefined routes contribute the current projection when they may still run.
  const projected = narrowingSchema(value);
  const replayed =
    parent &&
    property &&
    (property.dependsOnHigherAncestors ||
      !property.parent ||
      !isSameNarrowing(property.parent, narrowingSchema(parent)))
      ? replayNarrowing(property.replay, value, {
          remaining: MAX_PROPERTY_REFINEMENT_STEPS,
        })
      : undefined;
  const result =
    replayed === UNREFINED_PROPERTY
      ? projected
      : (replayed ?? (narrowing.conditional ? projected : narrowing));
  return isSameNarrowing(projected, result)
    ? value
    : withNarrowedSchema(value, result);
}

// Aliases keep their original path. Recompute a property if an ancestor changed.
function valueInScope(
  env: Environment,
  value: Value,
  ctx: SemanticContext
): Value {
  const property = value.propertyPath;
  if (!property) {
    return applyPathNarrowing(env, value);
  }
  const parent = valueInScope(env, property.parent, ctx);
  if (parent === property.parent) {
    return applyPathNarrowing(env, value);
  }
  const projected = resolvePropertyAccess(
    parent,
    property.name,
    undefined,
    env,
    ctx
  );
  return value.error
    ? { ...projected, mayReadNull: false, error: true }
    : projected;
}

// Local shadowing applies equally to bare calls and identifier expressions.
function lookupIdentifier(
  name: string,
  env: Environment,
  ctx: SemanticContext
): Value | undefined {
  const localBinding = env.get(name);
  if (localBinding) {
    localBinding.used = true;
    return valueInScope(env, localBinding.value, ctx);
  }
  const globals = ctx.runtime.globals;
  if (globals && Object.prototype.hasOwnProperty.call(globals, name)) {
    const schema = globals[name];
    return applyPathNarrowing(env, {
      schema,
      root: schema,
      path: { root: `global:${name}`, segments: [] },
    });
  }
  const functions = ctx.runtime.functions;
  return functions && Object.prototype.hasOwnProperty.call(functions, name)
    ? callableValue(functions[name])
    : undefined;
}

// A failed expression must not produce another argument-type error.
function isCompatibleOrAlreadyErrored(
  value: Value,
  schema: OpelSchema,
  root: OpelSchema,
  runtime: OpelRuntime
): boolean {
  return (
    value.error === true ||
    isSchemaValueCompatible(value, schema, root, runtime)
  );
}
