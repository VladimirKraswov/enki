// Opt-in: isolated Chromium password-manager and autofill regression. Uses
// Playwright's mock keychain ONLY in the fixture, never the owner's keychain.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
const [runtime, binaries] = process.argv.slice(2);
assert(runtime && binaries, 'Pass installed runtime path and browser binary cache');
process.env.PLAYWRIGHT_BROWSERS_PATH = resolve(binaries);
const { chromium } = createRequire(resolve(runtime, 'package.json'))('playwright');
const root = await mkdtemp(join(tmpdir(), 'enki-autofill-fixture-'));
const fixture = createServer((_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end('<!doctype html><title>Login fixture</title><form method="post"><input name="username" autocomplete="username"><input type="password" name="password" autocomplete="current-password"><button>Sign in</button></form>');
});
await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${fixture.address().port}`;
const launch = profile => chromium.launchPersistentContext(profile, { channel:'chromium', locale:'en-US', chromiumSandbox:true, ignoreDefaultArgs:['--enable-automation'] });
const user = 'enki_fixture_account';
const password = 'Synthetic-Only-476!';
let ctx;
try {
  ctx = await launch(join(root,'personal'));
  ctx.setDefaultTimeout(3500);
  const page = ctx.pages()[0];
  await page.goto('chrome://password-manager/passwords');
  await page.getByRole('button', {name:/^(Add|Добавить)$/}).click({timeout:6000});
  const dialog = page.getByRole('dialog');
  await page.locator("input[placeholder='example.com']").fill(url);
  await page.getByRole('textbox', {name:/^(Username|Имя пользователя)$/}).fill(user);
  await page.locator('input[type=password]').fill(password);
  await page.getByRole('button', {name:/^(Save|Сохранить)$/}).click();
  await dialog.waitFor({state:'hidden',timeout:5000});
  await page.getByText('127.0.0.1', {exact:false}).first().waitFor({timeout:5000});
  await ctx.close();
  ctx = await launch(join(root,'personal'));
  const login = ctx.pages()[0];
  await login.goto(url);
  // Chrome withholds a password from the page script until a user gesture.
  await login.locator('input[name=username]').click();
  await login.waitForFunction(({user,password}) => document.querySelector('[name=username]').value === user && document.querySelector('[name=password]').value === password, {user,password}, {timeout:6000});
  await ctx.close();
  ctx = await launch(join(root,'agent'));
  const separate = ctx.pages()[0];
  await separate.goto(url);
  await separate.locator('input[name=username]').click();
  assert.equal(await separate.locator('input[name=password]').inputValue(), '');
  console.log('Chromium manager: synthetic login persisted, autofilled after restart, absent from separate profile');
} finally {
  await ctx?.close();
  fixture.closeAllConnections();
  await new Promise(resolve => fixture.close(resolve));
  await rm(root, {recursive:true,force:true});
}
