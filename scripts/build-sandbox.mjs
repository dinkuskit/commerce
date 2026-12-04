import { rolldown } from 'rolldown';
import { transform } from 'esbuild';
import ts from 'typescript-api';
import { shareGlobals, shareLiterals, shareOperations } from './share-literals.mjs';
import { arrowFunctions } from './arrow-functions.mjs';
import { buildPlugin } from '@emdash-cms/plugin-cli';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stageRegistryListing } from './stage-registry-listing.mjs';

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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Neutral resolution omits legacy package main fields. Prebundle supported
  // browser-compatible dependencies, then retain the official manifest/probe build.
  const stage = resolve('.tmp/sandbox-source');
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
  const opsAndArrows = hoistPureLetBeforeVar(arrowFunctions(shareOperations(compact.code)));
  const compactMid = await transform(opsAndArrows, { loader: 'js', format: 'esm', target: 'esnext', minify: true, legalComments: 'none' });
  const shared = shareLiterals(compactMid.code, { registry: true });
  const runtime = shareGlobals(shared);
  await writeFile(resolve(stage, 'src/plugin.ts'), '// @ts-nocheck -- generated dependency bundle; source is checked separately\n' + runtime);
  for (const file of ['emdash-plugin.jsonc', 'package.json']) {
    await copyFile(resolve(file), resolve(stage, file));
  }
  await stageRegistryListing(resolve('.'), stage);
  await buildPlugin({ dir: stage, outDir: resolve('dist/sandbox') });
}
