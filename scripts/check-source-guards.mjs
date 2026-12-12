import { globSync, readFileSync } from "node:fs";
import ts from "typescript-api";

// Compiler equivalent of guards/ast-grep-rules.yml. No host sg executable required.
function guardedRetry(call) {
  for (let child = call, parent = call.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isFunctionLike(parent)) break;
    if (ts.isIterationStatement(parent, false)) return false;
    if (!ts.isIfStatement(parent) || parent.expression === child) continue;
    let condition = ts.skipParentheses(parent.expression);
    if (parent.thenStatement === child) {
      while (ts.isBinaryExpression(condition) && condition.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
        condition = ts.skipParentheses(condition.left);
      }
      if (!ts.isPrefixUnaryExpression(condition) || condition.operator !== ts.SyntaxKind.ExclamationToken) continue;
      condition = ts.skipParentheses(condition.operand);
    }
    // drive() sets supersededBy to the paid sibling on every create path.
    if (ts.isIdentifier(condition) && ["paidSibling", "hasPaidSibling", "supersededBy"].includes(condition.text)) return true;
  }
  return true; // Not a loop.
}

function optionalRefresh(block) {
  const [statement] = block.statements;
  if (block.statements.length !== 1 || !ts.isExpressionStatement(statement) || !ts.isAwaitExpression(statement.expression)) return false;
  const call = statement.expression.expression;
  return ts.isCallExpression(call) && call.questionDotToken && !call.arguments.length &&
    ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "wakes";
}

function checkSource(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const findings = [];
  function report(node, id) {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart());
    findings.push(`${file}:${line + 1}:${character + 1} ${id}`);
  }
  function visit(node) {
    if (node.kind === ts.SyntaxKind.AnyKeyword) report(node, "no-explicit-any");
    if (ts.isCatchClause(node) && /^\{\s*\}$/.test(node.block.getText()) && !optionalRefresh(node.parent.tryBlock)) {
      report(node, "no-empty-catch");
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text :
        ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)
          ? callee.argumentExpression.text : callee.text;
      const [prefix] = node.arguments;
      if (name === "startsWith" && (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
          /(^|\.)(path|pathname|url)$/.test(callee.expression.getText()) &&
          prefix && ts.isStringLiteralLike(prefix) && prefix.text === "/") report(node, "no-root-classifier");
      if (name === "ensureSession" && !guardedRetry(node)) report(node, "no-paid-cart-retry");
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return findings;
}

if (import.meta.main) {
  const files = globSync("{src,cli,bin}/**/*.{ts,tsx,mts,mjs,js}", { exclude: ["**/*.d.ts"] }).sort();
  if (!files.length) throw new Error("No application files to scan");
  const findings = files.flatMap(file => checkSource(file, readFileSync(file, "utf8")));
  if (findings.length) {
    console.error(findings.join("\n"));
    process.exitCode = 1;
  } else console.log(`source_guards=clean files=${files.length}`);
}
