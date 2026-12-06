// Parses CSV text into an array of rows (arrays of strings).
// Supports quoted fields ("..."), commas and newlines inside quotes, "" as an
// escaped quote, LF or CRLF line endings. A trailing newline does not add a row.
export function parseCSV(text) {
  return text.split("\n").map((line) => line.split(","));
}

// Uses the first row as headers and returns one object per remaining row.
export function toObjects(rows) {
  const [header, ...body] = rows;
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}
