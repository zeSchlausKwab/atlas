import "../../../packages/format/src/uuid";
import { parseSpreadsheet } from "./chat/parse-spreadsheet";
self.onmessage = async ({ data }: { data: { file: File; sheet?: string } }) => {
  try {
    const { file, sheet } = data;
    self.postMessage(
      parseSpreadsheet(
        file.name,
        new Uint8Array(await file.arrayBuffer()),
        sheet,
      ),
    );
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : String(e) });
  }
};
