// Removes the build output. A Node script instead of `rm -rf` so it runs on Windows and on the Debian server alike.
import { rmSync } from 'node:fs';

rmSync(new URL('../dist', import.meta.url), { recursive: true, force: true });
