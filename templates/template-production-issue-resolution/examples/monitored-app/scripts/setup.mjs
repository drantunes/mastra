import { copyFile, mkdir } from 'node:fs/promises';
await mkdir('.data', { recursive: true });
await copyFile('.env.example', '.env', 1).catch(error => {
  if (error.code !== 'EEXIST') throw error;
});
console.log('Ready. Run npm run dev, then open http://localhost:3000.');
console.log('Operator scenarios require separate DEMO_OPERATOR_TOKEN and DEMO_SUPPLIER_TOKEN values in .env.');
