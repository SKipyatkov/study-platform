import {randomBytes} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';

export const passwordFile = 'data/demo-password.txt';

export function localPassword() {
  mkdirSync('data', {recursive:true, mode:0o700});
  try {
    writeFileSync(passwordFile, randomBytes(18).toString('base64url') + '\n', {flag:'wx', mode:0o600});
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const value = readFileSync(passwordFile, 'utf8').trim();
  if (value.length < 12) throw new Error('Проверьте файл ' + passwordFile);
  return value;
}
