import { describe, expect, it } from "vitest";
import { demuxDockerLogs } from "./docker-client.js";

function frame(stream: number, payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

describe("demuxDockerLogs (Docker multiplexed stream framing)", () => {
  it("reassembles interleaved stdout and stderr frames in order", () => {
    const buf = Buffer.concat([frame(1, "out line 1\n"), frame(2, "err line 1\n"), frame(1, "out line 2\n")]);
    expect(demuxDockerLogs(buf)).toBe("out line 1\nerr line 1\nout line 2\n");
  });

  it("passes raw (TTY) output through untouched when there is no valid frame header", () => {
    const raw = Buffer.from("plain tty output, no framing\n", "utf8");
    expect(demuxDockerLogs(raw)).toBe("plain tty output, no framing\n");
  });

  it("returns an empty string for an empty buffer", () => {
    expect(demuxDockerLogs(Buffer.alloc(0))).toBe("");
  });

  it("tolerates a truncated final frame (payload shorter than the declared length)", () => {
    const complete = frame(1, "complete\n");
    const truncatedHeader = Buffer.alloc(8);
    truncatedHeader[0] = 1;
    truncatedHeader.writeUInt32BE(100, 4); // declares 100 bytes...
    const truncated = Buffer.concat([truncatedHeader, Buffer.from("only-this", "utf8")]); // ...delivers 9
    expect(demuxDockerLogs(Buffer.concat([complete, truncated]))).toBe("complete\nonly-this");
  });

  it("emits the remainder raw on a mid-stream framing violation rather than dropping it", () => {
    const buf = Buffer.concat([frame(1, "framed\n"), Buffer.from("XYZ-not-a-frame-header-but-longer-than-8", "utf8")]);
    expect(demuxDockerLogs(buf)).toContain("framed\n");
    expect(demuxDockerLogs(buf)).toContain("XYZ-not-a-frame-header");
  });
});
