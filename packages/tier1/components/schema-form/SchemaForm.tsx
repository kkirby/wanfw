"use client";

import { useEffect, useRef, useState } from "react";
import { ActionIcon, Badge, Button, Checkbox, Group, NumberInput, Paper, Select, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import type { FieldNode, ObjectArrayVariant } from "../../lib/schema-form/types";

export interface SchemaFormProps {
  fields: FieldNode[];
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  errorsByPath: Record<string, string[]>;
  pathPrefix?: string;
}

/**
 * Settings that make a service "powerful" (core classifies them the same
 * way, see core-schemas' projection): saving one parks the service until
 * it's approved with `wanfwctl approve` on the host.
 */
const POWERFUL_PATHS = new Set(["deploy.privileged", "deploy.devices", "deploy.networkMode", "deploy.capAdd", "deploy.ports", "deploy.mounts"]);

function errorFor(errorsByPath: Record<string, string[]>, fullPath: string): string | undefined {
  return errorsByPath[fullPath]?.join(", ");
}

/** `undefined` deletes the key -- a cleared input means "not set", never `""`. */
function set(value: Record<string, unknown>, key: string, next: unknown): Record<string, unknown> {
  const copy = { ...value };
  if (next === undefined) delete copy[key];
  else copy[key] = next;
  return copy;
}

function Label({ title, required, fullPath }: { title: string; required: boolean; fullPath: string }): React.JSX.Element {
  return (
    <Group gap={6} wrap="nowrap" component="span">
      <span>
        {title}
        {required ? <span style={{ color: "var(--mantine-color-red-6)" }}> *</span> : null}
      </span>
      {POWERFUL_PATHS.has(fullPath) ? (
        <Tooltip label="Setting this needs a one-time approval on the host (wanfwctl approve) before the service starts" withArrow>
          <Badge size="xs" color="orange" variant="light">
            needs approval
          </Badge>
        </Tooltip>
      ) : null}
    </Group>
  );
}

let nextRowId = 1;
const newRowId = (): number => nextRowId++;

/**
 * Local editing rows that tolerate in-progress input (blank rows, a key
 * typed before its value), emitting only the cleaned value upward. The
 * old textarea editors re-derived their text from the emitted value on
 * every keystroke, so a line without "=" or an empty line vanished the
 * moment you typed it.
 */
function useRows<Row extends { id: number }, Value>(
  external: Value,
  toRows: (v: Value) => Omit<Row, "id">[],
  serialize: (v: Value) => string,
): [Row[], (rows: Row[], emitted: Value) => void] {
  const [rows, setRows] = useState<Row[]>(() => toRows(external).map((r) => ({ ...r, id: newRowId() }) as Row));
  const lastEmitted = useRef(serialize(external));
  useEffect(() => {
    const incoming = serialize(external);
    if (incoming !== lastEmitted.current) {
      lastEmitted.current = incoming;
      setRows(toRows(external).map((r) => ({ ...r, id: newRowId() }) as Row));
    }
  }, [external, serialize, toRows]);
  return [
    rows,
    (next, emitted) => {
      lastEmitted.current = serialize(emitted);
      setRows(next);
    },
  ];
}

interface ListRow {
  id: number;
  text: string;
}

function ScalarListEditor(props: {
  title: string;
  description?: string;
  required: boolean;
  fullPath: string;
  itemKind: "string" | "number" | "integer";
  items: unknown[] | undefined;
  error?: string;
  onChange: (items: unknown[] | undefined) => void;
}): React.JSX.Element {
  const numeric = props.itemKind !== "string";
  const [rows, setRows] = useRows<ListRow, unknown[] | undefined>(
    props.items,
    (items) => (items ?? []).map((item) => ({ text: String(item) })),
    (items) => JSON.stringify(items ?? []),
  );
  const parse = (text: string): { ok: true; value: unknown } | { ok: false } => {
    if (!numeric) return { ok: true, value: text };
    const n = Number(text);
    if (text.trim() === "" || !Number.isFinite(n) || (props.itemKind === "integer" && !Number.isInteger(n))) return { ok: false };
    return { ok: true, value: n };
  };
  const emit = (next: ListRow[]): void => {
    const values = next
      .filter((r) => r.text.trim() !== "")
      .map((r) => parse(r.text.trim()))
      .flatMap((p) => (p.ok ? [p.value] : []));
    const emitted = values.length > 0 ? values : undefined;
    setRows(next, emitted);
    props.onChange(emitted);
  };

  return (
    <Stack gap={6}>
      <div>
        <Text size="sm" fw={500} component="div">
          <Label title={props.title} required={props.required} fullPath={props.fullPath} />
        </Text>
        {props.description ? (
          <Text size="xs" c="dimmed">
            {props.description}
          </Text>
        ) : null}
      </div>
      {rows.map((row, index) => {
        const invalid = row.text.trim() !== "" && !parse(row.text.trim()).ok;
        return (
          <Group key={row.id} gap="xs" wrap="nowrap">
            <TextInput
              style={{ flex: 1 }}
              aria-label={`${props.title} ${index + 1}`}
              value={row.text}
              inputMode={numeric ? "numeric" : undefined}
              error={invalid ? (props.itemKind === "integer" ? "must be a whole number" : "must be a number") : undefined}
              onChange={(e) => emit(rows.map((r) => (r.id === row.id ? { ...r, text: e.currentTarget.value } : r)))}
            />
            <ActionIcon variant="subtle" color="red" aria-label={`Remove ${props.title} ${index + 1}`} onClick={() => emit(rows.filter((r) => r.id !== row.id))}>
              ×
            </ActionIcon>
          </Group>
        );
      })}
      <Group>
        <Button size="compact-sm" variant="light" onClick={() => emit([...rows, { id: newRowId(), text: "" }])}>
          + Add
        </Button>
      </Group>
      {props.error ? (
        <Text size="xs" c="red">
          {props.error}
        </Text>
      ) : null}
    </Stack>
  );
}

interface MapRow {
  id: number;
  key: string;
  value: string;
}

function MapEditor(props: {
  title: string;
  description?: string;
  required: boolean;
  fullPath: string;
  map: Record<string, string> | undefined;
  error?: string;
  onChange: (map: Record<string, string> | undefined) => void;
}): React.JSX.Element {
  const [rows, setRows] = useRows<MapRow, Record<string, string> | undefined>(
    props.map,
    (map) => Object.entries(map ?? {}).map(([key, value]) => ({ key, value })),
    (map) => JSON.stringify(map ?? {}),
  );
  const emit = (next: MapRow[]): void => {
    const map: Record<string, string> = {};
    for (const r of next) if (r.key.trim() !== "" && !(r.key.trim() in map)) map[r.key.trim()] = r.value;
    const emitted = Object.keys(map).length > 0 ? map : undefined;
    setRows(next, emitted);
    props.onChange(emitted);
  };
  const counts = new Map<string, number>();
  for (const r of rows) if (r.key.trim()) counts.set(r.key.trim(), (counts.get(r.key.trim()) ?? 0) + 1);

  return (
    <Stack gap={6}>
      <div>
        <Text size="sm" fw={500} component="div">
          <Label title={props.title} required={props.required} fullPath={props.fullPath} />
        </Text>
        {props.description ? (
          <Text size="xs" c="dimmed">
            {props.description}
          </Text>
        ) : null}
      </div>
      {rows.map((row, index) => (
        <Group key={row.id} gap="xs" wrap="nowrap" align="flex-start">
          <TextInput
            style={{ flex: 1 }}
            placeholder="NAME"
            aria-label={`${props.title} name ${index + 1}`}
            value={row.key}
            error={(counts.get(row.key.trim()) ?? 0) > 1 ? "duplicate name" : row.key.trim() === "" && row.value !== "" ? "needs a name" : undefined}
            onChange={(e) => emit(rows.map((r) => (r.id === row.id ? { ...r, key: e.currentTarget.value } : r)))}
          />
          <TextInput
            style={{ flex: 2 }}
            placeholder="value"
            aria-label={`${props.title} value ${index + 1}`}
            value={row.value}
            onChange={(e) => emit(rows.map((r) => (r.id === row.id ? { ...r, value: e.currentTarget.value } : r)))}
          />
          <ActionIcon variant="subtle" color="red" mt={4} aria-label={`Remove ${props.title} ${index + 1}`} onClick={() => emit(rows.filter((r) => r.id !== row.id))}>
            ×
          </ActionIcon>
        </Group>
      ))}
      <Group>
        <Button size="compact-sm" variant="light" onClick={() => emit([...rows, { id: newRowId(), key: "", value: "" }])}>
          + Add
        </Button>
      </Group>
      {props.error ? (
        <Text size="xs" c="red">
          {props.error}
        </Text>
      ) : null}
    </Stack>
  );
}

/**
 * JSON Schema (2020-12 subset) -> Mantine form renderer (§5.5/§10.1).
 * Walks a field tree produced by `buildFieldTree` (pure, unit-tested
 * separately) and threads value/onChange down. Client-side validation
 * errors (`errorsByPath`, from `validateDocument`) only annotate fields --
 * the orchestrator stays the authority.
 */
export function SchemaForm({ fields, value, onChange, errorsByPath, pathPrefix = "" }: SchemaFormProps): React.JSX.Element {
  return (
    <Stack gap="md">
      {fields.map((field) => {
        const fullPath = pathPrefix ? `${pathPrefix}.${field.path}` : field.path;
        const error = errorFor(errorsByPath, fullPath);
        const label = <Label title={field.title} required={field.required} fullPath={fullPath} />;

        if (field.kind === "string" && field.constValue !== undefined) {
          return null; // discriminator / fixed fields are set implicitly, never user-edited
        }

        if (field.kind === "string" && field.enumValues) {
          return (
            <Select
              key={field.path}
              label={label}
              description={field.description}
              error={error}
              data={field.enumValues}
              clearable={!field.required}
              placeholder={field.default !== undefined ? `default: ${String(field.default)}` : undefined}
              value={(value[field.path] as string | undefined) ?? null}
              onChange={(v) => onChange(set(value, field.path, v ?? undefined))}
            />
          );
        }

        if (field.kind === "string") {
          return (
            <TextInput
              key={field.path}
              label={label}
              description={field.description}
              error={error}
              placeholder={field.default !== undefined ? `default: ${String(field.default)}` : undefined}
              value={(value[field.path] as string | undefined) ?? ""}
              onChange={(e) => onChange(set(value, field.path, e.currentTarget.value === "" ? undefined : e.currentTarget.value))}
            />
          );
        }

        if (field.kind === "number" || field.kind === "integer") {
          return (
            <NumberInput
              key={field.path}
              label={label}
              description={field.description}
              error={error}
              min={field.minimum}
              max={field.maximum}
              allowDecimal={field.kind === "number"}
              placeholder={field.default !== undefined ? `default: ${String(field.default)}` : undefined}
              value={(value[field.path] as number | undefined) ?? ""}
              onChange={(v) => onChange(set(value, field.path, typeof v === "number" ? v : undefined))}
            />
          );
        }

        if (field.kind === "boolean") {
          return (
            <Checkbox
              key={field.path}
              label={label}
              description={field.description}
              error={error}
              checked={Boolean(value[field.path])}
              onChange={(e) => onChange(set(value, field.path, e.currentTarget.checked ? true : undefined))}
            />
          );
        }

        if (field.kind === "array-scalar") {
          return (
            <ScalarListEditor
              key={field.path}
              title={field.title}
              description={field.description}
              required={field.required}
              fullPath={fullPath}
              itemKind={field.itemKind}
              items={value[field.path] as unknown[] | undefined}
              error={error}
              onChange={(items) => onChange(set(value, field.path, items))}
            />
          );
        }

        if (field.kind === "map") {
          return (
            <MapEditor
              key={field.path}
              title={field.title}
              description={field.description}
              required={field.required}
              fullPath={fullPath}
              map={value[field.path] as Record<string, string> | undefined}
              error={error}
              onChange={(map) => onChange(set(value, field.path, map))}
            />
          );
        }

        if (field.kind === "object") {
          const nested = (value[field.path] as Record<string, unknown> | undefined) ?? {};
          return (
            <Paper key={field.path} withBorder p="sm" radius="md">
              <Stack gap="xs">
                <Text fw={600} size="sm" component="div">
                  {label}
                </Text>
                {field.description ? (
                  <Text size="xs" c="dimmed">
                    {field.description}
                  </Text>
                ) : null}
                {error ? (
                  <Text size="xs" c="red">
                    {error}
                  </Text>
                ) : null}
                <SchemaForm
                  fields={field.fields}
                  value={nested}
                  errorsByPath={errorsByPath}
                  pathPrefix={fullPath}
                  onChange={(next) => onChange(set(value, field.path, Object.keys(next).length > 0 ? next : undefined))}
                />
              </Stack>
            </Paper>
          );
        }

        if (field.kind === "array-object") {
          return (
            <ObjectArrayEditor
              key={field.path}
              title={field.title}
              description={field.description}
              required={field.required}
              fullPath={fullPath}
              variants={field.variants}
              items={(value[field.path] as Record<string, unknown>[] | undefined) ?? []}
              errorsByPath={errorsByPath}
              onChange={(items) => onChange(set(value, field.path, items.length > 0 ? items : undefined))}
            />
          );
        }

        return null;
      })}
    </Stack>
  );
}

interface ObjectArrayEditorProps {
  title: string;
  description?: string;
  required: boolean;
  fullPath: string;
  variants: ObjectArrayVariant[];
  items: Record<string, unknown>[];
  errorsByPath: Record<string, string[]>;
  onChange: (items: Record<string, unknown>[]) => void;
}

function ObjectArrayEditor({ title, description, required, fullPath, variants, items, errorsByPath, onChange }: ObjectArrayEditorProps): React.JSX.Element {
  const discriminatorField = variants.find((v) => v.discriminatorField)?.discriminatorField;
  const isPolymorphic = variants.length > 1 && discriminatorField !== undefined;
  // Stable row identities (index keys reused DOM/input state across rows when one was removed).
  const ids = useRef<number[]>([]);
  while (ids.current.length < items.length) ids.current.push(newRowId());
  ids.current.length = items.length;
  const error = errorsByPath[fullPath]?.join(", ");

  function addRow(): void {
    const variant = variants[0]!;
    const row = variant.discriminatorField && variant.discriminatorValue ? { [variant.discriminatorField]: variant.discriminatorValue } : {};
    ids.current.push(newRowId());
    onChange([...items, row]);
  }

  function removeRow(index: number): void {
    ids.current.splice(index, 1);
    onChange(items.filter((_, i) => i !== index));
  }

  function updateRow(index: number, next: Record<string, unknown>): void {
    onChange(items.map((row, i) => (i === index ? next : row)));
  }

  /** Switching a row's variant keeps every value the new variant also has (e.g. a mount's target), instead of wiping the row. */
  function switchVariant(index: number, discriminatorValue: string): void {
    const target = variants.find((v) => v.discriminatorValue === discriminatorValue);
    if (!target || !discriminatorField) return;
    const keep = new Set(target.fields.map((f) => f.path));
    const row = items[index] ?? {};
    const next: Record<string, unknown> = { [discriminatorField]: discriminatorValue };
    for (const [k, v] of Object.entries(row)) if (keep.has(k)) next[k] = v;
    updateRow(index, next);
  }

  return (
    <Stack gap="xs">
      <Group justify="space-between">
        <div>
          <Text fw={600} size="sm" component="div">
            <Label title={title} required={required} fullPath={fullPath} />
          </Text>
          {description ? (
            <Text size="xs" c="dimmed">
              {description}
            </Text>
          ) : null}
        </div>
        <Button size="compact-sm" variant="light" onClick={addRow}>
          + Add
        </Button>
      </Group>
      {error ? (
        <Text size="xs" c="red">
          {error}
        </Text>
      ) : null}
      {items.map((row, index) => {
        const activeVariant = (discriminatorField ? variants.find((v) => v.discriminatorValue === row[discriminatorField]) : undefined) ?? variants[0]!;
        const rowPath = `${fullPath}.${index}`;
        const rowError = errorsByPath[rowPath]?.join(", ");
        return (
          <Paper key={ids.current[index]} withBorder p="sm" radius="md">
            <Group align="flex-start" gap="xs" wrap="nowrap">
              <Stack gap="xs" style={{ flex: 1 }}>
                {isPolymorphic && (
                  <Select
                    label="Kind"
                    data={variants.map((v) => v.discriminatorValue!).filter(Boolean)}
                    value={String(row[discriminatorField!] ?? "")}
                    error={errorsByPath[`${rowPath}.${discriminatorField}`]?.join(", ")}
                    onChange={(v) => v && switchVariant(index, v)}
                  />
                )}
                {rowError ? (
                  <Text size="xs" c="red">
                    {rowError}
                  </Text>
                ) : null}
                <SchemaForm
                  fields={activeVariant.fields}
                  value={row}
                  errorsByPath={errorsByPath}
                  pathPrefix={rowPath}
                  onChange={(next) => updateRow(index, discriminatorField ? { ...next, [discriminatorField]: row[discriminatorField] } : next)}
                />
              </Stack>
              <ActionIcon variant="subtle" color="red" onClick={() => removeRow(index)} aria-label={`Remove ${title} ${index + 1}`}>
                ×
              </ActionIcon>
            </Group>
          </Paper>
        );
      })}
    </Stack>
  );
}
