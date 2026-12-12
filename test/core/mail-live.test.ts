import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createMailLive, type LiveSocketEvents } from "../../src/core/mail-live.ts";

function harness() {
  const sockets: { events: LiveSocketEvents; sent: string[]; closed: boolean }[] = [];
  let changes = 0,
    reconnects = 0;
  const live = createMailLive({
    open(events) {
      const socket = { events, sent: [] as string[], closed: false };
      sockets.push(socket);
      return {
        send: (data) => void socket.sent.push(data),
        close: () => void (socket.closed = true),
      };
    },
    onChange: () => void changes++,
    onReconnect: () => void reconnects++,
    heartbeatMs: 1_000,
    probeMs: 500,
    maxBackoffMs: 8_000,
    random: () => 1,
  });
  return {
    live,
    sockets,
    changes: () => changes,
    reconnects: () => reconnects,
  };
}

test("signals refresh; pongs and unknown messages do not", () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  try {
    const h = harness();
    h.live.start();
    h.live.start();
    assert.equal(h.sockets.length, 1, "start is idempotent");
    const [first] = h.sockets;
    first!.events.open();
    assert.equal(h.reconnects(), 0, "the first connection is not a gap");
    first!.events.message(JSON.stringify({ type: "mail.changed" }));
    first!.events.message("pong");
    first!.events.message("not json");
    first!.events.message(JSON.stringify({ type: "mail.changed", subject: "x" }));
    first!.events.message(JSON.stringify({ type: "other" }));
    assert.equal(h.changes(), 2, "extra fields are ignored; other types are not signals");
    mock.timers.tick(1_000);
    assert.deepEqual(first!.sent, ["ping"]);
    h.live.stop();
    assert.equal(first!.closed, true);
  } finally {
    mock.timers.reset();
  }
});

test("a dropped link reconnects with backoff and reports the gap", () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  try {
    const h = harness();
    h.live.start();
    h.sockets[0]!.events.open();
    h.sockets[0]!.events.close();
    assert.equal(h.sockets[0]!.closed, true);
    mock.timers.tick(999);
    assert.equal(h.sockets.length, 1);
    mock.timers.tick(1);
    assert.equal(h.sockets.length, 2);
    // Failed attempts back off: 2 s, then 4 s.
    h.sockets[1]!.events.close();
    mock.timers.tick(2_000);
    assert.equal(h.sockets.length, 3);
    h.sockets[2]!.events.close();
    mock.timers.tick(3_999);
    assert.equal(h.sockets.length, 3);
    mock.timers.tick(1);
    assert.equal(h.sockets.length, 4);
    h.sockets[3]!.events.open();
    assert.equal(h.reconnects(), 1);
    // Late events from a dropped socket change nothing.
    h.sockets[0]!.events.message(JSON.stringify({ type: "mail.changed" }));
    h.sockets[0]!.events.close();
    assert.equal(h.changes(), 0);
    mock.timers.tick(10_000);
    assert.equal(h.sockets.length, 4);
    h.live.stop();
  } finally {
    mock.timers.reset();
  }
});

test("two silent heartbeats end a half-open link; stop prevents reconnects", () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  try {
    const h = harness();
    h.live.start();
    h.sockets[0]!.events.open();
    mock.timers.tick(3_000);
    assert.equal(h.sockets[0]!.closed, true);
    mock.timers.tick(1_000);
    assert.equal(h.sockets.length, 2);
    h.live.stop();
    h.sockets[1]!.events.close();
    mock.timers.tick(60_000);
    assert.equal(h.sockets.length, 2);
    h.live.start();
    h.sockets[2]!.events.open();
    assert.equal(h.reconnects(), 1, "resuming after a stop rereads");
    h.live.stop();
  } finally {
    mock.timers.reset();
  }
});

test("a connect attempt that never opens is retried", () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  try {
    const h = harness();
    h.live.start();
    mock.timers.tick(9_999);
    assert.equal(h.sockets[0]!.closed, false);
    mock.timers.tick(1);
    assert.equal(h.sockets[0]!.closed, true, "abandoned after the connect timeout");
    mock.timers.tick(1_000);
    assert.equal(h.sockets.length, 2);
    h.sockets[1]!.events.open();
    for (let beat = 0; beat < 12; beat++) {
      mock.timers.tick(1_000);
      h.sockets[1]!.events.message("pong");
    }
    assert.equal(h.sockets[1]!.closed, false, "an opened socket is not timed out");
    h.live.stop();
  } finally {
    mock.timers.reset();
  }
});

test("check probes a link that went silent and reconnects without waiting a heartbeat", () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  try {
    const h = harness();
    h.live.check();
    assert.equal(h.sockets.length, 0, "check does nothing before start");
    h.live.start();
    const [first] = h.sockets;
    first!.events.open();
    // A live link answers the probe and stays.
    h.live.check();
    h.live.check();
    assert.deepEqual(first!.sent, ["ping"], "one probe at a time");
    first!.events.message("pong");
    mock.timers.tick(999);
    assert.equal(first!.closed, false);
    // A link that died while the laptop slept does not answer.
    h.live.check();
    mock.timers.tick(400);
    assert.equal(first!.closed, false);
    mock.timers.tick(100);
    assert.equal(first!.closed, true, "no reply within the probe window");
    mock.timers.tick(1_000);
    assert.equal(h.sockets.length, 2);
    h.sockets[1]!.events.open();
    assert.equal(h.reconnects(), 1, "the reconnect rereads mail");
    h.live.stop();
  } finally {
    mock.timers.reset();
  }
});

test("check runs a pending reconnect at once", () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  try {
    const h = harness();
    h.live.start();
    h.sockets[0]!.events.close();
    mock.timers.tick(1_000);
    h.sockets[1]!.events.close();
    mock.timers.tick(2_000);
    h.sockets[2]!.events.close();
    assert.equal(h.sockets.length, 3, "now waiting 4 s");
    h.live.check();
    assert.equal(h.sockets.length, 4, "back online: no wait");
    h.sockets[3]!.events.open();
    mock.timers.tick(10_000);
    assert.equal(h.sockets.length, 4, "the skipped timer does not fire later");
    h.live.stop();
  } finally {
    mock.timers.reset();
  }
});
