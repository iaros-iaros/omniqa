// The sample shop on 127.0.0.1: `bun examples/shop/server.js` (PORT=3001 picks another port, PORT=0 a free one).
import { createServer } from "node:http";
import { createShop, DEMO } from "./shop.js";

const server = createServer(createShop().handle);
server.on("error", (err) => {
  console.error(`examples/shop: ${err.message}; PORT=3001 bun examples/shop/server.js takes another port`);
  process.exit(1);
});
server.listen(Number(process.env.PORT ?? 3000), "127.0.0.1", () => {
  console.log(`Shop on http://127.0.0.1:${server.address().port} (demo account ${DEMO.email} / ${DEMO.password}; Ctrl-C stops it)`);
});
