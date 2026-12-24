/**
 * The kiosk module: a shared tablet registered in the settings, and a geofence
 * that refuses a clock-in from elsewhere.
 *
 * @author Luca Ostinelli
 */

import { expect, test } from '@playwright/test';
import { adminPage, apiLogin, rowsOf } from './helpers';

test('a person clocks in on a shared tablet, and from their own device only inside the geofence', async ({
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Nothing here depends on the engine');
  const admin = await adminPage(browser);
  const unique = Date.now();
  const department = `Kiosk ${unique}`;
  const account = { email: `kiosk-${unique}@example.invalid`, password: 'e2e-password-1' };
  const idOf = async (path: string, name: string) =>
    (await rowsOf<{ id: number; name: string }>(admin, path)).find((row) => row.name === name)!.id;
  const orgUnitId = await idOf('org/units', 'Surgery');

  const createdDepartment = await admin.request.post('/api/v1/departments', { data: { name: department, orgUnitId } });
  expect(createdDepartment.status()).toBe(201);
  const createdPerson = await admin.request.post('/api/v1/employees', {
    data: {
      ...account,
      firstName: 'Tablet',
      lastName: 'User',
      employeeId: `K${unique}`,
      departmentIds: [(await createdDepartment.json()).data.id],
      roleIds: [await idOf('roles', 'Employee')],
    },
  });
  expect(createdPerson.status()).toBe(201);

  await admin.goto('/settings');
  await admin.getByRole('button', { name: 'Geofences' }).click();
  await admin.getByLabel('Department', { exact: true }).selectOption(department);
  await admin.getByRole('button', { name: 'New Geofence' }).click();
  await admin.getByLabel('Name', { exact: true }).fill('Around the hospital');
  for (const [i, [latitude, longitude]] of [['44', '8'], ['46', '8'], ['45', '11']].entries()) {
    await admin.getByPlaceholder('Latitude').nth(i).fill(latitude);
    await admin.getByPlaceholder('Longitude').nth(i).fill(longitude);
  }
  await admin.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(admin.getByRole('row', { name: /Around the hospital 3 Active/ })).toBeVisible();

  await admin.getByRole('button', { name: 'Kiosk Devices' }).click();
  await admin.getByLabel('Department', { exact: true }).selectOption(department);
  await admin.getByPlaceholder(/^Device name/).fill('Entrance tablet');
  await admin.getByRole('button', { name: 'Add Device' }).click();
  await expect(admin.getByRole('row', { name: /Entrance tablet Active Never/ })).toBeVisible();
  const token = await admin.getByRole('alert').getByRole('textbox').inputValue();

  // Nobody is signed in on the tablet, and it sends no position: the geofence does not apply to it.
  const tablet = await (await browser.newContext()).newPage();
  await tablet.goto('/kiosk');
  await tablet.getByPlaceholder('Device token').fill(token);
  await tablet.getByRole('button', { name: 'Save Device' }).click();
  await tablet.getByPlaceholder('Employee ID').fill(`K${unique}`);
  await tablet.getByRole('button', { name: 'Punch' }).click();
  await expect(tablet.getByText('Tablet User: clocked in successfully.')).toBeVisible();

  const context = await browser.newContext({
    permissions: ['geolocation'],
    geolocation: { latitude: 10, longitude: 10 },
  });
  const person = await context.newPage();
  expect((await apiLogin(person.request, account)).status()).toBe(200);
  await person.goto('/attendance');
  await person.getByRole('button', { name: 'Clock out' }).click();
  await person.getByRole('button', { name: 'Clock in' }).click();
  await expect(person.getByText('Clock-in location is outside the allowed area for your department.')).toBeVisible();
  await expect(person.getByRole('button', { name: 'Clock in' })).toBeVisible();

  await context.setGeolocation({ latitude: 45, longitude: 9 });
  await person.getByRole('button', { name: 'Clock in' }).click();
  await expect(person.getByRole('button', { name: 'Clock out' })).toBeVisible();
});
