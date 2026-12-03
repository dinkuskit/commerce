import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {arrowFunctions} from '../scripts/arrow-functions.mjs';
const result = code => runInNewContext(code);
const wrap = body => `'use strict';${body}`;

test('functions become arrows declared first, so start-up calls before the declaration still work', async () => {
  const source = wrap(`const early = twice(4);
    function twice(n) { return add(n, n); }
    function add(a, b = 1) { return a + b; }
    async function later(x) { return await Promise.resolve(twice(x)); }
    const limit = 7;
    function capped(n) { return Math.min(n, limit); }
    JSON.stringify([early, add(2), twice.name, add.length, capped(9), typeof later]);`);
  const rewritten = arrowFunctions(source);
  assert.notEqual(rewritten, source);
  assert.match(rewritten, /^'use strict';;var twice=/);
  assert.doesNotMatch(rewritten, /function (twice|add|later|capped)\(/);
  assert.equal(result(rewritten), result(source));
  assert.equal(await runInNewContext(arrowFunctions(`async function f(x){return x+1} f(1)`)), 2);
});

test('a function that could tell the difference stays a function', () => {
  const source = `function usesThis() { return this; }
    function usesArguments() { return arguments.length; }
    function usesNewTarget() { return new.target; }
    function* counts() { yield 1; }
    function Built() { }
    const made = new Built();
    function proto() { }
    proto.prototype.x = 1;
    function checked() { }
    const is = made instanceof checked;
    function twice() { } function twice() { }
    function shadowed() { }
    { const shadowed = 1; }
    function innerOwnThis() { return function () { return this; }; }
    function arrowThis() { return () => this; }
    export default function exported() { }`;
  const rewritten = arrowFunctions(source);
  for (const name of ['usesThis', 'usesArguments', 'usesNewTarget', 'counts', 'Built', 'proto', 'checked', 'shadowed', 'arrowThis', 'exported'])
    assert.match(rewritten, new RegExp(`function\\*? ?${name}\\(`), name);
  assert.match(rewritten, /function twice\(\) \{ \} function twice\(\) \{ \}/);
  assert.match(rewritten, /^var innerOwnThis=\(\)=>/, 'a this in an inner ordinary function is that function\'s own');
});

test('source with nothing to rewrite is returned as it was, and invalid source is refused', () => {
  assert.equal(arrowFunctions('const x = () => 1;'), 'const x = () => 1;');
  assert.throws(() => arrowFunctions('function {'), /invalid JavaScript/);
});

test('nested function-body declarations, expression bodies, and single-param arrows preserve scoping and TDZ', async () => {
  const source = wrap(`function outer(seed) {
      'use strict';
      const early = helper(seed);
      function helper(x) { return mkObj(x); }
      function mkObj(v) { return { v: seq(v) }; }
      function seq(n) { return n + 1, n * 2; }
      async function asyncOne(k) { return await Promise.resolve(k + 3); }
      return { early, promised: asyncOne(seed) };
    }
    function blockScoped(flag) {
      if (flag) { function insideIf() { return 7; } return insideIf(); }
      return 0;
    }
    function withCatchShadow(x) {
      try { throw x; } catch (shadow) { return shadow; }
      function shadow() { return 1; }
    }
    function withDestructureAssign() {
      let a = 1;
      ({ a: tgt } = { a: 9 });
      return typeof tgt;
      function tgt() { return a; }
    }
    function withForOfAssign() {
      for (loopFn of [1]) {}
      return typeof loopFn;
      function loopFn() { return 1; }
    }
    (async () => {
      const out = outer(5);
      return JSON.stringify([out.early, await out.promised, blockScoped(true), withCatchShadow(8), withDestructureAssign(), withForOfAssign()]);
    })()`);
  const rewritten = arrowFunctions(source);
  assert.match(rewritten, /var outer=seed=>/);
  assert.match(rewritten, /let helper=x=>mkObj\(x\),mkObj=v=>\(\{ v: seq\(v\) \}\),seq=n=>\(n \+ 1, n \* 2\),asyncOne=async k=>await Promise\.resolve\(k \+ 3\);/);
  assert.match(rewritten, /function insideIf\(/);
  assert.match(rewritten, /function shadow\(/);
  assert.match(rewritten, /function tgt\(/);
  assert.match(rewritten, /function loopFn\(/);
  assert.equal(await result(rewritten), await result(source));

  const evalSource = wrap(`function withEval() {
      return eval('localFn()');
      function localFn() { return 42; }
    }
    withEval()`);
  const evalRewritten = arrowFunctions(evalSource);
  assert.match(evalRewritten, /function localFn\(/);
  assert.equal(result(evalRewritten), result(evalSource));
});

test('nested escaping constructors, class heritage/computed keys, and ASI-adjacent declarations preserve semantics', async () => {
  const source = wrap(`
    function factory() { function C() {} return C; }
    function withExtends() { function Base() {} class Sub extends Base {} return new Sub() instanceof Base; }
    function outerClassKeys() {
      function make() { return class { [new.target ? 'a' : 'b']() { return 1; } }; }
      return make();
    }
    function outerClassHeritage() {
      class Base {}
      function make() { return class extends this.Base {}; }
      return make.call({ Base });
    }
    function asiAdjacent() {
      const a = [1]
      function inner() { return 1; }
      [2].forEach(() => {})
      return inner() + a[0];
    }
    function parenEval() {
      function localC() {}
      return (eval)('typeof new localC()');
    }
    function TopEscape() { return { made: 1 }; }
    const registry = { Ctor: TopEscape };
    const inst = new (factory())();
    const Cls = outerClassKeys();
    const Sub = outerClassHeritage();
    JSON.stringify([typeof inst, withExtends(), new Cls().b(), typeof new Sub(), asiAdjacent(), parenEval(), new registry.Ctor().made]);
  `);
  const rewritten = arrowFunctions(source);
  assert.match(rewritten, /function C\(/);
  assert.match(rewritten, /function Base\(/);
  assert.match(rewritten, /function make\(\)\s*\{\s*return class \{ \[new\.target/);
  assert.match(rewritten, /function make\(\)\s*\{\s*return class extends this\.Base/);
  assert.match(rewritten, /let inner=\(\)=>1;/);
  assert.match(rewritten, /function localC\(/);
  assert.match(rewritten, /function TopEscape\(/);
  assert.equal(result(rewritten), result(source));
});
