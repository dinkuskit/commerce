import ts from 'typescript-api';

// Share only primitive strings and ordinary object property names, including
// frequent member-access names rewritten to computed access through the same
// bindings (obj.longName -> obj[binding]). No code is encoded or evaluated;
// the resulting module retains its ordinary JS operations.
export function shareLiterals(code, { registry = false } = {}) {
  const ast = ts.createSourceFile('runtime.mjs', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot share literals in invalid JavaScript');
  let prefix = '__commerceLiteral';
  while (code.includes(prefix)) prefix += '_';
  const literals = new Map();
  function visit(node) {
    // Module specifiers, export aliases and import attributes have grammar-only
    // strings. Preserve their complete declarations and dynamic import calls.
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ||
        ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return;
    const parent = node.parent;
    // A destructured name ({ name: binding } = value or const { "name": binding } = value) reads through a computed key.
    const key = parent && (ts.isPropertyAssignment(parent) && parent.name === node ||
      ts.isBindingElement(parent) && parent.propertyName === node && (ts.isIdentifier(node) || ts.isStringLiteral(node)));
    const literal = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
    const unsupportedName = parent && 'name' in parent && parent.name === node && !key;
    const dynamicImport = parent && ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword;
    if ((literal || key && ts.isIdentifier(node)) && !unsupportedName && !dynamicImport &&
        !(key && node.text === '__proto__') && !ts.isImportDeclaration(parent ?? ast) &&
        !ts.isExportDeclaration(parent ?? ast) && !ts.isExpressionStatement(parent ?? ast) &&
        !ts.isTaggedTemplateExpression(parent ?? ast)) {
      const entry = literals.get(node.text) ?? [];
      entry.push({ start: node.getStart(ast), end: node.end, key });
      literals.set(node.text, entry);
    }
    // A member access (obj.name, obj?.name) can read through a shared binding
    // as computed access with identical semantics. Private names are a
    // different node kind and never reach here; __proto__ stays excluded.
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name) &&
        node.name.text !== '__proto__') {
      const start = node.questionDotToken ? node.questionDotToken.getStart(ast) : node.name.getStart(ast) - 1;
      if (code[start] === '.' || code[start] === '?') {
        const entry = literals.get(node.name.text) ?? [];
        entry.push({ start, end: node.name.end, key: false, member: true, optional: !!node.questionDotToken });
        literals.set(node.name.text, entry);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  const strings = [...literals].filter(([value, uses]) => {
    if (uses.length < 2) return false;
    const saved = uses.reduce((sum, use) => {
      const replacement = use.optional ? 6 : use.key || use.member ? 4 : 2;
      return sum + Buffer.byteLength(code.slice(use.start, use.end)) - replacement;
    }, 0);
    // A slot in the packed Registry table costs only one delimiter and a short binding name.
    return saved > Buffer.byteLength(JSON.stringify(value)) + (registry ? 2 : 4);
  }).map(([value]) => value);
  if (!strings.length) return registry ? shareStandaloneFragments(code) : code;
  const edits = strings.flatMap((value, index) => literals.get(value).map(use => ({
    ...use, text: use.member
      ? `${use.optional ? '?.' : ''}[${prefix}${index}]`
      : use.key ? `[${prefix}${index}]` : `(${prefix}${index})`,
  }))).sort((a, b) => b.start - a.start);
  // For a large pool, parallel array destructuring saves one assignment per literal.
  const names = strings.map((_, index) => prefix + index);
  const values = strings.map(value => JSON.stringify(value));
  const bindings = strings.length >= 8 ? [`[${names.join(',')}]=[${values.join(',')}]`]
    : names.map((name, index) => `${name}=${values[index]}`);
  const shared = applySharing(code, ast, edits, bindings);
  if (!registry) return shared;
  if (strings.length < 8) return shareStandaloneFragments(shared);
  const aliases = new Map(strings.map((value, index) => [value, names[index]]));
  const fragments = planStringFragments(shared, aliases, prefix);
  return packLiteralPool(applyEdits(shared, fragments.edits), prefix, strings, names, fragments);
}

// Combine the plain strings in the generated pool. These are data, not source code. Splitting
// a string in the fresh Registry realm avoids quoting each value separately. Keep fragment
// expressions outside the packed pool; their fragment bindings are already initialized.
function packLiteralPool(code, prefix, originalValues, names, fragments) {
  const ast = ts.createSourceFile('runtime.mjs', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot pack literals in invalid JavaScript');
  const primitives = new Map();
  function collectPrimitives(node) {
    const parent = node.parent;
    if (parent && parent.name !== node && parent.propertyName !== node) {
      const value = primitiveValue(node);
      if (value) {
        const uses = primitives.get(value) ?? [];
        uses.push(node);
        primitives.set(value, uses);
        return;
      }
    }
    ts.forEachChild(node, collectPrimitives);
  }
  collectPrimitives(ast);
  for (const statement of ast.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const { name, initializer } = declaration;
      if (!ts.isArrayBindingPattern(name) || name.elements[0]?.name?.text !== prefix + '0' ||
          !initializer || !ts.isArrayLiteralExpression(initializer)) continue;
      const strings = [...fragments.values], stringNames = [...fragments.names], expressions = [];
      for (const [index, value] of initializer.elements.entries()) {
        if (ts.isStringLiteralLike(value)) {
          stringNames.push(names[index]);
          strings.push(value.text);
        } else {
          expressions.push({ length: originalValues[index].length, initializer: `${names[index]}=${value.getText(ast)}` });
        }
      }
      const edits = [], values = [], valueNames = [];
      for (const [value, uses] of primitives) {
        // A one-character binding can pay off for frequent booleans and decimal limits.
        const count = value === 'true' || value === 'false' ? 60 : 12;
        if (uses.length < count) continue;
        const binding = `${prefix}Primitive${values.length}`;
        values.push(value);
        valueNames.push(binding);
        for (const node of uses) edits.push({ start: node.getStart(ast), end: node.end, text: ` ${binding} ` });
      }
      const split = delimitedStrings(strings);
      const array = split && !values.length ? split
        : `[${[...values, ...(split ? [`...${split}`] : strings.map(value => JSON.stringify(value)))].join(',')}]`;
      // A derived value can only reference strict substrings that are shorter than it.
      expressions.sort((a, b) => a.length - b.length);
      const destructure = valueNames.length || stringNames.length
        ? [`[${[...valueNames, ...stringNames].join(',')}]=${array}`] : [];
      const packed = [...destructure, ...expressions.map(value => value.initializer)].join(',');
      edits.push({ start: declaration.getStart(ast), end: declaration.end, text: packed });
      return applyEdits(code, edits);
    }
  }
  throw new Error('Cannot locate the generated Registry literal pool');
}

function delimitedStrings(strings) {
  if (strings.length < 20) return null;
  const separator = ['|', '~', '^', '#', '@', ';'].find(mark => strings.every(value => !value.includes(mark)));
  return separator ? `${JSON.stringify(strings.join(separator))}.split(${JSON.stringify(separator)})` : null;
}

function primitiveValue(node) {
  switch (node.kind) {
    case ts.SyntaxKind.NullKeyword: return 'null';
    case ts.SyntaxKind.TrueKeyword: return 'true';
    case ts.SyntaxKind.FalseKeyword: return 'false';
  }
  if (ts.isNumericLiteral(node) && (node.text.length >= 4 || node.text === '1000')) return node.text;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken && ts.isNumericLiteral(node.operand)) {
    if (node.operand.text === '0') return 'true';
    if (node.operand.text === '1') return 'false';
  }
}

// These Registry intrinsics are stable for the runtime's lifetime (the same assumption as
// shareGlobals). Only standard methods that ignore their receiver are eligible; Date.now is
// intentionally not cached, so a host clock override still applies.
const STATIC_METHODS = new Set([
  'Array.isArray', 'JSON.parse', 'JSON.stringify', 'Math.floor', 'Number.isSafeInteger',
  'Object.assign', 'Object.entries', 'Object.freeze', 'Object.fromEntries', 'Object.hasOwn', 'Object.keys',
]);

export function shareOperations(code) {
  const file = 'runtime.mjs';
  const options = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const ast = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot share operations in invalid JavaScript');
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === file ? ast : undefined;
  const checker = ts.createProgram([file], options, host).getTypeChecker();
  let prefix = '__commerceOperation';
  while (code.includes(prefix)) prefix += '_';
  const comparisons = new Map(), calls = new Map(), optionalFields = new Map();
  const stableFunctions = new Map();
  for (const statement of ast.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body && !statement.modifiers?.length) {
      const symbol = checker.getSymbolAtLocation(statement.name);
      const existing = stableFunctions.get(symbol);
      if (existing) existing.stable = false;
      else stableFunctions.set(symbol, { name: statement.name, calls: [], stable: true });
    }
  }
  function visit(node) {
    if (ts.isIdentifier(node)) {
      const entry = stableFunctions.get(checker.getSymbolAtLocation(node));
      if (entry && node !== entry.name) {
        const parent = node.parent;
        // A declaration used only as a direct call cannot be assigned another value or escape.
        if (!ts.isCallExpression(parent) || parent.expression !== node || parent.questionDotToken) entry.stable = false;
        else if (ts.isStringLiteralLike(parent.arguments[0] ?? ast) && !parent.arguments.some(ts.isSpreadElement)) entry.calls.push(parent);
      }
    }
    if (ts.isCallExpression(node) && !node.questionDotToken && ts.isPropertyAccessExpression(node.expression)) {
      const member = node.expression;
      const object = member.expression;
      if (!member.questionDotToken && ts.isIdentifier(object) && !checker.getSymbolAtLocation(object)) {
        const method = `${object.text}.${member.name.text}`;
        if (STATIC_METHODS.has(method)) {
          const uses = calls.get(method) ?? [];
          uses.push(member);
          calls.set(method, uses);
        }
      }
    }
    if (ts.isSpreadAssignment(node)) {
      const field = optionalField(node, checker);
      if (field) {
        const shape = `${field.read}:${field.test}`;
        const fields = optionalFields.get(shape) ?? [];
        fields.push({ node, ...field });
        optionalFields.set(shape, fields);
      }
    }
    // Factor repeated type predicates without re-evaluating their operands. A bare name must be
    // declared: reading a missing global as a function argument would throw, unlike typeof.
    if (ts.isBinaryExpression(node) && ts.isTypeOfExpression(node.left) && ts.isStringLiteralLike(node.right)) {
      const operator = node.operatorToken.kind;
      const equal = operator === ts.SyntaxKind.EqualsEqualsToken || operator === ts.SyntaxKind.EqualsEqualsEqualsToken;
      const unequal = operator === ts.SyntaxKind.ExclamationEqualsToken || operator === ts.SyntaxKind.ExclamationEqualsEqualsToken;
      const operand = node.left.expression;
      let bare = operand;
      while (ts.isParenthesizedExpression(bare)) bare = bare.expression;
      if ((equal || unequal) && (!ts.isIdentifier(bare) || checker.getSymbolAtLocation(bare)?.valueDeclaration)) {
        const type = node.right.text;
        const uses = comparisons.get(type) ?? [];
        uses.push({ node, operand, unequal });
        comparisons.set(type, uses);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  const edits = [], bindings = [];
  for (const [type, uses] of comparisons) {
    // The final minifier uses short names. Leave infrequent checks in place.
    if (uses.length < 6) continue;
    const name = prefix + bindings.length;
    bindings.push(`${name}=value=>typeof value===${JSON.stringify(type)}`);
    for (const { node, operand, unequal } of uses) {
      // Edit the edges separately, so searches nested inside operands can also be rewritten.
      edits.push({ start: node.getStart(ast), end: operand.getStart(ast), text: `${unequal ? '!' : ''}${name}(` },
        { start: operand.end, end: node.end, text: ')' });
    }
  }
  for (const [method, uses] of calls) {
    if (uses.length < 4) continue;
    const name = prefix + bindings.length;
    bindings.push(`${name}=${method}`);
    for (const member of uses) edits.push({ start: member.getStart(ast), end: member.end, text: name });
  }
  for (const fields of optionalFields.values()) {
    if (fields.length < 5) continue;
    const { test, read } = fields[0];
    const binding = prefix + bindings.length;
    bindings.push(`${binding}=(key,value)=>${test}?{[key]:${read ? 'value()' : 'value'}}:void 0`);
    for (const { node, key, value } of fields) {
      edits.push({ start: node.getStart(ast), end: node.end, text: `...${binding}(${JSON.stringify(key)},${read ? '()=>' : ''}${value})` });
    }
  }
  // Calls such as fail('INVALID_INPUT', message) frequently repeat the same string
  // prefix. A forwarding function for each profitable prefix retains argument evaluation
  // order and does not depend on the caller's this, since the original call was direct.
  for (const { name, calls, stable } of stableFunctions.values()) {
    if (!stable || calls.length < 6) continue;
    const groups = new Map();
    for (const call of calls) {
      const first = call.arguments[0].text;
      const arity = call.arguments.length;
      const key = JSON.stringify([first, arity]);
      const group = groups.get(key) ?? { first, arity, uses: [] };
      group.uses.push(call);
      groups.set(key, group);
    }
    for (const { first, arity, uses } of groups.values()) {
      if (uses.length < 6 || arity > 4) continue;
      const binding = prefix + bindings.length;
      const args = Array.from({ length: arity - 1 }, (_, index) => `argument${index}`);
      bindings.push(`${binding}=(${args.join(',')})=>${name.text}(${[JSON.stringify(first), ...args].join(',')})`);
      for (const call of uses) {
        const end = arity === 1 ? call.end : call.arguments[1].getStart(ast);
        const text = arity === 1 ? `${binding}()` : `${binding}(`;
        edits.push({ start: call.getStart(ast), end, text });
      }
    }
  }
  return applySharing(code, ast, edits, bindings);
}

// Match one static property with the same expression in the test and result. A lexical
// identifier needs no second read; accessors stay lazy and are read again only when included.
function optionalField(spread, checker) {
  let expr = spread.expression;
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (!ts.isConditionalExpression(expr)) return;
  let { condition, whenTrue: included, whenFalse: empty } = expr;
  let test = 'value';
  if (ts.isBinaryExpression(condition) &&
      [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(condition.operatorToken.kind) &&
      ts.isVoidExpression(condition.right) && ts.isNumericLiteral(condition.right.expression) && condition.right.expression.text === '0') {
    if (condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) [included, empty] = [empty, included];
    condition = condition.left;
    test = 'value!==void 0';
  }
  let base = condition;
  while (ts.isPropertyAccessExpression(base) && ts.isIdentifier(base.name)) base = base.expression;
  if (!ts.isIdentifier(base) || !checker.getSymbolAtLocation(base)?.valueDeclaration ||
      !ts.isObjectLiteralExpression(empty) || empty.properties.length ||
      !ts.isObjectLiteralExpression(included) || included.properties.length !== 1) return;
  const property = included.properties[0], value = condition.getText();
  const key = ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
    property.initializer.getText() === value ? property.name.text
    : ts.isShorthandPropertyAssignment(property) && property.name.text === value && !property.objectAssignmentInitializer ? property.name.text : null;
  const read = condition !== base;
  if (key !== null && key !== '__proto__') return { key, test: read ? test.replace('value', 'value()') : test, value, read };
}

// After full literals have been shared, factor common text out of otherwise distinct strings.
// Only normal string values are rewritten. The output still uses ordinary string concatenation.
function planStringFragments(code, aliases = new Map(), literalPrefix) {
  const ast = ts.createSourceFile('runtime.mjs', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot share string fragments in invalid JavaScript');
  let prefix = '__commerceFragment';
  while (code.includes(prefix)) prefix += '_';
  const occurrences = new Map(), keyRoots = new Map();
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ||
        ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return;
    const parent = node.parent;
    if (ts.isStringLiteralLike(node) && parent && parent.name !== node &&
        !(ts.isBindingElement(parent) && parent.propertyName === node) &&
        !ts.isExpressionStatement(parent) && !ts.isTaggedTemplateExpression(parent)) {
      const value = node.text;
      // Pool keys may share camelCase and snake_case roots. Keep protocol words with hyphens,
      // slash-separated route names and short display/error text intact.
      const declaration = ts.isArrayLiteralExpression(parent) ? parent.parent : undefined;
      const poolEntry = declaration && ts.isVariableDeclaration(declaration) && ts.isArrayBindingPattern(declaration.name) &&
        declaration.name.elements[0]?.name?.text === `${literalPrefix}0`;
      if (poolEntry && /^[a-z][A-Za-z0-9_]*$/.test(value) && /[A-Z_]/.test(value)) {
        for (const fragment of aliases.keys()) {
          if (fragment.length < 7 || fragment.length >= value.length) continue;
          const start = value.indexOf(fragment), end = start + fragment.length;
          if (start !== 0 && end !== value.length || start < 0) continue;
          const uses = keyRoots.get(fragment) ?? new Map();
          uses.set(node, { start, end });
          keyRoots.set(fragment, uses);
        }
      }
      // Bound the search to word boundaries and short fragments; count each literal at most once.
      const boundaries = [0];
      for (let i = 1; i < value.length; i++) {
        if (/[a-z0-9]/i.test(value[i - 1]) !== /[a-z0-9]/i.test(value[i])) boundaries.push(i);
      }
      boundaries.push(value.length);
      for (let i = 0; i < boundaries.length; i++) {
        const start = boundaries[i];
        for (let j = i + 1; j < boundaries.length; j++) {
          const end = boundaries[j];
          if (end - start < 8) continue;
          if (end - start > 90) break;
          if (start === 0 && end === value.length) continue;
          const fragment = value.slice(start, end);
          if (!/^[\w .,:;/-]+$/.test(fragment)) continue;
          const uses = occurrences.get(fragment) ?? new Map();
          if (!uses.has(node)) uses.set(node, { start, end });
          occurrences.set(fragment, uses);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  // A substring that already has a binding doesn't need to pay for another declaration.
  const fromPool = [];
  for (const [fragment, uses] of occurrences) {
    if (aliases.has(fragment)) fromPool.push([fragment, [...uses].filter(([node, { start, end }]) =>
      node.text.length >= 24 && fragment.length > (start === 0 || end === node.text.length ? 5 : 8))]);
  }
  // First prefer fragments with substantial savings even at interior positions. Then look
  // for economical prefixes/suffixes in longer unclaimed text, leaving short messages intact.
  const pieces = new Map(), fragments = [], chosen = new Set();
  const flatSavings = (fragment, uses) => uses.length * (fragment.length - 7) - fragment.length - 7;
  const edgeSavings = (fragment, uses) => uses.reduce((sum, [node, { start, end }]) =>
    sum + fragment.length - (start === 0 || end === node.text.length ? 3 : 6), 0) - fragment.length - 7;
  function select(entries, savings, minimum, reuse = false) {
    const candidates = entries.map(([fragment, uses]) => ({ fragment, uses, saving: savings(fragment, uses) }))
      .filter(({ saving }) => saving > minimum).sort((a, b) => b.saving - a.saving);
    for (const { fragment, uses } of candidates) {
      if (chosen.has(fragment)) continue;
      const available = uses.filter(([node, { start, end }]) =>
        !pieces.get(node)?.some(piece => start < piece.end && end > piece.start));
      if (savings(fragment, available) <= minimum) continue;
      chosen.add(fragment);
      const binding = reuse ? aliases.get(fragment) : prefix + fragments.length;
      if (!reuse) fragments.push(fragment);
      for (const [node, range] of available) {
        const list = pieces.get(node) ?? [];
        list.push({ ...range, binding });
        pieces.set(node, list);
      }
    }
  }
  const entries = [...occurrences].map(([fragment, uses]) => [fragment, [...uses]]);
  select(entries.filter(([fragment, uses]) => fragment.length >= 10 && fragment.length <= 60 && uses.length >= 3), flatSavings, 6);
  select(entries.map(([fragment, uses]) => [fragment, uses.filter(([node]) => node.text.length >= 24)]), edgeSavings, 4);
  select(fromPool, (fragment, uses) => uses.reduce((sum, [node, { start, end }]) =>
    sum + fragment.length - (start === 0 || end === node.text.length ? 3 : 6), 0), 2, true);
  select([...keyRoots].map(([fragment, uses]) => [fragment, [...uses]]),
    (fragment, uses) => (fragment.length - 5) * uses.length, 4, true);
  const edits = [];
  for (const [node, list] of pieces) {
    const parts = [];
    let cursor = 0;
    for (const { start, end, binding } of list.sort((a, b) => a.start - b.start)) {
      if (cursor < start) parts.push(JSON.stringify(node.text.slice(cursor, start)));
      parts.push(binding);
      cursor = end;
    }
    if (cursor < node.text.length) parts.push(JSON.stringify(node.text.slice(cursor)));
    edits.push({ start: node.getStart(ast), end: node.end, text: `(${parts.join('+')})` });
  }
  return { ast, edits, names: fragments.map((_, index) => prefix + index), values: fragments };
}

function shareStandaloneFragments(code) {
  const { ast, edits, names, values } = planStringFragments(code);
  const packed = delimitedStrings(values);
  const bindings = packed ? [`[${names.join(',')}]=${packed}`] : values.map((value, index) => `${names[index]}=${JSON.stringify(value)}`);
  return applySharing(code, ast, edits, bindings);
}

function applyEdits(code, edits) {
  let output = code;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
  }
  return output;
}

function applySharing(code, ast, edits, bindings) {
  if (!bindings.length) return code;
  const output = applyEdits(code, edits);
  let insertion = code.startsWith('#!') ? code.indexOf('\n') + 1 : 0;
  for (const statement of ast.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    insertion = statement.end;
  }
  const declaration = 'let ' + bindings.join(',') + ';';
  return output.slice(0, insertion) + (insertion ? ';' : '') + declaration + output.slice(insertion);
}

// Standard JavaScript and Workers globals the bundle names often. Each is read once into a module
// binding at start-up, so every use still reaches the same object or function; nothing is replaced
// later at runtime in a Worker. Names the bundle itself declares anywhere are left alone.
const GLOBALS = ['Object', 'Error', 'TypeError', 'Number', 'Array', 'String', 'Boolean', 'JSON', 'Date', 'BigInt', 'Set', 'Map',
  'Promise', 'Math', 'Reflect', 'URL', 'Uint8Array', 'Uint32Array', 'TextEncoder', 'TextDecoder', 'encodeURIComponent',
  'decodeURIComponent', 'structuredClone', 'crypto'];

function isAssignmentTarget(node) {
  let current = node;
  while (current.parent) {
    const parent = current.parent;
    if (ts.isParenthesizedExpression(parent) || ts.isArrayLiteralExpression(parent) ||
        ts.isObjectLiteralExpression(parent) || ts.isSpreadElement(parent) ||
        ts.isSpreadAssignment(parent) || ts.isShorthandPropertyAssignment(parent) ||
        (ts.isPropertyAssignment(parent) && parent.initializer === current)) {
      current = parent;
      continue;
    }
    if (ts.isBinaryExpression(parent) && parent.left === current &&
        parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
    if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
        (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken) &&
        parent.operand === current) return true;
    if (ts.isDeleteExpression(parent) && parent.expression === current) return true;
    if ((ts.isForInStatement(parent) || ts.isForOfStatement(parent)) && parent.initializer === current) return true;
    return false;
  }
  return false;
}

/**
 * Reads frequent globals and `void 0` through short module bindings (Object.keys -> G0.keys,
 * void 0 -> an unassigned binding, which is undefined). A shorthand property keeps its key.
 */
export function shareGlobals(code) {
  const ast = ts.createSourceFile('runtime.mjs', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot share globals in invalid JavaScript');
  let prefix = '__commerceGlobal';
  while (code.includes(prefix)) prefix += '_';
  const declared = new Set(), uses = new Map();
  const use = (name, edit) => uses.set(name, [...uses.get(name) ?? [], edit]);
  function visit(node) {
    const parent = node.parent;
    if (ts.isIdentifier(node) && parent) {
      const declaration = 'name' in parent && parent.name === node && !ts.isPropertyAccessExpression(parent) &&
        !ts.isPropertyAssignment(parent) && !ts.isMethodDeclaration(parent) && !ts.isPropertyDeclaration(parent) &&
        !ts.isGetAccessorDeclaration(parent) && !ts.isSetAccessorDeclaration(parent) && !ts.isShorthandPropertyAssignment(parent) &&
        !ts.isExportSpecifier(parent) && !ts.isLabeledStatement(parent) && !ts.isPropertySignature(parent) && !ts.isJsxAttribute?.(parent);
      // typeof tolerates a missing global and a start-up read would not, so such a name is left alone too.
      if (declaration || ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent) ||
          ts.isTypeOfExpression(parent) || isAssignmentTarget(node)) declared.add(node.text);
      const reference = GLOBALS.includes(node.text) && !declaration &&
        !(ts.isPropertyAccessExpression(parent) && parent.name === node) && !(ts.isQualifiedName(parent) && parent.right === node) &&
        !(ts.isBindingElement(parent) && parent.propertyName === node) && !(ts.isPropertyAssignment(parent) && parent.name === node) &&
        !ts.isMethodDeclaration(parent) && !ts.isPropertyDeclaration(parent) && !ts.isGetAccessorDeclaration(parent) &&
        !ts.isSetAccessorDeclaration(parent) && !ts.isExportSpecifier(parent) && !ts.isImportSpecifier(parent) &&
        !ts.isLabeledStatement(parent) && !ts.isBreakOrContinueStatement(parent);
      if (reference) use(node.text, { start: node.getStart(ast), end: node.end, shorthand: ts.isShorthandPropertyAssignment(parent) });
    }
    if (ts.isVoidExpression(node) && ts.isNumericLiteral(node.expression) && node.expression.text === '0') {
      use('void 0', { start: node.getStart(ast), end: node.end, wrap: true });
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  // A binding pays for itself once its uses outweigh its declaration (the final minifier gives it a short name).
  const names = [...uses].filter(([name, list]) =>
    !declared.has(name) && !(name === 'void 0' && declared.has('globalThis')) &&
    list.length * (name.length - 2) > name.length + 4).map(([name]) => name);
  if (!names.length) return code;
  const edits = names.flatMap((name, index) => uses.get(name).map(edit => ({
    ...edit, text: edit.shorthand ? `${name}:${prefix}${index}` : edit.wrap ? `(${prefix}${index})` : `${prefix}${index}`,
  })));
  // undefined is read from the global object (a read-only undefined) so the final minifier keeps the binding.
  const bindings = names.map((name, index) => `${prefix}${index}=${name === 'void 0' ? 'globalThis.undefined' : name}`);
  return applySharing(code, ast, edits, bindings);
}
