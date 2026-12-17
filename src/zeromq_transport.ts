import * as zmq from "zeromq";
import { MessageHandler, RequestHandler, Subscription, Transport } from "./transport.js";
import { v4 as uuidv4 } from "uuid";
import { createLogger, Logger } from "./logger.js";
import { PeerNotFoundError, TimeoutError, TransportError } from "./errors.js";

/**
 * On disconnect: how long to wait for in-flight sends to reach their dealer,
 * and how long a closing dealer keeps trying to deliver what it holds.
 */
const DEALER_CLOSE_LINGER_MS = 500;

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface RpcEnvelope {
  correlationId: string;
  payload: any;
}

interface DealerConnection {
  dealer: zmq.Dealer;
}

interface ZeroMQTransportConfig {
  nodeId: string;
  rpcPort: number;
  pubPort: number;
  bindAddress?: string;
  curveKeyPair?: {
    publicKey: string; // Z85-encoded
    secretKey: string; // Z85-encoded
  };
}

export class ZeroMQTransport implements Transport {
  private readonly nodeId: string;
  private readonly rpcAddress: string;
  private readonly pubAddress: string;
  private readonly bindAddress: string;
  private readonly log: Logger;
  private curveKeyPair?: { publicKey: string; secretKey: string };

  private rpcSocket?: zmq.Router;
  private pubSocket?: zmq.Publisher;
  private subSocket?: zmq.Subscriber;

  private dealerConnections = new Map<string, DealerConnection>();
  /** Sends not yet handed to a dealer socket (flushed on disconnect). */
  private inFlightSends = new Set<Promise<void>>();
  private pendingRequests = new Map<string, PendingRequest>();
  private subscriptions = new Map<string, MessageHandler[]>();
  private peerAddresses = new Map<string, { rpc: string; pub: string }>();

  private requestHandler?: RequestHandler;
  private messageHandler?: MessageHandler;

  constructor(config: ZeroMQTransportConfig) {
    this.nodeId = config.nodeId;
    this.bindAddress = config.bindAddress || "0.0.0.0";
    this.rpcAddress = `tcp://${this.bindAddress}:${config.rpcPort}`;
    this.pubAddress = `tcp://${this.bindAddress}:${config.pubPort}`;
    this.curveKeyPair = config.curveKeyPair;
    this.log = createLogger("ZeroMQTransport", this.nodeId);
  }

  getNodeId(): string {
    return this.nodeId;
  }

  async connect(): Promise<void> {
    const curveServerOpts = this.curveKeyPair
      ? { curveServer: true, curveSecretKey: this.curveKeyPair.secretKey }
      : {};

    this.rpcSocket = new zmq.Router({ ...curveServerOpts });
    await this.rpcSocket.bind(this.rpcAddress);

    this.pubSocket = new zmq.Publisher({ ...curveServerOpts });
    await this.pubSocket.bind(this.pubAddress);

    const curveClientOpts = this.curveKeyPair
      ? {
          curveServerKey: this.curveKeyPair.publicKey,
          curvePublicKey: this.curveKeyPair.publicKey,
          curveSecretKey: this.curveKeyPair.secretKey,
        }
      : {};

    this.subSocket = new zmq.Subscriber({ ...curveClientOpts });

    this.runRpcLoop();
    this.runSubLoop();
  }

  async rotateCurveKeys(newKeyPair: { publicKey: string; secretKey: string }): Promise<void> {
    this.log.info("Rotating CurveZMQ keys — recreating all sockets");
    this.curveKeyPair = newKeyPair;

    // 1. Close all existing sockets
    if (this.rpcSocket) this.rpcSocket.close();
    if (this.pubSocket) this.pubSocket.close();
    if (this.subSocket) this.subSocket.close();
    for (const conn of this.dealerConnections.values()) {
      conn.dealer.close();
    }
    this.dealerConnections.clear();

    // 2. Reject pending requests
    for (const [, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new TransportError("Transport rotating keys", this.nodeId));
    }
    this.pendingRequests.clear();

    // 3. Recreate server sockets with new keys
    const curveServerOpts = {
      curveServer: true,
      curveSecretKey: this.curveKeyPair.secretKey,
    };
    this.rpcSocket = new zmq.Router({ ...curveServerOpts });
    await this.rpcSocket.bind(this.rpcAddress);

    this.pubSocket = new zmq.Publisher({ ...curveServerOpts });
    await this.pubSocket.bind(this.pubAddress);

    // 4. Recreate subscriber with new keys
    const curveClientOpts = {
      curveServerKey: this.curveKeyPair.publicKey,
      curvePublicKey: this.curveKeyPair.publicKey,
      curveSecretKey: this.curveKeyPair.secretKey,
    };
    this.subSocket = new zmq.Subscriber({ ...curveClientOpts });

    // 5. Reconnect subscriber to known peers and re-subscribe to topics
    for (const [, addresses] of this.peerAddresses) {
      this.subSocket.connect(addresses.pub);
    }
    for (const topic of this.subscriptions.keys()) {
      this.subSocket.subscribe(topic);
    }

    // 6. Restart async message loops
    this.runRpcLoop();
    this.runSubLoop();
    this.log.info("CurveZMQ key rotation complete — sockets recreated");
  }

  async disconnect(): Promise<void> {
    // Give sends that were started but not yet handed to a dealer (e.g.
    // fire-and-forget down/EXIT notifications from a shutdown) a bounded
    // chance to complete before the sockets close.
    if (this.inFlightSends.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(this.inFlightSends),
        new Promise((resolve) => {
          timer = setTimeout(resolve, DEALER_CLOSE_LINGER_MS);
        }),
      ]);
      clearTimeout(timer);
    }

    for (const [, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Transport disconnected"));
    }
    this.pendingRequests.clear();

    // Bound sockets close with linger 0 so their ports are released
    // immediately. This is critical for test cleanup to avoid port
    // contention between sequential cluster instances.
    if (this.rpcSocket) {
      this.rpcSocket.linger = 0;
      this.rpcSocket.close();
    }
    if (this.pubSocket) {
      this.pubSocket.linger = 0;
      this.pubSocket.close();
    }
    if (this.subSocket) {
      this.subSocket.linger = 0;
      this.subSocket.close();
    }

    // Outgoing dealers get a short linger so the last messages queued before
    // disconnect (e.g. down/EXIT notifications sent during shutdown) are
    // flushed. Dealers do not bind ports, so this cannot cause port
    // contention; the linger only bounds how long delivery is attempted.
    for (const connection of this.dealerConnections.values()) {
      connection.dealer.linger = DEALER_CLOSE_LINGER_MS;
      connection.dealer.close();
    }
    this.dealerConnections.clear();
  }

  /**
   * Replaces the known peer list. `peers` is the complete list: known peers
   * missing from it are removed (their SUB endpoint is disconnected and their
   * dealer closed), new peers are connected, and peers whose address changed
   * are reconnected. Peers already known at the same address are untouched,
   * so the SUB socket never connects to the same endpoint twice (a repeated
   * connect stops the socket from delivering messages).
   */
  updatePeers(peers: Array<[nodeId: string, address: string, pubAddress?: string]>): void {
    const wanted = new Map<string, { rpc: string; pub: string }>();
    for (const [peerId, rpcAddress, announcedPub] of peers) {
      if (peerId === this.nodeId) continue;
      const pub = announcedPub ?? ZeroMQTransport.defaultPubAddress(rpcAddress);
      if (pub) wanted.set(peerId, { rpc: rpcAddress, pub });
    }

    for (const [peerId, addresses] of Array.from(this.peerAddresses.entries())) {
      const next = wanted.get(peerId);
      if (!next || next.rpc !== addresses.rpc || next.pub !== addresses.pub) {
        this.removePeer(peerId);
      }
    }

    for (const [peerId, addresses] of wanted) {
      if (this.peerAddresses.has(peerId)) continue;
      const pubAddress = addresses.pub;
      this.peerAddresses.set(peerId, addresses);

      if (this.subSocket) {
        this.subSocket.connect(pubAddress);
      }
    }
  }

  /**
   * PUB address of a peer that did not announce one (nodes older than
   * 0.5.5): its RPC port + 1, the layout of createSystem's single `port`.
   */
  private static defaultPubAddress(rpcAddress: string): string | undefined {
    const match = rpcAddress.match(/tcp:\/\/([^:]+):(\d+)/);
    if (!match) return undefined;
    return `tcp://${match[1]}:${parseInt(match[2], 10) + 1}`;
  }

  private removePeer(peerId: string): void {
    const addresses = this.peerAddresses.get(peerId);
    if (!addresses) return;

    // Subscriptions are per topic, not per peer: only drop this peer's
    // endpoint, keep the topic subscriptions.
    if (this.subSocket) {
      try {
        this.subSocket.disconnect(addresses.pub);
      } catch {
        // Not connected (e.g. the socket was recreated); nothing to undo.
      }
    }

    const connection = this.dealerConnections.get(peerId);
    if (connection) {
      connection.dealer.close();
      this.dealerConnections.delete(peerId);
    }

    this.peerAddresses.delete(peerId);
  }

  async request(nodeId: string, message: any, timeout: number): Promise<any> {
    const connection = await this.getOrCreateConnection(nodeId);

    const correlationId = uuidv4();
    const envelope: RpcEnvelope = { correlationId, payload: message };
    const serializedEnvelope = JSON.stringify(envelope);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(correlationId);
        this.log.warn("Request timed out", { peerId: nodeId, timeout });
        reject(new TimeoutError(`request to ${nodeId}`, timeout));
      }, timeout);

      this.pendingRequests.set(correlationId, { resolve, reject, timer });

      this.sendMessage(nodeId, connection, serializedEnvelope).catch((err) => {
        clearTimeout(timer);
        this.pendingRequests.delete(correlationId);
        reject(err);
      });
    });
  }

  async send(nodeId: string, message: any): Promise<void> {
    const connection = await this.getOrCreateConnection(nodeId);

    const envelope = { type: "message", payload: message };
    const serializedEnvelope = JSON.stringify(envelope);

    const sending = this.sendMessage(nodeId, connection, serializedEnvelope);
    this.inFlightSends.add(sending);
    try {
      await sending;
    } finally {
      this.inFlightSends.delete(sending);
    }
  }

  async publish(topic: string, message: any): Promise<void> {
    if (!this.pubSocket) {
      throw new Error("Transport not connected");
    }
    await this.pubSocket.send([topic, JSON.stringify(message)]);
  }

  async subscribe(topic: string, handler: MessageHandler): Promise<Subscription> {
    if (!this.subSocket) {
      throw new Error("Transport not connected");
    }

    this.subSocket.subscribe(topic);

    if (!this.subscriptions.has(topic)) {
      this.subscriptions.set(topic, []);
    }
    this.subscriptions.get(topic)!.push(handler);

    return {
      unsubscribe: async () => {
        const handlers = this.subscriptions.get(topic);
        if (handlers) {
          const index = handlers.indexOf(handler);
          if (index > -1) {
            handlers.splice(index, 1);
          }
          if (handlers.length === 0) {
            this.subscriptions.delete(topic);
            if (this.subSocket) {
              this.subSocket.unsubscribe(topic);
            }
          }
        }
      },
    };
  }

  onRequest(handler: RequestHandler): void {
    this.requestHandler = handler;
  }

  onMessage(handler: MessageHandler): void {
    this.messageHandler = handler;
  }

  private async runRpcLoop(): Promise<void> {
    if (!this.rpcSocket) {
      return;
    }

    for await (const [identity, messageBuffer] of this.rpcSocket) {
      void this.handleRouterMessage(identity as Buffer, messageBuffer as Buffer);
    }
  }

  private async runSubLoop(): Promise<void> {
    if (!this.subSocket) {
      return;
    }

    for await (const [topicBuffer, messageBuffer] of this.subSocket) {
      try {
        const topic = topicBuffer.toString();
        const handlers = this.subscriptions.get(topic);
        if (handlers) {
          const parsedMessage = JSON.parse(messageBuffer.toString());
          for (const handler of handlers) {
            handler(parsedMessage);
          }
        }
      } catch (err) {
        this.log.error(
          "Error handling subscription message",
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    }
  }

  private async handleDealerResponse(
    nodeId: string,
    connection: DealerConnection,
  ): Promise<void> {
    for await (const [messageBuffer] of connection.dealer) {
      try {
        const envelope: RpcEnvelope = JSON.parse(messageBuffer.toString());
        if (typeof envelope.correlationId === "string") {
          const pending = this.pendingRequests.get(envelope.correlationId);

          if (pending) {
            clearTimeout(pending.timer);
            this.pendingRequests.delete(envelope.correlationId);

            if (envelope.payload && envelope.payload.error) {
              pending.reject(new Error(envelope.payload.error));
            } else {
              pending.resolve(envelope.payload);
            }
          }
        }
      } catch (err) {
        this.log.error(
          "Error handling dealer response",
          err instanceof Error ? err : new Error(String(err)),
          { peerId: nodeId },
        );
      }
    }
  }

  private async getOrCreateConnection(nodeId: string): Promise<DealerConnection> {
    const existing = this.dealerConnections.get(nodeId);
    if (existing) {
      return existing;
    }

    const addresses = this.peerAddresses.get(nodeId);
    if (!addresses) {
      throw new PeerNotFoundError(nodeId);
    }

    const curveClientOpts = this.curveKeyPair
      ? {
          curveServerKey: this.curveKeyPair.publicKey,
          curvePublicKey: this.curveKeyPair.publicKey,
          curveSecretKey: this.curveKeyPair.secretKey,
        }
      : {};

    const dealer = new zmq.Dealer({ ...curveClientOpts });

    try {
      dealer.connect(addresses.rpc);
    } catch (err) {
      this.log.error(
        "Failed to connect dealer socket",
        err instanceof Error ? err : new Error(String(err)),
        { peerId: nodeId },
      );
      throw new TransportError(
        `Failed to connect to node ${nodeId}`,
        nodeId,
        err instanceof Error ? err : undefined,
      );
    }

    const connection: DealerConnection = { dealer };
    this.dealerConnections.set(nodeId, connection);
    void this.handleDealerResponse(nodeId, connection);

    return connection;
  }

  private async sendMessage(
    nodeId: string,
    connection: DealerConnection,
    payload: string,
  ): Promise<void> {
    try {
      await connection.dealer.send(payload);
    } catch (err) {
      this.log.error(
        "Failed to send message",
        err instanceof Error ? err : new Error(String(err)),
        { peerId: nodeId },
      );
      throw new TransportError(
        `Failed to send message to ${nodeId}`,
        nodeId,
        err instanceof Error ? err : undefined,
      );
    }
  }

  private async handleRouterMessage(
    identity: Buffer,
    messageBuffer: Buffer,
  ): Promise<void> {
    try {
      const data = JSON.parse(messageBuffer.toString());

      if (data.correlationId && data.payload !== undefined) {
        if (this.requestHandler) {
          try {
            const reply = await this.requestHandler(data.payload);
            const replyEnvelope: RpcEnvelope = {
              correlationId: data.correlationId,
              payload: reply,
            };
            await this.rpcSocket!.send([identity, JSON.stringify(replyEnvelope)]);
          } catch (err) {
            const errorReply: RpcEnvelope = {
              correlationId: data.correlationId,
              payload: { error: (err as Error).message },
            };
            await this.rpcSocket!.send([identity, JSON.stringify(errorReply)]);
          }
        }
        return;
      }

      if (data.type === "message" && this.messageHandler) {
        this.messageHandler(data.payload);
      }
    } catch (err) {
      this.log.error(
        "Error handling RPC message",
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  }
}
