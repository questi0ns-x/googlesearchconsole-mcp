import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** Package version, read from package.json next to src/ or dist/. */
export const VERSION: string = (require('../package.json') as { version: string }).version;
