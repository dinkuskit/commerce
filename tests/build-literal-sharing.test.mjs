import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {transform} from 'esbuild';
import {arrowFunctions} from '../scripts/arrow-functions.mjs';
import {hoistPureLetBeforeVar, mergeBlockLets} from '../scripts/build-sandbox.mjs';
import {outlineMethodCalls, shareGlobals, shareLiterals, shareOperations} from '../scripts/share-literals.mjs';
const result = code => runInNewContext(code);

test('sharing preserves field names, prototype syntax, escaped text, directives and tagged templates', () => {
  const source = `(() => { 'use strict';
    const longFieldName = 'longFieldName', __commerceLiteral0 = 'collision';
    const original = {longFieldName:'same long string value', '__proto__':{ancestor:42}};
    const second = {'longFieldName':'same long string value', 'escapedText':'unicode: \\u03bb \\n quoted: \\"'};
    const third = {longFieldName:'same long string value', 'escapedText':'unicode: \\u03bb \\n quoted: \\"'};
    const tag = pieces => pieces.raw[0]; const tagged = tag\`same long string value\`;
    const method = {'same long string value'() { return 'same long string value'; }};
    return JSON.stringify([Object.keys(original), original.ancestor, Object.hasOwn(original,'__proto__'),second,third,tagged,method['same long string value'](),__commerceLiteral0]);
  })()`;
  const shared = shareLiterals(source);
  assert.notEqual(shared, source);
  assert.equal(result(shared), result(source));
  assert.match(shared, /'use strict'/);
  assert.match(shared, /tag`same long string value`/);
  assert.match(shared, /'__proto__':/);
});

test('sharing retains import specifiers and rejects invalid source', () => {
  const source = `import x from 'a long module specifier'; export {x} from 'a long module specifier'; const value='a long module specifier'; const other='a long module specifier'; import('a long module specifier');`;
  const shared = shareLiterals(source);
  assert.match(shared, /from 'a long module specifier'/);
  assert.match(shared, /import\('a long module specifier'\)/);
  assert.throws(() => shareLiterals('function {'), /invalid JavaScript/);
  assert.equal(shareLiterals('const x=1;'), 'const x=1;');
});

test('destructured property names share through computed keys with identical semantics', () => {
  const source = `(() => {
    const record = {someLongPropertyName: 4, otherLongPropertyName: {someLongPropertyName: 5}};
    const {someLongPropertyName: first, otherLongPropertyName: {someLongPropertyName: second}} = record;
    const read = ({someLongPropertyName: value = 9}) => value;
    let assigned; ({someLongPropertyName: assigned} = record);
    return JSON.stringify([first, second, read({}), read(record), assigned, record.someLongPropertyName]);
  })()`;
  const shared = shareLiterals(source);
  assert.match(shared, /\{\[__commerceLiteral\d+\]: ?first/);
  assert.equal(result(shared), result(source));
});

test('top-level strict directives remain first', () => {
  const source = `'use strict'; const one='a repeated long value';const two='a repeated long value'; this.result = (function(){return this === undefined})(); JSON.stringify([this.result,one,two]);`;
  const shared = shareLiterals(source);
  assert.match(shared, /^'use strict';/);
  assert.equal(result(shared), result(source));
});

test('member accesses share through computed access with identical semantics', () => {
  const source = `(() => {
    class Counter { #secret = 7; someLongMethodName() { return this.#secret + this.someLongPropertyName; } }
    const counter = new Counter();
    counter.someLongPropertyName = 35;
    const record = {someLongPropertyName: 1, nestedLongName: {someLongPropertyName: 2}};
    record.someLongPropertyName += 10;
    record.nestedLongName.someLongPropertyName++;
    const missing = null;
    const chain = missing?.someLongPropertyName ?? record?.nestedLongName?.someLongPropertyName;
    const viaCall = counter.someLongMethodName();
    const deleted = delete record.nestedLongName.someLongPropertyName;
    return JSON.stringify([record.someLongPropertyName, chain, viaCall, deleted, 'someLongPropertyName' in record.nestedLongName, Object.keys(record)]);
  })()`;
  const shared = shareLiterals(source);
  assert.notEqual(shared, source);
  assert.equal(result(shared), result(source));
  assert.match(shared, /#secret/);
  assert.doesNotMatch(shared, /\[__commerceLiteral\d+\]\(\) \{ return this\.#secret/);
});

test('import attributes and legacy assertions retain grammar-only literals', () => {
  for (const keyword of ['with', 'assert']) {
    const declaration = `import value from 'a long module specifier' ${keyword} {type:'json'};`;
    const exported = `export {default} from 'another long module specifier' ${keyword} {type:'json'};`;
    const source = declaration + exported + `const a='json', b='json', c='a long module specifier', d='a long module specifier';`;
    const shared = shareLiterals(source);
    assert.ok(shared.includes(declaration));
    assert.ok(shared.includes(exported));
  }
});

test('frequent globals and void 0 read through bindings with identical semantics', () => {
  const source = `(() => {
    const keys = Object.keys({a:1,b:2}), entries = Object.entries({c:3}), frozen = Object.isFrozen(Object.freeze({}));
    const short = {Object, Error}, fail = () => { try { throw new Error('x'); } catch (error) { return error instanceof Error && error.message; } };
    class Oops extends Error {}
    const none = [void 0, void 0, void 0, void 0, void 0, void 0, void 0, void 0, void 0, void 0].every(value => value === undefined);
    const labelled = () => { Error: for (;;) break Error; return Error.name; };
    const clone = JSON.parse(JSON.stringify({d:[1,2]})), stamp = String(Number('42')) + String(Array.isArray([])) + String(Number.isSafeInteger(1));
    return JSON.stringify([keys, entries, frozen, short.Object === Object, short.Error === Error, fail(), new Oops() instanceof Error,
      none, labelled(), clone, stamp, Object.keys(short), Object.getOwnPropertyNames(Object.prototype).length > 0, Array.from('ab'), Error.name]);
  })()`;
  const shared = shareGlobals(source);
  assert.notEqual(shared, source);
  assert.equal(result(shared), result(source));
  assert.match(shared, /\{Object:__commerceGlobal\d+, ?Error:__commerceGlobal\d+\}/, 'shorthand keys stay');
  assert.match(shared, /__commerceGlobal\d+=globalThis\.undefined/);
  assert.match(shared, /Error: for/, 'labels stay');
  assert.match(shared, /break Error/);
});

test('globals the code declares, or checks with typeof, are left alone', () => {
  const source = `(() => { const Object = {keys: () => ['own']}; const a = Object.keys(), b = Object.keys(), c = Object.keys(), d = Object.keys();
    const e = typeof Promise, f = Promise.resolve, g = Promise.all, h = Promise.race, i = Promise.any;
    return JSON.stringify([a, b, c, d, e, Error.name, Error.name, Error.name, Error.name]); })()`;
  const shared = shareGlobals(source);
  assert.equal(result(shared), result(source));
  assert.match(shared, /const Object = \{keys/);
  assert.match(shared, /Promise\.resolve/);
  assert.match(shared, /typeof Promise/);
  assert.throws(() => shareGlobals('function {'), /invalid JavaScript/);
  assert.equal(shareGlobals('const x=1;'), 'const x=1;');
});

test('registry literal packing handles string-keyed destructuring, delimiter collisions, unicode, surrogates, and dependency order', () => {
  const repeated20 = Array.from({length: 22}, (_, index) => {
    const token = `tok_${index}_λ_🚀`;
    return `${JSON.stringify(token)},${JSON.stringify(token)}`;
  }).join(',');
  const allMarks = ['|', '~', '^', '#', '@', ';'].map((mark, index) => {
    const token = `collision_${index}_${mark}`;
    return `${JSON.stringify(token)},${JSON.stringify(token)}`;
  }).join(',');
  const makeSource = poolEntries => `'use strict';(() => {
    const obj = {'commerce_shared_token_kebab-key': 11, 'commerce_prefix_unique_alpha': 12, 'commerce_prefix_unique_beta': 13};
    const {'commerce_shared_token_kebab-key': a} = obj;
    const {'commerce_shared_token_kebab-key': b} = obj;
    const {'commerce_prefix_unique_alpha': c, 'commerce_prefix_unique_beta': d} = obj;
    const p1 = 'commerce_prefix_unique_one', p2 = 'commerce_prefix_unique_two', p3 = 'commerce_prefix_unique_three';
    const rootA = 'commerce_root_shared', rootB = 'commerce_root_shared';
    const derivedA = 'commerce_root_shared_longer_variant', derivedB = 'commerce_root_shared_longer_variant';
    const specials = ['line\\nbreak', 'cr\\rchar', 'null\\0byte', 'quote\\"here', 'slash\\\\here', 'lone\\ud800surrogate', \`tpl_\${1}_\${'no_interp'}\`];
    const specials2 = ['line\\nbreak', 'cr\\rchar', 'null\\0byte', 'quote\\"here', 'slash\\\\here', 'lone\\ud800surrogate'];
    const pool = [${poolEntries}];
    return JSON.stringify([a, b, c, d, p1, p2, p3, rootA, rootB, derivedA, derivedB, specials, specials2, pool, 'commerce_shared_token_kebab-key']);
  })()`;
  const splitSource = makeSource(repeated20);
  const splitShared = shareLiterals(splitSource, {registry: true});
  assert.notEqual(splitShared, splitSource);
  assert.equal(result(splitShared), result(splitSource));
  assert.match(splitShared, /^'use strict';/);
  assert.match(splitShared, /\.split\("/);
  assert.match(splitShared, /\{\[__commerceLiteral\d+\]: ?a\}/);

  const collisionSource = makeSource(`${repeated20},${allMarks}`);
  const collisionShared = shareLiterals(collisionSource, {registry: true});
  assert.equal(result(collisionShared), result(collisionSource));
  assert.doesNotMatch(collisionShared, /\.split\(/);
});

test('registry primitive pooling and member rewrites preserve numeric, super, optional chaining, and delete semantics', () => {
  const bools = Array.from({length: 62}, () => '!0,!1').join(',');
  const nums = Array.from({length: 14}, () => '1000').join(',');
  const source = `(() => {
    class Base { longInheritedMethod() { return 21; } }
    class Child extends Base { longInheritedMethod() { return super.longInheritedMethod() + 21; } }
    const child = new Child();
    const record = {1000: 'k', someLongMemberName: 7, nested: {someLongMemberName: 9}};
    const missing = null;
    const fn = flag => { if (flag) return!0; return flag?!0:!1; };
    const calls = [child.longInheritedMethod(), child.longInheritedMethod(), missing?.someLongMemberName,
      record?.someLongMemberName, delete record.nested.someLongMemberName, 1000..toString(), 1000 .toString(), 1000n.toString()];
    const bigPool = [${Array.from({length: 10}, (_, i) => `'repeated_member_key_${i}','repeated_member_key_${i}'`).join(',')}];
    const flags = [${bools}], limits = [${nums}];
    return JSON.stringify([record[1000], fn(true), fn(false), calls, bigPool, flags.length, limits.length, 'someLongMemberName' in record.nested]);
  })()`;
  const shared = shareLiterals(source, {registry: true});
  assert.equal(result(shared), result(source));
  assert.match(shared, /__commerceLiteralPrimitive\d+/);
});

test('shareOperations handles typeof undeclared globals, getters, static methods, optional spreads, and hoisting', () => {
  const source = `(() => {
    const direct = forwardHoisted('ERR_A', 1);
    function forwardHoisted(code, detail) { return code + ':' + String(detail); }
    const multi = [
      forwardHoisted('ERR_A', 2), forwardHoisted('ERR_A', 3), forwardHoisted('ERR_A', 4),
      forwardHoisted('ERR_A', 5), forwardHoisted('ERR_A', 6), forwardHoisted('ERR_A'),
    ];
    let reads = 0;
    const adapter = { get prop() { reads++; return reads % 2 ? 'ok' : undefined; } };
    const zeroAdapter = { get zero() { reads++; return 0; }, get blank() { reads++; return ''; } };
    const localObj = { keys: () => ['shadowed'] };
    const checks = [
      typeof neverDeclaredGlobal === 'undefined',
      typeof (neverDeclaredGlobal) !== 'undefined',
      typeof direct === 'string', typeof direct === 'string', typeof direct === 'string',
      typeof direct === 'string', typeof direct === 'string', typeof direct === 'string',
      typeof (typeof direct === 'string') === 'boolean',
      typeof adapter.prop === 'string',
    ];
    const spreadValue = undefined, spreadZero = 0;
    const spreads = [
      {...adapter.prop !== void 0 ? {prop: adapter.prop} : {}},
      {...zeroAdapter.zero !== void 0 ? {zero: zeroAdapter.zero} : {}},
      {...zeroAdapter.blank !== void 0 ? {blank: zeroAdapter.blank} : {}},
      {...spreadValue === void 0 ? {} : {a: spreadValue}},
      {...spreadZero ? {z: spreadZero} : {}},
      {...spreadZero !== void 0 ? {z: spreadZero} : {}},
    ];
    const keys = [Object.keys({a: 1}), Object.keys({b: 2}), Object.keys({c: 3}), Object.keys({d: 4})];
    const shadowed = (() => { const Object = localObj; return [Object.keys(), Object.keys(), Object.keys(), Object.keys()]; })();
    return JSON.stringify([direct, multi, reads, checks, spreads, keys, shadowed]);
  })()`;
  const shared = shareOperations(source);
  assert.notEqual(shared, source);
  assert.equal(result(shared), result(source));
  assert.match(shared, /typeof neverDeclaredGlobal === 'undefined'/);
  assert.match(shared, /typeof \(neverDeclaredGlobal\) !== 'undefined'/);
});

test('shareGlobals leaves destructuring assignment targets and shadowed globalThis intact', () => {
  const source = `(() => {
    let target = {Object: {shadow: 1}};
    ({Object} = target);
    const shadowed = (() => { const globalThis = {undefined: 'nope'}; return [void 0, void 0, void 0, void 0, void 0, void 0, void 0, void 0]; })();
    const errors = [Error.name, Error.name, Error.name, Error.name, Error.name];
    return JSON.stringify([target.Object, shadowed, errors]);
  })()`;
  const shared = shareGlobals(source);
  assert.equal(result(shared), result(source));
  assert.match(shared, /\(\{Object\} = target\)/);
  assert.doesNotMatch(shared, /globalThis\.undefined/);
});

test('full sandbox prebundle pipeline preserves runtime parity across esbuild, shareOperations, arrowFunctions, shareLiterals, and shareGlobals', async () => {
  const source = `'use strict';
    function fail(code, msg) { return code + ':' + msg; }
    let reads = 0;
    const box = { get val() { reads++; return 'repeated_sandbox_value_' + reads; } };
    const a = [
      fail('E_BAD', 'repeated_sandbox_message_one'), fail('E_BAD', 'repeated_sandbox_message_two'),
      fail('E_BAD', 'repeated_sandbox_message_three'), fail('E_BAD', 'repeated_sandbox_message_four'),
      fail('E_BAD', 'repeated_sandbox_message_five'), fail('E_BAD', 'repeated_sandbox_message_six'),
    ];
    const b = [typeof a === 'string', typeof a[0] === 'string', typeof a[1] === 'string', typeof a[2] === 'string',
      typeof a[3] === 'string', typeof a[4] === 'string', typeof nonexistentGlobal === 'undefined'];
    const c = [
      {...box.val !== undefined ? {val: box.val} : {}}, {...box.val !== undefined ? {val: box.val} : {}},
      {...box.val !== undefined ? {val: box.val} : {}}, {...box.val !== undefined ? {val: box.val} : {}},
      {...box.val !== undefined ? {val: box.val} : {}},
    ];
    const d = [Object.keys({alphaLongKey: 1, betaLongKey: 2}), Object.keys({alphaLongKey: 3}),
      Object.keys({betaLongKey: 4}), Object.keys({alphaLongKey: 5, betaLongKey: 6}), void 0, void 0, void 0, void 0, void 0, void 0, void 0, void 0];
    export const resultValue = JSON.stringify([a, b, c, d, reads]);`;
  const compact = await transform(source, {loader: 'js', format: 'esm', target: 'esnext', minify: true});
  const transformed = shareGlobals(shareLiterals(arrowFunctions(shareOperations(compact.code)), {registry: true}));
  const runModule = async code => (await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))).resultValue;
  assert.equal(await runModule(transformed), await runModule(source));
});

test('per-use filtering, template ToString coercion, keyword adjacency, and non-pooled regex preservation preserve parity', () => {
  const repeated20 = Array.from({length: 22}, (_, index) => {
    const token = `tok_extra_${index}`;
    return `${JSON.stringify(token)},${JSON.stringify(token)}`;
  }).join(',');
  const source = `'use strict';(() => {
    const pool = [${repeated20}];
    const coercer = { toString() { return 'fromToString'; }, valueOf() { return 'fromValueOf'; } };
    const t1 = \`alpha_template_prefix_\${coercer}_alpha_template_suffix\`;
    const t2 = \`alpha_template_prefix_\${1}_alpha_template_suffix\`;
    const t3 = \`alpha_template_prefix_\${2}_alpha_template_suffix\`;
    const tag = (pieces, val) => pieces.raw[0] + ':' + String(val);
    const tagged = tag\`alpha_template_prefix_\${coercer}_alpha_template_suffix\`;
    const shortObj = { sku: 'sku', id: 'id' };
    const skuHits = ['sku', 'sku', 'sku', 'sku', 'sku', 'sku'];
    const fr1 = 'unique_keyword_prefix_alpha', fr2 = 'unique_keyword_prefix_beta';
    function retFrag() { return"unique_keyword_prefix_"; }
    function caseFrag(k) { switch (k) { case"unique_keyword_prefix_": return 1; default: return 0; } }
    const directRegexes = [
      /^[A-Z]{2}$/.test('US'), /^[A-Z]{2}$/.test('CA'), /^[A-Z]{2}$/.test('1'),
      /^[A-Z]{2}$/.exec('GB')?.[0], /^[A-Z]{2}$/.test('FR'), /^[A-Z]{2}$/.test('DE'),
    ];
    const mkRegex = () => /^[A-Z]{2}$/;
    const r1 = mkRegex(), r2 = mkRegex();
    r1.lastIndex = 7;
    r1.tag = 'mutated';
    const regexCalls = [/^[A-Z]{2}$/.test('US'), /^[A-Z]{2}$/.exec('CA')?.[0]];
    const globalRegexes = [/a/g, /a/g, /a/g, /a/g, /a/g].map(r => r.test('a'));
    const nums = [100, 100, 100, 100, 100, 100, 100, 100, 2592000, 2592000, 2592000, 2592000];
    return JSON.stringify([pool.length, t1, t2, t3, tagged, shortObj, skuHits, retFrag(), caseFrag('unique_keyword_prefix_'),
      directRegexes, regexCalls, r1 === r2, r2.lastIndex, r2.tag ?? null, globalRegexes, nums]);
  })()`;
  const shared = shareLiterals(source, {registry: true});
  assert.doesNotMatch(shared, /\[__commerceLiteral\d+\]:\s*'sku'/);
  assert.match(shared, /tag`alpha_template_prefix_/);
  assert.equal(result(shared), result(source));
});

test('object shapes, reversed typeof, arrow currying, class constructors, and 2-level chains preserve evaluation order and .name', () => {
  const source = `(() => {
    const log = [];
    const step = (k, v) => (log.push(k), v);
    class CustomErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }
    const makeErr = (code, msg) => new CustomErr(code, msg);
    const errs = [
      makeErr('E_TOP', 'a'), makeErr('E_TOP', 'b'), makeErr('E_TOP', 'c'),
      makeErr('E_TOP', 'd'), makeErr('E_TOP', 'e'), makeErr('E_TOP', 'f'),
      new CustomErr('E_NEW', '1'), new CustomErr('E_NEW', '2'), new CustomErr('E_NEW', '3'),
      new CustomErr('E_NEW', '4'), new CustomErr('E_NEW', '5'),
    ];
    function retObj(x, y) { return{alphaFieldName:step('a',x),constKind:'alpha',betaFieldName:step('b',y)}; }
    function throwObj(x, y) { try { throw{alphaFieldName:step('c',x),constKind:'alpha',betaFieldName:step('d',y)}; } catch (e) { return e; } }
    const objs = [retObj(1, 2), throwObj(3, 4), retObj(5, 6), retObj(7, 8)];
    let alphaFieldName, betaFieldName;
    ({ alphaFieldName, betaFieldName } = { alphaFieldName: 'd1', betaFieldName: 'd2' });
    const fnNamed = [
      { handlerFn: () => 1, tagName: 'a' }, { handlerFn: () => 2, tagName: 'b' },
      { handlerFn: () => 3, tagName: 'c' }, { handlerFn: class {}, tagName: 'd' },
    ];
    function retType(v) { return"string"===typeof v; }
    const types = [retType('a'), retType('b'), retType('c'), retType(1), 'string' === typeof missingUndecGlobal];
    const alt = { run(v) { return 'alt:' + v; } };
    const orig = { run(v) { return 'orig:' + v; } };
    const holders = Array.from({ length: 5 }, () => ({ sub: orig }));
    const reads = [
      holders[0].sub.run(1), holders[1].sub.run(2), holders[2].sub.run(3),
      holders[3].sub.run(4), holders[4].sub.run(5),
    ];
    const h0 = holders[0], h1 = holders[1], h2 = holders[2], h3 = holders[3], h4 = holders[4];
    const chainPropReads = [h0.sub.run, h1.sub.run, h2.sub.run, h3.sub.run, h4.sub.run].map(f => typeof f);
    const sideEffects = [
      h0.sub.run((h0.sub = alt, 5)), h1.sub.run((h1.sub = alt, 6)), h2.sub.run((h2.sub = alt, 7)),
      h3.sub.run((h3.sub = alt, 8)), h4.sub.run((h4.sub = alt, 9)),
    ];
    const optCalls = [
      h0.sub.run?.(1), h1.sub.run?.(2), h2.sub.run?.(3), h3.sub.run?.(4), h4.sub.run?.(5),
    ];
    const sets = [new Set(), new Set([1]), new Set([2]), new Set(), new Set(), new Set([3])];
    return JSON.stringify([
      errs.map(e => [e instanceof CustomErr, e.code, e.message]),
      Object.keys(objs[0]), objs, log, alphaFieldName, betaFieldName,
      fnNamed.map(x => x.handlerFn.name), types, reads, chainPropReads, sideEffects, optCalls, sets.map(s => [...s]),
    ]);
  })()`;
  const transformed = shareGlobals(shareLiterals(arrowFunctions(shareOperations(source)), {registry: true}));
  assert.equal(result(transformed), result(source));
});

test('shareOperations outlines top-level shapes, curries, typeofs, and chains while guarding TDZ, new, NUL keys, Infinity, and optional spreads', () => {
  const source = `
    class TopErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }
    const topMake = (code, msg) => new TopErr(code, msg);
    const mkShape = (a, b) => ({ longShapeFirstKey: a, constTag: 'fixed', longShapeSecondKey: b });
    const shapeResults = [mkShape(1, 2), mkShape(3, 4), mkShape(5, 6),
      { longShapeFirstKey: 7, constTag: 'fixed', longShapeSecondKey: 8 },
      { longShapeFirstKey: 9, constTag: 'fixed', longShapeSecondKey: 10 },
      { longShapeFirstKey: 11, constTag: 'fixed', longShapeSecondKey: 12 }];
    const nulA = [
      { 'alpha\\0beta': 1, gamma: 2 }, { 'alpha\\0beta': 3, gamma: 4 },
      { 'alpha\\0beta': 5, gamma: 6 }, { 'alpha\\0beta': 7, gamma: 8 },
    ];
    const nulB = { alpha: 1, 'beta\\0gamma': 2 };
    const infObjs = (() => {
      const Infinity = 9;
      return [
        { longNumberField: 1e999, branchFlag: 1 }, { longNumberField: 1e999, branchFlag: 2 },
        { longNumberField: 1e999, branchFlag: 3 }, { longNumberField: 1e999, branchFlag: 4 },
      ];
    })();
    const calls = [
      topMake('E_CODE', '1'), topMake('E_CODE', '2'), topMake('E_CODE', '3'),
      topMake('E_CODE', '4'), topMake('E_CODE', '5'), topMake('E_CODE', '6'),
      new TopErr('E_CTOR', 'a'), new TopErr('E_CTOR', 'b'), new TopErr('E_CTOR', 'c'),
      new TopErr('E_CTOR', 'd'), new TopErr('E_CTOR', 'e'),
    ];
    let tdzHits = 0;
    try { lateLex('E_TDZ', ++tdzHits); } catch {}
    const lateLex = (code, val) => code + ':' + val;
    const laterLex = [
      lateLex('E_TDZ', 1), lateLex('E_TDZ', 2), lateLex('E_TDZ', 3),
      lateLex('E_TDZ', 4), lateLex('E_TDZ', 5),
    ];
    const types = [
      'string' === typeof 'a', 'string' === typeof 'b', 'string' === typeof 'c',
      'string' === typeof 'd', 'string' === typeof 1, 'string' === typeof missingUndecGlobal,
    ];
    const nestedCtor = { longSub: { C: class { constructor(v) { this.v = v; } } } };
    const built = [
      new nestedCtor.longSub.C(1), new nestedCtor.longSub.C(2), new nestedCtor.longSub.C(3),
      new nestedCtor.longSub.C(4), new nestedCtor.longSub.C(5),
    ];
    const parenObj = { longSub: { who() { return this === parenObj.longSub; } } };
    const parenCalls = [
      (parenObj.longSub.who)?.(), (parenObj.longSub.who)?.(), (parenObj.longSub.who)?.(),
      (parenObj.longSub.who)?.(), (parenObj.longSub.who)?.(),
    ];
    let optHolder = { get p() { optHolder = null; return 1; } };
    let optErr = null;
    try { ({ ...optHolder?.p ? { p: optHolder.p } : {} }); } catch (err) { optErr = err.name; }
    const okHolder = { p: 1 };
    const okSpreads = [
      { ...okHolder?.p ? { p: okHolder.p } : {} }, { ...okHolder?.p ? { p: okHolder.p } : {} },
      { ...okHolder?.p ? { p: okHolder.p } : {} }, { ...okHolder?.p ? { p: okHolder.p } : {} },
      { ...okHolder?.p ? { p: okHolder.p } : {} },
    ];
    class argument0 { constructor(c, v) { this.c = c; this.v = v; } }
    const argCols = [
      new argument0('E_ARG', 1), new argument0('E_ARG', 2), new argument0('E_ARG', 3),
      new argument0('E_ARG', 4), new argument0('E_ARG', 5),
    ];
    const sets = [new Set(), new Set(), new Set(), new Set(), new Set(), new Set()];
    JSON.stringify([shapeResults, nulA, Object.keys(nulB), infObjs, calls, tdzHits, laterLex, types,
      built.map(x => x.v), parenCalls, optErr, okSpreads, argCols, sets.length]);
  `;
  const outlined = shareOperations(source);
  assert.match(outlined, /__commerceOperation\d+=/);
  assert.match(outlined, /__commerceOperation\d+=\w+=>typeof \w+===/);
  assert.equal(result(outlined), result(source));
});

test('guards cover prototype chains, new access/curry shapes, destructuring mutations, globals, protected strings, escapes, ASI, and 1e999', async () => {
  const opSource = `
    function ProtoCtor() { this.ok = 1; }
    const protoChecks = [
      ProtoCtor.prototype.constructor === ProtoCtor,
      ProtoCtor.prototype.constructor === ProtoCtor,
      ProtoCtor.prototype.constructor === ProtoCtor,
      ProtoCtor.prototype.constructor === ProtoCtor,
      ProtoCtor.prototype.constructor === ProtoCtor,
      ProtoCtor.prototype.constructor === ProtoCtor,
    ];
    const __commerceOperati\\u006fn0 = 42;
    class arg\\u0075ment0 { constructor(c, v) { this.c = c; this.v = v; } }
    const escapedCols = [
      new arg\\u0075ment0('E_ESC', 1), new arg\\u0075ment0('E_ESC', 2), new arg\\u0075ment0('E_ESC', 3),
      new arg\\u0075ment0('E_ESC', 4), new arg\\u0075ment0('E_ESC', 5),
    ];
    const h = { registry: { ctors: { K: class { constructor(v) { this.v = v; } } } } };
    const ctorReads = [
      h.registry.ctors.K, h.registry.ctors.K, h.registry.ctors.K,
      h.registry.ctors.K, h.registry.ctors.K, new h.registry.ctors['K'](42).v,
    ];
    class OuterFactory {
      constructor(kind, n) {
        return class { constructor() { this.val = kind + ':' + n; } };
      }
    }
    const nestedNews = [
      new new OuterFactory('kind', 1)().val, new new OuterFactory('kind', 2)().val,
      new new OuterFactory('kind', 3)().val, new new OuterFactory('kind', 4)().val,
      new new OuterFactory('kind', 5)().val,
    ];
    class PropFactory {
      constructor(kind) {
        this.K = class { constructor() { this.kind = kind; } };
      }
    }
    const propNews = [
      new new PropFactory('pk').K().kind, new new PropFactory('pk').K().kind,
      new new PropFactory('pk').K().kind, new new PropFactory('pk').K().kind,
      new new PropFactory('pk').K().kind,
    ];
    let swapFn = (code, v) => code + ':1:' + v;
    const beforeSwap = [
      swapFn('E_SWAP', 1), swapFn('E_SWAP', 2), swapFn('E_SWAP', 3),
      swapFn('E_SWAP', 4), swapFn('E_SWAP', 5),
    ];
    ({ swapFn } = { swapFn: (code, v) => code + ':2:' + v });
    const afterSwap = swapFn('E_SWAP', 6);
    async function probeVarOrder() {
      try {
        return varLateFn('E_VAR', await Promise.resolve(7));
      } catch (err) {
        return err.name;
      }
    }
    const varOrderPromise = probeVarOrder();
    var varLateFn = (k, v) => k + ':' + v;
    const varSyncCalls = [
      varLateFn('E_VAR', 1), varLateFn('E_VAR', 2), varLateFn('E_VAR', 3),
      varLateFn('E_VAR', 4), varLateFn('E_VAR', 5), varLateFn('E_VAR', 6),
    ];
    const asiLeft = 1
    'string' === typeof asiLeft;
    const asiTypes = [
      'string' === typeof 'a', 'string' === typeof 'b', 'string' === typeof 'c',
      'string' === typeof 'd', 'string' === typeof 'e', 'string' === typeof missingAsiGlobal,
    ];
    export const opOut = (async () => JSON.stringify([
      __commerceOperati\\u006fn0, protoChecks, new ProtoCtor().ok, escapedCols.length,
      ctorReads[5], nestedNews, propNews, beforeSwap, afterSwap, await varOrderPromise,
      varSyncCalls, asiTypes,
    ]))();
  `;
  const outlined = shareOperations(opSource);
  assert.match(outlined, /\.prototype\.constructor/);
  assert.match(outlined, /__commerceOperation_\d+=/);
  const runModule = async code => (await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))).opOut;
  assert.equal(await runModule(outlined), await runModule(opSource));
  const lowered = arrowFunctions(outlined);
  assert.match(lowered, /function ProtoCtor\(/);
  assert.equal(await runModule(lowered), await runModule(opSource));

  const globalsSource = `(() => {
    const setArgCounts = [];
    const OrigSet = globalThis.Set;
    const OrigCeil = Math.ceil;
    globalThis.Set = new Proxy(OrigSet, {
      construct(target, args, newTarget) {
        setArgCounts.push(args.length);
        return Reflect.construct(target, args, newTarget);
      },
    });
    class SubArray extends Array {}
    try {
      const s0 = [new Set(), new Set(), new Set(), new Set(), new Set(), new Set()];
      const nestedSet = [...new new Set().constructor([7])];
      const s1 = [new Set('a'), new Set('b'), new Set('c'), new Set('d'), new Set('e'), new Set('f')];
      const holder = { Math };
      const beforeCeil = [Math.ceil(1.2), Math.ceil(2.2), Math.ceil(3.2), Math.ceil(4.2), Math.ceil(5.2)];
      holder.Math.ceil = () => 77;
      const afterAliasCeil = [Math.ceil(1.2), Math.ceil(2.2)];
      Object.assign(Math, { ceil: () => 88 });
      const afterAssignCeil = [Math.ceil(1.2), Math.ceil(2.2)];
      const arrs = [
        Array.from([1]), Array.from([2]), Array.from([3]), Array.from([4]),
        Array.from([5]), Array.from.call(SubArray, [9]) instanceof SubArray,
      ];
      return JSON.stringify([s0.length, nestedSet, s1.length, setArgCounts, beforeCeil, afterAliasCeil, afterAssignCeil, arrs]);
    } finally {
      globalThis.Set = OrigSet;
      Math.ceil = OrigCeil;
    }
  })()`;
  const opGlob = shareOperations(globalsSource);
  assert.match(opGlob, /__commerceOperation\d+=\(\)=>new Set\(\)/);
  assert.match(opGlob, /__commerceOperation\d+=value=>new Set\(value\)/);
  assert.doesNotMatch(opGlob, /__commerceOperation\d+=Math\.ceil/);
  assert.doesNotMatch(opGlob, /__commerceOperation\d+=Array\.from/);
  assert.equal(result(opGlob), result(globalsSource));

  const repeatedStrings = Array.from({length: 10}, (_, i) => `${JSON.stringify('stock.pack_extra_' + i)},${JSON.stringify('stock.pack_extra_' + i)}`).join(',');
  const literalSource = `'use strict';
    const Infinity = 7;
    const poolSeed = [${repeatedStrings}];
    const protectedTerms = [
      'stock.pack_all', 'stock.pack_all', 'stock.pack_all', 'stock.pack_all',
      'stock.pack_all_alpha', 'stock.pack_all_beta', 'stock.pack_all_gamma',
      '/quotes', '/quotes', 'prefix_/quotes_suffix', 'prefix_/quotes_other',
      '/redemptions', '/redemptions', 'prefix_/redemptions_suffix', 'prefix_/redemptions_other',
      'coupons:checkout', 'coupons:checkout', 'prefix_coupons:checkout_a', 'prefix_coupons:checkout_b',
    ];
    const asiVal = 1
    'asi_fragment_prefix_alpha_one'.length + 'asi_fragment_prefix_alpha_two'.length;
    const asiMore = ['asi_fragment_prefix_beta_one', 'asi_fragment_prefix_beta_two',
      'asi_literal_repeat_token_xyz'.length, 'asi_literal_repeat_token_xyz'.length,
      'asi_literal_repeat_token_xyz'.length, 'asi_literal_repeat_token_xyz'.length];
    const asiLit = 1
    'asi_literal_repeat_token_xyz'.length;
    const delNulls = [delete null, delete (null), delete null, delete null, delete null];
    const infinities = [
      1e999, 1e999, 1e999, 1e999, 1e999,
      1e999, 1e999, 1e999, 1e999, 1e999,
    ];
    export const litOut = JSON.stringify([poolSeed.length, protectedTerms, asiVal, asiMore, asiLit, delNulls, infinities.map(x => [x === 7, x > 1e308])]);
  `;
  const litShared = shareLiterals(literalSource, {registry: true});
  for (const marker of ['stock.pack_all', '/quotes', '/redemptions', 'coupons:checkout']) {
    assert.ok(litShared.includes(marker), marker);
  }
  const runLitModule = async code => (await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))).litOut;
  assert.equal(await runLitModule(litShared), await runLitModule(literalSource));
});

test('hoistPureLetBeforeVar only reorders pure arrow helper lets and preserves determinism', async () => {
  const unsafe = `let h={get x(){return f()}};var f=()=>1;let __commerceOperation0=h.x;__commerceOperation0`;
  assert.equal(hoistPureLetBeforeVar(unsafe), unsafe);
  const impureVar = `let __commerceOperation0=()=>1;var bad=late();let __commerceOperation1=()=>1;function late(){return 1}`;
  assert.equal(hoistPureLetBeforeVar(impureVar), impureVar);

  const source = `'use strict';
    const wrap = (a, b) => ({ firstKey: a, kindTag: 'fixed', secondKey: b });
    function run(k) {
      function inner(v) { return wrap(k, v); }
      return inner('repeated_determinism_token_' + k);
    }
    const vals = [run('repeated_determinism_alpha'), run('repeated_determinism_alpha'), run('repeated_determinism_beta'),
      run('repeated_determinism_beta'), wrap(1, 2), wrap(3, 4), wrap(5, 6),
      typeof run === 'function', typeof run === 'function', typeof run === 'function',
      typeof run === 'function', typeof run === 'function'];
    export const resultValue = JSON.stringify(vals);`;
  const runOnce = async () => {
    const c1 = await transform(source, {loader: 'js', format: 'esm', target: 'esnext', minify: true, legalComments: 'none'});
    const m1 = hoistPureLetBeforeVar(arrowFunctions(shareOperations(c1.code)));
    const c2 = await transform(m1, {loader: 'js', format: 'esm', target: 'esnext', minify: true, legalComments: 'none'});
    return shareGlobals(shareLiterals(c2.code, {registry: true}));
  };
  const first = await runOnce();
  const second = await runOnce();
  assert.equal(first, second);
  const runModule = async code => (await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))).resultValue;
  assert.equal(await runModule(first), await runModule(source));
});

test('outlineMethodCalls, outlineThrows, and mergeBlockLets preserve optional-chain short-circuiting, throw semantics, and TDZ', async () => {
  const source = `'use strict';
    function run(list, maybe) {
      let a = 1;
      if (!list) throw Error('missing list');
      let b = maybe?.items.map(x => x + a);
      let c = list.map(x => x * 2).map(x => x + 1).map(x => x).map(x => x).map(x => x).map(x => x).map(x => x).map(x => x);
      const t = [' a ', ' b ', ' c ', ' d ', ' e ', ' f '].map(s => s.trim());
      if (list.length === 0) throw Error('empty');
      if (list.length === 99) throw Error('too big');
      if (list.length === 98) throw Error('still big');
      return [b ?? null, c, t, '  x  '.trim(), '  y  '.trim(), '  z  '.trim(), '  w  '.trim(), '  v  '.trim()];
    }
    let cleaned = 0;
    const cleanup = () => { cleaned++; return 'wrong-value'; };
    const failVal = (k) => {
      if (k === 1) throw { code: 'A' };
      if (k === 2) throw { code: 'B' };
      if (k === 3) throw { code: 'C' };
      if (k === 4) throw { code: 'D' };
      if (k === 5) throw { code: 'E' };
      if (k === 6) { cleanup(); throw { code: 'F' }; }
      return 'ok';
    };
    const caught = [];
    for (const fn of [() => run(null, null), () => run([], null), () => failVal(1), () => failVal(6)]) {
      try { fn(); } catch (e) { caught.push(e instanceof Error ? e.message : e.code); }
    }
    export const out = JSON.stringify([run([1, 2], null), run([1], { items: [5] }), caught, cleaned]);`;
  const c1 = await transform(source, { loader: 'js', format: 'esm', target: 'esnext', minify: true, legalComments: 'none' });
  const m1 = hoistPureLetBeforeVar(arrowFunctions(shareOperations(c1.code), { allowEscape: true }));
  const c2 = await transform(m1, { loader: 'js', format: 'esm', target: 'esnext', minify: true, legalComments: 'none' });
  const out = shareGlobals(shareLiterals(outlineMethodCalls(mergeBlockLets(c2.code)), { registry: true }));
  const runModule = async code => (await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))).out;
  assert.equal(await runModule(out), await runModule(source));
});

test('Registry fragment planning preserves overlapping text, repeated runs, computed keys and templates', () => {
  const words = ['product_availability', 'availability_window', 'product_availability_window', 'window_end',
    'window_start', 'pending_product', 'approved_product', 'product_availability_window_end'];
  const pool = words.flatMap(word => [word, word, word]);
  const source = `(() => {
    const values = ${JSON.stringify(pool)};
    const extra = {'approved_product_availability_window_start': 42};
    const escaped = \`pending_product_availability_window_end:\${values[0]}\\\`\\\${product_availability_window_end}\`;
    return JSON.stringify([values, extra, escaped, 'product_availability'.length,
      'product_availabilityproduct_availability', 'pending_product_availability_window_end']);
  })()`;
  const shared = shareLiterals(source, {registry: true});
  assert.equal(result(shared), result(source));
  assert.equal(shared, shareLiterals(source, {registry: true}));
  assert.ok(!shared.includes('product_availabilityproduct_availability'));
});
