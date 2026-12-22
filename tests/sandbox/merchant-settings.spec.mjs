import { test, expect } from "@playwright/test";
test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus) {
    await page.screenshot({ path: process.env.COMMERCE_SETTINGS_ARTIFACTS + "/" + info.project.name + "-failure.png", animations: "disabled" });
  }
});
const headers = { "X-EmDash-Request": "1" };
test("merchant settings persist independently and reject stale or unauthorized writes", async ({ page, request, browser }, info) => {
  page.on("pageerror", error => console.log("Browser script error:", error.message.slice(0, 500)));
  const endpoint = "/_emdash/api/plugins/dinkus-commerce/admin";
  const adminPath = "/_emdash/admin/plugins/dinkus-commerce/settings";
  expect((await request.get("/_emdash/api/setup/dev-bypass")).status()).toBe(200);
  await page.goto("/_emdash/api/auth/dev-bypass?redirect=" + adminPath);
  const getStarted = page.getByRole("button", { name: "Get Started", exact: true });
  await getStarted.click({ timeout: 90000 });
  const store = page.getByRole("textbox", { name: "Store country (ISO alpha-2 code)", exact: true });
  const shipping = page.getByRole("textbox", { name: "Allowed physical shipping destinations (comma-separated codes)", exact: true });
  const phone = page.getByRole("switch", { name: /Require a phone number/ });
  // A document reload can finish before the EmDash app and Block Kit form mount.
  // Use the same bounded readiness window as the initial load, then assert saved values.
  const reloadSettings = async () => {
    await page.reload();
    await expect(store).toBeVisible({ timeout: 60000 });
  };
  const save = async () => {
    const wait = page.waitForResponse(r => r.url().endsWith(endpoint) && r.request().method() === "POST");
    await page.getByRole("button", { name: "Save merchant settings", exact: true }).click();
    const response = await wait;
    expect(response.status()).toBe(200);
    const result = await response.json();
    expect(result.success).toBe(true);
    return { body: result.data, input: response.request().postDataJSON() };
  };
  const capture = name => page.screenshot({ path: process.env.COMMERCE_SETTINGS_ARTIFACTS + "/" + info.project.name + "-" + name + ".png", fullPage: true });
  await expect(store).toHaveValue("", { timeout: 60000 });
  await expect(phone).not.toBeChecked();
  await expect(page.getByText("Checkout refuses a physical delivery outside your shipping destinations.", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: /selling/i })).toHaveCount(0);
  await capture("unconfigured");
  await phone.check();
  await save();
  await reloadSettings();
  await expect(store).toHaveValue("");
  await expect(phone).toBeChecked();
  // While one tab finishes country setup, another can still be editing the
  // phone-only form that was valid before a country had been selected.
  const other = await page.context().newPage();
  await other.goto(adminPath);
  const otherStore = other.getByRole("textbox", { name: "Store country (ISO alpha-2 code)", exact: true });
  await expect(otherStore).toHaveValue("", { timeout: 60000 });
  const otherPhone = other.getByRole("switch", { name: /Require a phone number/ });
  await otherPhone.uncheck();
  await store.fill("ca");
  await save();
  await expect(store).toHaveValue("CA");
  await expect(shipping).toHaveValue("CA");
  const staleSave = other.waitForResponse(r => r.url().endsWith(endpoint) && r.request().method() === "POST");
  await other.getByRole("button", { name: "Save merchant settings", exact: true }).click();
  expect((await staleSave).status()).toBe(200);
  const reloadSaved = other.getByRole("button", { name: "Reload saved settings", exact: true });
  await expect(other.getByText(/settings changed elsewhere/i)).toBeVisible();
  await expect(otherStore).toHaveValue("");
  await expect(otherPhone).not.toBeChecked();
  await reloadSaved.focus();
  await reloadSaved.press("Enter");
  await expect(otherStore).toHaveValue("CA");
  await expect(otherPhone).toBeChecked();
  await other.close();
  await shipping.fill("GB");
  const stale = (await save()).input;
  await store.fill("GB");
  await save();
  await expect(shipping).toHaveValue("GB");
  await phone.uncheck();
  await save();
  await reloadSettings();
  await expect(phone).not.toBeChecked();
  await expect(store).toHaveValue("GB");
  await expect(shipping).toHaveValue("GB");
  await capture("saved");
  const replay = await page.request.post(endpoint, { data: { ...stale, values: { ...stale.values, storeCountry: "AU", requirePhoneNumber: true } }, headers });
  const refusal = await replay.json();
  expect(refusal.data.blocks.some(b => b.type === "banner" && b.variant === "error")).toBe(true);
  const retained = refusal.data.blocks.find(b => b.type === "form" && b.block_id.startsWith("merchant-store-settings:"));
  expect(retained.block_id).toBe(stale.block_id);
  await reloadSettings();
  await expect(store).toHaveValue("GB");
  await expect(phone).not.toBeChecked();
  await store.fill("ZZ");
  await save();
  await expect(store).toHaveValue("ZZ");
  await expect(page.getByText(/not a recognized country code/).first()).toBeVisible();
  await capture("invalid-input");
  const anonymous = await browser.newContext();
  const denied = await anonymous.request.post(new URL(endpoint, info.project.use.baseURL).href, { data: stale, headers });
  expect([401, 403]).toContain(denied.status());
  await anonymous.close();
  await reloadSettings();
  await expect(store).toHaveValue("GB");
  // The shipping rate is the store's own: the page offers no connection to anywhere, and the saved rate survives a reload.
  await expect(page.getByRole("button", { name: /connect/i })).toHaveCount(0);
  const rate = Object.fromEntries([["name", "Name"], ["amount", "Flat rate in US dollars (0 ships free)"], ["over", "Free over this amount in US dollars (optional)"]]
    .map(([key, label]) => [key, page.getByRole("textbox", { name: label, exact: true })]));
  const saveRate = async () => {
    const wait = page.waitForResponse(r => r.url().endsWith(endpoint) && r.request().method() === "POST");
    await page.getByRole("button", { name: "Save shipping rate", exact: true }).click();
    expect((await wait).status()).toBe(200);
  };
  await expect(page.getByText("Not set. Shoppers cannot check out products you ship until you save a rate.", { exact: true })).toBeVisible();
  await rate.name.fill("Standard shipping");
  await rate.amount.fill("five");
  await saveRate();
  await expect(page.getByText("Rate: enter a dollar amount like 5 or 5.50.").first()).toBeVisible();
  await expect(rate.amount).toHaveValue("five");
  await rate.amount.fill("5.50");
  await rate.over.fill("50");
  await saveRate();
  await expect(page.getByText("Standard shipping: $5.50, free over $50.00.", { exact: true })).toBeVisible();
  await reloadSettings();
  await expect(rate.name).toHaveValue("Standard shipping");
  await expect(rate.amount).toHaveValue("5.50");
  await expect(rate.over).toHaveValue("50.00");
  await expect(store).toHaveValue("GB");
  await capture("shipping-rate");
  if (process.env.COMMERCE_SETTINGS_CONTROLLED_FAILURE === "1") expect("synthetic controlled failure").toBe("pass");
  // Native and Registry installs show the same Commerce settings page.
  await expect(page.getByRole("switch", { name: "Hide out-of-stock products", exact: true })).toBeVisible();
});
