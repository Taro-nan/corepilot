import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const cost = { N: 16384, r: 8, p: 1 };
const format = 'scrypt$16384$8$1$';
const hashBytes = 64;

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, hashBytes, cost, (error, key) => error ? reject(error) : resolve(key));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return format + salt.toString('hex') + '$' + key.toString('hex');
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const parts = /^scrypt\$16384\$8\$1\$([a-f0-9]{32})\$([a-f0-9]{128})$/.exec(hash);
  if (!parts) return false;
  return timingSafeEqual(await derive(password, Buffer.from(parts[1], 'hex')), Buffer.from(parts[2], 'hex'));
}
