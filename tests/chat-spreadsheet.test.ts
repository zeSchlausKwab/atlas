import { test, expect } from "bun:test";
import { utils, write } from "xlsx";
import { parseSpreadsheet } from "../apps/web/src/chat/parse-spreadsheet";
const parse = (name: string, value: string) =>
  parseSpreadsheet(name, new TextEncoder().encode(value));
for (const format of ["xls", "xlsx", "ods"] as const)
  test("read real " + format + " with worksheet selection", () => {
    const book = utils.book_new();
    utils.book_append_sheet(book, utils.aoa_to_sheet([]), "Intro");
    utils.book_append_sheet(
      book,
      utils.aoa_to_sheet([
        ["id", "address"],
        ["001", "Hütteldorfer Straße 12"],
      ]),
      "Stops",
    );
    const data = write(book, { bookType: format, type: "buffer" });
    expect(parseSpreadsheet("demo." + format, data).sheets).toEqual([
      "Intro",
      "Stops",
    ]);
    expect(
      parseSpreadsheet("demo." + format, data, "Stops").table?.rows,
    ).toEqual([{ number: 2, values: ["001", "Hütteldorfer Straße 12"] }]);
  });
test("read quoted CSV, multiline text, semicolon CSV and TSV with leading zeros", () => {
  expect(
    parse("demo.csv", '\uFEFFid,address\r\n001,"Am Platz, 4\nWien"').table
      ?.rows[0]?.values,
  ).toEqual(["001", "Am Platz, 4\nWien"]);
  for (const delimiter of [";", "\t"])
    expect(
      parse(
        delimiter === ";" ? "demo.csv" : "demo.tsv",
        [
          "id" + delimiter + "address",
          "001" + delimiter + "Alser Straße 43",
        ].join("\n"),
      ).table?.rows[0]?.values[0],
    ).toBe("001");
  expect(parse("demo.csv", "id,id\n1,2").error).toMatch(/unique/);
  expect(parse("demo.csv", "a\n" + "one\n".repeat(501)).error).toMatch(/500/);
});
test("both shipped manifests import the same 36 stops", async () => {
  const base = new URL(
    "../examples/delivery/vienna-deliveries-36.",
    import.meta.url,
  );
  const parsed = await Promise.all(
    ["csv", "xlsx"].map(
      async (ext) =>
        parseSpreadsheet(
          "test." + ext,
          new Uint8Array(
            await Bun.file(new URL(base.href + ext)).arrayBuffer(),
          ),
        ).table!,
    ),
  );
  for (const s of parsed) {
    expect(s.rows.length).toBe(36);
    expect(new Set(s.rows.map((r) => r.values[1])).size).toBe(36);
  }
  expect(parsed[0]!.columns).toEqual(parsed[1]!.columns);
  expect(parsed[0]!.rows.map((r) => r.values.slice(0, 4))).toEqual(
    parsed[1]!.rows.map((r) => r.values.slice(0, 4)),
  );
});
test("Excel display rounding preserves the stored coordinates and formatted order ID", () => {
  const ws = utils.aoa_to_sheet([
    ["id", "latitude"],
    [7, 48.2151367],
  ]);
  ws["A2"].z = "000";
  ws["B2"].z = "0.00";
  const wb = utils.book_new();
  utils.book_append_sheet(wb, ws, "Stops");
  const data = write(wb, { bookType: "xlsx", type: "buffer" });
  expect(parseSpreadsheet("stops.xlsx", data).table?.rows[0]?.values).toEqual([
    "007",
    "48.2151367",
  ]);
});

test("parseSpreadsheet works in non-secure HTTP contexts where crypto.randomUUID is absent and imports vienna-dispatch-messy.xlsx", async () => {
  const messyBytes = new Uint8Array(
    await Bun.file(
      new URL("../examples/delivery/vienna-dispatch-messy.xlsx", import.meta.url),
    ).arrayBuffer(),
  );
  const origDesc = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
  const origFn = globalThis.crypto.randomUUID;
  try {
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const parsed = parseSpreadsheet("vienna-dispatch-messy.xlsx", messyBytes);
    expect(parsed.error).toBeUndefined();
    expect(parsed.table).toBeDefined();
    expect(parsed.table!.id).toMatch(
      /^sheet-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(parsed.table!.rows.length).toBe(36);
  } finally {
    if (origDesc) {
      Object.defineProperty(globalThis.crypto, "randomUUID", origDesc);
    } else {
      Object.defineProperty(globalThis.crypto, "randomUUID", {
        value: origFn,
        configurable: true,
        writable: true,
      });
    }
  }
});
