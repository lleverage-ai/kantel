// What src/sockets.ts uses of the Workers runtime, for the tests' typecheck: route.ts imports it, and only workerd runs it.
declare const WebSocketPair: new () => {
	readonly 0: WebSocket;
	readonly 1: Omit<WebSocket, "send"> & { accept(): void; send(data: string | Uint8Array): void };
};
interface ResponseInit {
	webSocket?: WebSocket | null;
}
