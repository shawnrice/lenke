/** Item 3604: the parameter a `WITH` column is passed to its compiled suffix as. NUL-led, so no query can name it. */
export const withColumnParam = (name: string): string => `\u0000with:${name}`;

/**
 * Item 3604: is `name` an internal `WITH`-column parameter? The query's eager param validation skips these: the engine
 * supplies them from the `WITH` row at run time, and no caller can bind or name one.
 */
export const isWithColumnParam = (name: string): boolean => name.startsWith('\u0000with:');
