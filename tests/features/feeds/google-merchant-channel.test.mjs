import assert from "node:assert/strict";
import test from "node:test";
import sax from "sax";
import { buildGoogleMerchantFeed } from "../../../dist/features/feeds/index.js";

const GOOGLE = "http://base.google.com/ns/1.0";
const channel = {
  title: `Field & "Camp"`,
  link: "https://shop.example.test/?a=1&b=2",
  description: "Gear <notes> & more",
};
const now = new Date("2026-11-25T01:00:00Z");
const row = {
  product: {
    id: "field-mug", name: "Field Mug", price: { currency: "USD", minor: "1800" },
    availability: { status: "available-on-backorder", sellable: true, listable: true, shipBy: "2026-12-02" },
  },
  content: { canonicalUrl: "https://shop.example.test/products/field-mug", title: "Field Mug" },
  eligibility: ["google-merchant"],
};
const size = (id, label) => ({
  catalogItemId: id, price: { currency: "USD", minor: "1400" }, availability: { status: "in-stock", sellable: true, listable: true },
  selections: [{ optionId: "size", optionLabel: "Size", valueId: id, valueLabel: label }],
});
const family = {
  product: {
    id: "tee-m", name: "Field Tee", availability: { status: "in-stock", sellable: false, listable: true },
    variants: { productId: "tee-m", options: [{ optionId: "size", label: "Size", values: [] }], members: [size("tee-m", "M"), size("tee-l", "L")] },
  },
  content: { canonicalUrl: "https://shop.example.test/products/tee", title: "Field Tee" },
  eligibility: ["google-merchant"],
};

/** Parses strictly: a markup error, an undeclared prefix or an entity XML does not define throws. */
function parse(xml) {
  const parser = sax.parser(true, { xmlns: true, strictEntities: true });
  const document = { children: [], text: "" }, open = [document];
  parser.onerror = (error) => { throw error; };
  parser.onopentag = ({ uri, local, attributes }) => {
    const element = { uri, name: local, children: [], text: "",
      attributes: Object.fromEntries(Object.values(attributes).map(({ name, value }) => [name, value])) };
    open.at(-1).children.push(element);
    open.push(element);
  };
  parser.ontext = (text) => { open.at(-1).text += text; };
  parser.onclosetag = () => { open.pop(); };
  parser.write(xml).close();
  return document.children;
}

/** Reads a feed's channel by its direct children: the three RSS fields once each and in order, then nothing but items. */
function readChannel(xml) {
  const [rss, ...others] = parse(xml);
  assert.deepEqual([rss.uri, rss.name, rss.attributes, others], ["", "rss", { version: "2.0", "xmlns:g": GOOGLE }, []]);
  assert.deepEqual(rss.children.map(({ uri, name }) => [uri, name]), [["", "channel"]]);
  const fields = rss.children[0].children.slice(0, 3), items = rss.children[0].children.slice(3);
  assert.deepEqual(fields.map(({ uri, name, children }) => [uri, name, children]), [["", "title", []], ["", "link", []], ["", "description", []]]);
  for (const item of items) {
    assert.deepEqual([item.uri, item.name], ["", "item"]);
    assert.ok(item.children.length && item.children.every(({ uri }) => uri === GOOGLE), "product fields stay in Google's namespace");
  }
  return { ...Object.fromEntries(fields.map(({ name, text }) => [name, text])), items };
}
const field = (item, name) => item.children.find((child) => child.name === name)?.text;

test("the channel names the store before any items, whether or not a product is eligible", () => {
  for (const [rows, ids] of [
    [[], []],
    [[{ ...row, eligibility: [] }], []],
    [[row], ["field-mug"]],
    [[row, family], ["field-mug", "tee-m", "tee-l"]],
  ]) {
    const { items, ...fields } = readChannel(buildGoogleMerchantFeed(rows, { channel, now }));
    assert.deepEqual(fields, channel);
    assert.deepEqual(items.map((item) => field(item, "id")), ids);
  }
});

test("markup in store or product text parses back as the same text and never as elements", () => {
  const text = `</title></channel><item> & &amp; &#38; ]]> <![CDATA[ <!-- "a" 'b' --> <?xml?> Café\t\n𐍈 🏕️`;
  for (const name of ["title", "description"]) {
    const read = readChannel(buildGoogleMerchantFeed([row], { channel: { ...channel, [name]: text }, now }));
    assert.equal(read[name], text);
    assert.equal(read.items.length, 1);
  }
  const canonicalUrl = "https://shop.example.test/products/field-mug?a=1&b='2'";
  const [item, ...others] = readChannel(buildGoogleMerchantFeed(
    [{ ...row, content: { canonicalUrl, title: text, description: text } }], { channel, now })).items;
  assert.deepEqual([field(item, "title"), field(item, "description"), field(item, "link"), others], [text, text, canonicalUrl, []]);
});

test("the channel serializes the same absolute link that was validated", () => {
  for (const [link, sent] of [
    ["https:shop.example.test?a=1&b=2", "https://shop.example.test/?a=1&b=2"],
    [" HTTP://Shop.Example.test ", "http://shop.example.test/"],
    ["https://shöp.example.test/o'neil/<new>", "https://xn--shp-tna.example.test/o'neil/%3Cnew%3E"],
  ]) {
    assert.equal(readChannel(buildGoogleMerchantFeed([], { channel: { ...channel, link } })).link, sent);
  }
});

test("the supplied clock decides whether a dated backorder is still sent", () => {
  const sent = (at) => readChannel(buildGoogleMerchantFeed([row], { channel, now: new Date(at) })).items.map((item) => field(item, "availability_date"));
  assert.deepEqual(sent("2026-12-01T23:59:59Z"), ["2026-12-02T00:00:00Z"]);
  assert.deepEqual(sent("2026-12-02T00:00:00Z"), []);
});

test("a call without channel metadata is refused, never answered with an item-only feed", () => {
  for (const rows of [[], [row]]) {
    assert.throws(() => buildGoogleMerchantFeed(rows), /Google Merchant RSS needs options\.channel/);
    // `now` alone is the removed (rows, now?) call.
    for (const options of [null, now, {}, { now }, { now, channel: null }, { ...channel }]) {
      assert.throws(() => buildGoogleMerchantFeed(rows, options), /Google Merchant RSS needs options\.channel/);
    }
  }
});

test("supplied channel metadata must have text and an absolute web link", () => {
  const linkWithUserInfo = new URL("https://shop.example.test");
  linkWithUserInfo.username = "fixture";
  linkWithUserInfo.password = "fixture";
  for (const fields of [
    { title: undefined }, { title: " " }, { description: undefined }, { description: "" }, { description: 42 },
    { link: undefined }, { link: "" }, { link: "/" }, { link: "shop.example.test" }, { link: "ftp://shop.example.test" }, { link: linkWithUserInfo.href },
  ]) {
    assert.throws(() => buildGoogleMerchantFeed([], { channel: { ...channel, ...fields } }), /Google Merchant RSS needs/, JSON.stringify(fields));
  }
});

test("channel text only contains XML 1.0 characters, including when the feed is empty", () => {
  for (const unusable of ["\u0000", "\u000b", "\ufffe", "\uffff", "\ud800"]) {
    for (const name of ["title", "description"]) {
      assert.throws(() => buildGoogleMerchantFeed([], { channel: { ...channel, [name]: `Field${unusable}Camp` } }), /valid XML/);
    }
  }
});
