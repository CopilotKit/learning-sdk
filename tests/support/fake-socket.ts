type Frame = [string | null, string | null, string, string, Record<string, unknown>];

/** A WebSocket stand-in that records frames and lets a test play the gateway. */
export class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Frame[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Frame);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "client" });
  }
  // Gateway side.
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(frame: Frame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  join() {
    const join = this.sent.find((frame) => frame[3] === "phx_join");
    if (!join) throw new Error("no join frame");
    this.receive([join[0], join[1], join[2], "phx_reply", { status: "ok", response: {} }]);
  }
  refuse(reason: string) {
    const join = this.sent.find((frame) => frame[3] === "phx_join");
    if (!join) throw new Error("no join frame");
    this.receive([
      join[0],
      join[1],
      join[2],
      "phx_reply",
      { status: "error", response: { reason } },
    ]);
  }
  push(topic: string, event: string, payload: Record<string, unknown>) {
    this.receive(["1", null, topic, event, payload]);
  }
  drop(code = 1006, reason = "") {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}
