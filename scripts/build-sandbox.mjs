import { rolldown } from 'rolldown';
import { transform } from 'esbuild';
import ts from 'typescript-api';
import { outlineMethodCalls, shareGlobals, shareLiterals, shareOperations } from './share-literals.mjs';
import { arrowFunctions } from './arrow-functions.mjs';
import { buildPlugin } from '@emdash-cms/plugin-cli';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stageRegistryListing } from './stage-registry-listing.mjs';
import { findForbiddenSandboxImports } from './repo-contract.mjs';

// Move pure leading shareOperations/outlineMemberChains arrow-function let declarations ahead of
// arrowFunctions' var before esbuild runs, keeping all leading let pools contiguous without
// hoisting property-access initializers or module-body lets that call var-bound functions.
export function hoistPureLetBeforeVar(code) {
  const ast = ts.createSourceFile('runtime.mjs', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length || ast.statements.length < 2) return code;
  let idx = 0;
  while (idx < ast.statements.length && ts.isExpressionStatement(ast.statements[idx]) && ts.isStringLiteral(ast.statements[idx].expression)) idx++;
  const isLet = s => ts.isVariableStatement(s) && (s.declarationList.flags & ts.NodeFlags.Let) !== 0;
  const isVar = s => ts.isVariableStatement(s) && (s.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0;
  let letEnd = idx;
  while (letEnd < ast.statements.length && isLet(ast.statements[letEnd])) letEnd++;
  if (letEnd + 1 >= ast.statements.length) return code;
  const varStmt = ast.statements[letEnd];
  if (!isVar(varStmt)) return code;
  const isPureArrowVar = stmt => stmt.declarationList.declarations.every(decl => {
    if (!ts.isIdentifier(decl.name) || !decl.initializer) return false;
    let init = decl.initializer;
    while (ts.isParenthesizedExpression(init)) init = init.expression;
    return ts.isArrowFunction(init);
  });
  if (!isPureArrowVar(varStmt)) return code;
  let pureEnd = letEnd + 1;
  while (pureEnd < ast.statements.length && isLet(ast.statements[pureEnd])) pureEnd++;
  if (pureEnd === letEnd + 1) return code;
  const pureStmts = ast.statements.slice(letEnd + 1, pureEnd);
  for (const nextLet of pureStmts) {
    for (const decl of nextLet.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || (!decl.name.text.startsWith('__commerceOperation') && !decl.name.text.startsWith('__commerceChain')) || !decl.initializer) return code;
      let init = decl.initializer;
      while (ts.isParenthesizedExpression(init)) init = init.expression;
      if (!ts.isArrowFunction(init)) return code;
    }
  }
  const insertAt = varStmt.getStart(ast);
  const varText = code.slice(insertAt, varStmt.end);
  const lastPure = pureStmts[pureStmts.length - 1];
  const pureText = code.slice(pureStmts[0].getStart(ast), lastPure.end);
  const sep = pureText.endsWith(';') ? '' : ';';
  const varSep = varText.endsWith(';') ? '' : ';';
  return code.slice(0, insertAt) + pureText + sep + varText + varSep + code.slice(lastPure.end);
}

const parseRuntime = code => {
  const ast = ts.createSourceFile('runtime.mjs', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) throw new Error('Cannot rewrite invalid JavaScript');
  return ast;
};

// Edits hold text or a function returning text, so an edit can render source that has edits of its own.
function createRenderer(code) {
  const edits = [];
  return {
    edit: (start, end, text) => edits.push({ start, end, text }),
    render(from = 0, to = code.length) {
      let output = '', cursor = from;
      const inside = edits.filter(e => e.start >= from && e.end <= to && !e.active)
        .sort((a, b) => a.start - b.start || b.end - a.end);
      for (const e of inside) {
        if (e.start < cursor) continue;
        e.active = true;
        output += code.slice(cursor, e.start) + (typeof e.text === 'string' ? e.text : e.text());
        e.active = false;
        cursor = e.end;
      }
      return output + code.slice(cursor, to);
    },
  };
}

// { name } in an object literal or pattern: renaming the variable has to keep the key.
const isShorthand = id => ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id ||
  ts.isBindingElement(id.parent) && id.parent.name === id && !id.parent.propertyName && !id.parent.dotDotDotToken &&
  ts.isObjectBindingPattern(id.parent.parent);

const LOCAL_NAME = '__commerceLocal';

/** Gives every variable declared below the top level a name of its own, so later passes can go by name alone. */
export function uniqueLocals(code) {
  if (code.includes(LOCAL_NAME)) throw new Error(`${LOCAL_NAME} is reserved for generated names`);
  const ast = parseRuntime(code), file = ast.fileName;
  const options = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === file ? ast : undefined;
  const checker = ts.createProgram([file], options, host).getTypeChecker();
  const locals = new Map(), references = [];
  (function visit(node, nested) {
    if (ts.isIdentifier(node)) references.push(node);
    const declares = ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) ||
      ts.isFunctionLike(node) || ts.isClassLike(node);
    if (nested && declares && node.name && ts.isIdentifier(node.name) && !ts.isClassElement(node) && !ts.isObjectLiteralElement(node)) {
      const symbol = checker.getSymbolAtLocation(node.name);
      if (!locals.has(symbol)) locals.set(symbol, LOCAL_NAME + locals.size + '_');
    }
    // Only names declared directly by a top-level statement stay as they are.
    const outer = ts.isSourceFile(node) || ts.isVariableStatement(node) ||
      ts.isVariableDeclarationList(node) && ts.isVariableStatement(node.parent) ||
      ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node);
    ts.forEachChild(node, child => visit(child, nested || !(outer || declares && child === node.name)));
  })(ast, false);
  const { edit, render } = createRenderer(code);
  for (const id of references) {
    const name = locals.get(ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
      ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id));
    if (name) edit(id.getStart(ast), id.end, isShorthand(id) ? `${id.text}:${name}` : name);
  }
  return render();
}

/** Every identifier that reads, writes or declares a variable, by name (exact once locals are unique). */
function variableReferences(ast) {
  const references = new Map();
  (function visit(node) {
    const { parent } = node;
    if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(parent) && parent.name === node) &&
        !(ts.isBindingElement(parent) && parent.propertyName === node) &&
        !((ts.isPropertyAssignment(parent) || ts.isClassElement(parent) || ts.isMethodDeclaration(parent)) && parent.name === node)) {
      references.set(node.text, [...references.get(node.text) ?? [], node]);
    }
    ts.forEachChild(node, visit);
  })(ast);
  return references;
}

const isDirectCall = id => ts.isCallExpression(id.parent) && id.parent.expression === id && !id.parent.questionDotToken &&
  !id.parent.arguments.some(ts.isSpreadElement);
const boundNames = name => ts.isIdentifier(name) ? [name] : name.elements.flatMap(e => e.name ? boundNames(e.name) : []);

/**
 * Replaces calls of small top-level arrow functions with their expression body where that is shorter than
 * a call and a declaration: isX=a=>a.b==="c" ... isX(d) -> d.b==="c". It needs unique local names. Every
 * argument has to be a constant or a variable that is never reassigned, so when or how often the body reads
 * it makes no difference. Async functions stay calls: their promise is part of what they do.
 */
export function inlineHelpers(code) {
  const ast = parseRuntime(code), references = variableReferences(ast), { edit, render } = createRenderer(code);
  const unwrap = node => ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node;
  const isReassigned = id => {
    let node = id;
    while (ts.isParenthesizedExpression(node.parent) || ts.isArrayLiteralExpression(node.parent) || ts.isObjectLiteralExpression(node.parent) ||
      ts.isSpreadElement(node.parent) || ts.isSpreadAssignment(node.parent) || ts.isShorthandPropertyAssignment(node.parent) ||
      ts.isPropertyAssignment(node.parent)) node = node.parent;
    const { parent } = node;
    return ts.isBinaryExpression(parent) && parent.left === node && ts.isAssignmentOperator(parent.operatorToken.kind) ||
      ts.isPostfixUnaryExpression(parent) || ts.isPrefixUnaryExpression(parent) &&
        [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator) ||
      (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === node;
  };
  const isConstant = argument => {
    const node = unwrap(argument);
    if (!ts.isIdentifier(node)) {
      return ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) || node.kind === ts.SyntaxKind.NullKeyword ||
        ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand) ||
        ts.isVoidExpression(node) && ts.isNumericLiteral(node.expression);
    }
    const uses = references.get(node.text);
    const isDeclared = uses.some(id => 'name' in id.parent && id.parent.name === id && !ts.isShorthandPropertyAssignment(id.parent));
    return isDeclared && !uses.some(isReassigned);
  };
  // Roughly what an expression costs once names are mangled and long strings and properties are shared.
  const size = node => {
    if (ts.isIdentifier(node)) {
      const isKey = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node || ts.isPropertyAssignment(node.parent) && node.parent.name === node;
      return isKey ? Math.min(node.text.length, 3.5) : node.text.startsWith(LOCAL_NAME) ? 1 : 2;
    }
    if (ts.isStringLiteralLike(node)) return Math.min(node.text.length + 2, 3);
    let total = node.end - node.getStart(ast);
    ts.forEachChild(node, child => { total += size(child) - (child.end - child.getStart(ast)); });
    return total;
  };

  const chosen = new Map();
  const reaches = (from, target) => [...chosen].some(([declaration, calls]) =>
    calls.some(call => call.pos >= from.pos && call.end <= from.end) && (declaration === target || reaches(declaration, target)));
  for (const statement of ast.statements) {
    if (!ts.isVariableStatement(statement) || statement.modifiers?.length) continue;
    for (const declaration of statement.declarationList.declarations) {
      const { name, initializer: fn } = declaration;
      if (!fn || !ts.isIdentifier(name) || name.text.startsWith('__commerceChainMethod') || !ts.isArrowFunction(fn) || fn.modifiers?.length || ts.isBlock(fn.body) ||
          ts.isFunctionLike(unwrap(fn.body)) || ts.isClassLike(unwrap(fn.body)) ||
          fn.parameters.some(p => !ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken)) continue;
      const uses = references.get(name.text).filter(id => id !== name), calls = uses.map(id => id.parent);
      const parameters = fn.parameters.map(p => references.get(p.name.text).filter(id => id !== p.name));
      if (!uses.length || !uses.every(isDirectCall) || parameters.flat().some(isReassigned)) continue;
      // A call that is itself called would hand the inlined expression's object over as `this`.
      if (!calls.every(call => call.arguments.length <= parameters.length && call.arguments.every(isConstant) &&
          !(ts.isCallExpression(call.parent) && call.parent.expression === call) && !ts.isTaggedTemplateExpression(call.parent))) continue;
      const inlined = call => size(fn.body) + 1 + parameters.reduce((total, ids, index) =>
        total + ids.length * ((call.arguments[index] ? size(call.arguments[index]) : 4) - 1), 0);
      if (size(declaration) + 1 <= calls.reduce((total, call) => total + inlined(call) - size(call), 0)) continue;
      chosen.set(declaration, calls);
      if (reaches(declaration, declaration)) chosen.delete(declaration);
    }
  }

  const values = new Map();
  for (const [{ initializer: fn }, calls] of chosen) {
    for (const parameter of fn.parameters) for (const id of references.get(parameter.name.text)) {
      if (id !== parameter.name) edit(id.getStart(ast), id.end, () => (isShorthand(id) ? `${id.text}:` : '') + values.get(parameter));
    }
    for (const call of calls) edit(call.getStart(ast), call.end, () => {
      const texts = fn.parameters.map((_, index) => {
        const argument = call.arguments[index];
        return argument ? `(${render(argument.getStart(ast), argument.end)})` : '(void 0)';
      });
      fn.parameters.forEach((parameter, index) => values.set(parameter, texts[index]));
      return `(${render(fn.body.getStart(ast), fn.body.end)})`;
    });
  }
  for (const statement of ast.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const { declarations, flags } = statement.declarationList, kept = declarations.filter(d => !chosen.has(d));
    if (kept.length < declarations.length) {
      edit(statement.getStart(ast), statement.end, () => kept.length
        ? `${flags & ts.NodeFlags.BlockScoped ? 'let' : 'var'} ${kept.map(d => render(d.getStart(ast), d.end)).join(',')};` : ';');
    }
  }
  return render();
}

/**
 * Declares a function's locals as extra parameters: (a)=>{let b=f(a);return b.c+b.d} -> (a,b=f(a))=>b.c+b.d.
 * Leading declarations become defaults; later ones become assignments where they stood. This drops `let`
 * and lets the minifier fold a body into one expression. It needs unique local names, and applies only
 * where a caller could not tell: every use of the function is a direct call that passes no more
 * arguments than it declares. Declarations inside loops, switches and nested functions stay as they are.
 */
export function localsAsParameters(code) {
  const ast = parseRuntime(code), references = variableReferences(ast), { edit, render } = createRenderer(code);
  const everyCallKnown = ({ name }, fn) => ts.isIdentifier(name) && references.get(name.text).every(id => id === name ||
    isDirectCall(id) && id.parent.arguments.length <= fn.parameters.length);

  function rewrite(fn) {
    if (!ts.isArrowFunction(fn) || !ts.isBlock(fn.body) || fn.parameters.some(p => p.dotDotDotToken) ||
        !ts.isVariableDeclaration(fn.parent) || !everyCallKnown(fn.parent, fn)) return;
    const { statements } = fn.body;
    if (statements.some(s => ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression))) return;
    const lists = [];
    (function collect(node) {
      if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isIterationStatement(node, false) || ts.isSwitchStatement(node)) return;
      if (ts.isVariableStatement(node)) {
        if (node.declarationList.flags & ts.NodeFlags.BlockScoped) lists.push(node);
      } else ts.forEachChild(node, collect);
    })(fn.body);
    if (!lists.length) return;
    const declarations = new Set(lists.flatMap(s => [...s.declarationList.declarations]));

    // A default runs before the body: no await, and no name the body itself still declares.
    const canBeDefault = statement => {
      let ok = true;
      (function visit(node, own) {
        if (own && ts.isAwaitExpression(node)) ok = false;
        ts.forEachChild(node, child => visit(child, own && !ts.isFunctionLike(child)));
      })(statement, true);
      (function visit(node) {
        for (const id of ts.isIdentifier(node) ? references.get(node.text) ?? [] : []) {
          let declaration = id.parent;
          while (ts.isBindingElement(declaration) || ts.isObjectBindingPattern(declaration) || ts.isArrayBindingPattern(declaration)) declaration = declaration.parent;
          const declares = 'name' in id.parent && id.parent.name === id && !ts.isShorthandPropertyAssignment(id.parent);
          if (declares && !declarations.has(declaration) && id.pos >= fn.body.pos && id.end <= fn.body.end &&
              !(id.pos >= statement.pos && id.end <= statement.end)) ok = false;
        }
        ts.forEachChild(node, visit);
      })(statement);
      return ok;
    };
    let leading = 0;
    while (lists.includes(statements[leading]) && canBeDefault(statements[leading])) leading++;
    const defaults = statements.slice(0, leading);

    // Skip functions the extra parameter names would make longer than the `let`s they replace.
    const folds = s => ts.isExpressionStatement(s) || ts.isReturnStatement(s) || lists.includes(s) ||
      ts.isBlock(s) && s.statements.every(folds) ||
      ts.isIfStatement(s) && folds(s.thenStatement) && (!s.elseStatement || folds(s.elseStatement));
    const bare = fn.parameters.length === 1 && code[fn.parameters.pos - 1] !== '(';
    const names = [...declarations].flatMap(d => boundNames(d.name));
    const repeated = defaults.flatMap(s => [...s.declarationList.declarations]).filter(d => d.initializer && ts.isIdentifier(d.name));
    const saving = 4 * lists.length + (statements.every(folds) ? 6 : 0) + 3 * repeated.length -
      2 * names.length - (bare ? 2 : fn.parameters.length ? 0 : -1);
    if (saving <= 0) return;

    const added = [];
    for (const statement of lists) {
      const list = [...statement.declarationList.declarations], start = statement.getStart(ast);
      if (defaults.includes(statement)) {
        added.push(...list.map(d => () => render(d.getStart(ast), d.end)));
        edit(start, statement.end, '');
        continue;
      }
      added.push(...list.flatMap(d => boundNames(d.name)).map(id => () => id.text));
      // A variable without a value starts undefined, as a parameter nobody passes does.
      const assigned = list.filter(d => d.initializer);
      edit(start, statement.end, () => assigned.length ? `;(${assigned.map(d => render(d.getStart(ast), d.end)).join(',')});` : ';');
    }
    const extra = () => added.map(text => text()).join(',');
    if (bare) edit(fn.parameters.pos, fn.parameters.end, () => `(${fn.parameters[0].getText(ast)},${extra()})`);
    else {
      const close = code.indexOf(')', fn.parameters.end);
      edit(close, close, () => (fn.parameters.length ? ',' : '') + extra());
    }
  }
  (function visit(node) {
    rewrite(node);
    ts.forEachChild(node, visit);
  })(ast);
  return render();
}

/**
 * Merges consecutive-scope block-level `let` statements (after `uniqueLocals`) into the first `let`
 * of that block when no binding is referenced earlier than its declaration, avoiding repeated `let` keywords.
 */
export function mergeBlockLets(code) {
  const ast = parseRuntime(code), references = variableReferences(ast), { edit, render } = createRenderer(code);
  const safeDecl = (d, stmtEnd) => {
    if (!ts.isIdentifier(d.name)) return false;
    const refs = references.get(d.name.text) ?? [];
    return refs.every(id => id === d.name || id.getStart(ast) >= stmtEnd);
  };
  (function visit(node) {
    if (ts.isBlock(node)) {
      const firstLetIdx = node.statements.findIndex(s => ts.isVariableStatement(s) &&
        (s.declarationList.flags & ts.NodeFlags.Let) !== 0);
      if (firstLetIdx >= 0) {
        const first = node.statements[firstLetIdx];
        const rest = node.statements.slice(firstLetIdx + 1).filter(s => ts.isVariableStatement(s) &&
          (s.declarationList.flags & ts.NodeFlags.Let) !== 0 && s.declarationList.declarations.every(d => safeDecl(d, s.end)));
        if (rest.length) {
          const extraNames = [];
          for (const stmt of rest) {
            const decls = [...stmt.declarationList.declarations];
            const assigns = [];
            for (const d of decls) {
              extraNames.push(d.name.text);
              if (d.initializer) assigns.push(() => `${d.name.text}=${render(d.initializer.getStart(ast), d.initializer.end)}`);
            }
            edit(stmt.getStart(ast), stmt.end, () => assigns.length ? `${assigns.map(fn => fn()).join(',')};` : '');
          }
          if (extraNames.length) {
            const last = first.declarationList.declarations[first.declarationList.declarations.length - 1];
            edit(last.end, last.end, ',' + extraNames.join(','));
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  })(ast);
  return render();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Neutral resolution omits legacy package main fields. Prebundle supported
  // browser-compatible dependencies, then retain the official manifest/probe build.
  const stage = resolve('.tmp/sandbox-source');
  const forbidden = await findForbiddenSandboxImports(resolve('src/plugin.ts'));
  if (forbidden.length) throw new Error(`The sandboxed Registry plugin is Block Kit only; React and Kumo belong to native admin entries:\n${forbidden.join('\n')}`);
  await mkdir(resolve(stage, 'src'), { recursive: true });
  // The Registry build cannot reach Manage stock, stock reservation or Pack (see
  // src/shared/registry-build.ts), so the flag is true here and Rolldown drops
  // those paths. Everything else is built exactly as the library build (dist/) is.
  const registryBuild = {
    name: 'commerce-registry-build',
    load(id) {
      return id === resolve('src/shared/registry-build.ts') ? 'export const REGISTRY_BUILD = true;' : null;
    },
  };
  const bundle = await rolldown({
    input: resolve('src/plugin.ts'), platform: 'browser',
    // Measured on 0.7.0: inlining constants and tree-shaking without property-read or unknown-global side
    // effects take 168 bytes off the final backend after literal sharing and the plugin CLI's own minify.
    optimization: { inlineConst: true },
    treeshake: { moduleSideEffects: true, propertyReadSideEffects: false, unknownGlobalSideEffects: false },
    plugins: [registryBuild],
    onwarn(warning) {
      if (warning.code === 'UNRESOLVED_IMPORT') throw new Error(warning.message);
      console.warn(warning.message);
    },
  });
  try { await bundle.write({ file: resolve(stage, 'bundled/plugin.js'), format: 'esm', minify: true, comments: false }); }
  finally { await bundle.close(); }
  const bundled = await readFile(resolve(stage, 'bundled/plugin.js'), 'utf8');
  // Use esbuild's syntax compression before and between sharing passes without changing exports or target.
  const compact = await transform(bundled, { loader: 'js', format: 'esm', target: 'esnext', minify: true, legalComments: 'none' });
  const opsAndArrows = hoistPureLetBeforeVar(arrowFunctions(shareOperations(compact.code), { allowEscape: true }));
  const compactMid = await transform(opsAndArrows, { loader: 'js', format: 'esm', target: 'esnext', minify: true, legalComments: 'none' });
  // Local names stay unique through this step; the plugin CLI's own minify shortens them again.
  const inlined = await transform(inlineHelpers(uniqueLocals(compactMid.code)),
    { loader: 'js', format: 'esm', target: 'esnext', minifySyntax: true, minifyWhitespace: true, legalComments: 'none' });
  const shared = shareLiterals(outlineMethodCalls(mergeBlockLets(localsAsParameters(inlined.code))), { registry: true });
  // esbuild emits a named alias for our one default export. Restore the original
  // declaration so the CLI's stripBuildOnlyMcp sees it: the probe retains the full
  // schemas in manifest.json, while the worker carries only the route handlers.
  const runtime = shareGlobals(shared).replace(/export\{([\w$]+) as default\};\s*$/, 'export default $1;');
  await writeFile(resolve(stage, 'src/plugin.ts'), '// @ts-nocheck -- generated dependency bundle; source is checked separately\n' + runtime);
  for (const file of ['emdash-plugin.jsonc', 'package.json']) {
    await copyFile(resolve(file), resolve(stage, file));
  }
  await stageRegistryListing(resolve('.'), stage);
  await buildPlugin({ dir: stage, outDir: resolve('dist/sandbox') });
  // The generated bundle's inferred declaration references mangled names; publish the real contract instead.
  await rm(resolve('dist/sandbox/plugin.d.mts.map'), { force: true });
  await writeFile(resolve('dist/sandbox/plugin.d.mts'),
    'import type { SandboxedPlugin } from "emdash/plugin";\n\ndeclare const plugin: SandboxedPlugin;\nexport default plugin;\n');
}
