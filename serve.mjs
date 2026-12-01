import { createServer } from 'node:http';
import worker from './dist/server/index.js';

const port = Number(process.env.PORT || 3000);
createServer(async (incoming, outgoing) => {
  const request = new Request(new URL(incoming.url, 'http://localhost'), { method: incoming.method });
  const response = await worker.fetch(request, process.env);
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  outgoing.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, () => console.log('API available on port ' + port));
