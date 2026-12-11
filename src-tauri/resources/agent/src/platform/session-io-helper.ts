import path from 'node:path';

/** Only the desktop supervisor supplies its own executable. Never select one from
 * PATH, a workspace, user preferences or an inherited environment variable. */
export function sessionIoHelper(): string | undefined {
  const index = process.argv.indexOf('--session-io-helper', 2);
  if (index < 0) return undefined;
  const helper = process.argv[index + 1];
  if (!helper || !path.isAbsolute(helper)) throw new Error('Недопустимый путь помощника сессий.');
  return helper;
}
