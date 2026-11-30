import path from 'path';

import { execFileSync } from 'child_process';

it('applies the P-22 and Gusto migrations idempotently and preserves historical files and review status', () => {
  execFileSync(
    process.execPath,
    [path.resolve(__dirname, '../../scripts/verify-p22-migration.cjs')],
    { stdio: 'pipe' }
  );
}, 60000);
