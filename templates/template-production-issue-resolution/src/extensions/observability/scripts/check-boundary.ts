/**
 * Keep diagnostic file access inside the authorized checkout
 * in the isolated sandbox that Mastra Factory creates for the session.
 */
import { validateCheckoutPaths } from '../checkout-boundary.ts';

const [root, app, files] = process.argv.slice(2);
const checked = validateCheckoutPaths(root, app, JSON.parse(files));
process.stdout.write(JSON.stringify({ root: checked.root, application: checked.application }));
