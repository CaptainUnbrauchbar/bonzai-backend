// Creates `.env` from `.env.example` with three random tokens, for a first start on a development machine.
// Never overwrites an existing `.env`.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const target = new URL('../.env', import.meta.url);
if (existsSync(target)) {
  console.error('.env exists already; it is left untouched.');
  process.exit(1);
}

const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
const content = example.replace(
  /^(ADMIN_TOKEN|PANEL_TOKEN|SLICER_TOKEN)=$/gm,
  (_line, name) => `${name}=${randomBytes(32).toString('base64url')}`,
);

writeFileSync(target, content, { mode: 0o600 });
console.log('.env created with MOCK_HARDWARE=true and three random tokens. It is not committed.');
