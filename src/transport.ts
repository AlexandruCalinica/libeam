// src/transport.ts

/**
 * Represents a subscription to a channel.
 */
export interface Subscription {
  /**
   * Unsubscribes from the channel.
   */
  unsubscribe(): Promise<void>;
}

/**
 * The handler for an incoming message.
 */
export type MessageHandler = (message: any) => void;

/**
 * The handler for an incoming request that expects a reply.
 */
export type RequestHandler = (message: any) => Promise<any>;

/**
 * An interface for a transport layer that can send and receive messages
 * between nodes in the cluster.
 *
 * This interface uses nodeId-based addressing. The transport internally
 * maps nodeId to physical addresses (e.g., TCP endpoints).
 */
export interface Transport {
  /**
   * Gets this node's unique identifier.
   */
  getNodeId(): string;

  /**
   * Sends a request to a specific node and waits for a reply.
   * Uses correlation IDs internally to match requests with responses.
   * @param nodeId The ID of the remote node to send the request to.
   * @param message The message to send.
   * @param timeout The timeout in milliseconds to wait for a reply.
   * @returns A promise that resolves with the reply.
   */
  request(nodeId: string, message: any, timeout: number): Promise<any>;

  /**
   * Sends a fire-and-forget message to a specific node.
   * @param nodeId The ID of the remote node to send the message to.
   * @param message The message to send.
   */
  send(nodeId: string, message: any): Promise<void>;

  /**
   * Publishes a message to a topic that all nodes can subscribe to.
   * Used for registry gossip and other broadcast scenarios.
   * @param topic The topic to publish to.
   * @param message The message to send.
   */
  publish(topic: string, message: any): Promise<void>;

  /**
   * Subscribes to a topic to receive messages from all nodes.
   * @param topic The topic to subscribe to.
   * @param handler The handler for incoming messages.
   * @returns A promise that resolves with a subscription object.
   */
  subscribe(topic: string, handler: MessageHandler): Promise<Subscription>;

  /**
   * Sets up the handler for all incoming RPC requests.
   * @param handler The handler for incoming requests.
   */
  onRequest(handler: RequestHandler): void;

  /**
   * Sets up the handler for all incoming fire-and-forget messages.
   * @param handler The handler for incoming messages.
   */
  onMessage(handler: MessageHandler): void;

  /**
   * Replaces the known peer list with their physical addresses.
   * `peers` is the complete list of peers: any known peer missing from it is
   * removed. Callers must pass every live peer, not only the one that changed.
   * @param peers Array of [nodeId, physicalAddress, pubAddress?] tuples. The
   *   optional third element is the peer's PUB address, when the transport
   *   uses one and the peer announced it.
   */
  updatePeers(peers: Array<[nodeId: string, address: string, pubAddress?: string]>): void;

  /**
   * Connects the transport.
   */
  connect(): Promise<void>;

  /**
   * Disconnects the transport.
   */
  disconnect(): Promise<void>;
}

/**
 * Publishes without awaiting, for fire-and-forget updates (registry and
 * process-group sync). A failed publish (e.g. the transport closed during
 * shutdown) is passed to `onError` instead of becoming an unhandled rejection.
 */
export function publishQuietly(
  transport: Transport,
  topic: string,
  message: unknown,
  onError?: (err: unknown) => void,
): void {
  try {
    const result = transport.publish(topic, message) as Promise<void> | undefined;
    result?.catch?.((err: unknown) => onError?.(err));
  } catch (err) {
    onError?.(err);
  }
}
