// @vitest-environment jsdom
import { describe, expect, it, beforeAll, afterEach } from "vitest";
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { SchemaForm } from "../components/schema-form/SchemaForm";
import { buildFieldTree } from "../lib/schema-form/build-field-tree";
import { validateDocument } from "../lib/schema-form/validate";
import type { JsonSchemaLike } from "../lib/schema-form/types";

beforeAll(() => {
  // jsdom lacks these; Mantine reads them.
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterEach(cleanup);

const schema: JsonSchemaLike = {
  type: "object",
  required: ["image"],
  properties: {
    image: { type: "string", title: "Image" },
    env: { type: "object", title: "Environment", additionalProperties: { type: "string" } },
    cmd: { type: "array", title: "Command", items: { type: "string" } },
    ports: { type: "array", title: "Ports", items: { type: "integer" } },
    memory: { type: "integer", title: "Memory" },
  },
};

/** Renders the form with real state and exposes the latest emitted value. */
function harness(initial: Record<string, unknown> = {}, errorsByPath: Record<string, string[]> = {}) {
  const latest: { value: Record<string, unknown> } = { value: initial };
  function Host() {
    const [value, setValue] = useState(initial);
    return (
      <MantineProvider>
        <SchemaForm
          fields={buildFieldTree(schema)}
          value={value}
          errorsByPath={errorsByPath}
          onChange={(next) => {
            latest.value = next;
            setValue(next);
          }}
        />
      </MantineProvider>
    );
  }
  render(<Host />);
  return latest;
}

describe("SchemaForm editors", () => {
  it("env: a name can be typed before its value (the old KEY=value textarea dropped any line without '=')", () => {
    const latest = harness();
    fireEvent.click(screen.getAllByRole("button", { name: "+ Add" })[0]!);
    fireEvent.change(screen.getByLabelText("Environment name 1"), { target: { value: "TZ" } });
    expect(screen.getByLabelText<HTMLInputElement>("Environment name 1").value).toBe("TZ"); // still there
    fireEvent.change(screen.getByLabelText("Environment value 1"), { target: { value: "America/Chicago" } });
    expect(latest.value.env).toEqual({ TZ: "America/Chicago" });
  });

  it("lists: a new blank row stays put while you fill it (the old textarea dropped empty lines)", () => {
    const latest = harness({ cmd: ["--verbose"] });
    fireEvent.click(screen.getAllByRole("button", { name: "+ Add" })[1]!);
    expect(screen.getAllByLabelText(/^Command \d$/)).toHaveLength(2);
    fireEvent.change(screen.getByLabelText("Command 2"), { target: { value: "--port=8080" } });
    expect(latest.value.cmd).toEqual(["--verbose", "--port=8080"]);
  });

  it("number lists reject non-numbers on the row instead of silently writing null", () => {
    const latest = harness({ ports: [80] });
    fireEvent.click(screen.getAllByRole("button", { name: "+ Add" })[2]!);
    fireEvent.change(screen.getByLabelText("Ports 2"), { target: { value: "80a" } });
    expect(latest.value.ports).toEqual([80]);
    expect(screen.getByText("must be a whole number")).toBeTruthy();
  });

  it("clearing an input removes the key (it used to store an empty string)", () => {
    const latest = harness({ image: "kavita" });
    fireEvent.change(screen.getByLabelText(/Image/), { target: { value: "" } });
    expect("image" in latest.value).toBe(false);
  });

  it("removing the last row of a list or map removes the key", () => {
    const latest = harness({ cmd: ["x"], env: { A: "1" } });
    fireEvent.click(screen.getByLabelText("Remove Command 1"));
    fireEvent.click(screen.getByLabelText("Remove Environment 1"));
    expect(latest.value).toEqual({});
  });

  it("shows a missing required field's error on that field", () => {
    const { errorsByPath } = validateDocument(schema, {});
    harness({}, errorsByPath);
    expect(screen.getByText("is required")).toBeTruthy();
  });
});
