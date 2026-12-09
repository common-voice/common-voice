// The SQL before each `?` placeholder, comments removed and whitespace collapsed, in
// placeholder order
export const placeholderContexts = (sql: string) =>
  sql.replace(/--.*$/gm, '').replace(/\s+/g, ' ').split('?').slice(0, -1)
