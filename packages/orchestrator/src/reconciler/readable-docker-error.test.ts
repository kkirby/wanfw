import { describe, expect, it } from "vitest";
import { readableDockerError } from "./types.js";

describe("readableDockerError", () => {
  it("drops Docker's HTTP-code prefix and says what to do about a missing bind source", () => {
    expect(readableDockerError('(HTTP code 400) bad parameter - invalid mount config for type "bind": bind source path does not exist: /srv/books')).toBe(
      'invalid mount config for type "bind": bind source path does not exist: /srv/books -- create /srv/books on the host, or fix the mount in the service\'s settings',
    );
    expect(readableDockerError("(HTTP code 404) no such image - pull access denied for nope")).toBe("pull access denied for nope");
  });

  it("leaves other messages alone", () => {
    expect(readableDockerError("container exited with code 1")).toBe("container exited with code 1");
  });
});
