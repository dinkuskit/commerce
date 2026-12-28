import ts from 'typescript-api';

function startsExpressionStatement(node, ast) {
  const start = node.getStart(ast);
  let cur = node;
  while (cur.parent && cur.parent.getStart(ast) === start) {
    cur = cur.parent;
    if (ts.isExpressionStatement(cur)) return true;
  }
  return false;
}

function uniquePrefix(base, ast, code) {
  const used = new Set();
  (function walk(node) {
    if (ts.isIdentifier(node)) used.add(node.text);
    ts.forEachChild(node, walk);
  })(ast);
  let prefix = base;
  while (code.includes(prefix) || [...used].some(id => id.startsWith(prefix))) prefix += '_';
  return { prefix, used };
}

function isDeleteTarget(node) {
  let up = node.parent;
  while (up && ts.isParenthesizedExpression(up)) up = up.parent;
  return Boolean(up && ts.isDeleteExpression(up));
}

// Share only primitive strings and ordinary object property names, including
// frequent member-access names rewritten to computed access through the same
// bindings (obj.longName -> obj[binding]). No code is encoded or evaluated;
// the resulting module retains its ordinary JS operations.
export function shareLiterals(code, { registry = false } = {}) {
  const ast = ts.createSourceFile('runtime.mjs', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot share literals in invalid JavaScript');
  const { prefix, used } = uniquePrefix('__commerceLiteral', ast, code);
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
        !ts.isTaggedTemplateExpression(parent ?? ast) && !(!key && startsExpressionStatement(node, ast))) {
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
  const useSaving = (use, varLen) => {
    const rawLen = Buffer.byteLength(code.slice(use.start, use.end));
    const replLen = use.optional ? 4 + varLen : use.key || use.member ? 2 + varLen : varLen;
    return rawLen - replLen;
  };
  // Only rewrite individual sites whose replacement is net-byte-negative, and model 1-char vs 2-char mangled slot costs.
  const slotBumpCost = 48;
  const chosenUses = new Map();
  const scored = [];
  for (const [value, uses] of literals) {
    if (uses.length < 2) continue;
    const rawLitBytes = Buffer.byteLength(JSON.stringify(value));
    const declCost2 = registry ? rawLitBytes + 2 : rawLitBytes + 4;
    const declCost1 = registry ? rawLitBytes + 1 : rawLitBytes + 3;
    const uses2 = uses.filter(use => useSaving(use, 2) > 0);
    const uses1 = uses.filter(use => useSaving(use, 1) > 0);
    const net2 = uses2.reduce((sum, use) => sum + useSaving(use, 2), 0) - declCost2;
    const extraBump = uses2.length >= 49 ? 0 : slotBumpCost;
    const net1 = registry && uses1.length >= 49
      ? uses1.reduce((sum, use) => sum + useSaving(use, 1), 0) - declCost1 - extraBump
      : -Infinity;
    if (net1 > Math.max(0, net2)) {
      chosenUses.set(value, uses1);
      scored.push({ value, net: net1, count: uses1.length });
    } else if (net2 > 0) {
      chosenUses.set(value, uses2);
      scored.push({ value, net: net2, count: uses2.length });
    }
  }
  scored.sort((a, b) => b.count - a.count || b.net - a.net);
  const strings = scored.map(entry => entry.value);
  if (!strings.length) return registry ? shareStandaloneFragments(code) : code;
  const edits = strings.flatMap((value, index) => chosenUses.get(value).map(use => ({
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
  let fragPrefix = '__commerceFragment';
  while (shared.includes(fragPrefix) || [...used].some(id => id.startsWith(fragPrefix))) fragPrefix += '_';
  const f1 = planStringFragments(shared, aliases, prefix, fragPrefix, 0);
  const s1 = applyEdits(shared, f1.edits);
  const aliases2 = new Map(aliases);
  for (let index = 0; index < f1.values.length; index++) aliases2.set(f1.values[index], f1.names[index]);
  const f2 = planStringFragments(s1, aliases2, prefix, fragPrefix, f1.values.length);
  const s2 = applyEdits(s1, f2.edits);
  const aliases3 = new Map(aliases2);
  for (let index = 0; index < f2.values.length; index++) aliases3.set(f2.values[index], f2.names[index]);
  const f3 = planStringFragments(s2, aliases3, prefix, fragPrefix, f1.values.length + f2.values.length);
  const s3 = applyEdits(s2, f3.edits);
  const fragments = { names: [...f1.names, ...f2.names, ...f3.names], values: [...f1.values, ...f2.values, ...f3.values] };
  return packLiteralPool(s3, prefix, strings, names, fragments);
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
    if (parent && parent.name !== node && parent.propertyName !== node && !isDeleteTarget(node)) {
      const value = primitiveValue(node, ast);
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
        let count;
        if (value === 'true' || value === 'false') {
          count = 60;
        } else if (value === 'null') {
          count = 4;
        } else {
          const minNum = value.replace(/0{3,}$/, zeros => `e${zeros.length}`);
          const minLen = Math.min(value.length, minNum.length);
          if (minLen < 3) continue;
          count = Math.floor((minLen + 3) / (minLen - 2)) + 1;
        }
        if (uses.length < count) continue;
        const binding = `${prefix}Primitive${values.length}`;
        values.push(value);
        valueNames.push(binding);
        for (const node of uses) edits.push({ start: node.getStart(ast), end: node.end, text: ` ${binding} ` });
      }
      const splitResult = delimitedStrings(strings);
      const splitStrings = [], splitNames = [], outlierAssignments = [];
      if (splitResult && splitResult.outliers.size) {
        for (let index = 0; index < strings.length; index++) {
          if (splitResult.outliers.has(index)) {
            outlierAssignments.push(`${stringNames[index]}=${JSON.stringify(strings[index])}`);
          } else {
            splitStrings.push(strings[index]);
            splitNames.push(stringNames[index]);
          }
        }
      } else {
        splitStrings.push(...strings);
        splitNames.push(...stringNames);
      }
      const array = splitResult && !values.length ? splitResult.expr
        : `[${[...values, ...(splitResult ? [`...${splitResult.expr}`] : splitStrings.map(value => JSON.stringify(value)))].join(',')}]`;
      // A derived value can only reference strict substrings that are shorter than it.
      expressions.sort((a, b) => a.length - b.length);
      const destructure = valueNames.length || splitNames.length
        ? [`[${[...valueNames, ...splitNames].join(',')}]=${array}`] : [];
      const packed = [...destructure, ...outlierAssignments, ...expressions.map(value => value.initializer)].join(',');
      edits.push({ start: declaration.getStart(ast), end: declaration.end, text: packed });
      return applyEdits(code, edits);
    }
  }
  throw new Error('Cannot locate the generated Registry literal pool');
}

function delimitedStrings(strings) {
  if (strings.length < 20) return null;
  const preferred = ['|', '~', '^', '#', '@', ';'];
  const direct = preferred.find(mark => strings.every(value => !value.includes(mark)));
  if (direct) {
    return { expr: `${JSON.stringify(strings.join(direct))}.split(${JSON.stringify(direct)})`, outliers: new Set() };
  }
  if (strings.length < 60) return null;
  let bestMark = null, bestOutliers = null;
  for (let code = 32; code <= 126; code++) {
    const mark = String.fromCharCode(code);
    if (mark === '"' || mark === '\\' || mark === '`') continue;
    const outliers = new Set();
    for (let index = 0; index < strings.length; index++) {
      if (strings[index].includes(mark)) {
        outliers.add(index);
        if (outliers.size > 3) break;
      }
    }
    if (outliers.size <= 3 && (!bestOutliers || outliers.size < bestOutliers.size)) {
      bestMark = mark;
      bestOutliers = outliers;
      if (outliers.size === 0) break;
    }
  }
  if (!bestMark) return null;
  const kept = strings.filter((_, index) => !bestOutliers.has(index));
  return { expr: `${JSON.stringify(kept.join(bestMark))}.split(${JSON.stringify(bestMark)})`, outliers: bestOutliers };
}

function primitiveValue(node, ast) {
  switch (node.kind) {
    case ts.SyntaxKind.NullKeyword: return 'null';
    case ts.SyntaxKind.TrueKeyword: return 'true';
    case ts.SyntaxKind.FalseKeyword: return 'false';
  }
  if (ts.isNumericLiteral(node)) {
    const raw = node.getText(ast);
    const minNum = raw.replace(/0{3,}$/, zeros => `e${zeros.length}`);
    if (Math.min(raw.length, minNum.length) >= 3) return raw;
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken && ts.isNumericLiteral(node.operand)) {
    if (node.operand.text === '0') return 'true';
    if (node.operand.text === '1') return 'false';
  }
}

// These Registry intrinsics are stable for the runtime's lifetime (the same assumption as
// shareGlobals). Only standard methods that ignore their receiver are eligible; Date.now is
// intentionally not cached, so a host clock override still applies.
const STATIC_METHODS = new Set([
  'Array.isArray', 'JSON.parse', 'JSON.stringify',
  'Math.abs', 'Math.ceil', 'Math.floor', 'Math.max', 'Math.min', 'Math.round', 'Math.trunc',
  'Number.isFinite', 'Number.isInteger', 'Number.isNaN', 'Number.isSafeInteger',
  'Number.parseFloat', 'Number.parseInt',
  'Object.assign', 'Object.create', 'Object.entries', 'Object.freeze', 'Object.fromEntries',
  'Object.getOwnPropertyNames', 'Object.hasOwn', 'Object.is', 'Object.keys', 'Object.values',
  'String.fromCharCode', 'String.fromCodePoint',
]);
const STATIC_BASES = new Set(['Array', 'JSON', 'Math', 'Number', 'Object', 'String']);

const GLOBAL_NEW_OPTIONAL = new Set(['Set', 'Map']);
const GLOBAL_NEW_UNARY = new Set(['URL', 'Date', 'Uint8Array']);

function recordKeyCount(node, keyCounts) {
  if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
    if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) {
      keyCounts.set(node.name.text, (keyCounts.get(node.name.text) ?? 0) + 1);
    }
  } else if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
    keyCounts.set(node.name.text, (keyCounts.get(node.name.text) ?? 0) + 1);
  } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    keyCounts.set(node.text, (keyCounts.get(node.text) ?? 0) + 1);
  }
}

function emitCurriedFirstArgCalls(entries, ast, prefix, bindings, edits, { minUses, isNew, argPrefix }) {
  for (const { name, sites, stable } of entries) {
    if (!stable || sites.length < minUses) continue;
    const groups = new Map();
    for (const call of sites) {
      const first = call.arguments[0].text;
      const arity = call.arguments.length;
      const key = JSON.stringify([first, arity]);
      const group = groups.get(key) ?? { first, arity, uses: [] };
      group.uses.push(call);
      groups.set(key, group);
    }
    for (const { first, arity, uses } of groups.values()) {
      if (uses.length < minUses || arity > 4) continue;
      const binding = prefix + bindings.length;
      const args = Array.from({ length: arity - 1 }, (_, index) => `${argPrefix}${index}`);
      const target = isNew ? `new ${name.text}` : name.text;
      bindings.push(`${binding}=(${args.join(',')})=>${target}(${[JSON.stringify(first), ...args].join(',')})`);
      for (const call of uses) {
        const wrapNew = isNew && isEnclosingNewCallee(call);
        const end = arity === 1 ? call.end : call.arguments[1].getStart(ast);
        const text = arity === 1 ? (wrapNew ? `(${binding}())` : `${binding}()`) : (wrapNew ? `(${binding}(` : `${binding}(`);
        edits.push({ start: call.getStart(ast), end, text });
        if (wrapNew && arity > 1) edits.push({ start: call.end, end: call.end, text: ')' });
      }
    }
  }
}

export function shareOperations(code) {
  const file = 'runtime.mjs';
  const options = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const ast = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot share operations in invalid JavaScript');
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === file ? ast : undefined;
  const checker = ts.createProgram([file], options, host).getTypeChecker();
  const { prefix, used: usedIds } = uniquePrefix('__commerceOperation', ast, code);
  let argPrefix = 'argument';
  while (code.includes(argPrefix) || usedIds.has(`${argPrefix}0`) || usedIds.has(`${argPrefix}1`) || usedIds.has(`${argPrefix}2`)) {
    argPrefix += '_';
  }
  const comparisons = new Map(), calls = new Map(), optionalFields = new Map(), objectLiterals = [];
  const globalNews = new Map(), stableFunctions = new Map(), stableConstructors = new Map();
  const keyCounts = new Map();
  let definesProperties = false;
  const mutatedStaticBases = new Set();
  const trackTarget = (map, symbol, name, deferInit) => {
    const existing = map.get(symbol);
    if (existing) existing.stable = false;
    else map.set(symbol, { name, sites: [], stable: true, deferInit });
  };
  for (const statement of ast.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body && !statement.modifiers?.length) {
      trackTarget(stableFunctions, checker.getSymbolAtLocation(statement.name), statement.name, false);
    } else if (ts.isClassDeclaration(statement) && statement.name && !statement.modifiers?.length) {
      trackTarget(stableConstructors, checker.getSymbolAtLocation(statement.name), statement.name, true);
    } else if (ts.isVariableStatement(statement) && !statement.modifiers?.length) {
      for (const decl of statement.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const symbol = checker.getSymbolAtLocation(decl.name);
        if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
          trackTarget(stableFunctions, symbol, decl.name, true);
        } else if (ts.isClassExpression(decl.initializer)) {
          trackTarget(stableConstructors, symbol, decl.name, true);
        }
      }
    }
  }
  function visit(node) {
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const symbol = parent && ts.isShorthandPropertyAssignment(parent) && parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(parent)
        : checker.getSymbolAtLocation(node);
      const fnEntry = stableFunctions.get(symbol);
      if (fnEntry && node !== fnEntry.name) {
        // A declaration used only as a direct call cannot be assigned another value or escape.
        if (!ts.isCallExpression(parent) || parent.expression !== node || parent.questionDotToken) fnEntry.stable = false;
        else if (ts.isStringLiteralLike(parent.arguments[0] ?? ast) && !parent.arguments.some(ts.isSpreadElement) &&
                 (!fnEntry.deferInit || parent.arguments.slice(1).every(arg => isPureArg(arg, checker, ast)))) fnEntry.sites.push(parent);
      }
      const ctorEntry = stableConstructors.get(symbol);
      if (ctorEntry && node !== ctorEntry.name) {
        if (isAssignmentTarget(node)) ctorEntry.stable = false;
        else if (ts.isNewExpression(parent) && parent.expression === node) {
          const args = parent.arguments;
          if (args && args.length >= 1 && ts.isStringLiteralLike(args[0]) && !args.some(ts.isSpreadElement) &&
              (!ctorEntry.deferInit || args.slice(1).every(arg => isPureArg(arg, checker, ast)))) {
            ctorEntry.sites.push(parent);
          }
        }
      }
      // If a built-in namespace (Math, Object, etc.) escapes to a helper/alias/assign call, avoid caching its methods.
      if (STATIC_BASES.has(node.text) && !symbol && parent &&
          !(ts.isPropertyAccessExpression(parent) && parent.expression === node) &&
          !(ts.isCallExpression(parent) && parent.expression === node) &&
          !(ts.isNewExpression(parent) && parent.expression === node) &&
          !(ts.isTypeOfExpression(parent) && parent.expression === node) &&
          !(ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && parent.right === node)) {
        mutatedStaticBases.add(node.text);
      }
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) &&
        node.expression.text === 'globalThis' && ts.isIdentifier(node.name) &&
        STATIC_BASES.has(node.name.text) && !checker.getSymbolAtLocation(node.expression)) {
      mutatedStaticBases.add(node.name.text);
    }
    recordKeyCount(node, keyCounts);
    if (ts.isCallExpression(node) && !node.questionDotToken && ts.isPropertyAccessExpression(node.expression)) {
      const member = node.expression;
      const object = member.expression;
      if (!member.questionDotToken && ts.isIdentifier(object) && !checker.getSymbolAtLocation(object)) {
        const method = `${object.text}.${member.name.text}`;
        if ((object.text === 'Object' || object.text === 'Reflect') &&
            (member.name.text === 'defineProperty' || member.name.text === 'defineProperties' ||
             member.name.text === 'set' || member.name.text === 'setPrototypeOf')) {
          definesProperties = true;
        }
        if (STATIC_METHODS.has(method)) {
          const uses = calls.get(method) ?? [];
          uses.push(member);
          calls.set(method, uses);
        }
      }
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) &&
        !checker.getSymbolAtLocation(node.expression) && isAssignmentTarget(node)) {
      mutatedStaticBases.add(node.expression.text);
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && !checker.getSymbolAtLocation(node.expression)) {
      const name = node.expression.text;
      const args = node.arguments ?? [];
      if (!args.some(ts.isSpreadElement) && args.every(arg => isPureArg(arg, checker, ast)) &&
          ((GLOBAL_NEW_OPTIONAL.has(name) && args.length <= 1) || (GLOBAL_NEW_UNARY.has(name) && args.length === 1))) {
        const key = `${name}:${args.length}`;
        const uses = globalNews.get(key) ?? [];
        uses.push(node);
        globalNews.set(key, uses);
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
    if (ts.isBinaryExpression(node) &&
        (ts.isTypeOfExpression(node.left) && ts.isStringLiteralLike(node.right) ||
         ts.isTypeOfExpression(node.right) && ts.isStringLiteralLike(node.left))) {
      const operator = node.operatorToken.kind;
      const equal = operator === ts.SyntaxKind.EqualsEqualsToken || operator === ts.SyntaxKind.EqualsEqualsEqualsToken;
      const unequal = operator === ts.SyntaxKind.ExclamationEqualsToken || operator === ts.SyntaxKind.ExclamationEqualsEqualsToken;
      const typeNode = ts.isTypeOfExpression(node.left) ? node.left : node.right;
      const strNode = ts.isTypeOfExpression(node.left) ? node.right : node.left;
      const operand = typeNode.expression;
      let bare = operand;
      while (ts.isParenthesizedExpression(bare)) bare = bare.expression;
      if ((equal || unequal) && !startsExpressionStatement(node, ast) &&
          (!ts.isIdentifier(bare) || checker.getSymbolAtLocation(bare)?.valueDeclaration)) {
        const type = strNode.text;
        const uses = comparisons.get(type) ?? [];
        uses.push({ node, operand, unequal });
        comparisons.set(type, uses);
      }
    }
    if (ts.isObjectLiteralExpression(node) && !isAssignmentTarget(node)) {
      const info = inspectStaticObject(node, ast);
      if (info) objectLiterals.push(info);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  const edits = [], bindings = [];
  for (const [type, uses] of comparisons) {
    // The final minifier uses short names. Leave infrequent checks in place.
    if (uses.length < 5) continue;
    const name = prefix + bindings.length;
    bindings.push(`${name}=value=>typeof value===${JSON.stringify(type)}`);
    for (const { node, operand, unequal } of uses) {
      // Edit the edges separately and parenthesize to avoid merging with adjacent keywords (e.g. return"string"===typeof v).
      edits.push({ start: node.getStart(ast), end: operand.getStart(ast), text: `(${unequal ? '!' : ''}${name}(` },
        { start: operand.end, end: node.end, text: '))' });
    }
  }
  for (const [method, uses] of calls) {
    const base = method.slice(0, method.indexOf('.'));
    if (definesProperties || mutatedStaticBases.has(base)) continue;
    if (uses.length < (method.length >= 14 ? 3 : 4)) continue;
    const name = prefix + bindings.length;
    bindings.push(`${name}=${method}`);
    for (const member of uses) edits.push({ start: member.getStart(ast), end: member.end, text: name });
  }
  for (const [key, uses] of globalNews) {
    if (uses.length < 6) continue;
    const [ctor, arityText] = key.split(':');
    const arity = Number(arityText);
    const name = prefix + bindings.length;
    bindings.push(arity === 0 ? `${name}=()=>new ${ctor}()` : `${name}=value=>new ${ctor}(value)`);
    for (const call of uses) {
      const wrapNew = isEnclosingNewCallee(call);
      const args = call.arguments ?? [];
      if (!args.length) {
        edits.push({ start: call.getStart(ast), end: call.end, text: wrapNew ? `(${name}())` : `${name}()` });
      } else {
        edits.push({ start: call.getStart(ast), end: args[0].getStart(ast), text: wrapNew ? `(${name}(` : `${name}(` });
        if (wrapNew) edits.push({ start: call.end, end: call.end, text: ')' });
      }
    }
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
  emitCurriedFirstArgCalls(stableFunctions.values(), ast, prefix, bindings, edits, { minUses: 4, isNew: false, argPrefix });
  emitCurriedFirstArgCalls(stableConstructors.values(), ast, prefix, bindings, edits, { minUses: 4, isNew: true, argPrefix });
  emitObjectShapes(objectLiterals, ast, prefix, bindings, edits, keyCounts, argPrefix);
  return outlineThrows(outlineMemberChains(applySharing(code, ast, edits, bindings)));
}

function isPureArg(node, checker, ast) {
  if (isLiteralOrFnArg(node)) return true;
  let inner = node;
  while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
  if (!ts.isIdentifier(inner)) return false;
  let up = inner.parent;
  const ancestors = new Set();
  while (up) {
    if (ts.isParameter(up)) return false;
    ancestors.add(up);
    up = up.parent;
  }
  const decl = checker.getSymbolAtLocation(inner)?.valueDeclaration;
  if (!decl) return false;
  if (ts.isParameter(decl)) return true;
  if (ts.isVariableDeclaration(decl) && decl.end < inner.getStart(ast)) {
    const stmt = decl.parent?.parent;
    const scope = stmt && (ts.isVariableStatement(stmt) || ts.isForStatement(stmt) || ts.isForOfStatement(stmt) || ts.isForInStatement(stmt)) ? stmt.parent : null;
    if (scope && ancestors.has(scope)) {
      // Ensure no function/class boundary separates a top-level/outer let from a call that could run before init.
      let cur = inner.parent;
      while (cur && cur !== scope) {
        if (ts.isFunctionLike(cur) || ts.isClassLike(cur)) return false;
        cur = cur.parent;
      }
      return true;
    }
  }
  return false;
}

function isLiteralOrFnArg(node) {
  let inner = node;
  while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
  if (ts.isStringLiteralLike(inner) || ts.isNumericLiteral(inner) ||
      inner.kind === ts.SyntaxKind.TrueKeyword || inner.kind === ts.SyntaxKind.FalseKeyword ||
      inner.kind === ts.SyntaxKind.NullKeyword ||
      ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
    return true;
  }
  if (ts.isVoidExpression(inner) && ts.isNumericLiteral(inner.expression) && inner.expression.text === '0') {
    return true;
  }
  return ts.isPrefixUnaryExpression(inner) &&
      (inner.operator === ts.SyntaxKind.ExclamationToken || inner.operator === ts.SyntaxKind.MinusToken || inner.operator === ts.SyntaxKind.PlusToken) &&
      ts.isNumericLiteral(inner.operand);
}

function isEnclosingNewCallee(node) {
  let current = node;
  while (current.parent) {
    if (ts.isParenthesizedExpression(current.parent) ||
        ((ts.isPropertyAccessExpression(current.parent) || ts.isElementAccessExpression(current.parent)) &&
         current.parent.expression === current) ||
        (ts.isTaggedTemplateExpression(current.parent) && current.parent.tag === current)) {
      current = current.parent;
      continue;
    }
    return ts.isNewExpression(current.parent) && current.parent.expression === current;
  }
  return false;
}

function outlineMemberChains(code) {
  const ast = ts.createSourceFile('runtime.mjs', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot outline member chains in invalid JavaScript');
  const { prefix, used: usedIds } = uniquePrefix('__commerceChain', ast, code);
  let argPrefix = 'argument';
  while (code.includes(argPrefix) || usedIds.has(`${argPrefix}0`) || usedIds.has(`${argPrefix}1`)) {
    argPrefix += '_';
  }
  const reads = new Map(), calls = new Map(), keyCounts = new Map();
  function visit(node) {
    recordKeyCount(node, keyCounts);
    if (ts.isPropertyAccessExpression(node) && !node.questionDotToken && ts.isIdentifier(node.name) &&
        ts.isPropertyAccessExpression(node.expression) && !node.expression.questionDotToken &&
        ts.isIdentifier(node.expression.name) && ts.isIdentifier(node.expression.expression)) {
      const root = node.expression.expression;
      const p1 = node.expression.name.text;
      const p2 = node.name.text;
      if (root.text !== 'globalThis' && root.text !== 'undefined' &&
          p1 !== '__proto__' && p2 !== '__proto__' && p1 !== 'prototype' && p2 !== 'prototype') {
        let outer = node;
        while (ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
        const parent = outer.parent;
        if (ts.isCallExpression(parent) && parent.expression === outer) {
          // Only inline-pure arguments (literals or function expressions) may precede member evaluation without altering side-effect/TDZ order.
          if (outer === node && !parent.questionDotToken && !isEnclosingNewCallee(parent) &&
              parent.arguments.length <= 2 && !parent.arguments.some(ts.isSpreadElement) &&
              parent.arguments.every(isLiteralOrFnArg)) {
            const key = `${p1}\0${p2}\0${parent.arguments.length}`;
            const list = calls.get(key) ?? [];
            list.push({ call: parent, root, p1, p2, arity: parent.arguments.length });
            calls.set(key, list);
          }
        } else if (!isAssignmentTarget(node) && !isEnclosingNewCallee(node) &&
            !(ts.isTaggedTemplateExpression(parent) && parent.tag === outer)) {
          const key = `${p1}\0${p2}`;
          const list = reads.get(key) ?? [];
          list.push({ node, root, p1, p2 });
          reads.set(key, list);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  const propCost = prop => prop.length <= 2 ? prop.length + 1 : 4;
  const poolBonus = (p1, p2, count) => {
    let bonus = 0;
    if (p1.length >= 3 && (keyCounts.get(p1) ?? 0) === count) bonus += p1.length + 2;
    if (p2.length >= 3 && p2 !== p1 && (keyCounts.get(p2) ?? 0) === count) bonus += p2.length + 2;
    return bonus;
  };
  const edits = [], bindings = [];
  for (const list of reads.values()) {
    if (list.length < 5) continue;
    const { p1, p2 } = list[0];
    const chainBytes = propCost(p1) + propCost(p2);
    const saving = list.length * (chainBytes - 3) - (8 + chainBytes) + poolBonus(p1, p2, list.length);
    if (saving < 5) continue;
    const binding = prefix + bindings.length;
    bindings.push(`${binding}=object=>object.${p1}.${p2}`);
    for (const { node, root } of list) {
      edits.push({ start: root.getStart(ast), end: root.getStart(ast), text: `${binding}(` },
        { start: root.end, end: node.end, text: ')' });
    }
  }
  for (const list of calls.values()) {
    if (list.length < 4) continue;
    const { p1, p2, arity } = list[0];
    const chainBytes = propCost(p1) + propCost(p2);
    const inlineSite = chainBytes + (arity === 0 ? 2 : 0);
    const callSite = 3;
    const paramBytes = arity === 0 ? 1 : 3 + 2 * arity;
    const argBytes = arity === 0 ? 0 : 2 * arity - 1;
    const helperCost = 4 + paramBytes + 1 + chainBytes + 2 + argBytes + 1;
    const saving = list.length * (inlineSite - callSite) - helperCost + poolBonus(p1, p2, list.length);
    if (saving < 5) continue;
    const binding = prefix + bindings.length;
    const extraParams = Array.from({ length: arity }, (_, i) => `${argPrefix}${i}`);
    const allParams = ['object', ...extraParams];
    const paramList = allParams.length === 1 ? allParams[0] : `(${allParams.join(',')})`;
    bindings.push(`${binding}=${paramList}=>object.${p1}.${p2}(${extraParams.join(',')})`);
    for (const { call, root } of list) {
      edits.push({ start: root.getStart(ast), end: root.getStart(ast), text: `${binding}(` });
      if (arity === 0) edits.push({ start: root.end, end: call.end, text: ')' });
      else edits.push({ start: root.end, end: call.arguments[0].getStart(ast), text: ',' });
    }
  }
  return applySharing(code, ast, edits, bindings);
}

export function outlineMethodCalls(code) {
  const file = 'runtime.mjs';
  const options = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const ast = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot outline method calls in invalid JavaScript');
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === file ? ast : undefined;
  const checker = ts.createProgram([file], options, host).getTypeChecker();
  const { prefix, used: usedIds } = uniquePrefix('__commerceChainMethod', ast, code);
  let argPrefix = 'argument';
  while (code.includes(argPrefix) || usedIds.has(`${argPrefix}0`) || usedIds.has(`${argPrefix}1`) || usedIds.has(`${argPrefix}2`)) {
    argPrefix += '_';
  }
  const hasOptionalChain = node => {
    let cur = node;
    while (cur) {
      if (ts.isParenthesizedExpression(cur)) return false;
      if ((ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur) || ts.isCallExpression(cur)) && cur.questionDotToken) return true;
      if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur) || ts.isCallExpression(cur)) cur = cur.expression;
      else return false;
    }
    return false;
  };
  const calls = new Map(), keyCounts = new Map();
  function visit(node) {
    recordKeyCount(node, keyCounts);
    if (ts.isCallExpression(node) && !node.questionDotToken && !isEnclosingNewCallee(node) &&
        ts.isPropertyAccessExpression(node.expression) && !node.expression.questionDotToken &&
        ts.isIdentifier(node.expression.name) && node.expression.expression.kind !== ts.SyntaxKind.SuperKeyword &&
        !hasOptionalChain(node.expression.expression)) {
      const recv = node.expression.expression;
      const method = node.expression.name.text;
      const arity = node.arguments.length;
      const pureRegexTest = method === 'test' && arity === 1 && !ts.isSpreadElement(node.arguments[0]) && ts.isRegularExpressionLiteral(recv);
      if (method.length >= 3 && method !== '__proto__' && method !== 'prototype' && method !== 'eval' &&
          (arity === 0 || pureRegexTest || (arity <= 3 && !node.arguments.some(ts.isSpreadElement) && node.arguments.every(arg => isPureArg(arg, checker, ast))))) {
        const key = `${method}\0${arity}`;
        const list = calls.get(key) ?? [];
        list.push({ call: node, recv, method, arity });
        calls.set(key, list);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  const edits = [], bindings = [];
  for (const list of calls.values()) {
    const { method, arity } = list[0];
    if (list.length < (arity === 0 ? 5 : 8)) continue;
    const inlineOverhead = 6;
    const helperCallOverhead = arity === 0 ? 4 : 5;
    const helperCost = arity === 0 ? 14 : 16 + 2 * arity;
    const poolBonus = (keyCounts.get(method) ?? 0) === list.length ? method.length + 2 : 0;
    const saving = list.length * (inlineOverhead - helperCallOverhead) - helperCost + poolBonus;
    if (saving < 2) continue;
    const binding = prefix + bindings.length;
    const extraParams = Array.from({ length: arity }, (_, i) => `${argPrefix}${i}`);
    const paramList = arity === 0 ? 'object' : `(${['object', ...extraParams].join(',')})`;
    bindings.push(`${binding}=${paramList}=>object.${method}(${extraParams.join(',')})`);
    for (const { call, recv } of list) {
      const recvStart = recv.getStart(ast);
      const pad = recvStart > 0 && /[\w$]/.test(code[recvStart - 1]) ? ' ' : '';
      edits.push({ start: recvStart, end: recvStart, order: call.end, text: `${pad}${binding}(` });
      if (arity === 0) edits.push({ start: recv.end, end: call.end, text: ')' });
      else edits.push({ start: recv.end, end: call.arguments[0].getStart(ast), text: ',' });
    }
  }
  return applySharing(code, ast, edits, bindings);
}

function outlineThrows(code) {
  const file = 'runtime.mjs';
  const options = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const ast = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot outline throws in invalid JavaScript');
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === file ? ast : undefined;
  const checker = ts.createProgram([file], options, host).getTypeChecker();
  const { prefix } = uniquePrefix('__commerceChainThrow', ast, code);
  const errThrows = [], valThrows = [];
  let errorMutated = false;
  const isGlobalError = node => {
    let callee, args;
    if (ts.isCallExpression(node) && !node.questionDotToken) { callee = node.expression; args = node.arguments; }
    else if (ts.isNewExpression(node)) { callee = node.expression; args = node.arguments ?? []; }
    else return null;
    if (ts.isIdentifier(callee) && callee.text === 'Error' && !checker.getSymbolAtLocation(callee) &&
        args.length === 1 && !ts.isSpreadElement(args[0])) return args[0];
    return null;
  };
  function visit(node, inCtor) {
    if (ts.isIdentifier(node) && node.text === 'Error' && !checker.getSymbolAtLocation(node) && isAssignmentTarget(node)) {
      errorMutated = true;
    }
    const nextInCtor = inCtor || ts.isConstructorDeclaration(node);
    if (!nextInCtor && ts.isThrowStatement(node) && node.expression) {
      const arg = isGlobalError(node.expression);
      if (arg) errThrows.push({ node, arg });
      else valThrows.push({ node, expr: node.expression });
    }
    ts.forEachChild(node, child => visit(child, nextInCtor));
  }
  visit(ast, false);
  const edits = [], bindings = [];
  if (!errorMutated && errThrows.length >= 4) {
    const binding = prefix + 'E';
    bindings.push(`${binding}=e=>{throw Error(e)}`);
    for (const { node, arg } of errThrows) {
      edits.push({ start: node.getStart(ast), end: arg.getStart(ast), text: `${binding}(` },
        { start: arg.end, end: node.expression.end, text: ')' });
    }
  } else {
    for (const { node } of errThrows) valThrows.push({ node, expr: node.expression });
  }
  if (valThrows.length >= 6) {
    const binding = prefix + 'V';
    bindings.push(`${binding}=e=>{throw e}`);
    for (const { node, expr } of valThrows) {
      const wrap = ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.CommaToken;
      edits.push({ start: node.getStart(ast), end: expr.getStart(ast), text: `${binding}(${wrap ? '(' : ''}` },
        { start: expr.end, end: expr.end, text: wrap ? '))' : ')' });
    }
  }
  return applySharing(code, ast, edits, bindings);
}

function staticLiteralExpr(node, ast) {
  if (ts.isStringLiteralLike(node)) {
    const code = JSON.stringify(node.text);
    return { key: `s:${node.text}`, code, bytes: Buffer.byteLength(code) };
  }
  if (ts.isNumericLiteral(node)) {
    const raw = node.getText(ast);
    return { key: `n:${raw}`, code: raw, bytes: raw.length };
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { key: 'b:1', code: '!0', bytes: 2 };
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { key: 'b:0', code: '!1', bytes: 2 };
  if (node.kind === ts.SyntaxKind.NullKeyword) return { key: 'null', code: 'null', bytes: 4 };
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken &&
      ts.isNumericLiteral(node.operand) && (node.operand.text === '0' || node.operand.text === '1')) {
    return { key: node.operand.text === '0' ? 'b:1' : 'b:0', code: `!${node.operand.text}`, bytes: 2 };
  }
  if (ts.isVoidExpression(node) && ts.isNumericLiteral(node.expression) && node.expression.text === '0') {
    return { key: 'void0', code: 'void 0', bytes: 6 };
  }
  return null;
}

function inspectStaticObject(node, ast) {
  if (node.properties.length < 2) return null;
  const props = [], seen = new Set();
  for (const prop of node.properties) {
    let nameNode, exprStart, exprEnd, constExpr = null;
    if (ts.isPropertyAssignment(prop)) {
      let init = prop.initializer;
      while (ts.isParenthesizedExpression(init)) init = init.expression;
      // Preserve property-key .name inference on anonymous arrow/function/class initializers.
      if (ts.isArrowFunction(init) || ((ts.isFunctionExpression(init) || ts.isClassExpression(init)) && !init.name)) {
        return null;
      }
      nameNode = prop.name;
      exprStart = prop.initializer.getStart(ast);
      exprEnd = prop.initializer.end;
      constExpr = staticLiteralExpr(prop.initializer, ast);
    } else if (ts.isShorthandPropertyAssignment(prop) && !prop.objectAssignmentInitializer) {
      nameNode = prop.name;
      exprStart = prop.name.getStart(ast);
      exprEnd = prop.name.end;
    } else return null;
    if (!ts.isIdentifier(nameNode) && !ts.isStringLiteral(nameNode)) return null;
    const key = nameNode.text;
    if (key === '__proto__' || seen.has(key)) return null;
    seen.add(key);
    const keyCode = /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
    props.push({ key, keyCode, exprStart, exprEnd, constExpr });
  }
  return { node, start: node.getStart(ast), end: node.end, props };
}

function emitObjectShapes(objectLiterals, ast, prefix, bindings, edits, keyCounts = new Map(), argPrefix = 'argument') {
  if (!objectLiterals.length) return;
  const candidates = new Map();
  const addCandidate = (sig, bakedMask, item) => {
    let group = candidates.get(sig);
    if (!group) {
      group = { bakedMask, items: [] };
      candidates.set(sig, group);
    }
    group.items.push(item);
  };
  for (const item of objectLiterals) {
    const keySig = JSON.stringify(item.props.map(p => p.key));
    addCandidate(`k:${keySig}`, item.props.map(() => false), item);
    if (item.props.some(p => p.constExpr)) {
      const constSig = JSON.stringify(item.props.map(p => p.constExpr ? [p.key, p.constExpr.key] : [p.key]));
      addCandidate(`c:${constSig}`, item.props.map(p => !!p.constExpr), item);
    }
  }
  const scoreGroup = (group, available) => {
    if (available.length < 3) return -Infinity;
    const { props } = available[0];
    const { bakedMask } = group;
    const dynamicCount = bakedMask.filter(b => !b).length;
    let siteKeyBytes = 0, helperKeyBytes = 0, bakedBytes = 0, poolSaved = 0;
    for (let i = 0; i < props.length; i++) {
      const len = Buffer.byteLength(props[i].keyCode);
      const dropPool = len >= 3 && (keyCounts.get(props[i].key) ?? 0) === available.length;
      siteKeyBytes += Math.min(len + 1, 4.5);
      helperKeyBytes += dropPool ? len + 1 : Math.min(len + 1, 4.5);
      if (dropPool) poolSaved += len + 3;
      if (bakedMask[i]) bakedBytes += props[i].constExpr.bytes;
    }
    const inlineSite = 2 + (props.length - 1) + siteKeyBytes + bakedBytes;
    const callSite = dynamicCount === 0 ? 4 : 4 + Math.max(0, dynamicCount - 1);
    const paramsBytes = dynamicCount === 1 ? 1 : 2 + Math.max(0, 2 * dynamicCount - 1);
    const helperCost = 3 + paramsBytes + 4 + (props.length - 1) + helperKeyBytes + 2 * dynamicCount + bakedBytes + bakedMask.filter(Boolean).length + 1;
    return available.length * (inlineSite - callSite) - helperCost + poolSaved;
  };
  const ranked = [...candidates.values()]
    .map(group => ({ group, saving: scoreGroup(group, group.items) }))
    .filter(({ saving }) => saving >= 4)
    .sort((a, b) => b.saving - a.saving);
  const claimed = new Set();
  for (const { group } of ranked) {
    const available = group.items.filter(item => !claimed.has(item));
    if (scoreGroup(group, available) < 4) continue;
    for (const item of available) claimed.add(item);
    const { props } = available[0];
    const { bakedMask } = group;
    const params = [];
    const entries = props.map((prop, index) => {
      if (bakedMask[index]) return `${prop.keyCode}:${prop.constExpr.code}`;
      const param = `${argPrefix}${params.length}`;
      params.push(param);
      return `${prop.keyCode}:${param}`;
    });
    const binding = prefix + bindings.length;
    const paramList = params.length === 1 ? params[0] : `(${params.join(',')})`;
    bindings.push(`${binding}=${paramList}=>({${entries.join(',')}})`);
    const dynamicIndices = [];
    for (let i = 0; i < props.length; i++) if (!bakedMask[i]) dynamicIndices.push(i);
    for (const item of available) {
      if (!dynamicIndices.length) {
        edits.push({ start: item.start, end: item.end, text: `(${binding}())` });
      } else {
        // Parenthesize helper calls to keep keyword-adjacent objects (return{...}, throw{...}) valid JS.
        edits.push({ start: item.start, end: item.props[dynamicIndices[0]].exprStart, text: `(${binding}(` });
        for (let i = 1; i < dynamicIndices.length; i++) {
          edits.push({ start: item.props[dynamicIndices[i - 1]].exprEnd, end: item.props[dynamicIndices[i]].exprStart, text: ',' });
        }
        edits.push({ start: item.props[dynamicIndices[dynamicIndices.length - 1]].exprEnd, end: item.end, text: '))' });
      }
    }
  }
}

function propertyChain(node) {
  const parts = [];
  let base = node;
  while (ts.isPropertyAccessExpression(base) && ts.isIdentifier(base.name)) {
    parts.push({ name: base.name.text, optional: !!base.questionDotToken });
    base = base.expression;
  }
  return ts.isIdentifier(base) ? { base, parts: parts.reverse() } : null;
}

// Match one static property with the same expression in the test and result. A lexical
// identifier needs no second read; accessors stay lazy and are read again only when included.
function optionalField(spread, checker) {
  let expr = spread.expression;
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  let condition, included, empty;
  if (ts.isConditionalExpression(expr)) {
    ({ condition, whenTrue: included, whenFalse: empty } = expr);
    if (!ts.isObjectLiteralExpression(empty) || empty.properties.length) return;
  } else if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    condition = expr.left;
    included = expr.right;
    while (ts.isParenthesizedExpression(included)) included = included.expression;
  } else return;
  let test = 'value';
  if (ts.isBinaryExpression(condition) &&
      [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(condition.operatorToken.kind) &&
      ts.isVoidExpression(condition.right) && ts.isNumericLiteral(condition.right.expression) && condition.right.expression.text === '0') {
    if (condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
      if (!empty) return;
      [included, empty] = [empty, included];
    }
    condition = condition.left;
    test = 'value!==void 0';
  }
  const condChain = propertyChain(condition);
  if (!condChain || !checker.getSymbolAtLocation(condChain.base)?.valueDeclaration ||
      !ts.isObjectLiteralExpression(included) || included.properties.length !== 1) return;
  const property = included.properties[0], value = condition.getText();
  let key = null;
  if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) {
    const initChain = propertyChain(property.initializer);
    if (initChain && initChain.base.text === condChain.base.text &&
        initChain.parts.length === condChain.parts.length &&
        initChain.parts.every((part, i) => part.name === condChain.parts[i].name && part.optional === condChain.parts[i].optional)) {
      key = property.name.text;
    }
  } else if (ts.isShorthandPropertyAssignment(property) && !condChain.parts.length &&
      property.name.text === condChain.base.text && !property.objectAssignmentInitializer) {
    key = property.name.text;
  }
  const read = condition !== condChain.base;
  if (key !== null && key !== '__proto__') return { key, test: read ? test.replace('value', 'value()') : test, value, read };
}

// Preserve contract substrings checked directly on dist/sandbox/plugin.mjs (both required and excluded markers).
const PROTECTED_SUBSTRINGS = [
  'Manage stock is coming soon and cannot be turned on.',
  'on-backorder',
  'checkout/addons/start',
  'Invalid add-on answer',
  'readSkuStock',
  'stock.pack_all',
  'reserveTicketIds',
  'allowBackorders',
  'Coupon owner unavailable',
  'Coupon allocation is not conserved',
  'payment pricing coupon',
  'CouponRecordValidationError',
  'COUPON_UNAVAILABLE',
  'couponCode',
  'Invalid cart coupon',
  '/quotes',
  '/redemptions',
  'coupons:checkout',
  'dinkuskit.commerce.cli/v1',
  'EMDASH_TOKEN',
];

function hasProtectedSubstring(text) {
  return PROTECTED_SUBSTRINGS.some(sub => text.includes(sub));
}

function hasSurrogateCodeUnit(text) {
  return /[\uD800-\uDFFF]/.test(text);
}

function escapeTemplateChunk(str) {
  return JSON.stringify(str).slice(1, -1)
    .replace(/\\"/g, '"')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${');
}

// After full literals have been shared, factor common text out of otherwise distinct strings
// and static template literal chunks. Only normal string values, string property keys, and
// untagged template chunks are rewritten.
function planStringFragments(code, aliases = new Map(), literalPrefix, fragPrefix, startIndex = 0) {
  const ast = ts.createSourceFile('runtime.mjs', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot share string fragments in invalid JavaScript');
  const prefix = fragPrefix || uniquePrefix('__commerceFragment', ast, code).prefix;
  const occurrences = new Map(), poolNodes = new Set(), keyNodes = new Set();
  const templateNodes = new Map(), stringNodes = [];

  function collectSpans(node, value, poolEntry) {
    stringNodes.push(node);
    if (value.length < 4) return;
    const boundarySet = new Set([0, value.length]);
    for (let i = 1; i < value.length; i++) {
      const prev = value[i - 1], curr = value[i];
      if (/[a-z0-9]/i.test(prev) !== /[a-z0-9]/i.test(curr) || (/[a-z0-9]/.test(prev) && /[A-Z]/.test(curr))) {
        boundarySet.add(i);
      }
    }
    const boundaries = [...boundarySet].sort((a, b) => a - b);
    const recordSpan = (start, end) => {
      if (end - start < 4) return;
      if (poolEntry && start === 0 && end === value.length) return;
      const fragment = value.slice(start, end);
      if (hasSurrogateCodeUnit(fragment) || hasProtectedSubstring(fragment)) return;
      const uses = occurrences.get(fragment) ?? new Map();
      const spans = uses.get(node) ?? [];
      if (!spans.some(s => start < s.end && end > s.start)) {
        spans.push({ start, end });
        uses.set(node, spans);
        occurrences.set(fragment, uses);
      }
    };
    for (let i = 0; i < boundaries.length; i++) {
      const start = boundaries[i];
      for (let j = i + 1; j < boundaries.length; j++) {
        const end = boundaries[j];
        if (end - start > 90) break;
        recordSpan(start, end);
      }
    }
    if (value.length <= 160) {
      const maxSub = Math.min(36, value.length);
      for (let start = 0; start < value.length; start++) {
        for (let len = 4; len <= maxSub && start + len <= value.length; len++) {
          recordSpan(start, start + len);
        }
      }
    }
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ||
        ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return;
    const parent = node.parent;
    const isStringKey = Boolean(parent && ts.isPropertyAssignment(parent) && parent.name === node && node.text !== '__proto__');
    if (ts.isStringLiteralLike(node) && parent && (parent.name !== node || isStringKey) &&
        !(ts.isBindingElement(parent) && parent.propertyName === node) &&
        !ts.isExpressionStatement(parent) && !ts.isTaggedTemplateExpression(parent) &&
        !startsExpressionStatement(node, ast)) {
      const value = node.text;
      if (hasProtectedSubstring(value)) return;
      const declaration = ts.isArrayLiteralExpression(parent) ? parent.parent : undefined;
      const poolEntry = Boolean(declaration && ts.isVariableDeclaration(declaration) && ts.isArrayBindingPattern(declaration.name) &&
        declaration.name.elements[0]?.name?.text === `${literalPrefix}0`);
      if (poolEntry) poolNodes.add(node);
      if (isStringKey) keyNodes.add(node);
      collectSpans(node, value, poolEntry);
    }
    if (ts.isTemplateExpression(node) && parent && !ts.isTaggedTemplateExpression(parent)) {
      if (!hasProtectedSubstring(node.getText(ast))) {
        const chunks = [node.head, ...node.templateSpans.map(span => span.literal)];
        for (const chunk of chunks) {
          if (hasProtectedSubstring(chunk.text)) continue;
          const tail = ts.isTemplateTail(chunk);
          templateNodes.set(chunk, {
            startOffset: chunk.getStart(ast) + 1,
            endOffset: chunk.end - (tail ? 1 : 2),
          });
          collectSpans(chunk, chunk.text, false);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);

  const sliceByteSaving = (node, start, end, varLen = 2) => {
    const value = node.text;
    const slice = value.slice(start, end);
    if (templateNodes.has(node)) {
      return Buffer.byteLength(escapeTemplateChunk(slice)) - (3 + varLen);
    }
    const isPool = poolNodes.has(node);
    const isKey = keyNodes.has(node);
    // Preserve short pool entries unless the pool is large enough for prefix factoring to repay binding overhead.
    if (isPool && poolNodes.size < 60 && value.length < 14) return -Infinity;
    const rawLitBytes = Buffer.byteLength(JSON.stringify(slice));
    const sliceBytes = rawLitBytes - 2;
    const keyPenalty = isKey ? 2 : 0;
    if (start === 0 && end === value.length) {
      return isPool ? -Infinity : Buffer.byteLength(JSON.stringify(value)) - varLen - keyPenalty;
    }
    const atEdge = start === 0 || end === value.length;
    if (isPool) {
      // Splitting a pool entry moves it out of .split() into an expression binding.
      return sliceBytes - (atEdge ? varLen + 3 : varLen + 7);
    }
    return sliceBytes - (atEdge ? varLen + 1 : varLen + 4) - keyPenalty;
  };

  const pieces = new Map(), fragments = [], chosen = new Set();
  const nextBinding = () => prefix + (startIndex + fragments.length);
  const fragmentSaving = (fragment, uses, reuse) => {
    let total = reuse ? 0 : -(Buffer.byteLength(fragment) + 4);
    for (const [node, { start, end }] of uses) {
      const s = sliceByteSaving(node, start, end, 2);
      if (s > 0) total += s;
    }
    return total;
  };
  function select(entries, minimum, reuse = false) {
    const candidates = entries
      .map(([fragment, uses]) => ({
        fragment,
        uses: uses.filter(([node, { start, end }]) => sliceByteSaving(node, start, end, 2) > 0),
        saving: fragmentSaving(fragment, uses, reuse),
      }))
      .filter(({ uses, saving }) => uses.length > 0 && saving > minimum)
      .sort((a, b) => b.saving - a.saving);
    for (const { fragment, uses } of candidates) {
      if (chosen.has(fragment)) continue;
      const available = uses.filter(([node, { start, end }]) =>
        !pieces.get(node)?.some(piece => start < piece.end && end > piece.start));
      if (!available.length || fragmentSaving(fragment, available, reuse) <= minimum) continue;
      chosen.add(fragment);
      const binding = reuse ? aliases.get(fragment) : nextBinding();
      if (!reuse) fragments.push(fragment);
      for (const [node, range] of available) {
        const list = pieces.get(node) ?? [];
        list.push({ ...range, binding });
        pieces.set(node, list);
      }
    }
  }

  const fromPool = [];
  const freshEntries = [];
  for (const [fragment, uses] of occurrences) {
    const flat = [];
    for (const [node, spans] of uses) for (const span of spans) flat.push([node, span]);
    if (aliases.has(fragment)) {
      fromPool.push([fragment, flat]);
    } else if (flat.length >= 2) {
      freshEntries.push([fragment, flat]);
    }
  }
  select(fromPool, 0, true);
  select(freshEntries, 0, false);

  // Re-pool leftover unsplit slices or whole unsplit literals that repeat or match aliases.
  const sliceGroups = new Map();
  const recordSlice = (node, start, end) => {
    const text = node.text.slice(start, end);
    if (!text || hasSurrogateCodeUnit(text) || hasProtectedSubstring(text)) return;
    const isTemplate = templateNodes.has(node);
    const isPool = poolNodes.has(node);
    const isKey = keyNodes.has(node);
    const whole = start === 0 && end === node.text.length;
    if (isPool && whole) return;
    const litBytes = isTemplate ? Buffer.byteLength(escapeTemplateChunk(text)) : Buffer.byteLength(JSON.stringify(text));
    const minRepl = isTemplate ? 5 : whole && isKey ? 4 : 2;
    if (aliases.has(text)) {
      const list = pieces.get(node) ?? [];
      if (!list.some(piece => start < piece.end && end > piece.start) && litBytes > minRepl) {
        list.push({ start, end, binding: aliases.get(text) });
        pieces.set(node, list);
        return;
      }
    }
    if (litBytes <= minRepl) return;
    if (isPool && poolNodes.size < 60 && node.text.length < 14) return;
    const arr = sliceGroups.get(text) ?? [];
    arr.push({ node, start, end, saving: litBytes - minRepl });
    sliceGroups.set(text, arr);
  };
  for (const node of stringNodes) {
    const list = pieces.get(node);
    if (!list) {
      if (!poolNodes.has(node)) recordSlice(node, 0, node.text.length);
      continue;
    }
    let cursor = 0;
    for (const { start, end } of [...list].sort((a, b) => a.start - b.start)) {
      if (cursor < start) recordSlice(node, cursor, start);
      cursor = end;
    }
    if (cursor < node.text.length) recordSlice(node, cursor, node.text.length);
  }
  for (const [text, items] of sliceGroups) {
    if (items.length < 2 || chosen.has(text)) continue;
    const gain = items.reduce((sum, item) => sum + item.saving, 0);
    const cost = Buffer.byteLength(text) + 4;
    if (gain <= cost) continue;
    chosen.add(text);
    const binding = nextBinding();
    fragments.push(text);
    for (const { node, start, end } of items) {
      const list = pieces.get(node) ?? [];
      list.push({ start, end, binding });
      pieces.set(node, list);
    }
  }

  const edits = [];
  for (const [node, list] of pieces) {
    const sorted = [...list].sort((a, b) => a.start - b.start);
    const tplRange = templateNodes.get(node);
    if (tplRange) {
      let out = '', cursor = 0;
      for (const { start, end, binding } of sorted) {
        if (cursor < start) out += escapeTemplateChunk(node.text.slice(cursor, start));
        out += `\${${binding}}`;
        cursor = end;
      }
      if (cursor < node.text.length) out += escapeTemplateChunk(node.text.slice(cursor));
      edits.push({ start: tplRange.startOffset, end: tplRange.endOffset, text: out });
      continue;
    }
    const parts = [];
    let cursor = 0;
    for (const { start, end, binding } of sorted) {
      if (cursor < start) parts.push(JSON.stringify(node.text.slice(cursor, start)));
      parts.push(binding);
      cursor = end;
    }
    if (cursor < node.text.length) parts.push(JSON.stringify(node.text.slice(cursor)));
    const expr = parts.join('+');
    // Parenthesize non-key replacements so keyword-adjacent expressions cannot merge tokens.
    const replacement = keyNodes.has(node) ? `[${expr}]` : `(${expr})`;
    edits.push({ start: node.getStart(ast), end: node.end, text: replacement });
  }
  return { ast, edits, names: fragments.map((_, index) => prefix + (startIndex + index)), values: fragments };
}

function shareStandaloneFragments(code) {
  const { ast, edits, names, values } = planStringFragments(code);
  const packed = delimitedStrings(values);
  const bindings = packed && !packed.outliers.size
    ? [`[${names.join(',')}]=${packed.expr}`]
    : values.map((value, index) => `${names[index]}=${JSON.stringify(value)}`);
  return applySharing(code, ast, edits, bindings);
}

function applyEdits(code, edits) {
  let output = code;
  for (const edit of edits.sort((a, b) => (b.start - a.start) || (b.end - a.end) || ((a.order ?? 0) - (b.order ?? 0)))) {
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
  const { prefix } = uniquePrefix('__commerceGlobal', ast, code);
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
      use('void 0', { start: node.getStart(ast), end: node.end, wrap: !startsExpressionStatement(node, ast) });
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
