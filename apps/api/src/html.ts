/** HTML that is safe to show. Only the `html` tag makes it, so text from a note can never become part of the page's code. */
export class Html {
  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
}

type Value = string | number | Html | null | undefined | false | Value[];

/** Builds HTML. Every value put into it is escaped, unless it was made by `html` itself. */
export const html = (parts: TemplateStringsArray, ...values: Value[]): Html =>
  new Html(parts.reduce((all, part, i) => all + show(values[i - 1]) + part));

function show(value: Value): string {
  if (value === null || value === undefined || value === false) return "";
  if (Array.isArray(value)) return value.map(show).join("");
  if (value instanceof Html) return value.source;
  return String(value).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
