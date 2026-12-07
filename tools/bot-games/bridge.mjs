// MQTT over TCP on localhost, carried to a broker over WebSocket. For native
// bots on a machine that only reaches the broker on 443.
//   node bridge.mjs <port> <wss://host/mqtt>
// Port 0 picks one that is free, which it prints.
// The bot's MQTT CONNECT, credentials included, goes through unchanged.
import net from "node:net";

const [port, target] = process.argv.slice(2);

const server = net.createServer((socket) => {
  const ws = new WebSocket(target, "mqtt");
  ws.binaryType = "arraybuffer";
  const pending = [];
  const close = () => {
    socket.destroy();
    if (ws.readyState <= WebSocket.OPEN) ws.close();
  };

  socket.on("data", (data) => (ws.readyState === WebSocket.OPEN ? ws.send(data) : pending.push(data)));
  socket.on("close", close);
  socket.on("error", close);
  ws.addEventListener("open", () => pending.splice(0).forEach((data) => ws.send(data)));
  ws.addEventListener("message", (event) => socket.write(new Uint8Array(event.data)));
  ws.addEventListener("close", close);
  ws.addEventListener("error", close);
});

server.listen(Number(port), "127.0.0.1", () => console.log(`bridge: 127.0.0.1:${server.address().port} -> ${new URL(target).host}`));
