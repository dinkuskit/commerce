import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {transform} from 'esbuild';
import {arrowFunctions} from '../scripts/arrow-functions.mjs';
import {shareGlobals, shareLiterals, shareOperations} from '../scripts/share-literals.mjs';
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
