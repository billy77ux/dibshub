import { connect, createServer, type Server, type Socket } from "node:net";

export interface Traffic { connectedSeconds: number; connections: number; bytesFromBuyer: number; bytesToBuyer: number }

const none = (): Traffic => ({ connectedSeconds: 0, connections: 0, bytesFromBuyer: 0, bytesToBuyer: 0 });
const MAX_CONNECTIONS = 50;

/**
 * The only way into a VM: a TCP relay from the public SSH port. Closing it ends the buyer's access at once, whatever
 * runs inside the VM. If the agent stops, so does the relay.
 */
export class Gateway {
  readonly #host: string;
  readonly #port: number;
  #server?: Server;
  #timer?: NodeJS.Timeout;
  #pairs = new Set<[Socket, Socket]>();
  #traffic = none();
  #connectedSince = 0;

  constructor(host: string, port: number) {
    this.#host = host;
    this.#port = port;
  }

  get isOpen() {
    return this.#server !== undefined;
  }

  get port() {
    const address = this.#server?.address();
    return typeof address === "object" && address ? address.port : this.#port;
  }

  /** Opens the port until `forSeconds` have passed, and checks that an SSH server answers through it. */
  async open(target: { host: string; port: number }, forSeconds: number): Promise<void> {
    this.close();
    const server = createServer((buyer) => this.#relay(buyer, target));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.#port, this.#host, resolve);
    });
    server.on("error", () => {});
    this.#server = server;
    // Ends access on time even while the agent is busy. Longer rentals than a timer can hold rely on the agent's loop.
    if (forSeconds * 1000 < 2 ** 31) this.#timer = setTimeout(() => this.close(), Math.max(0, forSeconds * 1000));
    try {
      await this.#probe();
    } catch (err) {
      this.close();
      throw err;
    }
    this.#traffic = none(); // do not bill our own test connection
  }

  /** Ends all connections but keeps the port open. */
  disconnect() {
    for (const pair of this.#pairs) for (const socket of pair) socket.destroy();
  }

  close() {
    clearTimeout(this.#timer);
    this.#server?.close();
    this.#server = undefined;
    this.disconnect();
  }

  /** The traffic since the last call. */
  take(): Traffic {
    const now = Date.now();
    if (this.#pairs.size) {
      this.#traffic.connectedSeconds += (now - this.#connectedSince) / 1000;
      this.#connectedSince = now;
    }
    const traffic = this.#traffic;
    this.#traffic = none();
    return traffic;
  }

  #relay(buyer: Socket, target: { host: string; port: number }) {
    if (this.#pairs.size >= MAX_CONNECTIONS) return void buyer.destroy();
    const vm = connect(target);
    const pair: [Socket, Socket] = [buyer, vm];
    if (this.#pairs.size === 0) this.#connectedSince = Date.now();
    this.#pairs.add(pair);
    this.#traffic.connections++;
    const end = () => {
      if (!this.#pairs.delete(pair)) return;
      if (this.#pairs.size === 0) this.#traffic.connectedSeconds += (Date.now() - this.#connectedSince) / 1000;
      buyer.destroy();
      vm.destroy();
    };
    for (const socket of pair) socket.setKeepAlive(true, 30_000).on("error", end).on("close", end);
    buyer.on("data", (d) => (this.#traffic.bytesFromBuyer += d.length));
    vm.on("data", (d) => (this.#traffic.bytesToBuyer += d.length));
    buyer.pipe(vm);
    vm.pipe(buyer);
  }

  #probe(): Promise<void> {
    const host = this.#host === "0.0.0.0" ? "127.0.0.1" : this.#host === "::" ? "::1" : this.#host;
    return new Promise((resolve, reject) => {
      const socket = connect({ host, port: this.port });
      const finish = (ok: boolean) => {
        socket.destroy();
        ok ? resolve() : reject(new Error("The VM's SSH server does not answer through the access port"));
      };
      socket.setTimeout(10_000, () => finish(false));
      socket.once("data", (d) => finish(d.toString("latin1").startsWith("SSH-")));
      socket.once("error", () => finish(false));
      socket.once("close", () => finish(false));
    });
  }
}
