/**
 * The language a person chooses, and the texts an administrator replaces in
 * it (#1331). Spanish, because every other spec reads the English texts.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { adminPage, employeePage } from './helpers';

test.skip(({ browserName }) => browserName !== 'chromium', 'Nothing here depends on the engine');

test('a person reads the app in their language, with the words of the organization', async ({ browser }) => {
  const word = `Guardias ${Date.now().toString(36)}`;
  const person = await employeePage(browser);
  const entry = (name: string) => person.getByRole('navigation').getByRole('link', { name, exact: true });

  await expect(entry('My shifts')).toBeVisible();
  await person.getByRole('combobox', { name: 'Language' }).selectOption('es');
  await expect(entry('Mis turnos')).toBeVisible();
  await person.reload();
  await expect(entry('Mis turnos')).toBeVisible();

  const admin = await adminPage(browser);
  const openTexts = async () => {
    await admin.goto('/settings');
    await admin.getByRole('button', { name: 'Translations', exact: true }).click();
  };
  const row = admin.getByRole('row').filter({ hasText: 'es' }).filter({ has: admin.getByRole('button', { name: 'Remove' }) });
  try {
    await openTexts();
    await admin.getByRole('button', { name: 'Add override' }).click();
    await admin.getByLabel('Locale').selectOption('es');
    await admin.getByLabel('Translation key').fill('nav.myShifts');
    await admin.getByLabel('Translation value').fill(word);
    await admin.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(row).toBeVisible();

    await person.reload();
    await expect(entry(word)).toBeVisible();
  } finally {
    await openTexts();
    admin.once('dialog', (dialog) => dialog.accept());
    await row.getByRole('button', { name: 'Remove' }).click();
    await expect(row).toHaveCount(0);
  }

  await person.reload();
  await expect(entry('Mis turnos')).toBeVisible();
  await person.context().close();
  await admin.context().close();
});
