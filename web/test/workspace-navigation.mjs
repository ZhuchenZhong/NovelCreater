import { expect } from '@playwright/test';

const button = (scope, name) => scope.getByRole('button', { name, exact: true });

export async function chooseCatalogModel(page, label, id) {
  const trigger = page.getByRole('combobox', { name: label, exact: true });
  await trigger.click();
  const popup = page.getByRole('dialog', { name: label + '目录', exact: true });
  await popup.getByLabel('搜索模型', { exact: true }).fill(id);
  await popup.getByRole('option').filter({ has: page.getByText(id, { exact: true }) }).click();
  await expect(trigger).toContainText(id);
  await expect(popup).toBeHidden();
}

async function dismissDrawer(page) {
  const drawer = page.locator('.workspace-panel:popover-open');
  if (await drawer.isVisible()) await drawer.locator('.panel-dismiss').click();
}

export async function globalPage(page, label) {
  await dismissDrawer(page);
  await button(page.locator('.global-rail'), label).click();
}

export async function openProject(page, title, count) {
  await page.locator('.bookshelf, .topbar, .connections-page').first().waitFor();
  if (!await page.locator('.bookshelf').isVisible()) await globalPage(page, '我的小说');
  const list = page.locator('.shelf-list');
  const row = title == null ? list.locator('.shelf-row').first()
    : list.locator('.shelf-row').filter({ has: page.locator('.book-record').getByText(title, { exact: true }) });
  if (count !== undefined) await expect(row).toHaveAccessibleName(`${title} ${count} 章正式稿件`);
  await row.click();
  await page.locator('.document-tabbar').waitFor();
  if (title != null) await expect(page.locator('.breadcrumb')).toContainText(title);
}

export async function openNavigator(page) {
  await page.locator('.document-tabbar').waitFor();
  if (await page.locator('#agent-panel:popover-open').isVisible()) await dismissDrawer(page);
  const navigator = page.locator('#project-navigator');
  if (!await navigator.isVisible()) await button(page, '展开章节目录').click();
  await navigator.waitFor();
  return navigator;
}

export async function projectSection(page, label) {
  const nav = await openNavigator(page);
  if (label === '稿件') {
    await button(nav.locator('.navigator-tabs'), '稿件').click();
    await dismissDrawer(page);
    return;
  }
  const target = button(nav.locator('.navigator-body'), label);
  if (!await target.isVisible()) await button(nav.locator('.navigator-tabs'), '资料').click();
  await target.click();
}

export async function chooseChapter(page, number) {
  const nav = await openNavigator(page);
  if (!await nav.locator('.chapter-list').isVisible()) await button(nav, '稿件').click();
  await nav.locator('.chapter-list').getByRole('button', { name: new RegExp(`^第 ${number} 章`) }).click();
  await expect(page.locator('.document-tab')).toHaveText(`第 ${number} 章`);
}

export async function showAgent(page, view = 'agent') {
  if (await page.locator('#project-navigator:popover-open').isVisible()) await dismissDrawer(page);
  if (!await page.locator('#agent-panel').isVisible()) await button(page, '展开 Agent').click();
  await button(page.locator('.agent-header'), view === 'tasks' ? '任务控制' : 'Agent').click();
}

export async function openExport(page) {
  await dismissDrawer(page);
  if (!await page.locator('.export-menu[open]').isVisible()) await page.locator('.export-menu > summary').click();
}
