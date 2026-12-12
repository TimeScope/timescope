import type { EngineContracts } from "./contracts";

type Mapping = NonNullable<EngineContracts["import_commit"]["args"]["mapping"]>;
// Keep conversion settings, never source-dependent defaults (date or entity).
const conversions = [
  "coordinate_system",
  "altitude_unit",
  "altitude_reference",
  "default_zone",
  "default_hemisphere",
  "custom_format",
  "offset_minutes",
  "date_order",
  "time_encoding",
  "decimal_comma",
] as const;
type Column = Exclude<
  keyof Mapping,
  (typeof conversions)[number] | "default_entity" | "default_date"
>;
type Saved = {
  key: string;
  layer: string;
  fields: Partial<Record<Column, number | null>>;
  options: Partial<Pick<Mapping, (typeof conversions)[number]>>;
};
const storageKey = "timescope-import-mappings-v1";
const limit = 20;

async function fingerprint(value: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(hash), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("");
}
function read(): Saved[] {
  const data = localStorage.getItem(storageKey);
  let list: unknown;
  try {
    list = JSON.parse(data || "[]");
  } catch {
    return [];
  }
  return Array.isArray(list)
    ? list.filter((entry) => typeof entry?.key === "string").slice(0, limit)
    : [];
}

/** Store column positions in canonical header order. Never persist paths, raw
 * headers, example rows, the append choice or approval of rejected rows. */
export function mappingMemory(columns: readonly Column[], layers: string[]) {
  // A workbook can have many matching worksheets. Hash the current layer
  // names at most once, and only when a valid mapping needs a destination.
  let hashes: Promise<string[]> | undefined;
  const forgotten = new Set<string>();
  return async (headers: string[]) => {
    const names = headers.map((h) => h.trim().toLowerCase());
    if (names.includes("") || new Set(names).size !== names.length) return;
    try {
      const sorted = [...names].sort();
      const key = await fingerprint(JSON.stringify(sorted));
      const positions = new Map(names.map((name, index) => [name, index]));
      const indices = sorted.map((name) => positions.get(name)!);
      const saved = read().find((entry) => entry.key === key);
      let suggestion: { mapping: Mapping; layer?: string } | undefined;
      if (
        saved?.fields &&
        saved.options &&
        Number.isInteger(saved.fields.time)
      ) {
        const mapping: Mapping = {};
        const valid = columns.every((field) => {
          const slot = saved.fields[field];
          if (slot === null) mapping[field] = null;
          else if (
            typeof slot === "number" &&
            Number.isInteger(slot) &&
            indices[slot] != null
          )
            mapping[field] = indices[slot];
          else return false;
          return true;
        });
        if (valid) {
          for (const name of conversions) {
            const value = saved.options[name];
            const numeric =
              name === "default_zone" || name === "offset_minutes";
            if (
              numeric
                ? Number.isSafeInteger(value)
                : name === "decimal_comma"
                  ? typeof value === "boolean"
                  : typeof value === "string" && value.length <= 256
            )
              Object.assign(mapping, { [name]: value });
          }
          hashes ??= Promise.all(layers.map(fingerprint));
          suggestion = {
            mapping,
            layer: layers[(await hashes).indexOf(saved.layer)],
          };
        }
      }
      return {
        get suggestion() {
          return forgotten.has(key) ? undefined : suggestion;
        },
        async save(mapping: Mapping, source: string) {
          const layer = await fingerprint(source);
          const fields = Object.fromEntries(
            columns.map((name) => [
              name,
              mapping[name] == null ? null : indices.indexOf(mapping[name]!),
            ]),
          );
          const options = Object.fromEntries(
            conversions.map((name) => [name, mapping[name]]),
          );
          const others = read().filter((entry) => entry.key !== key);
          localStorage.setItem(
            storageKey,
            JSON.stringify(
              [{ key, layer, fields, options }, ...others].slice(0, limit),
            ),
          );
        },
        forget() {
          localStorage.setItem(
            storageKey,
            JSON.stringify(read().filter((entry) => entry.key !== key)),
          );
          forgotten.add(key);
        },
      };
    } catch {
      // Unavailable Web Crypto or storage must never block an import.
      return;
    }
  };
}
