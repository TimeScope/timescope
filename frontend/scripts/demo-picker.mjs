/** Select the requested demo in the thumbnail strip. */
export async function revealDemo(page, id) {
  const picker = page.locator(".demo-picker");
  const selected = picker.locator(`.demo-preview[data-demo-id="${id}"]`);
  await picker.waitFor();
  if (await selected.count() === 0)
    await picker.locator(`[data-demo-thumbnail="${id}"]`).click();
  await selected.waitFor();
  return selected;
}
