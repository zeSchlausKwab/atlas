import { read, utils } from "xlsx";
import { randomUuid } from "../../../../packages/format/src/uuid";
import type { ChatSheet } from "./spreadsheet";

export function parseSpreadsheet(
  name: string,
  bytes: Uint8Array,
  selected?: string,
) {
  const ext = name.split(".").pop()?.toLowerCase();
  if (!ext || !["csv", "tsv", "xls", "xlsx", "ods"].includes(ext))
    throw Error("Choose a CSV, TSV, XLS, XLSX or ODS file.");
  if (!bytes.length || bytes.length > 4 * 1024 * 1024)
    throw Error("Choose a nonempty spreadsheet under 4 MiB.");
  const text = ext === "csv" || ext === "tsv";
  const zip = bytes[0] === 80 && bytes[1] === 75;
  const ole = bytes[0] === 0xd0 && bytes[1] === 0xcf;
  if (
    !text &&
    !((ext === "xls" && (ole || bytes[0] === 9)) || (ext !== "xls" && zip))
  )
    throw Error("The file contents do not match the spreadsheet format.");
  const input = text
    ? new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    : bytes;
  const options = {
    type: text ? ("string" as const) : ("array" as const),
    raw: true,
    cellHTML: false,
    cellFormula: false,
    ...(ext === "tsv" ? { FS: "\t" } : {}),
  };
  let sheets: string[];
  let initialBook: ReturnType<typeof read> | undefined;
  if (text) {
    initialBook = read(input, { ...options, sheetRows: 600 });
    sheets = initialBook.SheetNames;
  } else {
    sheets = read(input, { ...options, bookSheets: true }).SheetNames;
  }
  const sheet = selected ?? sheets[0];
  if (!sheet || !sheets.includes(sheet))
    throw Error("Select a worksheet to import.");
  try {
    const ws = (
      initialBook ?? read(input, { ...options, sheets: sheet, sheetRows: 600 })
    ).Sheets[sheet];
    if (!ws?.["!ref"]) throw Error("This worksheet is empty.");
    const range = utils.decode_range(ws["!fullref"] ?? ws["!ref"]);
    if (range.e.c - range.s.c >= 40)
      throw Error("Use a header and up to 500 rows and 40 columns per sheet.");
    const values = utils.sheet_to_json<string[]>(ws, {
      header: 1,
      raw: false,
      defval: "",
      blankrows: true,
      range: ws["!ref"],
    });
    const header = values.findIndex((row) => row.some((v) => v.trim()));
    if (header < 0) throw Error("This worksheet is empty.");
    if (range.e.r - (range.s.r + header) > 500)
      throw Error("Use a header and up to 500 rows and 40 columns per sheet.");
    const columns = values[header]!.map((v) => v.trim());
    if (
      columns.some((c) => !c || c.length > 120) ||
      new Set(columns.map((c) => c.toLowerCase())).size !== columns.length
    )
      throw Error(
        "Give each column a unique, nonempty header of at most 120 characters.",
      );
    const rows = values
      .slice(header + 1)
      .map((cells, i) => ({
        number: range.s.r + header + i + 2,
        values: cells.map((v, col) => {
          const cell =
            ws[
              utils.encode_cell({
                r: range.s.r + header + i + 1,
                c: range.s.c + col,
              })
            ];
          // Excel can display 48.21 for a much more precise delivery coordinate.
          // Preserve numeric precision while keeping formatted text identifiers and dates.
          if (
            cell?.t === "n" &&
            !Number.isInteger(cell.v) &&
            /^[+-]?\d+(?:\.\d+)?$/.test(v)
          )
            return String(cell.v);
          return v.trim();
        }),
      }))
      .filter((r) => r.values.some(Boolean));
    if (!rows.length) throw Error("Add a data row below the column headers.");
    if (rows.length > 500)
      throw Error("Use a header and up to 500 rows and 40 columns per sheet.");
    if (
      rows.some((r) => r.values.some((v) => v.length > 2000)) ||
      JSON.stringify(rows).length > 350000
    )
      throw Error("This sheet is too large. Split it into smaller files.");
    const table: ChatSheet = {
      id: "sheet-" + randomUuid(),
      name,
      sheet,
      columns,
      rows,
    };
    return { table, sheets };
  } catch (e) {
    return { sheets, error: e instanceof Error ? e.message : String(e) };
  }
}
