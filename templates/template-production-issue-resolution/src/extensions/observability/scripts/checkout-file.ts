/**
 * Read diagnostic evidence or apply an authorized edit in the isolated
 * sandbox that Mastra Factory creates for the session.
 */
import { createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import { posix as path } from 'node:path';
import { checkoutFileLimit } from '../../../core/contracts/checkout-contracts.ts';
import { checkoutPage } from '../../../helpers/checkout-page.ts';
import { validateCheckoutPaths } from '../checkout-boundary.ts';

const [root, app, file, operation, encodedContent, offsetArg, expectedContentId, contentKey] = process.argv.slice(2);
const checked = validateCheckoutPaths(root, app, [file]);
const target = checked.files[0];
if (operation === 'write') {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  validateCheckoutPaths(root, app, [file]);
  fs.writeFileSync(target, Buffer.from(encodedContent, 'base64'), { flag: 'w' });
} else {
  const stat = fs.statSync(target);
  if (!stat.isFile() || stat.size > checkoutFileLimit) throw new Error('File unavailable');
  const source = fs.readFileSync(target);
  // Bind pages to the original bytes while keeping the identifier opaque for redacted files.
  const contentId = createHmac('sha256', contentKey).update(source).digest('hex');
  process.stdout.write(
    JSON.stringify(checkoutPage(source.toString('utf8'), Number(offsetArg ?? 0), expectedContentId, contentId)),
  );
}
