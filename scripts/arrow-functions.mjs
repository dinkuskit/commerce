import ts from 'typescript-api';

function isDestructuringOrLoopTarget(node) {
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
 * Rewrites top-level and function-body function declarations as arrow functions declared first in
 * their scope (function a(e){return e} -> var a=e=>e), which the final minifier writes shorter.
 * A function is left alone when it could tell the difference: one that reads this, arguments,
 * super or new.target (including in class heritage/computed keys), a generator, one declared
 * twice or shadowed/assigned, one constructed/extended/escaping, or one in a scope with eval/with.
 */
export function arrowFunctions(code, { allowEscape = false } = {}) {
  const ast = ts.createSourceFile('runtime.mjs', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot rewrite functions in invalid JavaScript');

  const ownThis = (fn) => {
    let found = false;
    (function visit(node) {
      if (found) return;
      if (node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword ||
        ts.isIdentifier(node) && node.text === 'arguments' || ts.isMetaProperty(node)) { found = true; return; }
      if (node !== fn) {
        if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) return;
        // Class heritage expressions and computed member keys evaluate in the enclosing scope; method/constructor bodies have their own scope.
        if (ts.isClassLike(node)) {
          for (const clause of node.heritageClauses ?? []) visit(clause);
          for (const member of node.members) {
            if (member.name && ts.isComputedPropertyName(member.name)) visit(member.name.expression);
          }
          return;
        }
      }
      ts.forEachChild(node, visit);
    })(fn);
    return found;
  };

  const inspectScope = (scopeRoot, ownFnDecls) => {
    const blocked = new Set();
    let hasDynamicScope = false;
    const ownSet = new Set(ownFnDecls);
    const declNames = new Set(ownFnDecls.map(s => s.name.text));
    (function visit(node) {
      if (ts.isCallExpression(node)) {
        let callee = node.expression;
        while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
        if (ts.isIdentifier(callee) && callee.text === 'eval') hasDynamicScope = true;
      }
      if (ts.isWithStatement(node)) {
        hasDynamicScope = true;
      }
      // new f, f.prototype, x instanceof f, and class extends f need a real function.
      const name = ts.isNewExpression(node) ? node.expression : ts.isPropertyAccessExpression(node) && node.name.text === 'prototype' ? node.expression
        : ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword ? node.right
        : ts.isExpressionWithTypeArguments(node) && node.parent && ts.isHeritageClause(node.parent) ? node.expression : undefined;
      if (name && ts.isIdentifier(name)) blocked.add(name.text);
      if (ts.isIdentifier(node) && node.parent) {
        const p = node.parent;
        if ('name' in p && p.name === node &&
          !ownSet.has(p) && !ts.isPropertyAccessExpression(p) &&
          !ts.isPropertyAssignment(p) && !ts.isMethodDeclaration(p) && !ts.isBindingElement(p)) blocked.add(node.text);
        if (isDestructuringOrLoopTarget(node)) blocked.add(node.text);
        // Functions that escape as values may be constructed or extended by callers.
        const isSafeMetadataRead = ts.isTypeOfExpression(p) ||
          (ts.isPropertyAccessExpression(p) && p.expression === node &&
            (p.name.text === 'name' || p.name.text === 'length'));
        if (!allowEscape && declNames.has(node.text) && !ownSet.has(p) &&
            !(ts.isPropertyAccessExpression(p) && p.name === node) &&
            !(ts.isPropertyAssignment(p) && p.name === node) &&
            !(ts.isMethodDeclaration(p) && p.name === node) &&
            !(ts.isBindingElement(p) && p.propertyName === node) &&
            !ts.isLabeledStatement(p) && !ts.isBreakOrContinueStatement(p) &&
            !(ts.isCallExpression(p) && p.expression === node) && !isSafeMetadataRead) {
          blocked.add(node.text);
        }
      }
      if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) blocked.add(node.name.text);
      ts.forEachChild(node, visit);
    })(scopeRoot);
    return { blocked, hasDynamicScope };
  };

  // Collect rewritable declarations per scope container (SourceFile or function-body Block).
  const scopes = [];
  const checkContainer = (container, isTopLevel) => {
    const stmts = container.statements;
    const counts = new Map();
    const fnDecls = [];
    for (const s of stmts) {
      if (ts.isFunctionDeclaration(s) && s.name) {
        counts.set(s.name.text, (counts.get(s.name.text) ?? 0) + 1);
        fnDecls.push(s);
      }
    }
    if (!fnDecls.length) return;
    const scopeRoot = isTopLevel ? ast : container.parent;
    const { blocked, hasDynamicScope } = inspectScope(scopeRoot, fnDecls);
    if (hasDynamicScope) return;
    const chosen = fnDecls.filter(s => s.body && !s.asteriskToken &&
      !s.modifiers?.some(m => m.kind !== ts.SyntaxKind.AsyncKeyword) && counts.get(s.name.text) === 1 &&
      !blocked.has(s.name.text) && !ownThis(s));
    if (!chosen.length) return;

    const baseStart = isTopLevel ? (code.startsWith('#!') ? code.indexOf('\n') + 1 : 0) : container.getStart(ast) + 1;
    let insertion = baseStart;
    for (const statement of stmts) {
      if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
      insertion = statement.end;
    }
    scopes.push({ isTopLevel, insertion, chosen, hasDirectives: insertion > baseStart });
  };

  checkContainer(ast, true);
  (function walk(node) {
    if (ts.isBlock(node) && ts.isFunctionLike(node.parent) && node.parent.body === node) {
      checkContainer(node, false);
    }
    ts.forEachChild(node, walk);
  })(ast);

  if (!scopes.length) return code;

  // Process scopes from innermost to outermost so nested declarations are rewritten
  // before enclosing function bodies slice their text.
  const allEdits = [];
  scopes.sort((a, b) => b.insertion - a.insertion);
  const applyLocalEdits = (start, end) => {
    const inside = allEdits.filter(e => e.start >= start && e.end <= end).sort((a, b) => (b.start - a.start) || (b.end - a.end));
    let text = code.slice(start, end);
    for (const e of inside) {
      text = text.slice(0, e.start - start) + e.text + text.slice(e.end - start);
    }
    return text;
  };
  const formatArrowWithInner = (s) => {
    const async = s.modifiers?.length ? 'async ' : '';
    let paramText;
    if (s.parameters.length === 1) {
      const p = s.parameters[0];
      if (!p.dotDotDotToken && !p.initializer && ts.isIdentifier(p.name)) {
        paramText = p.name.text;
      }
    }
    if (paramText === undefined) {
      paramText = `(${applyLocalEdits(s.parameters.pos, s.parameters.end)})`;
    }
    let bodyText;
    if (s.body.statements.length === 1 && ts.isReturnStatement(s.body.statements[0]) && s.body.statements[0].expression) {
      const expr = s.body.statements[0].expression;
      const raw = applyLocalEdits(expr.getStart(ast), expr.end);
      const needsParens = raw.startsWith('{') || (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.CommaToken);
      bodyText = needsParens ? `(${raw})` : raw;
    } else {
      bodyText = applyLocalEdits(s.body.getStart(ast), s.body.end);
    }
    return `${s.name.text}=${async}${paramText}=>${bodyText}`;
  };

  for (const scope of scopes) {
    const arrows = scope.chosen.map(formatArrowWithInner);
    const declKeyword = scope.isTopLevel ? 'var ' : 'let ';
    const prefix = scope.hasDirectives ? ';' : '';
    const declText = `${prefix}${declKeyword}${arrows.join(',')};`;
    for (let i = allEdits.length - 1; i >= 0; i--) {
      const e = allEdits[i];
      if (scope.chosen.some(s => e.start >= s.getStart(ast) && e.end <= s.end)) {
        allEdits.splice(i, 1);
      }
    }
    // Emit a semicolon when removing declarations so ASI-adjacent statements (e.g. const a=[1]\n[2]) never merge.
    for (const s of scope.chosen) {
      allEdits.push({ start: s.getStart(ast), end: s.end, text: ';' });
    }
    allEdits.push({ start: scope.insertion, end: scope.insertion, text: declText });
  }

  let output = code;
  allEdits.sort((a, b) => (b.start - a.start) || (b.end - a.end));
  for (const e of allEdits) {
    output = output.slice(0, e.start) + e.text + output.slice(e.end);
  }
  return output;
}
