import { test, expect } from "@playwright/test";
import Database from "better-sqlite3";
import { writeFileSync } from "node:fs";
import { Kysely, SqliteDialect } from "kysely";
import { PluginStorageRepository } from "emdash";
import { resolveStorefrontAvailability } from "../../dist/features/storefront-availability/index.js";
import { openCard, openMediaPanel, openPanel, openProductPage, openProductPageTitled, readProductPage, setOnSale, uniqueIndexName } from "./product-page.mjs";

// A document load can finish while EmDash is still mounting the Settings blocks.
const waitForCatalog = page => expect(page.getByRole("heading", { name: "Catalog", exact: true })).toBeVisible({ timeout: 60_000 });

// Primary owner for transport/rendering: real workerd, host authorization and SQLite.
// Kernel unit tests cannot detect broken sandbox RPC, invalid Block Kit, or lost form state.
// No test-only production exports or alternate storage implementation.
test("fresh sandbox installation preserves the clerk workflow and storefront policy", async ({ page, request, browser }) => {
  const setup = await request.get("/_emdash/api/setup/dev-bypass");
  expect(setup.status()).toBe(200);
  const filename = process.env.COMMERCE_PROOF_DB.slice(5);
  const database = new Database(filename);
  const db = new Kysely({ dialect: new SqliteDialect({ database }) });
  const collection = (name) => new PluginStorageRepository(db, "dinkus-commerce", name, []);
  const raw = (name) => database.prepare("SELECT data FROM _plugin_storage WHERE plugin_id = ? AND collection = ?").all("dinkus-commerce", name).map(row => JSON.parse(row.data));
  const store = { catalog: collection("catalog_items"), prices: collection("catalog_prices"), manualAvailability: collection("catalog_manual_availability"),
    configurations: collection("store_inventory_configurations"), settings: collection("storefront_availability_settings"),
    backorderPolicies: collection("catalog_backorder_policies"), listing: collection("storefront_out_of_stock_listing") };
  const capture = async (name) => page.screenshot({ path: process.env.COMMERCE_PROOF_ARTIFACTS + "/" + name + ".png", animations: "disabled", fullPage: true });
  const adminPath = "/_emdash/admin/plugins/dinkus-commerce/";
  const endpoint = "/_emdash/api/plugins/dinkus-commerce/admin";
  let lastSave, lastSaveUrl, panel, panelEndpoint;
  // Product changes go through the Dinkus Commerce panel on the product page; Settings through the admin route.
  const save = async (scope = panel, url = panelEndpoint) => {
    const response = page.waitForResponse(r => r.url().split("?")[0].endsWith(url) && r.request().method() === "POST");
    await scope.getByRole("button", { name: "Save", exact: true }).click();
    const received = await response;
    expect(received.status()).toBe(200);
    lastSave = received.request().postDataJSON();
    lastSaveUrl = received.request().url();
    const body = await received.json();
    expect(body.success).toBe(true);
    return body.data;
  };
  try {
    const indexBefore = database.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(uniqueIndexName("skuKey"));
    // Drive EmDash's genuine maintenance once instead of waiting for its first timer tick.
    const maintenance = await request.post("/__proof/maintenance");
    expect(maintenance.status()).toBe(200);
    expect((await maintenance.json()).published).toEqual([]);
    await expect.poll(() => database.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(uniqueIndexName("skuKey")), { timeout: 90000 }).toBeTruthy();
    const indexAfter = database.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(uniqueIndexName("skuKey"));
    expect(indexAfter).toBeTruthy();
    console.log("fixture_schema_index=" + JSON.stringify({ before: Boolean(indexBefore), after: Boolean(indexAfter) }));
    const anonymous = await browser.newContext();
    const denial = await anonymous.request.post(new URL(endpoint, test.info().project.use.baseURL).href, { data: { type: "form_submit", action_id: "settings.save", values: { hideOutOfStock: true } }, headers: { "X-EmDash-Request": "1" } });
    expect([401, 403]).toContain(denial.status());
    expect(raw("storefront_out_of_stock_listing")).toHaveLength(0);
    // Only someone who may publish content can put a product on sale.
    const anonymousOnSale = await anonymous.request.post(new URL("/_emdash/api/plugins/dinkus-commerce/catalog-items/set-on-sale", test.info().project.use.baseURL).href, { data: { catalogItemId: "any", onSale: true }, headers: { "X-EmDash-Request": "1" } });
    expect([401, 403]).toContain(anonymousOnSale.status());
    await anonymous.close();

    await page.goto("/_emdash/api/auth/dev-bypass?redirect=" + adminPath + "settings");
    await page.getByRole("button", { name: "Get Started" }).click({ timeout: 90_000 });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // The Commerce pages sit in the Store sidebar folder; the Products page is gone.
    const folder = page.getByLabel("Admin navigation").getByRole("button", { name: "Store", exact: true });
    await expect(folder).toBeVisible();
    await expect(page.getByLabel("Admin navigation").getByRole("link", { name: "Commerce settings", exact: true })).toHaveCount(1);
    let opened = await openProductPage(page, "Red hat");
    ({ panel } = opened);
    panelEndpoint = opened.endpoint;
    const pageId = opened.id;
    await expect(panel.getByText("Save makes the product as a Draft.", { exact: true })).toBeVisible();
    await capture("product-page-unlinked");
    await panel.getByRole("textbox", { name: "SKU", exact: true }).fill("RED-HAT");
    const createResponse = page.waitForResponse(r => r.url().split("?")[0].endsWith(panelEndpoint) && r.request().method() === "POST");
    // The first Save makes the product (catalog-first-save-creates-20261031); the form's other fields stay as they were.
    await panel.getByRole("button", { name: "Save", exact: true }).click();
    const createdResponse = await createResponse;
    const createdBody = (await createdResponse.json()).data;
    expect(createdBody.toast).toEqual({ type: "success", message: "Draft made. Publish the page to sell it." });
    // Commerce keeps the link: the editor is never asked to change the page.
    expect(createdBody.patch).toBeUndefined();
    await expect(page.getByRole("dialog", { name: "Review proposed changes" })).toHaveCount(0);
    await expect(panel.getByRole("textbox", { name: "Regular", exact: true })).toHaveValue("");
    const created = raw("catalog_items").filter(row => row.recordKind === "catalog-item");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ name: "Red hat", sku: "RED-HAT", offSale: true, stockManagement: { mode: "unmanaged" } });
    const id = created[0].itemId;
    expect(raw("product_pages").find(row => row.entryId === pageId)?.catalogItemId).toBe(id);
    expect((await readProductPage(page.request, pageId)).data?.commerce_item_id ?? null).toBeNull();
    await expect(panel.getByText("Draft: publish to sell it", { exact: true })).toBeVisible();
    // A reload opens the product from Commerce's link, with nothing saved on the page.
    await page.reload();
    panel = await openPanel(page);
    await expect(panel.getByText("Draft: publish to sell it", { exact: true })).toBeVisible();
    const availability = () => resolveStorefrontAvailability(store, { catalogItemId: id }, { resolveProvider: async () => { throw new Error("Inventory must not be needed"); } });
    expect((await availability()).listable).toBe(false);
    const replay = await page.request.post(createdResponse.request().url(), { data: createdResponse.request().postDataJSON(), headers: { "X-EmDash-Request": "1" } });
    // A replay of the same press opens the same product; no second product is made.
    expect((await replay.json()).data?.toast?.type).toBe("success");
    expect(raw("catalog_items").filter(row => row.recordKind === "catalog-item")).toHaveLength(1);
    // The store's publish check sends the page alone; Commerce finds its product and puts it on sale.
    expect(await setOnSale(page.request, { entryId: pageId, onSale: true })).toEqual({ changed: true });
    expect(raw("catalog_items")[0]).not.toHaveProperty("offSale");
    // Another page naming this product is refused before any write, whichever way it asks.
    for (const body of [{ onSale: false }, { onSale: true }, { onSale: false, deleted: true }]) {
      const competing = await page.request.post("/_emdash/api/plugins/dinkus-commerce/catalog-items/set-on-sale", { data: { catalogItemId: id, entryId: "01COMPETINGPAGE000000000000", ...body }, headers: { "X-EmDash-Request": "1" } });
      const refusal = await competing.json();
      // A sandboxed route answers a refused call with 400; the reason names the conflict.
      expect(competing.status()).toBe(400);
      expect(JSON.stringify(refusal)).toContain("Another page sells this product");
    }
    expect(raw("catalog_items")[0]).not.toHaveProperty("offSale");
    // The product records the page that sells it; product_pages keeps the panel's note and the page's pointer.
    expect(raw("catalog_items")[0].pageId).toBe(pageId);
    expect(raw("product_pages").map(({ claim, ...row }) => row)).toEqual([{ entryId: pageId, catalogItemId: id }, { entryId: pageId, catalogItemId: id }]);
    await page.reload();
    panel = await openPanel(page);
    // Published but with no Regular price yet: off the shop, and the panel names the missing price.
    await expect(panel.getByText("Published: off the shop", { exact: true })).toBeVisible();
    await expect(panel.getByText("RED-HAT", { exact: true })).toBeVisible();
    await expect(panel.getByText("Add a Regular price to sell it", { exact: true })).toBeVisible();

    await expect(panel.getByText("Manage stock — Coming soon", { exact: true })).toBeVisible();
    await expect(panel.getByRole("switch", { name: /Manage stock/ })).toHaveCount(0);
    await expect(panel.locator('input[type="checkbox"][id="manage-stock"]')).toHaveCount(0);
    await expect(panel.locator('[data-action-id="manageStock"], [name="manageStock"]')).toHaveCount(0);
    await panel.getByText("Manage stock — Coming soon", { exact: true }).click();
    await page.keyboard.press("Space");
    await page.keyboard.press("Enter");
    expect(raw("catalog_items")[0].stockManagement).toEqual({ mode: "unmanaged" });
    await capture("manage-stock-coming-soon");

    await panel.getByRole("textbox", { name: "Regular", exact: true }).fill("12");
    await panel.getByRole("textbox", { name: "Sale", exact: true }).fill("10");
    await panel.getByRole("radio", { name: "Out of stock", exact: true }).check();
    expect((await save()).toast.type).toBe("success");
    await expect(panel.getByRole("textbox", { name: "Regular", exact: true })).toHaveValue("12.00");
    await expect(panel.getByText("On sale", { exact: true })).toBeVisible();
    await expect(panel.getByText("Add a Regular price to sell it", { exact: true })).toHaveCount(0);
    expect(lastSave.values).not.toHaveProperty("manageStock");
    expect(raw("catalog_items")[0].catalogData.items[raw("catalog_items")[0].itemId].price).toMatchObject({ regular: { currency: "USD", minor: "1200" }, sale: { currency: "USD", minor: "1000" } });
    // Shipping weight in ounces sits on the catalog item; a refused weight keeps the typing and the stored value.
    // Once opened, Shipping stays open through a refused save and its correction.
    const weightBox = async () => { await openCard(panel, "Shipping"); return panel.getByRole("textbox", { name: "Weight (oz)", exact: true }); };
    const saveWeight = async () => {
      const response = page.waitForResponse(r => r.url().split("?")[0].endsWith(panelEndpoint) && r.request().method() === "POST");
      await panel.getByRole("button", { name: "Save weight", exact: true }).click();
      return (await (await response).json()).data;
    };
    await (await weightBox()).fill("12.5");
    expect((await saveWeight()).toast.message).toBe("Weight saved");
    await expect((await weightBox())).toHaveValue("12.5");
    expect(raw("catalog_items")[0].catalogData.items[raw("catalog_items")[0].itemId].weightOz).toBe(12.5);
    await (await weightBox()).fill("heavy");
    expect((await saveWeight()).toast.type).toBe("error");
    await expect(panel.getByRole("button", { name: "Shipping", exact: true })).toHaveAttribute("aria-expanded", "true");
    await expect(panel.getByRole("textbox", { name: "Weight (oz)", exact: true })).toHaveValue("heavy");
    expect(raw("catalog_items")[0].catalogData.items[raw("catalog_items")[0].itemId].weightOz).toBe(12.5);
    await capture("product-weight-refused");
    await (await weightBox()).fill("12.5");
    expect((await saveWeight()).toast.type).toBe("success");
    expect(raw("catalog_items")[0].stockManagement).toEqual({ mode: "unmanaged" });
    // GTIN, MPN and Brand for shopping feeds: checked like the identifiers route, an empty box clears its field.
    const idBox = async (name) => { await openCard(panel, "Identifiers"); return panel.getByRole("textbox", { name, exact: true }); };
    const saveIds = async () => {
      const response = page.waitForResponse(r => r.url().split("?")[0].endsWith(panelEndpoint) && r.request().method() === "POST");
      await panel.getByRole("button", { name: "Save identifiers", exact: true }).click();
      return (await (await response).json()).data;
    };
    await (await idBox("GTIN")).fill("4006381 333931");
    await (await idBox("MPN")).fill("RH-1");
    await (await idBox("Brand")).fill("Smoky");
    expect((await saveIds()).toast.message).toBe("Identifiers saved");
    expect(raw("catalog_items")[0]).toMatchObject({ gtin: "4006381333931", mpn: "RH-1", brand: "Smoky" });
    await expect((await idBox("GTIN"))).toHaveValue("4006381333931");
    await (await idBox("GTIN")).fill("4006381333932");
    expect((await saveIds()).toast.type).toBe("error");
    // The refused form comes back with what was typed; the stored GTIN is unchanged.
    await expect((await idBox("GTIN"))).toHaveValue("4006381333932");
    expect(raw("catalog_items")[0].gtin).toBe("4006381333931");
    await (await idBox("GTIN")).fill("4006381333931");
    await (await idBox("Brand")).fill("");
    expect((await saveIds()).toast.type).toBe("success");
    expect(raw("catalog_items")[0]).not.toHaveProperty("brand");
    expect(raw("catalog_items")[0]).toMatchObject({ gtin: "4006381333931", mpn: "RH-1" });
    expect(await availability()).toMatchObject({ status: "out-of-stock", sellable: false, listable: true });
    await capture("price-stock-saved");

    for (const [regular, sale, error] of [["12.999", "10", "Enter a dollar amount"], ["12", "15", "Sale must be lower"]]) {
      await panel.getByRole("textbox", { name: "Regular", exact: true }).fill(regular);
      await panel.getByRole("textbox", { name: "Sale", exact: true }).fill(sale);
      const rejected = await save(); expect(rejected.toast.type).toBe("error"); expect(rejected.toast.message).toContain(error);
      await expect(panel.getByRole("textbox", { name: "Regular", exact: true })).toHaveValue(regular);
      await expect(panel.getByRole("textbox", { name: "Sale", exact: true })).toHaveValue(sale);
      expect(raw("catalog_items")[0].catalogData.items[raw("catalog_items")[0].itemId].price).toMatchObject({ regular: { minor: "1200" }, sale: { minor: "1000" } });
    }
    await capture("price-refused");
    await panel.getByRole("textbox", { name: "Regular", exact: true }).fill("12.00");
    await panel.getByRole("textbox", { name: "Sale", exact: true }).fill("10.00");
    await panel.getByRole("radio", { name: "In stock", exact: true }).check();
    expect((await save()).toast.type).toBe("success");
    expect(raw("catalog_items")[0].catalogData.items[raw("catalog_items")[0].itemId].availability.status).toBe("in-stock");
    expect(raw("catalog_items")[0].stockManagement).toEqual({ mode: "unmanaged" });
    const catalogBeforeEnable = JSON.stringify(raw("catalog_items"));
    const pricesBeforeEnable = JSON.stringify(raw("catalog_prices"));
    const claimsBeforeEnable = JSON.stringify(raw("managed_sku_claims"));
    const maliciousEnable = await page.request.post(lastSaveUrl, {
      data: { ...lastSave, values: { ...lastSave.values, manageStock: true } },
      headers: { "X-EmDash-Request": "1" },
    });
    const enableBody = await maliciousEnable.json();
    expect(enableBody.data.toast.type).toBe("error");
    expect(enableBody.data.toast.message).toContain("coming soon");
    expect(JSON.stringify(raw("catalog_items"))).toBe(catalogBeforeEnable);
    expect(JSON.stringify(raw("catalog_prices"))).toBe(pricesBeforeEnable);
    expect(JSON.stringify(raw("managed_sku_claims"))).toBe(claimsBeforeEnable);
    expect(raw("catalog_items")[0].stockManagement).toEqual({ mode: "unmanaged" });
    await capture("manage-stock-enable-refused");
    await page.reload();
    panel = await openPanel(page);
    await expect(panel.getByText("Manage stock — Coming soon", { exact: true })).toBeVisible();
    await expect(panel.getByRole("radio", { name: "In stock", exact: true })).toBeChecked();
    expect(raw("catalog_items")[0].stockManagement).toEqual({ mode: "unmanaged" });
    expect(raw("catalog_items")[0].catalogData.items[raw("catalog_items")[0].itemId].price).toMatchObject({ regular: { minor: "1200" }, sale: { minor: "1000" } });
    expect(raw("managed_sku_claims")).toHaveLength(0);
    await panel.getByRole("radio", { name: "Out of stock", exact: true }).check();
    expect((await save()).toast.type).toBe("success");
    expect(raw("catalog_items")[0].catalogData.items[raw("catalog_items")[0].itemId].availability.status).toBe("out-of-stock");

    await page.goto(adminPath + "settings");
    await waitForCatalog(page);
    await expect(page.getByRole("switch", { name: "Hide out-of-stock products", exact: true })).not.toBeChecked();
    await page.getByRole("switch", { name: "Hide out-of-stock products", exact: true }).check();
    expect((await save(page, endpoint)).toast.type).toBe("success");
    await page.reload();
    await waitForCatalog(page);
    await expect(page.getByRole("switch", { name: "Hide out-of-stock products", exact: true })).toBeChecked();
    expect((await availability()).listable).toBe(false);
    await capture("settings-catalog");
    await page.getByRole("switch", { name: "Hide out-of-stock products", exact: true }).uncheck();
    expect((await save(page, endpoint)).toast.type).toBe("success");
    expect((await availability()).listable).toBe(true);

    // The DinkusKit catalog switch starts on and leaves no field; off is stored and said on the public catalog;
    // a form drawn before the switch existed (no catalog value) keeps the owner's choice.
    const catalogSwitch = page.getByRole("switch", { name: "List my products in the DinkusKit catalog", exact: true });
    const publicCatalog = async () => (await (await page.request.get("/_emdash/api/plugins/dinkus-commerce/catalog/public")).json()).data;
    await expect(catalogSwitch).toBeChecked();
    expect(raw("storefront_out_of_stock_listing")[0]).not.toHaveProperty("offCatalog");
    expect(await publicCatalog()).not.toHaveProperty("offCatalog");
    await catalogSwitch.uncheck();
    expect((await save(page, endpoint)).toast.type).toBe("success");
    await page.reload();
    await waitForCatalog(page);
    await expect(catalogSwitch).not.toBeChecked();
    expect(raw("storefront_out_of_stock_listing")[0].offCatalog).toBe(true);
    expect((await publicCatalog()).offCatalog).toBe(true);
    const older = await page.request.post(new URL(endpoint, test.info().project.use.baseURL).href, { data: { type: "form_submit", action_id: "settings.save", values: { hideOutOfStock: false } }, headers: { "X-EmDash-Request": "1" } });
    expect(older.ok()).toBe(true);
    expect(raw("storefront_out_of_stock_listing")[0].offCatalog).toBe(true);
    await catalogSwitch.check();
    expect((await save(page, endpoint)).toast.type).toBe("success");
    expect(raw("storefront_out_of_stock_listing")[0]).not.toHaveProperty("offCatalog");
    expect(await publicCatalog()).not.toHaveProperty("offCatalog");

    // A second page cannot take a SKU another product holds; the panel keeps the typing.
    const another = await openProductPage(page, "Another hat");
    await another.panel.getByRole("textbox", { name: "SKU", exact: true }).fill("RED-HAT");
    await another.panel.getByRole("textbox", { name: "Regular", exact: true }).fill("7");
    await another.panel.getByRole("button", { name: "Save", exact: true }).click();
    await expect(another.panel.getByText("sku is already assigned to another catalog item", { exact: true }).first()).toBeVisible();
    await expect(another.panel.getByRole("textbox", { name: "SKU", exact: true })).toHaveValue("RED-HAT");
    await expect(another.panel.getByRole("textbox", { name: "Regular", exact: true })).toHaveValue("7");
    expect(raw("catalog_items").filter(row => row.recordKind === "catalog-item")).toHaveLength(1);
    await page.goto("/_emdash/admin/content/products/" + pageId);
    panel = await openPanel(page);
    // A real storage failure must not erase clerk inputs or remove retry controls.
    const refuseWrites = (collectionName) => {
      for (const event of ["INSERT", "UPDATE"]) database.exec(
        "CREATE TRIGGER proof_refuse_" + event + " BEFORE " + event + " ON _plugin_storage WHEN NEW.plugin_id='dinkus-commerce' AND NEW.collection='" + collectionName + "' BEGIN SELECT RAISE(ABORT, 'proof storage unavailable'); END"
      );
    };
    const allowWrites = () => {
      for (const event of ["INSERT", "UPDATE"]) database.exec("DROP TRIGGER IF EXISTS proof_refuse_" + event);
    };
    await panel.getByRole("textbox", { name: "Regular", exact: true }).fill("13.25");
    await panel.getByRole("textbox", { name: "Sale", exact: true }).fill("8.50");
    refuseWrites("catalog_items");
    try {
      expect((await save()).toast.message).toContain("Save outcome unknown");
      await expect(panel.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
      expect(raw("catalog_items")[0].catalogData.items[id].price).toMatchObject({ regular: { minor: "1200" }, sale: { minor: "1000" } });
      await capture("save-storage-refused");
    } finally { allowWrites(); }
    await page.reload();
    panel = await openPanel(page);
    await panel.getByRole("textbox", { name: "Regular", exact: true }).fill("13.25");
    await panel.getByRole("textbox", { name: "Sale", exact: true }).fill("8.50");
    expect((await save()).toast.type).toBe("success");
    await page.goto(adminPath + "settings");
    await waitForCatalog(page);
    await page.getByRole("switch", { name: "Hide out-of-stock products", exact: true }).check();
    refuseWrites("storefront_out_of_stock_listing");
    try {
      expect((await save(page, endpoint)).toast.message).toContain("out-of-stock listing update failed");
      await expect(page.getByRole("switch", { name: "Hide out-of-stock products", exact: true })).toBeChecked();
      expect(raw("storefront_out_of_stock_listing")[0].hideOutOfStock).toBe(false);
      await capture("settings-storage-refused");
    } finally { allowWrites(); }
    expect((await save(page, endpoint)).toast.type).toBe("success");
    await page.goto("/_emdash/admin/content/products/" + pageId);
    await page.setViewportSize({ width: 390, height: 844 });
    panel = await openPanel(page);
    await expect(panel.getByRole("textbox", { name: "Regular", exact: true })).toHaveValue("13.25");
    await capture("product-mobile");
    console.log("sandbox_proof=pass sidebar-folder panel make-sellable draft-patch on-sale create replay price-refusal coming-soon-disabled malicious-enable-refused settings anonymous-denial unmanaged-without-Inventory; DB=" + filename);
  } finally { await db.destroy(); }
});

// Product media: a clerk chooses images from the Media Library through the
// Commerce-rendered chooser (Block Kit 1.6.0 renders no media_picker on plugin
// pages); the public catalog carries media ids and alt read live; the
// server-rendered storefront resolves public URLs and srcset through EmDash.
test("clerk sets product images from the Media Library and the storefront renders them", async ({ page, request, browser }) => {
  const { solidPng } = await import("./png.mjs");
  const filename = process.env.COMMERCE_PROOF_DB.slice(5);
  const database = new Database(filename);
  const raw = (name) => database.prepare("SELECT data FROM _plugin_storage WHERE plugin_id = ? AND collection = ?").all("dinkus-commerce", name).map(row => JSON.parse(row.data));
  const capture = async (name) => page.screenshot({ path: process.env.COMMERCE_PROOF_ARTIFACTS + "/" + name + ".png", animations: "disabled", fullPage: true });
  const adminPath = "/_emdash/admin/plugins/dinkus-commerce/";
  const endpoint = "/_emdash/api/plugins/dinkus-commerce/admin";
  let panel, panelEndpoint;
  // Product images are chosen in the product page's Product image & gallery panel; the placeholder on Commerce settings.
  const interact = async (name, scope = panel, url = panelEndpoint) => {
    const response = page.waitForResponse(r => r.url().split("?")[0].endsWith(url) && r.request().method() === "POST");
    await scope.getByRole("button", { name, exact: true }).click();
    const body = await (await response).json();
    expect(body.success).toBe(true);
    return body.data;
  };
  try {
    await page.goto("/_emdash/api/auth/dev-bypass?redirect=" + adminPath + "settings");
    const started = page.getByRole("button", { name: "Get Started" });
    if (await started.count()) await started.click();
    const upload = async (name, colour, fields = {}) => {
      const response = await page.request.post("/_emdash/api/media", {
        multipart: { file: { name, mimeType: "image/png", buffer: solidPng(640, 480, colour) }, ...fields },
        headers: { "X-EmDash-Request": "1" },
      });
      expect(response.status()).toBe(201);
      return (await response.json()).data.item;
    };
    const front = await upload("red-hat-front.png", [200, 30, 30], { alt: "Red hat, front" });
    const side = await upload("red-hat-side.png", [30, 120, 200]);
    const back = await upload("red-hat-back.png", [30, 160, 60], { caption: "Back view" });
    const placeholder = await upload("store-placeholder.png", [120, 120, 120]);
    expect(front.storageKey.split(".")[0]).not.toBe(front.id);

    ({ panel, endpoint: panelEndpoint } = await openProductPageTitled(page, "Red hat"));
    // The first spec leaves Hide out-of-stock on and Red hat out of stock; make it listable again.
    await panel.getByRole("radio", { name: "In stock", exact: true }).check();
    expect((await interact("Save")).toast.type).toBe("success");
    // Pictures live in their own panel; the Dinkus Commerce panel has none.
    await expect(panel.getByRole("button", { name: "Choose image", exact: true })).toHaveCount(0);
    panel = await openMediaPanel(page);
    panelEndpoint = panelEndpoint.replace(/\/panel\/product$/, "/panel/product-media");
    await expect(panel.getByText("No image", { exact: true })).toBeVisible();
    await expect(panel.getByText("Gallery (0 of 8)", { exact: true })).toBeVisible();
    expect((await interact("Choose image")).blocks[0].text).toBe("Choose an image");
    await expect(panel.getByRole("heading", { name: "Choose an image" })).toBeVisible();
    await expect(panel.getByRole("img", { name: "Red hat, front" })).toBeVisible();
    await capture("media-chooser");
    expect((await interact("Use red-hat-front.png")).toast.message).toBe("Image saved");
    expect(raw("catalog_media")[0]).toMatchObject({ recordKind: "catalog-media", image: { mediaId: front.id }, gallery: [] });
    await expect(panel.getByRole("img", { name: "Red hat, front" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Change image", exact: true })).toBeVisible();
    await capture("product-image-chosen");

    await interact("Add to gallery");
    expect((await interact("Use red-hat-side.png")).toast.message).toBe("Added to gallery");
    await interact("Add to gallery");
    expect((await interact("Use red-hat-back.png")).toast.message).toBe("Added to gallery");
    await expect(panel.getByText("Gallery (2 of 8)", { exact: true })).toBeVisible();
    expect(raw("catalog_media")[0].gallery).toEqual([{ mediaId: side.id }, { mediaId: back.id }]);
    await interact("Add to gallery");
    const duplicate = await interact("Use red-hat-side.png");
    expect(duplicate.toast.type).toBe("error");
    expect(duplicate.toast.message).toContain("already in the gallery");
    expect(raw("catalog_media")[0].gallery).toEqual([{ mediaId: side.id }, { mediaId: back.id }]);
    await expect(panel.getByText("That image is already in the gallery", { exact: true }).first()).toBeVisible();
    await expect(panel.getByText("Gallery (2 of 8)", { exact: true })).toBeVisible();
    await capture("product-gallery");
    expect((await interact("Move image 2 up")).toast.message).toBe("Gallery reordered");
    expect(raw("catalog_media")[0].gallery).toEqual([{ mediaId: back.id }, { mediaId: side.id }]);
    expect((await interact("Remove image 1")).toast.message).toBe("Image removed");
    expect(raw("catalog_media")[0].gallery).toEqual([{ mediaId: side.id }]);
    expect(raw("catalog_items")[0].catalogData.items[raw("catalog_items")[0].itemId].price).toMatchObject({ regular: { minor: "1325" }, sale: { minor: "850" } });
    await page.reload();
    panel = await openMediaPanel(page);
    await expect(panel.getByRole("img", { name: "Red hat, front" })).toBeVisible();
    await expect(panel.getByText("Gallery (1 of 8)", { exact: true })).toBeVisible();

    await page.goto(adminPath + "settings");
    await waitForCatalog(page);
    await expect(page.getByRole("heading", { name: "Placeholder image" })).toBeVisible();
    await interact("Choose placeholder", page, endpoint);
    await expect(page.getByRole("heading", { name: "Choose a placeholder image" })).toBeVisible();
    expect((await interact("Use store-placeholder.png", page, endpoint)).toast.message).toBe("Placeholder saved");
    expect(raw("storefront_placeholder_image")[0].image).toEqual({ mediaId: placeholder.id });
    await expect(page.getByRole("button", { name: "Remove placeholder", exact: true })).toBeVisible();
    await capture("settings-placeholder");

    const bluePage = await openProductPage(page, "Blue hat");
    ({ panel, endpoint: panelEndpoint } = bluePage);
    await panel.getByRole("textbox", { name: "SKU", exact: true }).fill("BLUE-HAT");
    expect((await interact("Save")).toast.message).toBe("Draft made. Publish the page to sell it.");
    const blueId = raw("catalog_items").find((row) => row.sku === "BLUE-HAT").itemId;
    expect(raw("product_pages").find((row) => row.entryId === bluePage.id)?.catalogItemId).toBe(blueId);
    await panel.getByRole("textbox", { name: "Regular", exact: true }).fill("5");
    expect((await interact("Save")).toast.type).toBe("success");
    // A Draft stays off the shop until the store's publish check puts it on sale.
    const publicCatalog = async () => (await (await page.request.get("/_emdash/api/plugins/dinkus-commerce/catalog/public")).json()).data;
    expect((await publicCatalog()).products.some((product) => product.sku === "BLUE-HAT")).toBe(false);
    await setOnSale(page.request, { catalogItemId: blueId, entryId: bluePage.id, onSale: true });

    const shopper = await browser.newContext();
    const catalog = (await (await shopper.request.get(new URL("/_emdash/api/plugins/dinkus-commerce/catalog/public", test.info().project.use.baseURL).href)).json()).data;
    const red = catalog.products.find((product) => product.sku === "RED-HAT");
    const blue = catalog.products.find((product) => product.sku === "BLUE-HAT");
    expect(red.image).toEqual({ id: front.id, alt: "Red hat, front", width: 640, height: 480, placeholder: false });
    expect(red.gallery).toEqual([{ id: side.id, alt: "Red hat", width: 640, height: 480, placeholder: false }]);
    expect(blue.image).toEqual({ id: placeholder.id, alt: "Blue hat", width: 640, height: 480, placeholder: true });
    expect(blue.gallery).toEqual([]);
    expect(JSON.stringify(catalog)).not.toContain("/_emdash/api/media/asset/");
    writeFileSync(process.env.COMMERCE_PROOF_ARTIFACTS + "/public-catalog-media.json", JSON.stringify(catalog, null, 2));

    const storefront = await shopper.newPage();
    await storefront.goto("/");
    const hero = storefront.locator('li[data-product="RED-HAT"] img').first();
    await expect(hero).toHaveAttribute("alt", "Red hat, front");
    const src = await hero.getAttribute("src");
    const srcset = await hero.getAttribute("srcset");
    expect(src).toContain("/_emdash/api/media/file/" + front.storageKey);
    expect(srcset).toContain("/_image?href=");
    expect(srcset).toContain(" 300w");
    expect(srcset).toContain(" 600w");
    expect(srcset).not.toContain("1200w");
    const candidate = srcset.split(",")[0].trim().split(" ")[0];
    const transformed = await shopper.request.get(new URL(candidate, test.info().project.use.baseURL).href);
    expect(transformed.status()).toBe(200);
    expect(transformed.headers()["content-type"]).toContain("image/webp");
    await expect(storefront.locator('li[data-product="RED-HAT"] .gallery img')).toHaveCount(1);
    await expect(storefront.locator('li[data-product="BLUE-HAT"] img[data-placeholder="true"]')).toHaveAttribute("alt", "Blue hat");
    await expect.poll(() => hero.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);
    const chosen = await hero.evaluate((img) => img.currentSrc);
    expect(chosen).toContain("/_image?href=");
    await storefront.screenshot({ path: process.env.COMMERCE_PROOF_ARTIFACTS + "/storefront-images.png", animations: "disabled", fullPage: true });
    await shopper.close();

    // Delete permanently: the store's publish check reports the page gone, and Commerce deletes its product with the
    // product's own rows, so the SKU is free; the other product is untouched (catalog-permanent-delete-20261122).
    const own = (itemId = blueId) => ["catalog_prices", "catalog_manual_availability", "catalog_backorder_policies", "catalog_media", "product_feed_eligibility"]
      .flatMap((name) => database.prepare("SELECT collection, id FROM _plugin_storage WHERE plugin_id = 'dinkus-commerce' AND collection = ? AND id = ?").all(name, itemId));
    const redItem = raw("catalog_items").find((row) => row.sku === "RED-HAT"), redRows = own(redItem.itemId);
    expect(redRows.length).toBeGreaterThan(0);
    // The Blue hat's page asking to delete the Red hat, which another page sells, is refused and deletes nothing.
    const competing = await page.request.post("/_emdash/api/plugins/dinkus-commerce/catalog-items/set-on-sale", { data: { catalogItemId: redItem.itemId, entryId: bluePage.id, onSale: false, deleted: true }, headers: { "X-EmDash-Request": "1" } });
    expect(competing.status()).toBe(400);
    expect(JSON.stringify(await competing.json())).toContain("Another page sells this product");
    expect([raw("catalog_items").find((row) => row.sku === "RED-HAT"), own(redItem.itemId)]).toEqual([redItem, redRows]);
    // A store upgraded from 0.8.0 still has the Blue hat's older rows in their own collections; they go too.
    const legacy = { catalog_prices: { recordKind: "catalog-price", regular: { currency: "USD", minor: "500" } }, catalog_manual_availability: { recordKind: "catalog-manual-availability", status: "in-stock" },
      catalog_backorder_policies: { recordKind: "catalog-backorder-policy", allowed: false }, catalog_media: { recordKind: "catalog-media", gallery: [] }, product_feed_eligibility: { recordKind: "product-feed-eligibility", channels: [] } };
    for (const [name, row] of Object.entries(legacy)) database.prepare("INSERT OR IGNORE INTO _plugin_storage (plugin_id, collection, id, data) VALUES ('dinkus-commerce', ?, ?, ?)")
      .run(name, blueId, JSON.stringify({ ...row, recordId: blueId, catalogItemId: blueId }));
    const beforeDelete = own();
    expect(beforeDelete).toHaveLength(5);
    expect(await setOnSale(page.request, { entryId: bluePage.id, onSale: false, deleted: true })).toEqual({ changed: true });
    expect(raw("catalog_items").some((row) => row.itemId === blueId || row.sku === "BLUE-HAT")).toBe(false);
    expect(own()).toEqual([]);
    expect([raw("catalog_items").find((row) => row.sku === "RED-HAT"), own(redItem.itemId)]).toEqual([redItem, redRows]);
    writeFileSync(process.env.COMMERCE_PROOF_ARTIFACTS + "/permanent-delete-storage.json", JSON.stringify({
      competingPageRefused: { status: competing.status(), redItemUnchanged: true, redRows },
      blueRowsBefore: beforeDelete, blueRowsAfter: own(), blueItemAfter: raw("catalog_items").find((row) => row.itemId === blueId) ?? null,
      blueLinksAfter: raw("product_pages").filter((row) => row.entryId === bluePage.id),
    }, null, 2));
    const after = await browser.newContext();
    const shopAfter = await after.newPage();
    await shopAfter.goto("/");
    await expect(shopAfter.locator('li[data-product="RED-HAT"]')).toHaveCount(1);
    await expect(shopAfter.locator('li[data-product="BLUE-HAT"]')).toHaveCount(0);
    await shopAfter.screenshot({ path: process.env.COMMERCE_PROOF_ARTIFACTS + "/storefront-after-permanent-delete.png", animations: "disabled", fullPage: true });
    await after.close();
    expect(raw("product_pages").some((row) => row.entryId === bluePage.id)).toBe(false);
    expect(raw("catalog_items").some((row) => row.sku === "RED-HAT")).toBe(true);
    expect((await publicCatalog()).products.some((product) => product.sku === "BLUE-HAT")).toBe(false);
    // A late publish check for the deleted page finds no product to sell.
    const late = await page.request.post("/_emdash/api/plugins/dinkus-commerce/catalog-items/set-on-sale", { data: { entryId: bluePage.id, onSale: true }, headers: { "X-EmDash-Request": "1" } });
    expect(late.status()).toBe(400);
    expect(JSON.stringify(await late.json())).toContain("Product not found");
    console.log("media_proof=pass chooser gallery-reorder placeholder public-ids storefront-srcset; DB=" + filename);
  } finally { database.close(); }
});
