import worker from './dist/server/index.js';

const response = await worker.fetch(new Request('http://localhost/api/clients'), process.env);
process.stdout.write(await response.text());
if (!response.ok) process.exitCode = 1;
