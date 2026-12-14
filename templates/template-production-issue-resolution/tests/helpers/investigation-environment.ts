import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Factory's SDK initializes its local plans directory at import time.
const appData = mkdtempSync(join(tmpdir(), 'investigation-app-'));
process.env.MASTRA_APP_DATA_DIR = appData;
process.once('exit', () => rmSync(appData, { recursive: true, force: true }));
process.env.MASTRA_TELEMETRY_DISABLED = '1';
